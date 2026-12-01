import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { WEEK_TEXT } from './week-mock.mjs';
import { weekFacts, weekWorthAsking, weekRequest, cleanWeek, weekLine, weekGreetingRule, declinesWeek, mentionsWeek, createWeekStore, weekOffer, WEEK_LIMITS, WEEK_SYSTEM_PREFIX, WEEK_DECLINED_LINE } from '../week.mjs';
import { readConfig } from '../config.mjs';
import { settingsView, validateChanges } from '../settings.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';

// 她会察觉你最近的状态（week.mjs 接到 application.mjs 和 server.mjs）：最近 7 天的事实怎么算（深夜按本机时间、至少两天才算规律）、请模型整理的
// 提示词和对输出的整理、data/week.json、一天最多提一次、认真提问时不提、对方说“没有啦”以后不再追问、开关、升级前的备份。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });

const at = (date, time) => new Date(`${date}T${time}:00`).getTime();
const now = new Date('2026-10-15T20:00:00');

test('late nights count by the local clock: a message after midnight belongs to the night before; one night is not a pattern', () => {
  const chatTimes = [at('2026-10-08', '21:00'), at('2026-10-09', '01:20'), at('2026-10-10', '23:10'), at('2026-10-11', '00:45'), at('2026-10-12', '22:00'), at('2026-10-13', '02:05'), at('2026-10-14', '20:00'), at('2026-10-15', '01:30'), at('2026-10-07', '23:00')];
  const facts = weekFacts({ now, chatTimes });
  assert.deepEqual(facts.days, ['2026-10-08', '2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12', '2026-10-13', '2026-10-14']);
  assert.deepEqual(facts.lateNights.map(item => [item.night, item.clock]), [['2026-10-08', '01:20'], ['2026-10-10', '00:45'], ['2026-10-12', '02:05'], ['2026-10-14', '01:30']], 'the night of the 14th ends at 05:00 on the 15th');
  assert.match(facts.patterns[0], /^最近 7 天里有 4 个晚上聊到了凌晨（10月8日（周四）夜里 01:20、10月10日（周六）夜里 00:45/);
  assert.equal(facts.chatDays.length, 7, '10-07 is outside, the 15th is today');
  const once = weekFacts({ now, chatTimes: [at('2026-10-09', '01:20'), at('2026-10-10', '21:00'), at('2026-10-11', '21:00')] });
  assert.equal(once.patterns.length, 0); assert(once.lines.includes('只有 1 个晚上聊到了凌晨，不算规律。'));
});

test('good nights, focus, diary and recent events of the week; the request has no persona and asks for patterns only', () => {
  const facts = weekFacts({ now, chatTimes: [at('2026-10-12', '21:00'), at('2026-10-13', '21:00')],
    nights: [{ at: at('2026-10-13', '00:30') }, { at: at('2026-10-14', '01:10') }, { at: at('2026-10-14', '23:00') }],
    focus: [{ startedAt: at('2026-10-12', '20:00'), focusedSeconds: 1500 }, { startedAt: at('2026-10-13', '20:00'), focusedSeconds: 1500 }, { startedAt: at('2026-10-13', '21:00'), focusedSeconds: 3000 }],
    diary: [{ date: '2026-10-14', text: '你说工作好累，加了一晚上的班。' }, { date: '2026-10-01', text: '太早了' }],
    memories: [{ category: 'event', content: '这周在赶项目上线', updatedAt: at('2026-10-12', '20:00') }, { category: 'preference', content: '喜欢樱花', updatedAt: at('2026-10-12', '20:00') }] });
  assert.match(facts.patterns.join(''), /有 2 个晚上过了午夜才跟她道晚安/); assert.match(facts.patterns.join(''), /有 2 天开了专注计时，一共 3 次、100 分钟/);
  assert.deepEqual(facts.diary.map(entry => entry.date), ['2026-10-14']); assert.deepEqual(facts.recent, ['这周在赶项目上线']);
  assert.equal(weekWorthAsking(facts), true);
  assert.equal(weekWorthAsking(weekFacts({ now, chatTimes: [at('2026-10-12', '21:00')], diary: [{ date: '2026-10-14', text: 'x' }] })), false, 'one day of chat is not enough');
  assert.equal(weekWorthAsking(weekFacts({ now, chatTimes: [at('2026-10-12', '21:00'), at('2026-10-13', '21:00')] })), false, 'nothing to look at');
  const { systemPrompt, prompt } = weekRequest(facts);
  assert(systemPrompt.startsWith(WEEK_SYSTEM_PREFIX)); assert.doesNotMatch(systemPrompt, /灶门|月下小屋|小纸条/, 'no persona');
  assert.match(systemPrompt, /只写有至少两三天的记录都支持的规律/); assert.match(systemPrompt, /不做任何医学或心理上的判断/); assert.match(systemPrompt, /只输出“（没有）”/);
  assert.match(prompt, /<记录>\n- 最近 7 天（10月8日（周四）到10月14日（周三））里，有 2 天来聊过天。\n/); assert.match(prompt, /<这几天祢豆子写的日记>\n- 10月14日（周三）：你说工作好累/); assert.match(prompt, /<记忆里对方最近的事>\n- 这周在赶项目上线/);
});

test('her summary is cleaned: nothing to tell, judgements, sensitive things and stray letters go; long ones are cut at a sentence end', () => {
  assert.equal(cleanWeek('最近一周的对方：这几天有 4 个晚上聊到凌晨一点以后，周三说工作很累，专注了 4 次。'), '这几天有 4 个晚上聊到凌晨一点以后，周三说工作很累，专注了 4 次。');
  assert.equal(cleanWeek('（没有）'), ''); assert.equal(cleanWeek('没有。'), '');
  assert.equal(cleanWeek('对方可能有点失眠，压力大。'), ''); assert.equal(cleanWeek('对方的手机号是13812345678。'), '');
  assert.equal(cleanWeek('这几天都聊到很晚ાલ'), '这几天都聊到很晚');
  const long = cleanWeek('这几天都聊到很晚。'.repeat(20)); assert(Array.from(long).length <= WEEK_LIMITS.chars && long.endsWith('。'));
});

test('the line, the greeting rule, a no, and whether she brought it up', () => {
  const day = { date: '2026-10-15', text: '这几天有 4 个晚上聊到凌晨一点以后，周三说工作很累。' };
  assert.equal(weekLine(day), '最近一周的你：这几天有 4 个晚上聊到凌晨一点以后，周三说工作很累。（这是从最近几天的记录里看出来的。合适的时候温柔地提一句，像家人随口关心，不说教、不追问，不要每次都提；对方在认真问问题、请你帮忙时不提。）');
  assert.equal(weekLine(day, { told: true }), '最近一周的你：这几天有 4 个晚上聊到凌晨一点以后，周三说工作很累。（这是从最近几天的记录里看出来的。今天已经关心过一次了：不要再主动提；对方自己说起时，顺着对方聊就好。）');
  assert.equal(weekLine({ text: '' }), ''); assert.match(weekGreetingRule(day), /最近是不是睡得有点晚呀/);
  assert.match(weekLine({ text: '对方这几天都聊到很晚。' }), /^最近一周的你：用户这几天都聊到很晚。/);
  for (const text of ['没有啦', '没有', '还好啦，不累', '哪有', '没事没事', '不用担心我']) assert.equal(declinesWeek(text), true, text);
  for (const text of ['是啊最近好累', '嗯，有点', '今天吃了火锅']) assert.equal(declinesWeek(text), false, text);
  assert.equal(mentionsWeek('最近是不是睡得有点晚呀？', day), true); assert.equal(mentionsWeek('工作还是很累吗？', day), true);
  assert.equal(mentionsWeek('今天吃了什么呀', day), false); assert.equal(mentionsWeek('今天就聊到这里吧', day), false, 'too common a word'); assert.equal(mentionsWeek('随便', { text: '' }), false);
  assert(WEEK_DECLINED_LINE.includes('不要再追问'));
});

test('data/week.json keeps one a day with its marks; she offers it a few times a day at most, not after a no', async t => {
  const directory = await mkdtemp(path.join(root, 'week-store-')), file = path.join(directory, 'data', 'week.json');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const store = createWeekStore(file);
  assert.equal(await store.get('2026-10-15'), null);
  const day = await store.put({ date: '2026-10-15', text: '这几天都聊到很晚。', facts: ['a'], createdAt: 5 });
  assert.deepEqual(day, { date: '2026-10-15', text: '这几天都聊到很晚。', facts: ['a'], createdAt: 5, offers: 0, mentionedAt: null, declinedAt: null });
  assert.equal(weekOffer(day, { now }), true);
  for (let n = 0; n < WEEK_LIMITS.offers; n++) await store.offered('2026-10-15');
  assert.equal(weekOffer(await store.get('2026-10-15'), { now }), false, 'offered enough today');
  await store.put({ date: '2026-10-16', text: '这几天都聊到很晚。', createdAt: 6 });
  await store.mentioned('2026-10-16', 100); assert.equal((await store.mentioned('2026-10-16', 200)).mentionedAt, 100);
  assert.equal(weekOffer(await store.get('2026-10-16'), { now: new Date('2026-10-16T20:00:00') }), false, 'told today');
  await store.put({ date: '2026-10-17', text: '这几天都聊到很晚。', createdAt: 7 });
  await store.declined('2026-10-16', new Date('2026-10-16T21:00:00').getTime());
  const last = await store.lastDeclined();
  assert.equal(weekOffer(await store.get('2026-10-17'), { now: new Date('2026-10-17T20:00:00'), lastDeclined: last }), false, 'not the next days after a no');
  assert.equal(weekOffer(await store.get('2026-10-17'), { now: new Date('2026-10-19T20:00:00'), lastDeclined: last }), true, 'three days later again');
  assert.equal(weekOffer({ text: '' }, { now }), false);
  const raw = JSON.parse(await readFile(file, 'utf8')); assert.equal(raw.version, 1); assert.deepEqual(raw.days.map(item => item.date), ['2026-10-15', '2026-10-16', '2026-10-17']);
  await writeFile(file, '{broken'); assert.equal(await store.get('2026-10-15'), null);
});

test('YOUR_WEEK: on by default, off only when written off, and switchable in Settings', async t => {
  const directory = await mkdtemp(path.join(root, 'week-config-')), file = path.join(directory, 'config.env');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await writeFile(file, 'API_KEY=mock-local-key\n'); assert.equal((await readConfig(file)).yourWeek, true);
  await writeFile(file, 'API_KEY=mock-local-key\nYOUR_WEEK=off\n'); const off = await readConfig(file); assert.equal(off.yourWeek, false);
  assert.equal(settingsView(off).settings.YOUR_WEEK, 'off');
  assert.deepEqual(validateChanges({ YOUR_WEEK: true }, settingsView(off).settings), { YOUR_WEEK: 'on' });
  assert.throws(() => validateChanges({ YOUR_WEEK: 'maybe' }, settingsView(off).settings), /只能是 on、off 之一/);
});

// ---- 接到服务里 ----
async function fixture(t, { extra = '', at: start = '2025-10-16T20:30:00' } = {}) {
  const directory = await mkdtemp(path.join(root, 'week-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>week test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\nRECENT_DAYS=off\n${extra}`);
  const f = { directory, store, mock, configPath, clock: new Date(start).getTime(), file: path.join(store, 'week.json') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => f.clock });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.service = f.app.application; f.service.greetingIntervalMs = 0; f.service.random = () => 0.99;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body)); return f.settle(id, count); };
  f.greet = async () => { const id = randomUUID(), response = await f.post('/api/greeting', { sessionId: id }); return { id, ...response.body }; };
  f.chatSystem = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.greetingSystem = () => String(f.mock.greetingRequests.at(-1).payload.input[0].content);
  f.saved = async () => { try { return JSON.parse(await readFile(f.file, 'utf8')).days; } catch { return []; } };
  f.waitWeek = async (date, test = day => Boolean(day)) => { for (let n = 0; n < 400; n++) { const day = (await f.saved()).find(item => item.date === date); if (test(day)) return day; await delay(25); } throw new Error('week.json did not change'); };
  // 应用库里的消息时间是真实时钟，这里直接写进几条以前的用户消息（只有测试这样做），算最近 7 天时就有这些晚上。
  f.seed = times => { const store = f.service.store, { conversation } = store.createConversation({ title: '以前的聊天', createdAt: times[0], updatedAt: times.at(-1) }); times.forEach((value, index) => store.sql("INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,backend_id,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`m_seed_${index}_${randomUUID().slice(0, 8)}`, conversation.id, index + 1, 'user', JSON.stringify([{ type: 'text', text: '嗯' }]), '嗯', 'done', 'pi', '', value)); };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return f;
}
// 三个晚上聊到凌晨（10月11日、13日、14日夜里），10月12日晚上九点聊完。
const LATE = [at('2025-10-11', '22:00'), at('2025-10-12', '01:20'), at('2025-10-12', '21:00'), at('2025-10-13', '22:30'), at('2025-10-14', '00:40'), at('2025-10-14', '23:00'), at('2025-10-15', '01:50')];

test('the first chat of a day asks once with the week\'s facts; later turns carry the line a few times at most; switched off, nothing is asked', async t => {
  const f = await fixture(t), id = randomUUID(); f.seed(LATE);
  await f.say(id, '晚上好', 2);
  assert.doesNotMatch(f.chatSystem(), /最近一周的你/, 'not written yet: this turn does not wait');
  const day = await f.waitWeek('2025-10-16', item => item?.text);
  assert.equal(f.mock.weekRequests.length, 1);
  const asked = f.mock.weekRequests[0];
  assert.match(asked.facts.join('\n'), /^最近 7 天（10月9日（周四）到10月15日（周三））里，有 5 天来聊过天。\n最近 7 天里有 3 个晚上聊到了凌晨（10月11日（周六）夜里 01:20、10月13日（周一）夜里 00:40、10月14日（周二）夜里 01:50）。/);
  assert.equal(asked.model, 'gpt-6-astra'); assert.equal(day.text, WEEK_TEXT); assert.match(day.facts[1], /3 个晚上聊到了凌晨/);
  for (let turn = 1; turn <= WEEK_LIMITS.offers; turn++) {
    await f.say(id, `第 ${turn} 句`, 2 + turn * 2);
    assert.match(f.chatSystem(), new RegExp(`\\n最近一周的你：${WEEK_TEXT}（这是从最近几天的记录里看出来的。合适的时候温柔地提一句`), `offered on turn ${turn}`);
  }
  await f.say(id, '再说一句', 4 + WEEK_LIMITS.offers * 2);
  assert.doesNotMatch(f.chatSystem(), /最近一周的你/, 'she did not bring it up after a few turns: not today any more');
  assert.equal((await f.saved()).find(item => item.date === '2025-10-16').offers, WEEK_LIMITS.offers);
  assert.equal(f.mock.weekRequests.length, 1, 'once a day');
  // 关掉：第二天不整理、不发请求，也没有这一行。
  assert.equal((await f.post('/api/settings', { changes: { YOUR_WEEK: 'off' } })).status, 200);
  f.clock = new Date('2025-10-17T20:30:00').getTime();
  await f.say(id, '新的一天', 6 + WEEK_LIMITS.offers * 2); await delay(200);
  assert.equal(f.mock.weekRequests.length, 1); assert.doesNotMatch(f.chatSystem(), /最近一周的你/);
  assert.equal((await f.saved()).some(item => item.date === '2025-10-17'), false);
});

test('not on serious turns; a reply that brings it up marks it told; a 没有啦 right after means no more for the next two days', async t => {
  const f = await fixture(t), id = randomUUID(); f.seed(LATE);
  // 模拟模型的聊天回复固定是“你好，这是本地协议测试回复。流式输出正常。”：这一小段里有“本地”，算她说到了。
  f.mock.week.text = '这几天有 3 个晚上聊到凌晨，常说本地的事。';
  await f.say(id, '帮我写一个 Python 函数，判断回文', 2);
  await f.waitWeek('2025-10-16', item => item?.text);
  await f.say(id, '再帮我写一个排序函数', 4);
  assert.doesNotMatch(f.chatSystem(), /最近一周的你/, 'not while she is asked for serious help');
  await f.say(id, '好啦，谢谢你', 6);
  assert.match(f.chatSystem(), /\n最近一周的你：这几天有 3 个晚上聊到凌晨，常说本地的事。（这是从最近几天的记录里看出来的。合适的时候/);
  const told = await f.waitWeek('2025-10-16', item => item?.mentionedAt);
  assert.equal(told.mentionedAt, f.clock);
  await f.say(id, '没有啦，最近就是有点忙', 8);
  assert.match(f.chatSystem(), new RegExp(`\\n${WEEK_DECLINED_LINE}\\n`), 'this turn: do not follow up');
  assert.doesNotMatch(f.chatSystem(), /最近一周的你/);
  assert.equal((await f.waitWeek('2025-10-16', item => item?.declinedAt)).declinedAt, f.clock);
  await f.say(id, '晚饭吃了面', 10);
  assert.match(f.chatSystem(), /\n最近一周的你：[^\n]*今天已经关心过一次了：不要再主动提；对方自己说起时，顺着对方聊就好。）\n/, 'told today: the line stays, only not to bring it up');
  // 接下来两天不提；第三天又可以。
  for (const [date, offered] of [['2025-10-17', false], ['2025-10-18', false], ['2025-10-19', true]]) {
    f.clock = new Date(`${date}T20:30:00`).getTime(); const other = randomUUID();
    await f.say(other, '晚上好', 2); await f.waitWeek(date, item => item?.text);
    await f.say(other, '今天过得还行', 4);
    if (offered) assert.match(f.chatSystem(), /\n最近一周的你：[^\n]*合适的时候温柔地提一句/, date); else assert.doesNotMatch(f.chatSystem(), /最近一周的你/, date);
  }
  // 第三天的回复又说到了：等它记下来再结束（不然清理目录时后台还在写 week.json）。
  assert(Number.isSafeInteger((await f.waitWeek('2025-10-19', item => item?.mentionedAt)).mentionedAt));
});

test('the greeting may bring it up once a day, and a 没有啦 to it is not followed up', async t => {
  const f = await fixture(t, { extra: 'GREETING=on' }); f.seed(LATE);
  f.service.random = () => 0;
  const greeted = await f.greet();
  assert(greeted.greeting, JSON.stringify(greeted));
  assert.equal(f.mock.weekRequests.length, 1, 'the greeting waits for it a little');
  assert.match(f.greetingSystem(), new RegExp(`这次打招呼可以温柔地带一句你察觉到的：${WEEK_TEXT.replace(/。$/, '')}。?。像家人随口关心一句`));
  assert.match(f.greetingSystem(), new RegExp(`最近一周的你：${WEEK_TEXT}`));
  assert(Number.isSafeInteger((await f.saved())[0].mentionedAt), 'the greeting counts as bringing it up');
  await f.say(greeted.id, '没有啦', 3, { greeting: { id: greeted.greeting.id } });
  assert.match(f.chatSystem(), new RegExp(`\\n${WEEK_DECLINED_LINE}\\n`));
  assert(Number.isSafeInteger((await f.waitWeek('2025-10-16', item => item?.declinedAt)).declinedAt));
  // 同一天的下一次问候不再从它说起。
  const again = await f.greet();
  assert(again.greeting); assert.doesNotMatch(f.greetingSystem(), /察觉到的|最近一周的你/);
});

test('too little to go on: no request, and that day is “nothing”', async t => {
  const f = await fixture(t), id = randomUUID(); f.seed([at('2025-10-15', '21:00')]);
  await f.say(id, '晚上好', 2);
  const day = await f.waitWeek('2025-10-16');
  assert.equal(day.text, ''); assert.equal(f.mock.weekRequests.length, 0);
  await f.say(id, '还在吗', 4);
  assert.doesNotMatch(f.chatSystem(), /最近一周的你/); assert.equal(f.mock.weekRequests.length, 0, 'not asked again the same day');
});

test('before an upgrade data/week.json is copied as it is, and the manifest names it without its content', async t => {
  const directory = await mkdtemp(path.join(root, 'week-backup-'));
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  const body = '{"version":1,"days":[{"date":"2025-10-16","text":"synthetic-week-text","facts":[],"createdAt":1,"offers":0,"mentionedAt":null,"declinedAt":null}]}\n';
  await writeFile(path.join(target, 'data', 'week.json'), body);
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['week.json']);
  assert.equal(await readFile(path.join(backupDir, 'week.json'), 'utf8'), body);
  assert.equal(JSON.stringify(manifest).includes('synthetic-week-text'), false);
});
