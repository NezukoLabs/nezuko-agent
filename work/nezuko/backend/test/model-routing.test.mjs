import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig, DEFAULTS } from '../config.mjs';
import { FAST_EFFORT, forgetUnavailable } from '../routing.mjs';
import { fastStyleNote } from '../persona.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 按场合换模型（routing.mjs）接到对话主流程以后：闲聊交给快模型并写上推理强度，认真帮忙和深度思考交给主模型；每条回复记着实际回答的模型；
// 中转站找不到快模型时这一轮改用主模型重发，之后一阵子不用它；推理强度不被接受时去掉重发；开场问候这类后台请求走快模型，记忆整理留在主模型。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MAIN = 'gpt-6-astra', FAST = 'fast-mock-model';
async function fixture(t, extra = `FAST_MODEL=${FAST}\n`) {
  const directory = await mkdtemp(path.join(root, 'routing-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>routing test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  // 她自己的小日子（HER_LIFE）关着：写它的后台请求也走快模型，会多出一次被中转站拒绝的记录；这里一次只看一个请求。
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=${MAIN}\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\n${extra}`);
  const f = { directory, mock, configPath };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body)); return { meta: started.body, view: await f.settle(id, count) }; };
  f.answers = () => mock.requests.filter(request => !request.summary && !request.overflow);
  t.after(async () => { forgetUnavailable(); if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('config.env: FAST_MODEL and AUTO_SWITCH_MODEL have measured defaults, wrong values fall back, and the settings page reads and saves them', async t => {
  const f = await fixture(t, '');
  const config = await readConfig(f.configPath);
  assert.equal(config.fastModel, DEFAULTS.FAST_MODEL); assert.equal(config.modelRouting, true);
  await writeFile(f.configPath, (await readFile(f.configPath, 'utf8')) + 'FAST_MODEL=bad model!\nAUTO_SWITCH_MODEL=sometimes\n');
  const fallback = await readConfig(f.configPath);
  assert.equal(fallback.fastModel, DEFAULTS.FAST_MODEL, 'an invalid name falls back to the default'); assert.equal(fallback.modelRouting, true, 'only off switches it off');
  const read = (await f.get('/api/settings')).body;
  assert.equal(read.settings.FAST_MODEL, DEFAULTS.FAST_MODEL); assert.equal(read.settings.AUTO_SWITCH_MODEL, 'on');
  const saved = await f.post('/api/settings', { changes: { FAST_MODEL: FAST, AUTO_SWITCH_MODEL: false } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.settings.FAST_MODEL, FAST); assert.equal(saved.body.settings.AUTO_SWITCH_MODEL, 'off');
  assert.equal(saved.body.status.fastModel, FAST); assert.equal(saved.body.status.modelRouting, false);
  assert.match(await readFile(f.configPath, 'utf8'), /^AUTO_SWITCH_MODEL=off$/m);
  assert.equal((await f.post('/api/settings', { changes: { FAST_MODEL: 'bad model!' } })).status, 400);
  assert.equal((await f.get('/api/connection')).body.fastModel, FAST);
});

test('chat goes to the fast model with its reasoning effort; serious help and deep thinking go to the main model; each reply records who answered', async t => {
  const f = await fixture(t), id = randomUUID();
  const chat = await f.say(id, '今天下班路上下雨了', 2);
  let payload = f.answers().at(-1).payload;
  assert.equal(payload.model, FAST); assert.deepEqual(payload.reasoning, { effort: FAST_EFFORT }, 'only the effort, no reasoning summary');
  assert.equal((payload.include || []).includes('reasoning.encrypted_content'), false);
  assert.equal(chat.meta.model, FAST); assert.equal(chat.meta.route, 'fast');
  assert.equal(chat.view.messages[1].model, FAST); assert.equal(chat.view.messages[1].thinking, undefined, 'no thinking panel for a chat reply');
  assert.equal((await f.get('/api/runs/' + chat.meta.runId)).body.run.model, FAST);
  const help = await f.say(id, '帮我写一个 Python 函数，判断一个字符串是不是回文', 4);
  payload = f.answers().at(-1).payload;
  assert.equal(payload.model, MAIN); assert.equal(payload.reasoning, undefined, 'the main model keeps its own default');
  assert.equal(help.meta.route, 'main'); assert.equal(help.view.messages[3].model, MAIN);
  assert.equal(help.view.messages[1].model, FAST, 'the earlier reply keeps its model');
  assert(JSON.stringify(payload.input).includes('今天下班路上下雨了'), 'the same conversation carries on with the other model');
  const deep = await f.say(id, '早上好', 6, { thinking: true });
  payload = f.answers().at(-1).payload;
  assert.equal(payload.model, MAIN); assert.deepEqual(payload.reasoning, { effort: 'medium', summary: 'auto' });
  assert.equal(deep.view.messages[5].model, MAIN);
  await f.say(id, '嗯嗯', 8);
  assert.equal(f.answers().at(-1).payload.model, FAST, 'back to the fast model for the next chat');
});

test('switched off, or the fast model is the main one: every turn stays on the main model without an effort', async t => {
  for (const extra of [`FAST_MODEL=${FAST}\nAUTO_SWITCH_MODEL=off\n`, `FAST_MODEL=${MAIN}\n`]) {
    const f = await fixture(t, extra), id = randomUUID();
    const chat = await f.say(id, '早上好', 2);
    assert.equal(f.answers().at(-1).payload.model, MAIN, extra); assert.equal(f.answers().at(-1).payload.reasoning, undefined, extra);
    assert.equal(chat.meta.route, 'main'); assert.equal(chat.view.messages[1].model, MAIN);
  }
});

test('the relay cannot find the fast model: this turn is sent again to the main model, and the fast model is left out for a while', async t => {
  const f = await fixture(t), id = randomUUID();
  f.mock.relay.missing.add(FAST);
  const first = await f.say(id, '早上好', 2);
  assert.deepEqual(f.mock.rejected, [{ model: FAST, effort: FAST_EFFORT, reason: 'missing' }]);
  assert.equal(first.view.messages[1].status, 'done'); assert.equal(first.view.messages[1].content, '你好，这是本地协议测试回复。 流式输出正常。');
  assert.equal(f.answers().at(-1).payload.model, MAIN); assert.equal(f.answers().at(-1).payload.reasoning, undefined, 'the main model is asked without the fast model\'s effort');
  assert.equal(first.view.messages[1].model, MAIN, 'the reply records the model that answered');
  const second = await f.say(id, '还在吗', 4);
  assert.equal(second.meta.route, 'main'); assert.equal(f.mock.rejected.length, 1, 'not asked again while it is left out');
  assert.equal(f.answers().at(-1).payload.model, MAIN);
});

test('the fast model stalls without a word: after a while this turn goes to the main model and the fast model rests; a stop while waiting stays a stop', async t => {
  const f = await fixture(t), id = randomUUID(), adapter = f.app.application.registry.get('pi');
  assert.equal(adapter.stallMs, 20000, 'twenty seconds in normal running');
  adapter.stallMs = 400; f.mock.relay.stall.add(FAST);
  const began = Date.now(), first = await f.say(id, '早上好', 2);
  assert.deepEqual(f.mock.rejected, [{ model: FAST, effort: FAST_EFFORT, reason: 'stall' }]);
  assert.equal(first.view.messages[1].status, 'done'); assert.equal(first.view.messages[1].content, '你好，这是本地协议测试回复。 流式输出正常。');
  assert.equal(first.view.messages[1].model, MAIN, 'the reply records the model that answered');
  assert.equal(f.answers().at(-1).payload.model, MAIN); assert.equal(f.answers().at(-1).payload.reasoning, undefined);
  assert(Date.now() - began < 8000, 'it does not wait for the whole request timeout');
  const second = await f.say(id, '还在吗', 4);
  assert.equal(second.meta.route, 'main'); assert.equal(f.mock.rejected.length, 1, 'the fast model rests for a while');
  // 等着的时候点了停止：照常是停下，不换主模型重发。
  forgetUnavailable(); adapter.stallMs = 5000;
  const other = randomUUID(), runId = randomUUID(), answered = f.answers().length;
  assert.equal((await f.post('/api/runs', { sessionId: other, requestId: runId, message: '晚上好' })).status, 202);
  for (let n = 0; n < 200 && f.mock.rejected.length < 2; n++) await delay(20);
  assert.equal((await f.post('/api/cancel', { sessionId: other, runId })).body.ok, true);
  let view; for (let n = 0; n < 200; n++) { view = (await f.get('/api/sessions/' + other)).body; if (!view.busy && view.messages.at(-1)?.status === 'stopped') break; await delay(25); }
  assert.equal(view.messages.at(-1).status, 'stopped');
  await delay(300); assert.equal(f.answers().length, answered, 'nothing was sent to the main model');
});

test('an effort the model does not take is dropped and the request sent again to the same model', async t => {
  const f = await fixture(t), id = randomUUID();
  f.mock.relay.rejectEffort.add(FAST_EFFORT);
  const chat = await f.say(id, '早上好', 2);
  assert.deepEqual(f.mock.rejected, [{ model: FAST, effort: FAST_EFFORT, reason: 'effort' }]);
  assert.equal(f.answers().at(-1).payload.model, FAST); assert.equal(f.answers().at(-1).payload.reasoning, undefined);
  assert.equal(chat.view.messages[1].status, 'done'); assert.equal(chat.view.messages[1].model, FAST);
});

test('the opening greeting goes to the fast model; so does the memory update while 整理记忆用快模型 is on (the default), off it is the main model', async t => {
  const f = await fixture(t), id = randomUUID();
  const greeting = await f.post('/api/greeting', { sessionId: id });
  assert.equal(greeting.status, 200); assert(greeting.body.greeting?.text, JSON.stringify(greeting.body));
  const asked = f.mock.greetingRequests.at(-1).payload;
  assert.equal(asked.model, FAST); assert.deepEqual(asked.reasoning, { effort: FAST_EFFORT });
  const chat = await f.say(id, '记住：我喜欢樱花', 3, { greeting: { id: greeting.body.greeting.id } });
  assert.equal(chat.view.messages[0].model, FAST, 'the greeting written into the history records its model');
  await f.get('/api/memory/wait?runId=' + encodeURIComponent(chat.meta.runId));
  const update = f.mock.memoryRequests.at(-1).payload;
  assert.equal(update.model, FAST); assert.deepEqual(update.reasoning, { effort: FAST_EFFORT });
  assert.equal((await f.post('/api/settings', { changes: { MEMORY_FAST_MODEL: 'off' } })).status, 200);
  const next = await f.say(id, '记住：我也喜欢桂花', 5);
  await f.get('/api/memory/wait?runId=' + encodeURIComponent(next.meta.runId));
  const main = f.mock.memoryRequests.at(-1).payload;
  assert.equal(main.model, MAIN); assert.equal(main.reasoning, undefined);
});

test('on the fast model the demon Nezuko is reminded how she talks; on the main model, and for the human Nezuko, there is no reminder', async t => {
  const f = await fixture(t, `FAST_MODEL=${FAST}\nPERSONA=demon\n`), id = randomUUID();
  assert.match(fastStyleNote('demon'), /^说话提醒：你现在是鬼时期/); assert.equal(fastStyleNote('human'), '');
  await f.say(id, '在吗', 2);
  let payload = f.answers().at(-1).payload;
  assert.equal(payload.model, FAST); assert(JSON.stringify(payload.input).includes(fastStyleNote('demon')), 'the reminder is in this turn\'s system prompt');
  await f.say(id, '帮我写一个判断回文的 Python 函数', 4);
  payload = f.answers().at(-1).payload;
  assert.equal(payload.model, MAIN); assert(!JSON.stringify(payload.input).includes('说话提醒'), 'not on the main model');
  const g = await fixture(t), other = randomUUID();
  await g.say(other, '在吗', 2);
  payload = g.answers().at(-1).payload;
  assert.equal(payload.model, FAST); assert(!JSON.stringify(payload.input).includes('说话提醒'), 'not for the human Nezuko');
});
