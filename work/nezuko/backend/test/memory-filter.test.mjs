import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { worthRemembering, asksSomething, SMALL_TALK, MEMORY_SYSTEM_PREFIX } from '../memory.mjs';
import { readConfig } from '../config.mjs';
import { validateChanges, settingsView } from '../settings.mjs';
import { forgetUnavailable } from '../routing.mjs';
import { forgetModelQuirks } from '../pi-session.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { createSiliconMock } from './siliconflow-mock.mjs';

// 每轮的记忆整理先在本地筛一下：没有信息量的话（应答、笑、寒暄、表情）不发请求；请她记住或忘掉、回答她的问题、带附件的一定整理；
// 重新生成时原话没变、已经整理过的不再整理。“整理记忆用快模型”开着时每轮的整理走快模型，找不到或被限流时那一次改用主模型。
// 全部在 test/tmp 下的独立目录里，只用本地的模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MAIN = 'Pro/moonshotai/Kimi-K2.6', FAST = 'Qwen/Qwen3.6-35B-A3B';
const reason = (user, extra = {}) => worthRemembering({ user, ...extra }).reason;

test('small talk is skipped: answers, laughter, greetings, thanks, emoji and punctuation alone', () => {
  for (const user of ['嗯', '嗯嗯', '恩恩', '好的', '好滴～', '好好好', '哦哦', '行吧', '收到', '知道了', '哈哈哈哈', '哈哈哈哈哈哈哈哈', 'hhhh', '233333', 'ok', 'OK👌', '👍', '😂😂😂', '[捂脸]', '。。。', '……', '晚安！', '晚安安', '早上好', '拜拜～', '谢谢你', '谢啦', 'thx', '在吗？', '嗯嗯好的晚安', '哈哈哈好', '嘿嘿嘿', '诶嘿', '呜呜呜'])
    assert.equal(reason(user), 'small-talk', user);
  assert.equal(reason('  嗯  '), 'small-talk', 'spaces around do not matter');
  assert.equal(SMALL_TALK.chars, 12);
});

test('anything else is kept: content, short statements, plans, long laughter; asking to remember or forget always is', () => {
  for (const user of ['我今天加班到十点', '累死了', '好累', '明天见', '还好', '没事', '想你了', '嗯，过了', '好的，周五见', 'ok 明天去医院复查', '哈哈哈笑死我了', '哈哈哈哈哈哈哈哈哈哈哈哈哈', '1', '晚安，明天要早起去面试'])
    assert.equal(reason(user), 'content', user);
  for (const user of ['记住我不吃香菜', '记一下：周五交报告', '别记这个', '不要记这条', '把那条删掉吧', '忘掉吧', '你还记得吗'])
    assert.equal(reason(user), 'asked', user);
  assert.equal(reason('嗯', { attachments: ['猫.jpg'] }), 'attachments', 'an attachment is kept');
});

test('an answer to her question is always kept, even a single 嗯; after a statement small talk is still skipped', () => {
  assert.equal(reason('过了！', { previous: '昨天的面试怎么样啦？' }), 'answer');
  assert.equal(reason('还没呢', { previous: '晚饭吃了吗' }), 'answer');
  assert.equal(reason('嗯', { previous: '你明天是不是要考试？' }), 'answer');
  assert.equal(reason('嗯嗯', { previous: '（歪头）要不要我明早提醒你' }), 'answer');
  assert.equal(reason('晚安', { previous: '那早点睡吧，晚安～' }), 'small-talk');
  assert.equal(reason('嗯', { previous: '记得吃饭哦。' }), 'small-talk');
  assert.equal(asksSomething('你呢？'), true); assert.equal(asksSomething('要不要一起去'), true); assert.equal(asksSomething('今天吃了什么呀?'), true);
  assert.equal(asksSomething('好好休息。'), false); assert.equal(asksSomething(''), false);
  assert.equal(asksSomething('你还好吗？' + '后面她又说了很长一段话，没有在问对方什么事情，只是在讲她自己今天在月下小屋里做的事：先扫了院子，又晒了被子，傍晚还试着做了一锅糖渍梅子，说得很长很长。'), false, 'only the end of her message counts');
});

test('regenerating with the same words after they were taken in is skipped; changed words or an unknown past are not', () => {
  assert.equal(reason('今天下雨了', { repeat: { text: '今天下雨了', extracted: true } }), 'regenerated');
  assert.equal(reason('  今天下雨了 ', { repeat: { text: '今天下雨了', extracted: true } }), 'regenerated');
  assert.equal(reason('今天下雨了', { repeat: { text: '今天下雨了', extracted: false } }), 'content');
  assert.equal(reason('今天下雪了', { repeat: { text: '今天下雨了', extracted: true } }), 'content');
});

async function relayFixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'memory-filter-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>memory filter test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\nAUTO_SWITCH_MODEL=off\n${extra}`);
  const f = { directory, mock };
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  // 说一句（replace 时替换那一轮），等这一轮和它的记忆整理结束；返回视图、这一轮的标识和页面等“她记住了”时拿到的结果及用时。
  f.say = async (id, message, count, extra = {}) => {
    const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body));
    const view = await f.settle(id, count), clock = Date.now(), waited = (await f.get('/api/memory/wait?runId=' + started.body.runId)).body;
    return { view, runId: started.body.runId, waited, ms: Date.now() - clock };
  };
  f.memories = async () => (await f.get('/api/memory')).body.items.map(item => item.content);
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}

test('in the service: small talk sends no memory request and the page gets “nothing changed” at once; an answer to her question does', async t => {
  const f = await relayFixture(t), id = randomUUID();
  const first = await f.say(id, '记住：我不吃香菜', 2);
  assert.equal(f.mock.memoryRequests.length, 1); assert.deepEqual(first.waited.changes.map(change => change.content), ['我不吃香菜']);
  const laugh = await f.say(id, '哈哈哈', 4);
  assert.equal(f.mock.memoryRequests.length, 1, 'no request for 哈哈哈');
  assert.equal(laugh.view.memoryPending, undefined, 'the page has nothing to wait for');
  assert.deepEqual(laugh.waited, { runId: laugh.runId, pending: false, changes: [] }); assert(laugh.ms < 1000, `answered at once (${laugh.ms} ms)`);
  await f.say(id, 'ASK_BACK 我回来啦', 6);
  assert.equal(f.mock.memoryRequests.length, 2, 'a statement is taken in');
  await f.say(id, '嗯', 8);
  assert.equal(f.mock.memoryRequests.length, 3, '嗯 answers her question: it is taken in');
  await f.say(id, '晚安', 10);
  assert.equal(f.mock.memoryRequests.length, 3, '晚安 after a plain reply is not');
  assert.deepEqual(await f.memories(), ['我不吃香菜']);
});

test('in the service: regenerating with the same words is not taken in again, editing them is; after a restart only a turn that remembered something is known', async t => {
  const f = await relayFixture(t), id = randomUUID();
  const first = await f.say(id, '记住：我不吃香菜', 2), userId = first.view.messages[0].id;
  const second = await f.say(id, '我今天加班到十点', 4);
  assert.equal(f.mock.memoryRequests.length, 2);
  const again = await f.say(id, '我今天加班到十点', 4, { replace: { messageId: second.view.messages[2].id } });
  assert.equal(f.mock.memoryRequests.length, 2, 'regenerated with the same words: no new request');
  assert.deepEqual(again.waited.changes, []);
  const twice = await f.say(id, '我今天加班到十点', 4, { replace: { messageId: again.view.messages[2].id } });
  assert.equal(f.mock.memoryRequests.length, 2, 'and again'); assert.deepEqual(twice.waited.changes, []);
  await f.say(id, '我今天加班到十一点', 4, { replace: { messageId: twice.view.messages[2].id } });
  assert.equal(f.mock.memoryRequests.length, 3, 'edited words are taken in');
  // 重启以后只认得出记下了东西的那一轮（回复上记着）；什么都没记下的一轮认不出，照常整理。
  await f.stop(); await f.start();
  const before = (await f.get('/api/sessions/' + id)).body;
  await f.say(id, '我今天加班到十一点', 4, { replace: { messageId: before.messages[2].id } });
  assert.equal(f.mock.memoryRequests.length, 4, 'after a restart a turn that remembered nothing is not known: it is taken in again');
  await f.say(id, '记住：我不吃香菜', 2, { replace: { messageId: userId } });
  assert.equal(f.mock.memoryRequests.length, 4, 'the turn that remembered something is known from the note on its reply');
  assert.deepEqual(await f.memories(), ['我不吃香菜']);
});

async function siliconFixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'memory-fast-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>memory fast test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nAPI_MODEL=${MAIN}\nFAST_MODEL=${FAST}\nREQUEST_TIMEOUT_SECONDS=20\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\n${extra}`);
  const f = { directory, mock, configPath };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.say = async (id, message, count) => {
    const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(started.status, 202, JSON.stringify(started.body));
    for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && data.messages.at(-1)?.status === 'done') break; await delay(25); }
    await f.app.application.memoryResult(started.body.runId);
  };
  // 记忆整理的请求（系统提示以 MEMORY_SYSTEM_PREFIX 开头）问的是哪个模型。
  f.memoryModels = () => mock.requests.filter(request => String(request.payload.messages?.[0]?.content || '').startsWith(MEMORY_SYSTEM_PREFIX)).map(request => request.payload.model);
  t.after(async () => { forgetUnavailable(); forgetModelQuirks(); if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('整理记忆用快模型: on by default the memory update goes to the fast model; off, or with the automatic switch off, to the main model', async t => {
  const f = await siliconFixture(t), id = randomUUID();
  await f.say(id, '今天下班路上下雨了', 2);
  assert.deepEqual(f.memoryModels(), [FAST], 'the fast model by default');
  assert.equal((await f.post('/api/settings', { changes: { MEMORY_FAST_MODEL: 'off' } })).status, 200);
  await f.say(id, '明天要去医院复查', 4);
  assert.deepEqual(f.memoryModels(), [FAST, MAIN], 'switched off: the main model, from the next turn');
  assert.equal((await f.post('/api/settings', { changes: { MEMORY_FAST_MODEL: 'on', AUTO_SWITCH_MODEL: 'off' } })).status, 200);
  await f.say(id, '周末想去爬山', 6);
  assert.equal(f.memoryModels().at(-1), MAIN, 'with the automatic switch off everything goes to the main model');
  const usage = (await f.get('/api/usage')).body, memory = usage.rows.find(row => row.id === 'memory').today;
  assert.equal(memory.requests, 3, 'each update is counted as 整理记忆（每轮）');
});

test('整理记忆用快模型: a rate-limited fast model hands that update to the main model and rests; a missing one too', async t => {
  const f = await siliconFixture(t), id = randomUUID();
  // 认真提问的这一轮走主模型，快模型只在整理记忆时被问到：它被限流，这一次改用主模型。
  f.mock.control.limited.add(FAST);
  await f.say(id, '帮我算一下 128 乘以 46 等于多少', 2);
  assert.deepEqual(f.mock.rejected.map(item => [item.model, item.reason]), [[FAST, 'limited']]);
  assert.deepEqual(f.memoryModels(), [MAIN], 'the update was answered by the main model');
  f.mock.control.limited.clear();
  await f.say(id, '帮我算一下 3 乘以 7', 4);
  assert.deepEqual(f.memoryModels(), [MAIN, MAIN], 'the fast model rests for a minute');
  assert.equal(f.mock.rejected.length, 1);
  forgetUnavailable(); f.mock.control.missing.add(FAST);
  await f.say(id, '帮我算一下 5 乘以 9', 6);
  assert.deepEqual(f.mock.rejected.at(-1), { model: FAST, reason: 'missing' }); assert.equal(f.memoryModels().at(-1), MAIN);
});

test('MEMORY_FAST_MODEL is read from config.env (on unless off) and saved from the settings page', async t => {
  const directory = await mkdtemp(path.join(root, 'memory-fast-config-')), file = path.join(directory, 'config.env');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\n');
  const on = await readConfig(file); assert.equal(on.memoryFast, true); assert.equal(settingsView(on).settings.MEMORY_FAST_MODEL, 'on');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nMEMORY_FAST_MODEL=OFF\n');
  const off = await readConfig(file); assert.equal(off.memoryFast, false); assert.equal(settingsView(off).settings.MEMORY_FAST_MODEL, 'off');
  assert.deepEqual(validateChanges({ MEMORY_FAST_MODEL: false }, on), { MEMORY_FAST_MODEL: 'off' });
  assert.deepEqual(validateChanges({ MEMORY_FAST_MODEL: 'on' }, on), { MEMORY_FAST_MODEL: 'on' });
  assert.throws(() => validateChanges({ MEMORY_FAST_MODEL: 'sometimes' }, on), /整理记忆用快模型只能是 on、off 之一/);
});
