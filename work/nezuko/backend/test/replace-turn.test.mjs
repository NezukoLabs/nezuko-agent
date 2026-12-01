import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { BackendRegistry, BackendUnavailable } from '../backends/registry.mjs';
import { PiAdapter } from '../backends/pi.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { FakeBackend } from './fake-backend.mjs';

// 重新生成和编辑已发消息：全部用本地模拟模型和 test/tmp 下的独立目录。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function fixture(t, { withFake = false } = {}) {
  const directory = await mkdtemp(path.join(root, 'replace-turn-')), nativePath = path.join(directory, 'store', 'history.sqlite'), appPath = path.join(directory, 'store', 'app.sqlite'), uploadsDir = path.join(directory, 'store', 'uploads'), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>replace turn test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=10\n`);
  const f = { directory, mock, app: null };
  f.start = async () => {
    f.pi = new PiAdapter(nativePath); f.fake = withFake ? new FakeBackend() : null;
    f.app = createNezukoServer({ configPath, indexPath, dbPath: nativePath, appDbPath: appPath, uploadsDir, registry: new BackendRegistry([f.pi, ...(f.fake ? [f.fake] : [])]) });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready; f.service = f.app.application; f.store = f.service.store;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.auth = await signIn(f.app); f.token = f.auth.token; f.headers = f.auth.headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.restart = async () => { await f.stop(); await f.start(); };
  f.get = route => fetch(f.url + route, { headers: f.headers });
  f.post = (route, body) => fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) });
  f.view = async id => (await f.get('/api/sessions/' + id)).json();
  f.settle = async (id, count) => { for (let n = 0; n < 400; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && data.messages.at(-1)?.status === 'done') return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, { count = 2, ...extra } = {}) => { const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(response.status, 202, await response.clone().text()); return f.settle(id, count); };
  f.counts = id => Object.fromEntries(['messages', 'runs'].map(table => [table, f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id=?`).get(id).n]));
  // 模型最后一次收到的用户消息文本，按顺序。
  f.sentUsers = () => f.mock.requests.at(-1).payload.input.filter(item => item.role === 'user').map(item => JSON.stringify(item.content));
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}
const texts = data => data.messages.map(row => `${row.role}:${row.content}`);

test('regenerating the last turn replaces it in history and in what the model sees, and the old turn stays gone after a restart', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.say(id, '第一个问题'); const before = await f.say(id, '第二个问题', { count: 4 });
  const target = before.messages[2]; assert.equal(target.role, 'user');
  const after = await f.say(id, '第二个问题', { count: 4, replace: { messageId: target.id } });
  assert.deepEqual(texts(after).map(text => text.split(':')[0]), ['user', 'assistant', 'user', 'assistant']);
  assert.deepEqual(after.messages.slice(0, 2).map(row => row.id), before.messages.slice(0, 2).map(row => row.id), 'earlier turns are untouched');
  assert(!after.messages.some(row => row.id === target.id || row.id === before.messages[3].id), 'the replaced turn has new rows');
  assert.deepEqual(f.counts(id), { messages: 4, runs: 2 });
  const users = f.sentUsers(); assert.equal(users.length, 2, 'the model sees the second question once'); assert.match(users[0], /第一个问题/); assert.match(users[1], /第二个问题/);
  await f.restart();
  const restored = await f.view(id); assert.deepEqual(restored.messages.map(row => row.id), after.messages.map(row => row.id)); assert.deepEqual(f.counts(id), { messages: 4, runs: 2 });
  const next = await f.say(id, '第三个问题', { count: 6 }); assert.equal(next.messages.length, 6); assert.equal(f.sentUsers().length, 3);
});

test('editing an earlier message discards every later turn', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.say(id, '甲问题'); await f.say(id, '乙问题', { count: 4 }); const before = await f.say(id, '丙问题', { count: 6 });
  const after = await f.say(id, '改过的甲问题', { count: 2, replace: { messageId: before.messages[0].id } });
  assert.equal(after.messages[0].content, '改过的甲问题'); assert.equal(after.messages[1].role, 'assistant'); assert.deepEqual(f.counts(id), { messages: 2, runs: 1 });
  const users = f.sentUsers(); assert.equal(users.length, 1); assert.match(users[0], /改过的甲问题/); assert.doesNotMatch(JSON.stringify(f.mock.requests.at(-1).payload.input), /乙问题|丙问题/);
  const middle = await f.say(id, '新的乙问题', { count: 4 });
  const edited = await f.say(id, '再改的乙问题', { count: 4, replace: { messageId: middle.messages[2].id } });
  assert.deepEqual(edited.messages.filter(row => row.role === 'user').map(row => row.content), ['改过的甲问题', '再改的乙问题']);
  assert.deepEqual(f.sentUsers().length, 2);
});

test('replace is validated before anything changes', async t => {
  const f = await fixture(t), id = randomUUID(); const data = await f.say(id, '保持不变');
  const send = (replace, extra = {}) => f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '新的内容', replace, ...extra });
  for (const replace of [null, 'm1', {}, { messageId: 42 }, { messageId: '' }, { messageId: '有 空格' }]) assert.equal((await send(replace)).status, 400, JSON.stringify(replace));
  const unknown = await send({ messageId: 'm_does_not_exist' }); assert.equal(unknown.status, 404); assert.match((await unknown.json()).error, /已不存在/);
  assert.equal((await send({ messageId: data.messages[1].id })).status, 404, 'an assistant message is not a turn start');
  assert.equal((await f.post('/api/runs', { sessionId: randomUUID(), requestId: randomUUID(), message: '别的对话', replace: { messageId: data.messages[0].id } })).status, 404);
  assert.deepEqual((await f.view(id)).messages.map(row => row.id), data.messages.map(row => row.id)); assert.deepEqual(f.counts(id), { messages: 2, runs: 1 });
});

test('a generating conversation refuses replace, and a repeated request does not prune twice', async t => {
  const f = await fixture(t), id = randomUUID(); const data = await f.say(id, '先有一轮');
  const slow = randomUUID(); assert.equal((await f.post('/api/runs', { sessionId: id, requestId: slow, message: 'SLOW 慢慢说' })).status, 202);
  const busy = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '换一个', replace: { messageId: data.messages[0].id } });
  assert.equal(busy.status, 409); assert.match((await busy.json()).error, /正在回复/);
  assert.equal((await f.post('/api/cancel', { sessionId: id, runId: slow })).status, 200);
  for (let n = 0; n < 200 && (await f.view(id)).busy; n++) await delay(25);
  const current = await f.view(id), requestId = randomUUID(), body = { sessionId: id, requestId, message: '换过的第一轮', replace: { messageId: current.messages[0].id } };
  assert.equal((await f.post('/api/runs', body)).status, 202); const done = await f.settle(id, 2);
  const again = await f.post('/api/runs', body); assert.equal(again.status, 202, await again.clone().text());
  assert.deepEqual((await f.view(id)).messages.map(row => row.id), done.messages.map(row => row.id), 'the replay reuses the finished run');
});

test('a failed native navigation leaves the conversation as it was', async t => {
  const f = await fixture(t), id = randomUUID(); await f.say(id, '第一轮'); const data = await f.say(id, '第二轮', { count: 4 });
  const original = f.pi.navigateBefore; f.pi.navigateBefore = async () => { throw new BackendUnavailable('Pi 原生会话暂时无法回到这条消息之前，对话没有改动，请稍后重试。'); };
  const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '第二轮', replace: { messageId: data.messages[2].id } });
  assert(response.status >= 400, 'the request is refused'); assert.match((await response.json()).error, /没有改动|暂时/);
  assert.deepEqual((await f.view(id)).messages.map(row => row.id), data.messages.map(row => row.id)); assert.deepEqual(f.counts(id), { messages: 4, runs: 2 });
  f.pi.navigateBefore = original;
  const after = await f.say(id, '第二轮', { count: 4, replace: { messageId: data.messages[2].id } }); assert.equal(after.messages.length, 4);
});

test('another backend replaces a turn through the same optional adapter method, and one without it answers 501', async t => {
  const f = await fixture(t, { withFake: true }), id = randomUUID();
  await f.say(id, '甲', { backendId: 'test-python' }); const before = await f.say(id, '乙', { count: 4, backendId: 'test-python' });
  const after = await f.say(id, '乙改', { count: 4, replace: { messageId: before.messages[2].id } });
  assert.deepEqual(after.messages.filter(row => row.role === 'user').map(row => row.content), ['甲', '乙改']);
  f.fake.navigateBefore = undefined;
  const refused = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '再改', replace: { messageId: after.messages[2].id } });
  assert.equal(refused.status, 501); assert.deepEqual((await f.view(id)).messages.map(row => row.id), after.messages.map(row => row.id));
});

test('a branch keeps its copied messages when the source turn they came from is replaced', async t => {
  const f = await fixture(t), id = randomUUID(); await f.say(id, '源头第一轮'); const data = await f.say(id, '源头第二轮', { count: 4 });
  const branched = await f.post('/api/branch', { sessionId: id, backendId: 'pi', throughMessageId: data.messages[3].id }); assert(branched.status < 300, await branched.clone().text());
  const branchId = (await branched.json()).conversation.id, copy = await f.view(branchId); assert.equal(copy.messages.length, 4);
  await f.say(id, '源头第一轮改', { count: 2, replace: { messageId: data.messages[0].id } });
  const kept = await f.view(branchId); assert.deepEqual(kept.messages.map(row => row.content), copy.messages.map(row => row.content));
  assert.equal((await f.say(branchId, '分支继续', { count: 6 })).messages.length, 6);
});
