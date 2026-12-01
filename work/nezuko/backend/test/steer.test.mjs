import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 引导型打断：打断后的新消息要带着「已说的部分」进模型，历史里只留用户原文和 steer 标记。
const parent = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.resolve(parent, 'tmp'); await mkdir(tmpRoot, { recursive: true });
const dir = await mkdtemp(path.join(tmpRoot, 'steer-'));
const configPath = path.join(dir, 'config.env'), indexPath = path.join(dir, 'index.html');
await writeFile(indexPath, '<!doctype html><title>steer test</title>');
const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=10\n`);
const app = createNezukoServer({ configPath, indexPath }); await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
const url = `http://127.0.0.1:${app.address().port}`;
const session = await signIn(app);
const headers = session.headers;
const post = (route, body) => fetch(url + route, { method: 'POST', headers, body: JSON.stringify(body) });
const view = async id => (await fetch(`${url}/api/sessions/${id}`, { headers })).json();
async function untilText(id) { for (let n = 0; n < 200; n++) { const data = await view(id); if (data.messages[1]?.content) return data; await delay(25); } throw new Error('no partial text'); }
async function settle(id) { for (let n = 0; n < 300; n++) { const data = await view(id); if (!data.busy && data.messages.at(-1)?.status === 'done') return data; await delay(25); } throw new Error('run did not settle'); }
const lastUserText = payload => { const last = [...payload.input].reverse().find(item => item.role === 'user'); return typeof last.content === 'string' ? last.content : last.content.map(part => part.text || '').join(''); };
test.after(async () => { app.closeAllConnections(); mock.server.closeAllConnections(); await Promise.all([new Promise(r => app.close(r)), new Promise(r => mock.server.close(r))]); await app.historyClosed; if (path.resolve(dir).startsWith(tmpRoot + path.sep)) await rm(dir, { recursive: true, force: true }); });

test('a guided interruption quotes the stopped partial reply to the model while history keeps the typed text', async () => {
  const sessionId = randomUUID(), first = randomUUID();
  assert.equal((await post('/api/runs', { sessionId, requestId: first, message: 'SLOW 写一篇长文' })).status, 202);
  await untilText(sessionId);
  const cancelled = await (await post('/api/cancel', { sessionId, runId: first })).json();
  assert.equal(cancelled.ok, true);
  const stopped = await view(sessionId);
  assert.equal(stopped.messages[1].status, 'stopped'); assert.equal(stopped.messages[1].content, '你好，');
  const second = randomUUID();
  assert.equal((await post('/api/runs', { sessionId, requestId: second, message: '换成口语风格继续', steer: { runId: first } })).status, 202);
  const done = await settle(sessionId);
  assert.equal(mock.requests.length, 2);
  const sent = lastUserText(mock.requests[1].payload);
  assert.match(sent, /^【打断】/); assert.match(sent, /你好，/); assert.match(sent, /换成口语风格继续$/);
  assert.match(sent, /不要从头重复/);
  const guiding = done.messages.find(message => message.runId === second && message.role === 'user');
  assert.equal(guiding.content, '换成口语风格继续', 'history keeps the typed text, not the framed model message');
  assert.deepEqual(guiding.structuredContent.find(block => block.type === 'steer'), { type: 'steer', runId: first, partial: '你好，' });
  assert.equal(done.messages.at(-1).status, 'done');
  // Idempotent replay keeps the same message; the reconciled native entry did not overwrite the typed text.
  const replay = await (await post('/api/runs', { sessionId, requestId: second, message: '换成口语风格继续', steer: { runId: first } })).json();
  assert.equal(replay.replayed, true);
  assert.equal((await view(sessionId)).messages.find(message => message.runId === second && message.role === 'user').content, '换成口语风格继续');
});

test('steer pointing at a running or unknown run degrades to a plain message', async () => {
  const sessionId = randomUUID();
  assert.equal((await post('/api/runs', { sessionId, message: '普通问题', steer: { runId: randomUUID() } })).status, 202);
  const done = await settle(sessionId);
  assert.equal(lastUserText(mock.requests.at(-1).payload), '普通问题');
  assert.ok(!done.messages[0].structuredContent.some(block => block.type === 'steer'));
  assert.equal((await post('/api/runs', { sessionId, message: 'x', steer: { runId: 'bad id' } })).status, 202, 'a malformed steer is ignored, not rejected');
  await settle(sessionId);
});

// 先点“停止生成”、再发一条：Pi 同样把停下的回复整条跳过，模型只看得到两条连着的消息，说“继续”会从头写、换个要求会先把停下的那条重写。
test('stopping first and sending afterwards quotes the stopped partial reply too; regenerating it and later turns do not', async () => {
  const sessionId = randomUUID(), first = randomUUID();
  assert.equal((await post('/api/runs', { sessionId, requestId: first, message: 'SLOW 写一篇长文' })).status, 202);
  await untilText(sessionId);
  assert.equal((await (await post('/api/cancel', { sessionId, runId: first })).json()).ok, true);
  assert.equal((await view(sessionId)).messages[1].status, 'stopped');
  assert.equal((await post('/api/runs', { sessionId, message: '继续' })).status, 202);
  let done = await settle(sessionId);
  let payload = mock.requests.at(-1).payload, sent = lastUserText(payload);
  assert.match(sent, /^【停下】你上一条回答说到一半时被我停下了，你已经说了：\n「你好，」\n/); assert.match(sent, /不要从头重复/); assert.match(sent, /继续$/);
  assert.ok(!payload.input.some(item => item.role === 'assistant'), 'the stopped reply itself is not in the context (Pi skips aborted replies)');
  const typed = done.messages.at(-2);
  assert.equal(typed.content, '继续', 'history keeps the typed text');
  assert.ok(!typed.structuredContent.some(block => block.type === 'steer'), 'it is not a steer');
  // 上一条已经好好说完了：不再带。
  assert.equal((await post('/api/runs', { sessionId, message: '谢谢' })).status, 202); await settle(sessionId);
  assert.equal(lastUserText(mock.requests.at(-1).payload), '谢谢');

  // 还没开口就停下：说一句还没开始就被停下了。
  const other = randomUUID(), hang = randomUUID();
  assert.equal((await post('/api/runs', { sessionId: other, requestId: hang, message: 'TIMEOUT 写一篇长文' })).status, 202);
  for (let n = 0; n < 200 && !(await view(other)).busy; n++) await delay(25);
  assert.equal((await (await post('/api/cancel', { sessionId: other, runId: hang })).json()).ok, true);
  for (let n = 0; n < 200 && (await view(other)).busy; n++) await delay(25);
  assert.equal((await view(other)).messages[1].content, '');
  assert.equal((await post('/api/runs', { sessionId: other, message: '换个话题吧' })).status, 202); await settle(other);
  assert.equal(lastUserText(mock.requests.at(-1).payload), '【停下】你还没开始回答上一条消息就被我停下了，下面是我接着发的消息。\n换个话题吧');

  // 重新生成停下的那一轮：这一轮整个换掉，不带。
  const third = randomUUID(), regen = randomUUID();
  assert.equal((await post('/api/runs', { sessionId: third, requestId: regen, message: 'SLOW 再写一篇' })).status, 202);
  await untilText(third);
  await post('/api/cancel', { sessionId: third, runId: regen });
  const stoppedView = await view(third), user = stoppedView.messages.find(message => message.role === 'user');
  assert.equal((await post('/api/runs', { sessionId: third, message: '再写一篇', replace: { messageId: user.id } })).status, 202);
  done = await settle(third);
  assert.equal(lastUserText(mock.requests.at(-1).payload), '再写一篇');
});
