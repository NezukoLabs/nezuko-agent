import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { BackendRegistry } from '../backends/registry.mjs';
import { PiAdapter } from '../backends/pi.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { FakeBackend } from './fake-backend.mjs';

// 历史列表的删除、改名和搜索：全部用本地模拟模型和 test/tmp 下的独立目录；需要重启的用例各用一套目录。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
async function fixture(t, { withFake = false } = {}) {
  const directory = await mkdtemp(path.join(root, 'history-manage-')), nativePath = path.join(directory, 'store', 'history.sqlite'), appPath = path.join(directory, 'store', 'app.sqlite'), uploadsDir = path.join(directory, 'store', 'uploads'), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>history manage test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=10\n`);
  const f = { directory, nativePath, appPath, uploadsDir, mock, app: null };
  f.start = async () => {
    f.pi = new PiAdapter(nativePath); f.fake = withFake ? new FakeBackend() : null;
    f.app = createNezukoServer({ configPath, indexPath, dbPath: nativePath, appDbPath: appPath, uploadsDir, registry: new BackendRegistry([f.pi, ...(f.fake ? [f.fake] : [])]) });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); f.report = await f.app.ready; f.service = f.app.application; f.store = f.service.store;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.auth = await signIn(f.app); f.token = f.auth.token; f.headers = f.auth.headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.restart = async () => { await f.stop(); await f.start(); };
  f.get = route => fetch(f.url + route, { headers: f.headers });
  f.post = (route, body) => fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) });
  f.view = async id => (await f.get('/api/sessions/' + id)).json();
  f.list = async () => (await (await f.get('/api/sessions')).json()).sessions;
  f.search = async query => (await f.get('/api/sessions?q=' + encodeURIComponent(query))).json();
  f.settle = async (id, count) => { for (let n = 0; n < 400; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length >= count && data.messages.at(-1)?.status === 'done') return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, { count = 2, ...extra } = {}) => { const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(response.status, 202, await response.clone().text()); return f.settle(id, count); };
  f.streaming = async (id, message) => { const runId = randomUUID(); assert.equal((await f.post('/api/runs', { sessionId: id, requestId: runId, message: 'SLOW ' + message })).status, 202); for (let n = 0; n < 200; n++) { if ((await f.view(id)).messages?.[1]?.content) return runId; await delay(25); } throw new Error('no partial text'); };
  f.rename = (id, title) => f.post('/api/sessions/rename', { sessionId: id, title });
  f.remove = id => f.post('/api/sessions/delete', { sessionId: id });
  f.rows = id => Object.fromEntries(['messages', 'runs', 'backend_sessions', 'conversation_versions'].map(table => [table, f.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id=?`).get(id).n]));
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}

test('rename validates the title, needs the local token and changes nothing on a bad request', async t => {
  const f = await fixture(t), id = randomUUID(); await f.say(id, '原来的标题');
  for (const title of ['', '   ', '字'.repeat(81), '第一行\n第二行', '带 分隔符', 42, null, undefined, ['x']]) {
    const response = await f.rename(id, title); assert.equal(response.status, 400, JSON.stringify(title)); assert.match((await response.json()).error, /标题需要 1 到 80 个字/);
  }
  assert.equal((await fetch(f.url + '/api/sessions/rename', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: f.headers.Cookie }, body: JSON.stringify({ sessionId: id, title: '没有令牌' }) })).status, 403);
  assert.equal((await f.post('/api/sessions/rename', { title: '没有会话标识' })).status, 400);
  const unknown = await f.rename(randomUUID(), '不存在的对话'); assert.equal(unknown.status, 404); assert.deepEqual(await unknown.json(), { error: '找不到这段对话。', code: 'NOT_FOUND' });
  assert.equal((await f.get('/api/sessions/rename')).status, 400, 'the routes exist only as POST');
  assert.equal((await f.view(id)).conversation.title, '原来的标题'); assert.equal((await f.list())[0].title, '原来的标题');
});

test('a renamed title keeps its place in the list and survives a run and a restart', async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID(), c = randomUUID();
  await f.say(a, '最早的对话'); await delay(5); await f.say(b, '中间的对话'); await delay(5); await f.say(c, '最新的对话');
  const before = await f.list(), response = await f.rename(a, '  樱花笔记  '); assert.equal(response.status, 200);
  const body = await response.json(); assert.equal(body.ok, true); assert.equal(body.session.id, a); assert.equal(body.session.title, '樱花笔记'); assert.equal(body.session.updatedAt, before.find(row => row.id === a).updatedAt);
  const after = await f.list(); assert.deepEqual(after.map(row => row.id), [c, b, a], 'the order is unchanged'); assert.deepEqual(after.map(row => row.updatedAt), before.map(row => row.updatedAt)); assert.equal(after[2].title, '樱花笔记');
  const native = f.store.mapping(a).nativeSessionId; assert.equal(f.pi.slots.has(native), false, 'the native session is closed again after an idle rename');
  assert.equal((await f.pi.readSnapshot({ nativeSessionId: native })).title, '樱花笔记', 'Pi holds the new name'); await f.pi.closeSession({ nativeSessionId: native });
  assert.equal((await f.rename(a, '字'.repeat(80))).status, 200, '80 characters are allowed'); assert.equal((await f.rename(a, '樱花笔记')).status, 200);
  const requests = f.mock.requests.length; await f.say(a, '再问一句', { count: 4 }); assert.equal(f.mock.requests.length, requests + 1);
  assert.equal((await f.view(a)).conversation.title, '樱花笔记', 'the reconcile after a run keeps the new title'); assert.equal((await f.list())[0].title, '樱花笔记');
  await f.restart(); assert.equal(f.report.reports[0].conversationsAdded, 0);
  assert.equal((await f.view(a)).conversation.title, '樱花笔记', 'the startup import keeps the new title'); assert.deepEqual((await f.list()).map(row => row.title), ['樱花笔记', '最新的对话', '中间的对话']);
});

test('rename is allowed while a reply is streaming; delete is refused until it stops', async t => {
  const f = await fixture(t), id = randomUUID(), runId = await f.streaming(id, '生成中的对话');
  const renamed = await f.rename(id, '生成中改的名字'); assert.equal(renamed.status, 200); assert.equal((await renamed.json()).session.status, 'streaming');
  assert.equal((await f.view(id)).conversation.title, '生成中改的名字'); assert.equal((await f.view(id)).busy, true, 'the run is not disturbed');
  const refused = await f.remove(id); assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { error: '这段对话正在回复，请先停止或等待完成后再删除。', code: 'RUN_ACTIVE' });
  assert.equal((await f.list()).length, 1); assert.equal((await f.view(id)).messages.length, 2);
  assert.equal((await (await f.post('/api/cancel', { sessionId: id, runId })).json()).stopped, true);
  const stopped = await f.view(id); assert.equal(stopped.messages[1].status, 'stopped'); assert.equal(stopped.conversation.title, '生成中改的名字', 'the title survives the end of the run');
  const removed = await f.remove(id); assert.equal(removed.status, 200); assert.equal((await removed.json()).deleted, true); assert.equal((await f.list()).length, 0);
});

test('a deleted conversation is gone from both databases and does not come back after a restart', async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID(); await f.say(a, '要删除的对话，里面提到樱花'); await delay(5); await f.say(b, '保留的对话');
  const native = f.store.mapping(a).nativeSessionId, events = []; await f.service.subscribe(a, event => events.push(event));
  assert.equal((await fetch(f.url + '/api/sessions/delete', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: f.headers.Cookie }, body: JSON.stringify({ sessionId: a }) })).status, 403);
  assert.equal((await f.post('/api/sessions/delete', { sessionId: 'short' })).status, 400);
  const response = await f.remove(a); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true, deleted: true, sessionId: a, detachedBranches: 0, uploadsRemoved: 0 });
  assert.deepEqual((await f.list()).map(row => row.id), [b]); assert.equal((await f.get('/api/sessions/' + a)).status, 404); assert.equal((await f.get(`/api/sessions/${a}/events`)).status, 404);
  assert.deepEqual(f.rows(a), { messages: 0, runs: 0, backend_sessions: 0, conversation_versions: 0 }); assert.equal(f.store.conversation(a), null); assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual((await f.pi.listNativeSessions()).map(row => row.nativeSessionId), [f.store.mapping(b).nativeSessionId], 'the native Pi session is deleted too');
  assert.equal(f.pi.metadata.has(native), false); assert.equal(f.pi.slots.has(native), false); assert.equal((await f.pi.probeSession({ nativeSessionId: native })).available, false);
  assert.equal(events.at(-1).type, 'error'); assert.equal(events.at(-1).status, 'deleted'); assert.equal(f.service.channels.has(a), false, 'open viewers are told and released');
  assert.equal((await f.search('樱花')).sessions.length, 0); assert.equal(f.service.deleting.size, 0);
  const again = await f.remove(a); assert.equal(again.status, 200); assert.equal((await again.json()).deleted, false, 'deleting again is harmless');
  await f.restart(); assert.equal(f.report.reports[0].conversationsAdded, 0); assert.equal(f.report.reports[0].sessions, 1);
  assert.deepEqual((await f.list()).map(row => row.id), [b]); assert.equal((await f.get('/api/sessions/' + a)).status, 404);
  // The id itself is free again: a message sent with it starts a fresh conversation that holds only the new turn.
  const fresh = await f.say(a, '同一个标识的新对话'); assert.equal(fresh.messages.length, 2); assert.equal(fresh.conversation.title, '同一个标识的新对话'); assert.notEqual(f.store.mapping(a).nativeSessionId, native);
});

test('a failed native delete leaves the conversation visible, and a half finished delete can be completed', async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID(); await f.say(a, '第一次删除会失败'); await f.say(b, '原生记录先没了');
  const original = f.pi.repo.delete.bind(f.pi.repo); let fail = true;
  f.pi.repo.delete = async (...args) => { if (fail) { fail = false; throw new Error('database is locked'); } return original(...args); };
  const failed = await f.remove(a); assert.equal(failed.status, 503); assert.deepEqual(await failed.json(), { error: 'Pi 原生会话暂时无法删除，对话已保留，请稍后重试。', code: 'BACKEND_UNAVAILABLE' });
  assert.equal((await f.list()).some(row => row.id === a), true); const kept = await f.view(a); assert.equal(kept.messages.length, 2); assert.equal(kept.execution.available, true); assert.equal(f.service.deleting.size, 0);
  assert.equal((await f.say(a, '失败之后还能继续聊', { count: 4 })).messages.length, 4);
  assert.equal((await f.remove(a)).status, 200); assert.equal((await f.list()).some(row => row.id === a), false);
  // As after a crash between the two databases: the native session is gone, the application rows are still there.
  await f.pi.deleteSession({ nativeSessionId: f.store.mapping(b).nativeSessionId });
  const half = await f.view(b); assert.equal(half.messages.length, 2); assert.equal(half.execution.available, false);
  await f.restart(); assert.equal(f.report.reports[0].conversationsAdded, 0); assert.equal((await f.list()).some(row => row.id === b), true, 'still visible, so it can be deleted again');
  const done = await f.remove(b); assert.equal(done.status, 200); assert.equal((await done.json()).deleted, true); assert.deepEqual(await f.list(), []);
  await f.restart(); assert.deepEqual(await f.list(), []);
});

test('deleting the source of a branch detaches the branch; adapters without the optional methods are handled', async t => {
  const f = await fixture(t, { withFake: true }), source = randomUUID(); await f.say(source, '分支前的上下文');
  const branch = await (await f.post('/api/branch', { sessionId: source, backendId: 'test-python' })).json(), branchId = branch.conversation.id; assert.equal(branch.conversation.sourceConversationId, source);
  const removed = await (await f.remove(source)).json(); assert.equal(removed.deleted, true); assert.equal(removed.detachedBranches, 1);
  const detached = await f.view(branchId); assert.equal(detached.messages.length, 2); assert.equal(detached.conversation.sourceConversationId, null); assert.equal(detached.conversation.branchMessageId, null); assert.ok(detached.messages.every(row => row.sourceMessageId === null));
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []); assert.equal((await f.list()).find(row => row.id === branchId).sourceConversationId, null, 'the list shows the detached state');
  assert.equal((await f.say(branchId, '分支里继续', { count: 4, backendId: 'test-python' })).messages.length, 4);
  assert.equal((await f.rename(branchId, '分支改名')).status, 200); assert.equal(f.fake.sessions.get(f.store.mapping(branchId).nativeSessionId).title, '分支改名');
  await f.say(branchId, '改名后再聊', { count: 6, backendId: 'test-python' }); assert.equal((await f.view(branchId)).conversation.title, '分支改名');
  // An adapter that lacks the optional methods: rename is kept by the application only, delete is refused.
  f.fake.renameSession = undefined; f.fake.deleteSession = undefined;
  assert.equal((await f.rename(branchId, '只有应用库知道')).status, 200); assert.equal((await f.view(branchId)).conversation.title, '只有应用库知道');
  const unsupported = await f.remove(branchId); assert.equal(unsupported.status, 501); assert.deepEqual(await unsupported.json(), { error: '当前执行后端不支持删除对话。', code: 'DELETE_UNSUPPORTED' }); assert.equal((await f.view(branchId)).messages.length, 6);
  delete f.fake.renameSession; delete f.fake.deleteSession;
  const native = f.store.mapping(branchId).nativeSessionId; assert.equal((await f.remove(branchId)).status, 200); assert.equal(f.fake.sessions.has(native), false); assert.deepEqual(await f.list(), []);
});

test('uploaded files are removed only with the last conversation that references them', async t => {
  const f = await fixture(t), upload = async bytes => (await (await fetch(f.url + '/api/uploads', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': 'a.png', 'X-Nezuko-Token': f.token, Cookie: f.auth.cookie }, body: bytes })).json()).attachment;
  const shared = await upload(PNG), own = await upload(Buffer.concat([PNG, Buffer.from([1])])), lost = await upload(Buffer.concat([PNG, Buffer.from([2])]));
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  await f.say(a, '两张图', { attachments: [{ id: shared.id, name: '共用.png' }, { id: own.id, name: '独有.png' }] }); await f.say(b, '同一张图', { attachments: [{ id: shared.id, name: '共用.png' }] }); await f.say(c, '文件已经不在', { attachments: [{ id: lost.id, name: '丢失.png' }] });
  assert.deepEqual((await readdir(f.uploadsDir)).sort(), [shared.id, own.id, lost.id].sort());
  assert.equal((await (await f.remove(a)).json()).uploadsRemoved, 1); assert.deepEqual((await readdir(f.uploadsDir)).sort(), [shared.id, lost.id].sort(), 'the shared file stays while another conversation shows it');
  assert.equal((await fetch(`${f.url}/api/uploads/${shared.id}`, { headers: { Cookie: f.auth.cookie } })).status, 200); assert.equal((await fetch(`${f.url}/api/uploads/${own.id}`, { headers: { Cookie: f.auth.cookie } })).status, 404);
  assert.equal((await (await f.remove(b)).json()).uploadsRemoved, 1); assert.deepEqual(await readdir(f.uploadsDir), [lost.id]);
  await rm(path.join(f.uploadsDir, lost.id)); const last = await f.remove(c); assert.equal(last.status, 200); assert.deepEqual(await last.json(), { ok: true, deleted: true, sessionId: c, detachedBranches: 0, uploadsRemoved: 0 });
});

test('search covers titles and message text, takes % and _ literally and returns snippets', async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID(), c = randomUUID();
  await f.say(a, '今天聊聊樱花和 50%_off 的优惠'); await delay(5); await f.say(b, 'Second topic: JavaScript closures'); await delay(5); await f.say(c, '前面有很多铺垫的文字，'.repeat(6) + '这里才提到琉璃盏，' + '后面还有很多收尾的文字。'.repeat(8));
  await f.rename(b, '闭包笔记');
  let found = await f.search('樱花'); assert.equal(found.query, '樱花'); assert.equal(found.truncated, false); assert.equal(found.nextCursor, null); assert.equal(found.sessions.length, 1);
  const user = (await f.view(a)).messages[0]; assert.equal(found.sessions[0].id, a); assert.equal(found.sessions[0].match, 'both'); assert.equal(found.sessions[0].snippet, '今天聊聊樱花和 50%_off 的优惠'); assert.equal(found.sessions[0].snippetRole, 'user'); assert.equal(found.sessions[0].messageId, user.id); assert.equal(found.sessions[0].title, user.content); assert.equal(typeof found.sessions[0].updatedAt, 'number');
  assert.deepEqual((await f.search('50%_off')).sessions.map(row => row.id), [a], 'wildcards in the query are literal');
  assert.deepEqual((await f.search('%')).sessions.map(row => row.id), [a]); assert.deepEqual((await f.search('_')).sessions.map(row => row.id), [a]); assert.deepEqual((await f.search('\\')).sessions, []); assert.deepEqual((await f.search("' OR 1=1 --")).sessions, []);
  found = await f.search('javascript'); assert.deepEqual(found.sessions.map(row => [row.id, row.match, row.snippetRole]), [[b, 'message', 'user']], 'ASCII letters match in any case; the old title no longer counts'); assert.equal(found.sessions[0].snippet, '…nd topic: JavaScript closures', 'ten characters are kept before the hit');
  found = await f.search('  闭包  '); assert.equal(found.query, '闭包'); assert.deepEqual(found.sessions.map(row => [row.id, row.match, row.snippet, row.snippetRole, row.messageId]), [[b, 'title', '', null, null]]);
  found = await f.search('琉璃盏'); assert.equal(found.sessions[0].id, c); assert.match(found.sessions[0].snippet, /^….{10}琉璃盏.{50}…$/u, 'ten characters before the hit, fifty after, marked as cut on both sides');
  found = await f.search('本地协议'); assert.deepEqual(found.sessions.map(row => row.id), (await f.list()).map(row => row.id), 'newest first, like the list'); assert.ok(found.sessions.every(row => row.match === 'message' && row.snippetRole === 'assistant'));
  assert.deepEqual((await f.search('不存在的词语')).sessions, []);
  for (const empty of ['', '   ']) { const plain = await (await f.get('/api/sessions?q=' + encodeURIComponent(empty))).json(); assert.equal(plain.query, undefined); assert.equal(plain.sessions.length, 3, 'an empty query is the ordinary list'); }
  for (const bad of ['长'.repeat(65), '控制\u0001字符']) { const response = await f.get('/api/sessions?q=' + encodeURIComponent(bad)); assert.equal(response.status, 400); assert.match((await response.json()).error, /搜索词无效/); }
  assert.equal((await f.get('/api/sessions?q=' + encodeURIComponent('长'.repeat(64)))).status, 200);
  assert.equal((await fetch(f.url + '/api/sessions?q=' + encodeURIComponent('樱花'), { headers: { Cookie: f.headers.Cookie } })).status, 403);
  await f.remove(a); assert.deepEqual((await f.search('樱花')).sessions, [], 'a deleted conversation is not found');
  for (let n = 0; n < 52; n++) f.store.createConversation({ title: `批量 ${n} 关键词`, createdAt: 1000 + n, updatedAt: 1000 + n });
  found = await f.search('关键词'); assert.equal(found.sessions.length, 50); assert.equal(found.truncated, true); assert.equal(found.sessions[0].title, '批量 51 关键词'); assert.equal(found.sessions.at(-1).title, '批量 2 关键词');
});
