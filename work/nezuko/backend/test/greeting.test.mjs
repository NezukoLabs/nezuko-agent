import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { systemPromptFor } from '../persona.mjs';
import { GREETING_SYSTEM_PREFIX, GREETING_LIMITS, greetingRequest, greetingAngle, cleanGreeting } from '../greeting.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { GREETINGS } from './greeting-mock.mjs';

// 开场问候：按当前人设、本机时间和记忆生成；回复前不写历史，回复时成为第一条助手消息并进入模型上下文；不回复不保存；
// 同一段对话只生成一次、整个服务 3 小时一次；关掉或没配置好时不请求；失败、超时和页面放弃都不影响聊天。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function fixture(t, extra = '', { key = 'mock-local-key' } = {}) {
  const directory = await mkdtemp(path.join(root, 'greeting-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>greeting test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  // 她自己的小日子（HER_LIFE）关着：它会多请模型写一次，问候也可能随机从它说起；这里核对的是问候本身（小日子见 life.test.mjs）。
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=${key}\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\n${extra}`);
  const f = { directory, mock, configPath };
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body, options = {}) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body), ...options }); return { status: response.status, body: await response.json() }; };
  f.greet = async id => (await f.post('/api/greeting', { sessionId: id })).body;
  f.view = async id => (await f.get('/api/sessions/' + id)).body;
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(response.status, 202, JSON.stringify(response.body)); return { view: await f.settle(id, count), runId: response.body.runId }; };
  f.answers = () => mock.requests.filter(request => !request.summary);
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}
const textOf = content => typeof content === 'string' ? content : (content || []).map(part => part.text || '').join('');
const roles = request => request.payload.input.map(item => item.role);

test('the greeting is written for the current persona, the local time and the memory, with thinking off and a short output; nothing is saved before a reply', async t => {
  const f = await fixture(t), id = randomUUID();
  assert.equal((await f.get('/api/connection')).body.greeting, true, 'on by default');
  assert.equal((await f.get('/api/settings')).body.settings.GREETING, 'on');
  for (const [content, category] of [['名字叫小葵', 'identity'], ['10月7日有一场面试', 'event']]) assert.equal((await f.post('/api/memory/add', { content, category })).status, 200);
  const { greeting } = await f.greet(id);
  assert.equal(greeting.text, GREETINGS.human); assert.equal(greeting.persona, 'human');
  assert.match(greeting.id, /^g_[-0-9a-f]{36}$/); assert.equal(greeting.messageId, 'm_' + greeting.id); assert(greeting.createdAt > 0);
  assert.equal(f.mock.greetingRequests.length, 1); assert.equal(f.answers().length, 0, 'it is not a chat request');
  const [request] = f.mock.greetingRequests;
  assert(request.system.startsWith(GREETING_SYSTEM_PREFIX + '：')); assert.equal(request.payload.input[0].role, 'system');
  assert(request.system.includes(systemPromptFor('human')), 'the whole human persona');
  assert.match(request.system, /当前本机时间：/); assert.match(request.system, /- 个人信息：名字叫小葵/); assert.match(request.system, /10月7日有一场面试/);
  assert.match(request.system, /打招呼的要求：/); assert.match(request.system, /记忆里没有的事一概不提/); assert.match(request.system, /不超过六十个字/);
  assert.match(request.system, /全用中文说，不夹英文单词/, 'the fast model once wrote “已经 midnight 啦”');
  assert.equal(request.reasoning, undefined, 'thinking is off'); assert.equal((request.tools || []).some(tool => tool.type === 'web_search'), false, 'no web search');
  assert.equal(request.maxOutputTokens, GREETING_LIMITS.maxTokens); assert.equal(request.prompt, '（对方打开了一段新的对话。）');
  // 还没回复：历史里什么都没有。
  assert.equal((await f.get('/api/sessions')).body.sessions.length, 0);
  assert.equal((await f.get('/api/sessions/' + id)).status, 404);
  assert.equal((await f.post('/api/greeting', { sessionId: 'bad' })).status, 400);
});

test('replying makes the greeting the first assistant message and puts it in the model context before the first message', async t => {
  const f = await fixture(t, 'PERSONA=demon\n'), id = randomUUID();
  const { greeting } = await f.greet(id);
  assert.equal(greeting.text, GREETINGS.demon); assert.equal(greeting.persona, 'demon');
  assert(f.mock.greetingRequests[0].system.includes(systemPromptFor('demon')), 'the greeting follows the current persona');
  const { view, runId } = await f.say(id, '嗯，我来啦', 3, { greeting: { id: greeting.id } });
  assert.deepEqual(view.messages.map(row => [row.role, row.status]), [['assistant', 'done'], ['user', 'done'], ['assistant', 'done']]);
  const [first, user] = view.messages;
  assert.equal(first.id, greeting.messageId); assert.equal(first.content, GREETINGS.demon); assert.equal(first.runId, null);
  assert.deepEqual(first.greeting, { persona: 'demon', at: greeting.createdAt });
  assert.equal(view.conversation.title, '嗯，我来啦', 'the title still comes from the first message');
  const input = f.answers().at(-1).payload.input;
  assert.deepEqual(input.map(item => item.role), ['system', 'assistant', 'user'], 'the greeting sits before the first message');
  assert.equal(textOf(input[1].content), GREETINGS.demon); assert.match(textOf(input[2].content), /我来啦/);
  // 第一轮的记忆整理知道用户在回答问候；之后的轮次不再带。
  await f.get('/api/memory/wait?runId=' + encodeURIComponent(runId));
  assert.match(f.mock.memoryRequests.at(-1).prompt, /<祢豆子先说的开场问候>（只用来理解用户这句话在回答什么，不要从问候里记东西）\n（从箱子里探出头）嗯嗯！\n<\/祢豆子先说的开场问候>\n<用户原话>/);
  const second = await f.say(id, '今天好累', 5);
  assert.equal(second.view.messages.filter(row => row.greeting).length, 1);
  assert.deepEqual(roles(f.answers().at(-1)), ['system', 'assistant', 'user', 'assistant', 'user']);
  await f.get('/api/memory/wait?runId=' + encodeURIComponent(second.runId));
  assert.doesNotMatch(f.mock.memoryRequests.at(-1).prompt, /开场问候/);
  // 重启后对账不会把问候再导入一次；编辑第一条消息时问候留着，也还在上下文里。
  await f.stop(); await f.start();
  const reopened = await f.view(id);
  assert.equal(reopened.messages.length, 5); assert.equal(reopened.messages[0].id, greeting.messageId); assert.equal(reopened.messages.filter(row => row.greeting).length, 1);
  const replaced = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '我改一下第一句', replace: { messageId: user.id } });
  assert.equal(replaced.status, 202, JSON.stringify(replaced.body));
  const edited = await f.settle(id, 3);
  assert.deepEqual(edited.messages.map(row => row.role), ['assistant', 'user', 'assistant']); assert.equal(edited.messages[0].id, greeting.messageId); assert.equal(edited.messages[1].content, '我改一下第一句');
  assert.deepEqual(roles(f.answers().at(-1)), ['system', 'assistant', 'user'], 'editing the first message keeps the greeting in context');
});

test('a greeting nobody answers is never saved, and a greeting only opens its own empty conversation', async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID(), c = randomUUID();
  const { greeting } = await f.greet(a);
  // 带着别的对话的问候发消息：不写进去。
  const other = await f.say(b, '你好', 2, { greeting: { id: greeting.id } });
  assert.equal(other.view.messages.some(row => row.greeting), false); assert.deepEqual(roles(f.answers().at(-1)), ['system', 'user']);
  // 不认识的标识照常聊天，格式不对的标识直接拒绝。
  await f.say(c, '你好', 2, { greeting: { id: 'g_' + randomUUID() } });
  for (const bad of [{ id: 'nope' }, 'g_x', { id: 42 }, null]) assert.equal((await f.post('/api/runs', { sessionId: randomUUID(), requestId: randomUUID(), message: '你好', greeting: bad })).status, 400, JSON.stringify(bad));
  // a 没有回复：历史里只有 b 和 c。
  assert.deepEqual((await f.get('/api/sessions')).body.sessions.map(item => item.id).sort(), [b, c].sort());
  assert.equal((await f.get('/api/sessions/' + a)).status, 404);
  // 对话已经开始后，问候不再插进去，也不再要。
  await f.say(a, '先说一句', 2);
  const late = await f.say(a, '再说一句', 4, { greeting: { id: greeting.id } });
  assert.equal(late.view.messages.some(row => row.greeting), false);
  assert.deepEqual(await f.greet(a), { greeting: null, reason: 'started' });
});

test('the same empty conversation keeps its one greeting, and the service greets at most once every three hours', async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID();
  const first = (await f.greet(a)).greeting;
  assert.deepEqual((await f.greet(a)).greeting, first, 'asking again for the same conversation gives the same greeting');
  assert.deepEqual(await f.greet(b), { greeting: null, reason: 'recent' });
  assert.equal(f.mock.greetingRequests.length, 1, 'only one request was sent');
  assert.equal(GREETING_LIMITS.intervalMs, 3 * 60 * 60 * 1000);
  f.app.application.lastGreetingAt = Date.now() - GREETING_LIMITS.intervalMs - 1;
  const second = (await f.greet(b)).greeting;
  assert.notEqual(second.id, first.id); assert.equal(f.mock.greetingRequests.length, 2);
  assert.match(f.mock.greetingRequests[1].system, /最近几次打招呼说过：“你来啦，今天也辛苦了。”。这次换个不一样的说法。/, 'the next greeting is asked to be different');
  // 同时来的两个请求只生成一次。
  f.app.application.lastGreetingAt = 0; f.mock.greeting.delayMs = 300;
  const [x, y] = await Promise.all([f.greet(randomUUID()), f.greet(randomUUID())]);
  assert.equal([x, y].filter(item => item.greeting).length, 1); assert.equal([x, y].find(item => !item.greeting).reason, 'busy');
  assert.equal(f.mock.greetingRequests.length, 3);
});

test('GREETING=off and a missing API key stop the greeting before any request; the switch is a setting', async t => {
  const f = await fixture(t, 'GREETING=off\n');
  assert.equal((await f.get('/api/connection')).body.greeting, false); assert.equal((await f.get('/api/settings')).body.settings.GREETING, 'off');
  assert.deepEqual(await f.greet(randomUUID()), { greeting: null, reason: 'off' }); assert.equal(f.mock.greetingRequests.length, 0);
  const saved = await f.post('/api/settings', { changes: { GREETING: 'on' } });
  assert.equal(saved.status, 200); assert.deepEqual(saved.body.saved, ['GREETING']); assert.equal(saved.body.status.greeting, true);
  assert.match(await readFile(f.configPath, 'utf8'), /^GREETING=on$/m);
  assert.equal((await f.greet(randomUUID())).greeting.text, GREETINGS.human); assert.equal(f.mock.greetingRequests.length, 1);
  assert.equal((await f.post('/api/settings', { changes: { GREETING: false } })).body.settings.GREETING, 'off', 'a boolean is accepted like MEMORY');
  f.app.application.lastGreetingAt = 0;
  assert.deepEqual(await f.greet(randomUUID()), { greeting: null, reason: 'off' });
  const refused = await f.post('/api/settings', { changes: { GREETING: 'maybe' } });
  assert.equal(refused.status, 400); assert.match(refused.body.error, /开场问候只能是 on、off 之一/);
  assert.equal(f.mock.greetingRequests.length, 1);
  // 没配置好密钥：不发请求。
  const g = await fixture(t, '', { key: '' });
  assert.deepEqual(await g.greet(randomUUID()), { greeting: null, reason: 'config' }); assert.equal(g.mock.greetingRequests.length, 0);
});

test('a failed, empty, slow or abandoned greeting leaves the chat alone', async t => {
  const f = await fixture(t), id = randomUUID();
  f.mock.greeting.mode = 'fail';
  assert.deepEqual(await f.greet(id), { greeting: null, reason: 'failed' });
  assert.equal(f.app.application.lastGreetingAt, 0, 'a failure does not count as a greeting');
  const { view } = await f.say(id, '你好', 2);
  assert.equal(view.messages[1].status, 'done'); assert.equal(view.messages.some(row => row.greeting), false);
  // 模型说了一大段、找不到句末：不要这句。
  f.mock.greeting.mode = 'ok'; f.mock.greeting.text = '啊'.repeat(150);
  assert.deepEqual(await f.greet(randomUUID()), { greeting: null, reason: 'empty' }); f.mock.greeting.text = '';
  // 模型迟迟不回：到时间就放弃，上游连接也断开。
  f.mock.greeting.mode = 'hang'; f.app.application.greetingTimeoutMs = 300;
  const started = Date.now();
  assert.deepEqual(await f.greet(randomUUID()), { greeting: null, reason: 'failed' }); assert(Date.now() - started < 5000);
  for (let n = 0; n < 80 && !f.mock.greetingRequests.at(-1).closed; n++) await delay(25);
  assert.equal(f.mock.greetingRequests.at(-1).closed, true, 'the upstream request was aborted');
  // 页面不等了（断开连接）：服务也放弃这次生成。
  f.app.application.greetingTimeoutMs = GREETING_LIMITS.timeoutMs;
  const count = f.mock.greetingRequests.length, controller = new AbortController();
  const abandoned = f.post('/api/greeting', { sessionId: randomUUID() }, { signal: controller.signal }).catch(error => error.name);
  for (let n = 0; n < 80 && f.mock.greetingRequests.length === count; n++) await delay(25);
  controller.abort(); assert.equal(await abandoned, 'AbortError');
  for (let n = 0; n < 80 && (!f.mock.greetingRequests.at(-1).closed || f.app.application.greetingTask); n++) await delay(25);
  assert.equal(f.mock.greetingRequests.at(-1).closed, true); assert.equal(f.app.application.greetingTask, null);
  // 之后照常打招呼，聊天也照常。
  f.mock.greeting.mode = 'ok';
  const next = randomUUID(), { greeting } = await f.greet(next);
  assert.equal(greeting.text, GREETINGS.human);
  assert.equal((await f.say(next, '你好呀', 3, { greeting: { id: greeting.id } })).view.messages[2].status, 'done');
});

test('the greeting prompt, its varied openings and the clean-up of what the model says', () => {
  const { systemPrompt, prompt } = greetingRequest({ persona: 'demon', context: '当前本机时间：2026年9月30日 星期三 01:40（Asia/Shanghai，UTC+08:00）。', recent: ['a', 'b', 'c', 'd'], angle: '现在是什么时候' });
  assert(systemPrompt.startsWith(GREETING_SYSTEM_PREFIX + '：'));
  assert(systemPrompt.includes(systemPromptFor('demon'))); assert(systemPrompt.includes('01:40'));
  assert.match(systemPrompt, /这次可以从“现在是什么时候”说起/); assert.match(systemPrompt, /最近几次打招呼说过：“b”、“c”、“d”。/);
  assert.equal(prompt, '（对方打开了一段新的对话。）');
  assert.doesNotMatch(greetingRequest({ persona: 'human' }).systemPrompt, /最近几次打招呼/);
  assert.equal(greetingAngle({ random: () => 0 }), '现在是什么时候（深夜、清晨、饭点、周末……）');
  assert.match(greetingAngle({ memory: true, random: () => 0.99 }), /^记忆里对方最近的一件事/);
  assert(Array.from({ length: 40 }, (_, n) => greetingAngle({ random: () => n / 40 })).every(angle => !angle.startsWith('记忆')), 'without memories the greeting never starts from them');
  assert.equal(cleanGreeting('“你来啦。”'), '你来啦。');
  assert.equal(cleanGreeting('祢豆子：你来啦！'), '你来啦！');
  assert.equal(cleanGreeting('**你来啦**，今天辛苦了。'), '你来啦，今天辛苦了。');
  assert.equal(cleanGreeting('（歪头）\n\n\n嗯嗯！'), '（歪头）\n嗯嗯！');
  const long = cleanGreeting('今天也辛苦了。'.repeat(20));
  assert(Array.from(long).length <= GREETING_LIMITS.chars && long.endsWith('。'), long);
  assert.equal(cleanGreeting('啊'.repeat(150)), '', 'no sentence end within the limit: drop it');
  assert.equal(cleanGreeting('   '), '');
  assert.equal(cleanGreeting('密钥 sk-secret-value-123', { redact: text => text.replace('sk-secret-value-123', '[已隐藏密钥]') }), '密钥 [已隐藏密钥]');
});

test('a stray run of another script at the end of a greeting is dropped', () => {
  assert.equal(cleanGreeting('晚上好呀！（轻轻探出脑袋）雨后回家还好吗？- ಕಾಯ'), '晚上好呀！（轻轻探出脑袋）雨后回家还好吗？');
  assert.equal(cleanGreeting('晚上好呀，今天过得还好吗？（轻轻歪头）'), '晚上好呀，今天过得还好吗？（轻轻歪头）', 'brackets and Chinese stay');
  assert.equal(cleanGreeting('嗯嗯！今天也一起加油 ✿'), '嗯嗯！今天也一起加油 ✿', 'symbols stay');
});
