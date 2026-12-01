import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { RECENT_SUMMARY } from './recent-mock.mjs';
import { RECENT_SYSTEM_PREFIX } from '../recent.mjs';
import { RECENT_ANGLE } from '../greeting.mjs';

// 她记得最近两天（recent.mjs 接到 application.mjs）：有昨天、前天的日记就进系统提示和开场问候；没有日记时用上一段对话的摘要（请模型写一次，按对话缓存）；
// 和“待跟进”同一件事不提两遍；RECENT_DAYS=off 时没有；摘要写不成时问候照常。全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function fixture(t, { extra = '', at = '2026-10-14T20:30:00', diary = null } = {}) {
  const directory = await mkdtemp(path.join(root, 'recent-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>recent test</title>');
  if (diary) await writeFile(path.join(store, 'diary.json'), JSON.stringify({ version: 1, entries: diary.map(entry => ({ persona: 'human', createdAt: 1, ...entry })), deleted: [], clearedBefore: '' }));
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\n${extra}`);
  const f = { directory, store, mock, configPath, clock: new Date(at).getTime() };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => f.clock });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(started.status, 202, JSON.stringify(started.body)); return f.settle(id, count); };
  f.chatSystem = () => String(mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.greetingSystem = () => String(mock.greetingRequests.at(-1).payload.input[0].content);
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}
// 应用库里消息的时间是真实时钟：“上一段对话”要按真实时间算，所以这几处把服务的时钟拨到真实的明天，期望的日期也按真实日期算。
const pad = value => String(value).padStart(2, '0');
const realDay = () => { const date = new Date(); return { day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`, text: `${date.getMonth() + 1}月${date.getDate()}日 ${['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][date.getDay()]}` }; };
const tomorrow = () => { const date = new Date(); date.setDate(date.getDate() + 1); date.setHours(19, 0, 0, 0); return date.getTime(); };
const DIARY = [{ date: '2026-10-13', text: '小葵下班淋了雨，换好衣服煮了泡面。' }, { date: '2026-10-12', text: '一起修好了一个报错。' }, { date: '2026-10-10', text: '更早的一天。' }];

test('yesterday\'s and the day before\'s diary go into the chat prompt and the opening greeting, older ones do not', async t => {
  const f = await fixture(t, { diary: DIARY }), id = randomUUID();
  const greeting = await f.post('/api/greeting', { sessionId: id });
  assert.equal(greeting.status, 200); assert(greeting.body.greeting, JSON.stringify(greeting.body));
  assert.match(f.greetingSystem(), /最近两天（你们之间发生过的事，可以在合适的时候自然地提起一句[^\n]*不要每次都说[^\n]*）：\n- 昨天（10月13日 星期二）的日记：小葵下班淋了雨，换好衣服煮了泡面。\n- 前天（10月12日 星期一）的日记：一起修好了一个报错。/);
  assert.doesNotMatch(f.greetingSystem(), /更早的一天/);
  await f.say(id, '早上好', 2);
  assert.match(f.chatSystem(), /最近两天（[^\n]*）：\n- 昨天（10月13日 星期二）的日记：小葵下班淋了雨/);
  assert.equal(f.mock.recentRequests.length, 0, 'with a diary no summary is asked for');
});

test('without a diary the last conversation is summed up once, cached per conversation, and used by the greeting and the chat', async t => {
  const f = await fixture(t, { at: new Date().toISOString() }), first = randomUUID(), day = realDay();
  f.clock = Date.now(); await f.say(first, '今天下班路上淋了雨', 2);
  f.clock = tomorrow();
  const second = randomUUID(), greeting = await f.post('/api/greeting', { sessionId: second });
  assert(greeting.body.greeting, JSON.stringify(greeting.body));
  assert.equal(f.mock.recentRequests.length, 1, 'the greeting waits for one summary');
  const asked = f.mock.recentRequests[0].payload;
  assert(String(asked.input[0].content).startsWith(RECENT_SYSTEM_PREFIX)); assert.doesNotMatch(JSON.stringify(asked.input), /灶门|月下小屋/, 'the summary request is neutral');
  assert.match(JSON.stringify(asked.input), /今天下班路上淋了雨/); assert.equal(asked.reasoning, undefined);
  assert(f.greetingSystem().includes(`- 昨天（${day.text}）聊过的一段：${RECENT_SUMMARY}`), f.greetingSystem());
  const cached = JSON.parse(await readFile(path.join(f.store, 'recent.json'), 'utf8')).summaries[first];
  assert.equal(cached.text, RECENT_SUMMARY); assert.equal(cached.date, day.day);
  await f.say(second, '回来啦', 2);
  assert(f.chatSystem().includes(RECENT_SUMMARY), 'the chat of the new conversation has it too');
  assert.equal(f.mock.recentRequests.length, 1, 'cached: not asked again');
  // The first conversation goes on (its last conversation is now the second one, summed up in the background); back in the second one,
  // the first one's summary is out of date and is written again in the background, up to its new last message.
  const goneOn = await f.say(first, '又淋雨了', 4), lastId = goneOn.messages.at(-1).id;
  await f.say(second, '在吗', 4);
  const summaryOf = async id => JSON.parse(await readFile(path.join(f.store, 'recent.json'), 'utf8')).summaries[id];
  for (let n = 0; n < 200 && (await summaryOf(first))?.upTo !== lastId; n++) await delay(25);
  assert.equal((await summaryOf(first)).upTo, lastId, 'the out-of-date summary is written again');
  assert(await summaryOf(second), 'the second conversation was summed up too');
  assert.equal(f.mock.recentRequests.length, 3);
});

test('the same thing as the follow-up is not brought up twice; RECENT_DAYS=off leaves the section out; a failed summary leaves the greeting as it was', async t => {
  const f = await fixture(t, { diary: [{ date: '2026-10-13', text: '小葵说明天有面试，有点紧张。' }, { date: '2026-10-12', text: '一起修好了一个报错。' }] }), id = randomUUID();
  await f.app.application.memory.apply([{ op: 'add', category: 'event', content: '10月14日（星期三）有面试', when: '2026-10-14', followUpOn: '2026-10-14' }]);
  await f.say(id, '晚上好', 2);
  assert.match(f.chatSystem(), /待跟进：10月14日（星期三）有面试/);
  assert.match(f.chatSystem(), /- 前天（10月12日 星期一）的日记：一起修好了一个报错。/); assert.doesNotMatch(f.chatSystem(), /的日记：[^\n]*面试/, 'the interview is only in 待跟进');
  const off = await fixture(t, { diary: DIARY, extra: 'RECENT_DAYS=off\n' }), other = randomUUID();
  assert.equal((await off.get('/api/settings')).body.settings.RECENT_DAYS, 'off'); assert.equal((await off.get('/api/connection')).body.recentDays, false);
  await off.post('/api/greeting', { sessionId: other }); await off.say(other, '晚上好', 2);
  assert.doesNotMatch(off.greetingSystem(), /最近两天/); assert.doesNotMatch(off.chatSystem(), /最近两天/);
  const saved = await off.post('/api/settings', { changes: { RECENT_DAYS: true } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.settings.RECENT_DAYS, 'on'); assert.match(await readFile(off.configPath, 'utf8'), /^RECENT_DAYS=on$/m);
  await off.say(other, '再说一句', 4); assert.match(off.chatSystem(), /最近两天/);
  const failing = await fixture(t, { at: new Date().toISOString() }), first = randomUUID();
  await failing.say(first, '今天好累', 2); failing.clock = tomorrow(); failing.mock.recent.mode = 'fail';
  const greeting = await failing.post('/api/greeting', { sessionId: randomUUID() });
  assert(greeting.body.greeting, 'the greeting comes without it'); assert.doesNotMatch(failing.greetingSystem(), /最近两天/);
});

test('the first greeting of the day mostly starts from the last two days (one coin a day); the later ones only now and then', async t => {
  const f = await fixture(t, { diary: DIARY }), service = f.app.application, asked = () => JSON.stringify(f.mock.greetingRequests.at(-1).payload.input), random = Math.random;
  t.after(() => { Math.random = random; });
  // greetingAngle 用 Math.random 挑别的方向：这里固定成第一个（“现在是什么时候”），免得碰巧挑中“最近两天”。
  Math.random = () => 0; service.greetingIntervalMs = 0;
  service.random = () => 0.9;
  assert((await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting);
  assert(!asked().includes(RECENT_ANGLE), 'the coin said no today');
  service.random = () => 0;
  assert((await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting);
  assert(!asked().includes(RECENT_ANGLE), 'today was decided already');
  f.clock += 86400000;
  assert((await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting);
  assert(asked().includes(`这次可以从“${RECENT_ANGLE}”说起`), 'the next day the coin says yes');
});
