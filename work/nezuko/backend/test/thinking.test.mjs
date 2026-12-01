import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig } from '../config.mjs';
import { BackendRegistry } from '../backends/registry.mjs';
import { PiAdapter } from '../backends/pi.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { FakeBackend } from './fake-backend.mjs';

// 深度思考：模拟模型在请求带 reasoning 字段时先回一段推理摘要。全部在 test/tmp 下的独立目录里。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function fixture(t, extra = '', { withFake = false } = {}) {
  const directory = await mkdtemp(path.join(root, 'thinking-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>thinking test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\n${extra}`);
  const f = { directory, mock, configPath };
  f.start = async () => {
    const nativePath = path.join(directory, 'store', 'history.sqlite');
    f.app = createNezukoServer({ configPath, indexPath, dbPath: nativePath, appDbPath: path.join(directory, 'store', 'app.sqlite'), uploadsDir: path.join(directory, 'store', 'uploads'), ...(withFake ? { registry: new BackendRegistry([new PiAdapter(nativePath), new FakeBackend()]) } : {}) });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.view = async id => (await fetch(f.url + '/api/sessions/' + id, { headers: f.headers })).json();
  f.post = body => fetch(f.url + '/api/runs', { method: 'POST', headers: f.headers, body: JSON.stringify(body) });
  f.settle = async (id, count) => { for (let n = 0; n < 400; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const response = await f.post({ sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(response.status, 202, await response.clone().text()); return f.settle(id, count); };
  f.answers = () => mock.requests.filter(request => !request.summary);
  f.last = () => f.answers().at(-1).payload;
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}
const reasoningItems = payload => (payload.input || []).filter(item => item.type === 'reasoning');

test('THINKING_LEVEL is read from config.env with a safe default', async t => {
  const directory = await mkdtemp(path.join(root, 'thinking-config-')), file = path.join(directory, 'config.env'); t.after(() => rm(directory, { recursive: true, force: true }));
  const level = async text => { await writeFile(file, 'API_KEY=mock-local-key\n' + text); return (await readConfig(file)).thinkingLevel; };
  assert.equal(await level(''), 'medium'); assert.equal(await level('THINKING_LEVEL=HIGH\n'), 'high'); assert.equal(await level('THINKING_LEVEL=low\n'), 'low'); assert.equal(await level('THINKING_LEVEL=max\n'), 'medium');
});

test('with the switch off nothing changes; with it on the relay is asked to think and the thinking is kept on the reply', async t => {
  const f = await fixture(t), id = randomUUID();
  const plain = await f.say(id, '普通的问题', 2);
  assert.equal(f.last().reasoning, undefined); assert.equal(f.last().include, undefined); assert.equal(f.last().input[0].role, 'system');
  assert.equal(plain.messages[1].thinking, undefined);
  const deep = await f.say(id, '需要深想的问题', 4, { thinking: true });
  const payload = f.last();
  assert.deepEqual(payload.reasoning, { effort: 'medium', summary: 'auto' }); assert.deepEqual(payload.include, ['reasoning.encrypted_content']);
  assert.equal(payload.input[0].role, 'system', 'the system prompt keeps the system role');
  const reply = deep.messages[3];
  assert.match(reply.content, /本地协议测试回复/); assert.doesNotMatch(reply.content, /先想一想/, 'the thinking is not part of the answer');
  assert.equal(reply.thinking.text, '先想一想：用户的问题需要仔细分析。'); assert.equal(reply.thinking.enabled, true);
  assert(Number.isSafeInteger(reply.thinking.startedAt) && reply.thinking.endedAt >= reply.thinking.startedAt, JSON.stringify(reply.thinking));
  // 下一轮关着：不发推理字段，也不回放上一轮的推理项；开着：回放同一模型的推理项。
  await f.say(id, '关掉思考再问', 6);
  assert.equal(f.last().reasoning, undefined); assert.deepEqual(reasoningItems(f.last()), []); assert.doesNotMatch(JSON.stringify(f.last().input), /先想一想/);
  await f.say(id, '再打开思考', 8, { thinking: true });
  assert.deepEqual(reasoningItems(f.last()).map(item => item.encrypted_content), [`ENC_MOCK_2`], 'the earlier reasoning item of the same model is replayed');
  // 重启后思考过程还在。
  await f.stop(); await f.start();
  const restored = await f.view(id);
  assert.deepEqual(restored.messages[3].thinking, reply.thinking); assert.equal(restored.messages[7].thinking.text, '先想一想：用户的问题需要仔细分析。'); assert.equal(restored.messages[5].thinking, undefined);
});

test('the switch is part of the request identity, is validated, and needs a backend that supports it', async t => {
  const f = await fixture(t, '', { withFake: true }), id = randomUUID(), requestId = randomUUID();
  assert.equal((await f.post({ sessionId: id, requestId, message: '问题', thinking: 'yes' })).status, 400);
  assert.equal((await f.post({ sessionId: id, requestId, message: '问题', thinking: true })).status, 202); await f.settle(id, 2);
  assert.equal((await f.post({ sessionId: id, requestId, message: '问题', thinking: true })).status, 202, 'the same request replays');
  const changed = await f.post({ sessionId: id, requestId, message: '问题', thinking: false });
  assert.equal(changed.status, 409, 'the same request id with the switch flipped is a different request');
  const fake = randomUUID();
  const refused = await f.post({ sessionId: fake, requestId: randomUUID(), backendId: 'test-python', message: '问题', thinking: true });
  assert.equal(refused.status, 400); assert.match((await refused.json()).error, /不支持深度思考/);
});

test('THINKING_LEVEL sets the effort, and a model switch drops the old thinking instead of replaying it as text', async t => {
  const f = await fixture(t, 'THINKING_LEVEL=high\n'), id = randomUUID();
  await f.say(id, '第一问', 2, { thinking: true });
  assert.equal(f.last().reasoning.effort, 'high');
  const config = await readFile(f.configPath, 'utf8'); await writeFile(f.configPath, config.replace('API_MODEL=gpt-6-astra', 'API_MODEL=another-model'));
  await f.say(id, '换了模型再问', 4, { thinking: true });
  assert.equal(f.last().model, 'another-model'); assert.deepEqual(reasoningItems(f.last()), []);
  assert.doesNotMatch(JSON.stringify(f.last().input), /先想一想/, 'the other model does not see the old thinking as if it had said it');
});

test('context summaries never ask for thinking, even inside a run with the switch on', async t => {
  const f = await fixture(t, 'MODEL_CONTEXT_WINDOW=8000\nCOMPACTION_RESERVE_TOKENS=1024\n'), id = randomUUID();
  const big = mark => `${mark} ` + 'x'.repeat(11000);
  await f.say(id, big('一'), 2, { thinking: true }); await f.say(id, big('二'), 4, { thinking: true });
  await f.say(id, big('三 USAGE=7500'), 6, { thinking: true });
  const summaries = f.mock.requests.filter(request => request.summary);
  assert.equal(summaries.length, 1, 'the turn was compacted');
  assert.equal(summaries[0].payload.reasoning, undefined); assert.equal((summaries[0].payload.include || []).includes('reasoning.encrypted_content'), false);
  assert.deepEqual(reasoningItems(summaries[0].payload), []);
});
