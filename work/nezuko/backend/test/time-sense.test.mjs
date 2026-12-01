import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { daysBetween, periodOf, spanText, whenText, absenceLine, absenceGreetingRule, absenceChatNote, gapLine, TIME_LIMITS } from '../recent.mjs';

// 时间感（recent.mjs 的纯函数，接到 application.mjs）：对方好几天没来时开场问候说好久不见（问候关着或这次没打招呼时，那天第一轮聊天带上同一行），
// 一段对话隔了 3 小时以上再接着聊时，这一轮的系统提示里写着上一条消息是什么时候。按本地日期算，跨午夜要对；不多发任何请求。
const at = (month, day, hour = 0, minute = 0, year = 2026) => new Date(year, month - 1, day, hour, minute).getTime();
const HOUR = 3600000, DAY = 86400000;

test('days are counted on the local calendar: past midnight is the next day however few hours went by', () => {
  assert.equal(daysBetween(at(10, 9, 23, 50), at(10, 10, 0, 10)), 1);
  assert.equal(daysBetween(at(10, 10, 0, 10), at(10, 10, 23, 50)), 0);
  assert.equal(daysBetween(at(10, 7, 23, 59), at(10, 10, 0, 1)), 3);
  assert.equal(daysBetween(at(12, 31, 22, 0, 2025), at(1, 2, 8, 0, 2026)), 2, 'across the new year');
  assert.equal(daysBetween(at(10, 10, 9), new Date(at(10, 9, 9))), -1, 'a Date works too, and the clock turned back is negative');
  assert.deepEqual([4, 5, 8, 9, 11, 12, 13, 17, 18, 22, 23].map(hour => periodOf(at(10, 10, hour))), ['凌晨', '早上', '早上', '上午', '上午', '中午', '中午', '下午', '晚上', '晚上', '深夜']);
  assert.deepEqual([3, 13, 14, 29, 30, 70, 364, 365, 800].map(spanText), ['3 天', '13 天', '两个多星期', '四个多星期', '一个多月', '两个多月', '十一个多月', '一年多', '两年多']);
});

test('how long ago, in words: hours today, yesterday and the day before with the clock, then days, weeks and other years', () => {
  const morning = new Date(at(10, 10, 8, 0));
  assert.equal(whenText(at(10, 10, 3, 40), morning), '4 个多小时前（今天 03:40）');
  assert.equal(whenText(at(10, 10, 5, 0), new Date(at(10, 10, 8, 5))), '3 个小时前（今天 05:00）', 'under ten minutes over is not “多”');
  assert.equal(whenText(at(10, 9, 23, 10), morning), '昨天 23:10（10 月 9 日 星期五）', 'nine hours ago, but yesterday');
  assert.equal(whenText(at(10, 8, 23, 10), morning), '前天 23:10（10 月 8 日 星期四）');
  assert.equal(whenText(at(10, 7, 23, 10), morning), '3 天前（10 月 7 日 星期三 23:10）');
  assert.equal(whenText(at(9, 20, 21, 5), morning), '两个多星期前（9 月 20 日 星期日 21:05）');
  assert.equal(whenText(at(12, 31, 22, 0, 2025), new Date(at(1, 2, 8, 0, 2026))), '前天 22:00（2025 年 12 月 31 日 星期三）');
});

test('long time no see starts from the day before the day before yesterday, by the date, not by 72 hours', () => {
  const now = new Date(at(10, 10, 9, 0));
  assert.equal(TIME_LIMITS.absentDays, 3);
  assert.equal(absenceLine({ lastAt: at(10, 8, 23, 50), now }), '', 'the day before yesterday is still recent');
  assert.equal(absenceLine({ lastAt: at(10, 7, 23, 50), now }), '你们上次聊天是 10 月 7 日（星期三）深夜，已经 3 天没聊了。', 'only 57 hours, but three days by the date');
  assert.equal(absenceLine({ lastAt: at(10, 5, 21, 30), now }), '你们上次聊天是 10 月 5 日（星期一）晚上，已经 5 天没聊了。');
  assert.equal(absenceLine({ lastAt: at(10, 7, 0, 10), now: new Date(at(10, 9, 23, 50)) }), '', 'almost three days, but the day before yesterday');
  assert.equal(absenceLine({ lastAt: at(10, 6, 23, 50), now: new Date(at(10, 9, 0, 10)) }), '你们上次聊天是 10 月 6 日（星期二）深夜，已经 3 天没聊了。', 'just over two days, past three midnights');
  assert.equal(absenceLine({ lastAt: at(10, 5, 21, 30), now, summary: '对方说期中考试快到了，有点紧张。' }), '你们上次聊天是 10 月 5 日（星期一）晚上，已经 5 天没聊了。上次聊到的是：对方说期中考试快到了，有点紧张。');
  assert.equal(absenceLine({ lastAt: at(8, 1, 20, 0), now }), '你们上次聊天是 8 月 1 日（星期六）晚上，已经两个多月没聊了。');
  assert.equal(absenceLine({ lastAt: at(12, 30, 12, 0, 2025), now: new Date(at(1, 5, 9, 0, 2026)) }), '你们上次聊天是 2025 年 12 月 30 日（星期二）中午，已经 6 天没聊了。');
  for (const lastAt of [null, 0, Number.NaN, undefined]) assert.equal(absenceLine({ lastAt, now }), '');
  assert.equal(absenceLine({ lastAt: at(10, 12, 9, 0), now }), '', 'a message later than now (the clock was turned back) is not an absence');
});

test('what she is asked to do: say it once in her own way, never blame; a special day or a follow-up comes first', () => {
  const human = absenceGreetingRule({ persona: 'human' }), demon = absenceGreetingRule({ persona: 'demon' }), second = absenceGreetingRule({ persona: 'human', secondary: true });
  assert.match(human, /^上面写着你们好几天没聊了：这次打招呼自然地说一句好久不见、有点想对方，一句带过（用你人类时期的样子：温柔、口语）/);
  assert.match(human, /不追问对方这几天去哪了、在忙什么，不埋怨，不说“怎么才来”这类话，不让对方觉得愧疚/);
  assert.match(human, /上面写着上次聊到的事时，可以顺口提一句/);
  assert.match(demon, /用你鬼时期的样子：只说几个字，加上括号里的动作/);
  assert.match(second, /^上面写着你们好几天没聊了：先说上面那件事，再顺带一句好久不见/);
  const line = absenceLine({ lastAt: at(10, 5, 21, 30), now: new Date(at(10, 10, 9)) });
  assert.equal(absenceChatNote(''), '');
  assert.equal(absenceChatNote(line), line + '这是对方这几天第一次来说话：可以自然地带一句好久不见、有点想对方，一句带过，然后接着对方的话说；不追问对方去哪了，不埋怨，不让对方觉得愧疚。');
  assert.match(absenceChatNote(line, { serious: true }), /先把事情做好，好久不见最多在开头说半句。$/);
});

test('a gap of three hours or more in a conversation is written down, past midnight as yesterday', () => {
  const now = new Date(at(10, 10, 8, 0));
  assert.equal(TIME_LIMITS.gapMs, 3 * HOUR);
  assert.equal(gapLine({ previousAt: at(10, 10, 5, 1), now }), '', 'two hours and 59 minutes');
  assert.equal(gapLine({ previousAt: at(10, 10, 5, 0), now }), '这段对话的上一条消息是在 3 个小时前（今天 05:00），中间隔了一段时间：之前的话不是刚才说的，里面的“今天”“明天”“今晚”“刚才”都是按那时候说的，现在要按上面的当前时间对一下；对方没提就不用特意说隔了多久。');
  assert.match(gapLine({ previousAt: at(10, 9, 23, 10), now }), /^这段对话的上一条消息是在昨天 23:10（10 月 9 日 星期五），中间隔了一段时间/);
  assert.match(gapLine({ previousAt: at(10, 7, 23, 10), now }), /^这段对话的上一条消息是在 3 天前（10 月 7 日 星期三 23:10），/);
  assert.equal(gapLine({ previousAt: at(10, 9, 23, 0), now: new Date(at(10, 10, 1, 0)) }), '', 'two hours across midnight is not a gap');
  assert.equal(gapLine({ previousAt: at(10, 10, 9, 0), now }), '', 'the clock turned back');
  assert.equal(gapLine({ previousAt: null, now }), '', 'a new conversation');
});

// ---- 接到服务里 ----
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function fixture(t, { extra = '' } = {}) {
  const directory = await mkdtemp(path.join(root, 'time-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>time test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\nYOUR_WEEK=off\n${extra}`);
  // 应用库里消息的时间是真实时钟，服务的时钟这里也用真实时钟；“几天前的消息”是把那段对话的时间整个往前挪（age）。
  const f = { directory, store, mock, configPath };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), recentPath: path.join(store, 'recent.json') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body)); return f.settle(id, count); };
  f.chatSystem = () => String(mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.greetingSystem = () => String(mock.greetingRequests.at(-1).payload.input[0].content);
  f.greet = async id => { f.app.application.lastGreetingAt = 0; return (await f.post('/api/greeting', { sessionId: id })).body; };
  // 把一段对话（消息、对话本身和历史列表用的版本）整个往前挪 ms 毫秒，像是那时候聊的。
  f.age = (id, ms) => { const sql = text => f.app.application.store.sql(text); sql('UPDATE messages SET created_at=created_at-? WHERE conversation_id=?').run(ms, id); sql('UPDATE conversations SET created_at=created_at-?, updated_at=updated_at-? WHERE id=?').run(ms, ms, id); sql('UPDATE conversation_versions SET created_at=created_at-?, updated_at=updated_at-? WHERE conversation_id=?').run(ms, ms, id); };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}
const SUMMARY = '对方在准备期中考试，有点紧张。';

test('five days away: the greeting says so, with what they talked about last, instead of the other openings; the reply to it does not say it again', async t => {
  const f = await fixture(t), first = randomUUID();
  await f.say(first, '我在准备期中考试', 2); f.age(first, 5 * DAY);
  const last = new Date(Date.now() - 5 * DAY);
  await writeFile(path.join(f.store, 'recent.json'), JSON.stringify({ version: 1, summaries: { [first]: { upTo: 'old', date: '2026-01-01', title: '期中考试', text: SUMMARY, at: 1 } } }));
  const asked = f.mock.recentRequests.length, second = randomUUID(), greeted = await f.greet(second);
  assert(greeted.greeting, JSON.stringify(greeted));
  const system = f.greetingSystem();
  assert(system.includes(`你们上次聊天是 ${last.getMonth() + 1} 月 ${last.getDate()} 日（${['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][last.getDay()]}）${periodOf(last)}，已经 5 天没聊了。上次聊到的是：对方在准备期中考试，有点紧张。`), system);
  assert.match(system, /上面写着你们好几天没聊了：这次打招呼自然地说一句好久不见/);
  assert.doesNotMatch(system, /这次可以从“/, 'no other opening is suggested');
  assert.equal(f.mock.recentRequests.length, asked, 'nothing more is asked of the model for it');
  // 回这句问候：问候已经说过好久不见，这一轮不再带；问候是刚才的，也不算隔了一阵。
  await f.say(second, '嗯，我回来了', 3, { greeting: { id: greeted.greeting.id } });
  assert.doesNotMatch(f.chatSystem(), /没聊了|好久不见/);
  assert.doesNotMatch(f.chatSystem(), /这段对话的上一条消息/);
  // 同一天打开别的对话：已经在问候里说过了，也不带。
  await f.say(randomUUID(), '在吗', 2);
  assert.doesNotMatch(f.chatSystem(), /没聊了/);
});

test('with the greeting off, the first chat turn of the day carries the same line, and only that turn; two days away is not long', async t => {
  const f = await fixture(t, { extra: 'GREETING=off\n' }), first = randomUUID();
  await f.say(first, '明天见', 2); f.age(first, 2 * DAY);
  await f.say(randomUUID(), '早', 2);
  assert.doesNotMatch(f.chatSystem(), /没聊了/, 'the day before yesterday is not long ago');
  const g = await fixture(t, { extra: 'GREETING=off\n' }), old = randomUUID();
  await g.say(old, '我出差去了', 2); g.age(old, 4 * DAY);
  const fresh = randomUUID();
  await g.say(fresh, '我回来啦', 2);
  assert.match(g.chatSystem(), /你们上次聊天是 [^\n]*，已经 4 天没聊了。这是对方这几天第一次来说话：可以自然地带一句好久不见/);
  await g.say(fresh, '想你了', 4);
  assert.doesNotMatch(g.chatSystem(), /没聊了/, 'the next turn: they spoke today');
  // 认真帮忙的那一轮：好久不见最多开头半句。
  const h = await fixture(t, { extra: 'GREETING=off\n' }), away = randomUUID();
  await h.say(away, '嗯', 2); h.age(away, 6 * DAY);
  await h.say(randomUUID(), '帮我写一个 Python 函数，把列表去重并保持顺序', 2);
  assert.match(h.chatSystem(), /已经 6 天没聊了。[^\n]*先把事情做好，好久不见最多在开头说半句。/);
});

test('back in a conversation after hours or days, the turn says when its last message was; within three hours it does not', async t => {
  const f = await fixture(t, { extra: 'GREETING=off\n' }), id = randomUUID();
  await f.say(id, '我明天面试', 2);
  await f.say(id, '有点紧张', 4);
  assert.doesNotMatch(f.chatSystem(), /这段对话的上一条消息/, 'just now');
  f.age(id, 2 * HOUR);
  await f.say(id, '还在吗', 6);
  assert.doesNotMatch(f.chatSystem(), /这段对话的上一条消息/, 'two hours is not a gap');
  f.age(id, 3 * DAY);
  await f.say(id, '我回来了', 8);
  // 上一条消息是回“还在吗”的那条：它是往前挪了两个小时以后才说的，只跟着挪了三天（凌晨两点前跑，多算的两个小时会跨到前一天）。
  const system = f.chatSystem(), previous = new Date(Date.now() - 3 * DAY);
  assert(system.includes(`这段对话的上一条消息是在 ${daysBetween(previous, Date.now())} 天前（`), system);
  assert.match(system, /中间隔了一段时间：之前的话不是刚才说的，里面的“今天”“明天”“今晚”“刚才”都是按那时候说的/);
  // 时间那一行下面紧接着就是它。
  assert.match(system, /当前本机时间：[^\n]*\n这段对话的上一条消息是在/);
  // 重新生成这一轮：上一条消息是被替换那一轮之前的那条（三天前的），照样带着。
  const view = (await f.get('/api/sessions/' + id)).body, target = view.messages.at(-2);
  await f.say(id, '我回来了', 8, { replace: { messageId: target.id } });
  assert.match(f.chatSystem(), /这段对话的上一条消息是在 \d+ 天前（/);
});

test('message times follow the service clock only when a test sets it ahead; in normal running they are as stored', async t => {
  const f = await fixture(t), service = f.app.application, stored = Date.now() - 2 * HOUR;
  assert(Math.abs(service.storedAt(stored) - stored) < 1000, 'the service clock is the real clock');
  assert(Math.abs(service.storedAt(stored, new Date(Date.now() + 4 * DAY)) - (stored + 4 * DAY)) < 1000, 'set four days ahead: what was just said is still two hours ago');
  assert.equal(service.storedAt(stored, new Date(Date.now() - 365 * DAY)), stored, 'set back to last year: times written for that year stay as they are');
  for (const value of [null, 0, Number.NaN]) assert.equal(service.storedAt(value), null);
});

test('her own words count: a greeting said hours ago is the last message of the conversation', async t => {
  const f = await fixture(t), id = randomUUID(), greeted = await f.greet(id);
  assert(greeted.greeting, JSON.stringify(greeted));
  // 问候是四个小时前说的，对方现在才回：这一轮写着上一条消息（她的问候）是四个多小时前（凌晨四点前跑时是“昨天 HH:MM”，前面不空格）。
  const item = f.app.application.greetings.get(greeted.greeting.id); item.createdAt -= 4 * HOUR;
  await f.say(id, '刚看到', 3, { greeting: { id: greeted.greeting.id } });
  const system = f.chatSystem();
  assert.match(system, /这段对话的上一条消息是在( 4 个(多)?小时前（今天 \d\d:\d\d）|昨天 \d\d:\d\d（)/, system);
});
