import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createFocusStore, prepareSession, focusOn, focusDates, focusSummary, focusLine, FOCUS_LIMITS } from '../focus.mjs';
import { diaryRequest, localDateOf } from '../diary.mjs';
import { buildSystemContext } from '../memory.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { DIARIES } from './diary-mock.mjs';

// 陪你专注：记录的读写（data/focus.json）、提前结束且不足 5 分钟的不记、同一次不记两遍、按服务的时钟核对、今天和最近 7 天的统计、
// 聊天系统提示里的那一行、写日记时带上专注的情况（只专注没聊天的日子也写）、升级备份带上它。全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MINUTE = 60000, DAY = 86400000;
const at = (iso, time = '12:00') => new Date(`${iso}T${time}:00`);
const session = (startedAt, minutes = 25, extra = {}) => ({ id: 'f_' + randomUUID(), startedAt, minutes, focusedSeconds: minutes * 60, completed: true, ...extra });
const refused = (input, now, pattern) => assert.throws(() => prepareSession(input, now), error => error.status === 400 && pattern.test(error.message), JSON.stringify(input));

// clock：给服务一个可以拨的时钟（{value: Date}）；不给就用本机时间。
async function fixture(t, { extra = '', clock = null } = {}) {
  const directory = await mkdtemp(path.join(root, 'focus-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>focus test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  // 她自己的小日子（HER_LIFE）关着：这里核对系统提示里时间下面的那几行，不要多出她的小日子那一行。
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\nGREETING=off\nHER_LIFE=off\n${extra}`);
  const f = { directory, mock, configPath, clock, focusFile: path.join(store, 'focus.json') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), ...(clock ? { now: () => clock.value } : {}) });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async (route, headers = f.headers) => { const response = await fetch(f.url + route, { headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body, headers = f.headers) => { const response = await fetch(f.url + route, { method: 'POST', headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.record = input => f.post('/api/focus/record', input);
  f.saved = async () => JSON.parse(await readFile(f.focusFile, 'utf8'));
  f.say = async (id, message, count) => {
    assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message })).status, 202);
    for (let n = 0; n < 600; n++) { const view = (await f.get('/api/sessions/' + id)).body; if (!view.busy && view.messages?.length === count && view.messages.at(-1).status === 'done') return view; await delay(25); }
    throw new Error('the run did not settle');
  };
  // 一段新的对话，再把它挪到 days 天前（只改测试库），和日记的测试一样。
  f.talk = async (days, message) => { const id = randomUUID(); await f.say(id, message, 2); f.app.application.store.db.prepare('UPDATE messages SET created_at=created_at-? WHERE conversation_id=?').run(days * DAY, id); return id; };
  f.system = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.diary = async () => (await f.get('/api/diary')).body;
  f.settle = async () => { for (let n = 0; n < 600; n++) { const view = await f.diary(); if (!view.pending.length) return view; await delay(25); } throw new Error('the diary is still being written'); };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('a round is checked against the clock of the service; one ended early after less than five minutes is not kept', () => {
  const now = at('2026-09-16').getTime(), start = now - 30 * MINUTE;
  assert.deepEqual(FOCUS_LIMITS, { minMinutes: 5, maxMinutes: 120, keepSeconds: 300, days: 7, sessions: 5000, slackMs: 5000, maxAgeMs: 7 * DAY });
  // 专注到点的：按定的时长算，页面报的秒数不看。
  const done = prepareSession({ id: 'f_12345678', startedAt: start, minutes: 25, focusedSeconds: 3, completed: true, extra: 'ignored' }, now);
  assert.deepEqual(done, { session: { id: 'f_12345678', startedAt: start, minutes: 25, focusedSeconds: 1500, completed: true } });
  // 提前结束：满 5 分钟的照实记，不足的不记。
  assert.deepEqual(prepareSession({ id: 'f_12345678', startedAt: start, minutes: 45, focusedSeconds: 300, completed: false }, now).session.focusedSeconds, 300);
  assert.deepEqual(prepareSession({ id: 'f_12345678', startedAt: start, minutes: 45, focusedSeconds: 299, completed: false }, now), { skip: 'short' });
  assert.deepEqual(prepareSession({ id: 'f_12345678', startedAt: now, minutes: 25, focusedSeconds: 0, completed: false }, now), { skip: 'short' });
  // 格式不对的。
  const good = { id: 'f_12345678', startedAt: start, minutes: 25, focusedSeconds: 600, completed: false };
  for (const bad of [null, 'text', [], 42]) refused(bad, now, /格式不正确/);
  for (const id of [undefined, 'x_12345678', 'f_short', 'f_has space!', 7]) refused({ ...good, id }, now, /标识无效/);
  for (const minutes of [4, 121, 25.5, '25', null]) refused({ ...good, minutes }, now, /5 到 120 分钟之间的整数/);
  for (const completed of [undefined, 'true', 1]) refused({ ...good, completed }, now, /格式不正确/);
  for (const focusedSeconds of [-1, 1501, 12.5, '600', null]) refused({ ...good, focusedSeconds }, now, /专注的时长不对/);
  // 时间对不上的：在将来开始、太久以前、专注得比从开始到现在还久。时钟差几秒不算。
  refused({ ...good, startedAt: now + 6000 }, now, /开始的时间不对/); refused({ ...good, startedAt: 0 }, now, /开始的时间不对/); refused({ ...good, startedAt: 'now' }, now, /开始的时间不对/);
  refused({ ...good, startedAt: now - 7 * DAY - 1 }, now, /很久以前/);
  refused({ ...good, startedAt: now - 9 * MINUTE }, now, /对不上/);
  refused({ ...good, startedAt: now - 10 * MINUTE, completed: true }, now, /对不上/);
  assert.equal(prepareSession({ ...good, startedAt: now + 3000, focusedSeconds: 0, completed: false }, now).skip, 'short');
  assert.equal(prepareSession({ ...good, startedAt: now - 25 * MINUTE + 3000, completed: true }, now).session.focusedSeconds, 1500, 'a few seconds of clock difference are allowed');
});

test('counts and minutes for a day, for today and the last seven days, and the line for the chat', () => {
  const now = at('2026-09-16', '21:00');
  const sessions = [
    session(at('2026-09-16', '09:00').getTime(), 25), session(at('2026-09-16', '14:00').getTime(), 45, { focusedSeconds: 380, completed: false }),
    session(at('2026-09-15', '23:50').getTime(), 25), session(at('2026-09-10', '10:00').getTime(), 120), session(at('2026-09-09', '10:00').getTime(), 60),
  ];
  assert.deepEqual(focusOn(sessions, '2026-09-16'), { count: 2, minutes: 31 }, '1500 s + 380 s is 31 minutes, rounded once');
  assert.deepEqual(focusOn(sessions, '2026-09-15'), { count: 1, minutes: 25 }, 'a round counts for the day it started on');
  assert.deepEqual(focusOn(sessions, '2026-09-14'), { count: 0, minutes: 0 });
  const summary = focusSummary(sessions, now);
  assert.deepEqual(summary.today, { date: '2026-09-16', count: 2, minutes: 31 });
  assert.deepEqual(summary.recent, { days: 7, count: 4, minutes: 176 }, 'the last seven days are 10 to 16 September');
  assert.deepEqual(summary.days.map(day => [day.date, day.count, day.minutes]), [['2026-09-10', 1, 120], ['2026-09-11', 0, 0], ['2026-09-12', 0, 0], ['2026-09-13', 0, 0], ['2026-09-14', 0, 0], ['2026-09-15', 1, 25], ['2026-09-16', 2, 31]]);
  assert.deepEqual(focusSummary([], now), { today: { date: '2026-09-16', count: 0, minutes: 0 }, recent: { days: 7, count: 0, minutes: 0 }, days: summary.days.map(day => ({ date: day.date, count: 0, minutes: 0 })) });
  assert.deepEqual(focusDates(sessions, at('2026-09-09', '00:00').getTime(), at('2026-09-16', '00:00').getTime()).sort(), ['2026-09-09', '2026-09-10', '2026-09-15']);
  // 给模型的那一行：有记录才有。
  assert.equal(focusLine({ count: 0, minutes: 0 }), ''); assert.equal(focusLine(), '');
  assert.equal(focusLine({ count: 2, minutes: 31 }), '今天你已经陪用户专注了 2 次，共 31 分钟（用户在页面上开了专注计时，你在旁边安静地陪着；专注时用户在做什么，你不知道）。和当前话题无关时不必提起。');
});

test('the focus file is written whole, keeps each round once and in order, and starts again when it cannot be read', async t => {
  const directory = await mkdtemp(path.join(root, 'focus-store-')), file = path.join(directory, 'data', 'focus.json'), store = createFocusStore(file);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = at('2026-09-16').getTime();
  assert.deepEqual(await store.list(), [], 'no file yet');
  const late = session(now - 30 * MINUTE), early = session(now - 3 * 60 * MINUTE, 45, { focusedSeconds: 600, completed: false });
  assert.deepEqual(await store.add(late, now), { recorded: true, session: late });
  assert.deepEqual(await store.add(early, now), { recorded: true, session: early });
  assert.deepEqual(await store.add({ ...late, minutes: 30 }, now), { recorded: false, reason: 'duplicate' }, 'the same id is kept once');
  assert.deepEqual(await store.add(session(now - MINUTE, 25, { focusedSeconds: 50, completed: false }), now), { recorded: false, reason: 'short' });
  await assert.rejects(store.add({ ...late, id: 'bad' }, now), error => error.status === 400);
  assert.deepEqual(await store.list(), [early, late], 'in the order they started');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, 1); assert.deepEqual(saved.sessions, [early, late]); assert.deepEqual(Object.keys(saved.sessions[0]), ['id', 'startedAt', 'minutes', 'focusedSeconds', 'completed']);
  assert.deepEqual((await readdir(path.dirname(file))).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left behind');
  // 几次同时交来：排成一队，都记下。
  const batch = Array.from({ length: 6 }, (_, index) => session(now - (40 + index) * MINUTE));
  assert.deepEqual((await Promise.all(batch.map(item => store.add(item, now)))).map(result => result.recorded), batch.map(() => true));
  assert.equal((await store.list()).length, 8);
  // 文件里读不懂的条目丢掉；整个文件读不出来时列表报错，再记一次就从那一次重新开始。
  await writeFile(file, JSON.stringify({ version: 1, sessions: [late, { id: 'f_12345678', startedAt: 'x' }, { ...early, minutes: 500 }, late, null] }));
  assert.deepEqual(await store.list(), [late]);
  await writeFile(file, '{broken');
  await assert.rejects(store.list(), error => error.status === 500 && /focus\.json 已损坏/.test(error.message));
  assert.equal((await store.add(early, now)).recorded, true); assert.deepEqual(await store.list(), [early]);
});

test('the service records a round once, refuses what does not add up, and tells today and the last seven days', async t => {
  const clock = { value: at('2026-09-16', '12:00') }, f = await fixture(t, { clock }), now = clock.value.getTime();
  assert.equal((await f.get('/api/focus', {})).status, 401, 'a login is needed');
  assert.equal((await f.get('/api/focus', { Cookie: f.headers.Cookie })).status, 403, 'the page token is needed');
  assert.equal((await f.post('/api/focus/record', {}, { 'Content-Type': 'application/json', Cookie: f.headers.Cookie })).status, 403);
  const empty = await f.get('/api/focus');
  assert.equal(empty.status, 200); assert.deepEqual(empty.body.today, { date: '2026-09-16', count: 0, minutes: 0 }); assert.deepEqual(empty.body.recent, { days: 7, count: 0, minutes: 0 });
  assert.deepEqual(empty.body.limits, { minMinutes: 5, maxMinutes: 120, keepSeconds: 300 }); assert.equal(empty.body.days.length, 7);
  await assert.rejects(stat(f.focusFile), { code: 'ENOENT' }, 'reading does not create the file');
  // 专注到点的一轮。
  const first = session(now - 25 * MINUTE), recorded = await f.record(first);
  assert.equal(recorded.status, 200); assert.equal(recorded.body.ok, true); assert.equal(recorded.body.recorded, true);
  assert.deepEqual(recorded.body.today, { date: '2026-09-16', count: 1, minutes: 25 }); assert.deepEqual(recorded.body.recent, { days: 7, count: 1, minutes: 25 });
  assert.deepEqual((await f.saved()).sessions, [first]);
  // 提前结束：不足 5 分钟的不记，文件不变；满 5 分钟的记下真正专注的时间。
  const short = await f.record(session(now - 4 * MINUTE, 45, { focusedSeconds: 200, completed: false }));
  assert.equal(short.status, 200); assert.equal(short.body.recorded, false); assert.equal(short.body.reason, 'short'); assert.deepEqual(short.body.today, { date: '2026-09-16', count: 1, minutes: 25 });
  assert.equal((await f.saved()).sessions.length, 1);
  const early = session(now - 12 * MINUTE, 45, { focusedSeconds: 380, completed: false });
  assert.deepEqual((await f.record(early)).body.today, { date: '2026-09-16', count: 2, minutes: 31 });
  // 同一次再交一遍：不记第二遍。
  const again = await f.record(first);
  assert.equal(again.body.recorded, false); assert.equal(again.body.reason, 'duplicate'); assert.equal((await f.saved()).sessions.length, 2);
  // 对不上的直接拒绝，说明原因。
  for (const [bad, pattern] of [[{ ...session(now - 25 * MINUTE), minutes: 3 }, /5 到 120 分钟/], [session(now + MINUTE), /开始的时间不对/], [session(now - 10 * MINUTE), /对不上/], [session(now - 8 * DAY), /很久以前/], [{ id: 'nope' }, /标识无效/]]) {
    const response = await f.record(bad); assert.equal(response.status, 400, JSON.stringify(bad)); assert.match(response.body.error, pattern);
  }
  assert.equal((await fetch(f.url + '/api/focus/record', { method: 'POST', headers: f.headers, body: '{"id":' })).status, 400);
  assert.equal((await f.saved()).sessions.length, 2);
  // 前几天的算进最近 7 天，不算今天；8 天前的都不算。时钟走到第二天，今天就清零了。
  assert.equal((await f.record(session(at('2026-09-15', '22:00').getTime(), 60))).body.recorded, true);
  assert.equal((await f.record(session(at('2026-09-10', '08:00').getTime(), 30))).body.recorded, true);
  let view = (await f.get('/api/focus')).body;
  assert.deepEqual(view.today, { date: '2026-09-16', count: 2, minutes: 31 }); assert.deepEqual(view.recent, { days: 7, count: 4, minutes: 121 });
  clock.value = at('2026-09-17', '08:00'); view = (await f.get('/api/focus')).body;
  assert.deepEqual(view.today, { date: '2026-09-17', count: 0, minutes: 0 }); assert.deepEqual(view.recent, { days: 7, count: 3, minutes: 91 }, 'the 10th has dropped out of the last seven days');
  assert.equal(f.mock.requests.length + f.mock.diaryRequests.length + f.mock.memoryRequests.length + f.mock.greetingRequests.length, 0, 'nothing here asks the model');
  // GET /api/today 带着服务的时钟，页面的倒计时跟着它走。
  assert.equal((await f.get('/api/today')).body.now, clock.value.getTime());
});

test('the chat is told how often and how long she kept you company today, only when there is something to tell', async t => {
  const clock = { value: at('2026-09-16', '15:00') }, f = await fixture(t, { clock }), now = clock.value.getTime(), id = randomUUID();
  await f.say(id, '你好', 2);
  assert.doesNotMatch(f.system(), /专注/, 'no record, no line');
  assert.match(f.system(), /以这个时间为准。\n\n长期记忆/, 'the context is as before');
  // 昨天的不算今天。
  assert.equal((await f.record(session(at('2026-09-15', '20:00').getTime(), 45))).body.recorded, true);
  await f.say(id, '今天呢', 4); assert.doesNotMatch(f.system(), /专注/);
  assert.equal((await f.record(session(now - 3 * 60 * MINUTE, 25))).body.recorded, true);
  assert.equal((await f.record(session(now - 40 * MINUTE, 45, { focusedSeconds: 380, completed: false }))).body.recorded, true);
  await f.say(id, '我今天专注了多久', 6);
  assert.match(f.system(), /当前本机时间：2026年9月16日 星期三 15:00[^\n]*以这个时间为准。\n今天你已经陪用户专注了 2 次，共 31 分钟（[^\n]*）。和当前话题无关时不必提起。\n\n长期记忆/, 'one line right under the time');
  // 记录读不出来：聊天照常，只是没有那一行。
  await writeFile(f.focusFile, '{broken');
  const view = await f.say(id, '还在吗', 8);
  assert.equal(view.messages.at(-1).status, 'done'); assert.doesNotMatch(f.system(), /专注/);
  assert.equal((await f.get('/api/focus')).status, 500);
  // buildSystemContext 的 notes：每行一件事，空的不占行；没有时和原来一字不差。
  const plain = await buildSystemContext({ store: null, now: clock.value }), noted = await buildSystemContext({ store: null, now: clock.value, today: '今天是中秋节。', notes: ['', '第一行', '第二行'] });
  assert.equal(await buildSystemContext({ store: null, now: clock.value, notes: [''] }), plain);
  assert.match(noted, /以这个时间为准。今天是中秋节。\n第一行\n第二行$/);
});

test('the diary is told about the rounds of that day; a day with focus and no chat gets a short entry too', async t => {
  const f = await fixture(t), daysAgo = days => localDateOf(Date.now() - days * DAY);
  // 模拟模型晚一点回，接口返回时那一篇一定还排着。
  f.mock.diary.delayMs = 250;
  await f.talk(2, '今天在准备面试'); await f.talk(3, '只是聊了聊天');
  // 两天前：聊过天，也专注了两次（一次到点，一次专注了 10 分钟就结束）。昨天：只专注了一次，没有聊天。四天前：什么都没有。
  for (const item of [session(Date.now() - 2 * DAY, 25), session(Date.now() - 2 * DAY, 45, { focusedSeconds: 600, completed: false }), session(Date.now() - DAY, 25)]) assert.equal((await f.record(item)).body.recorded, true);
  assert.deepEqual((await f.post('/api/diary/fill', { scope: 'yesterday' })).body.pending, [daysAgo(1)], 'yesterday had no chat, only focus');
  let view = await f.settle();
  assert.deepEqual(view.entries.map(entry => [entry.date, entry.text]), [[daysAgo(1), DIARIES.human]]);
  const quiet = f.mock.diaryRequests.at(-1);
  assert.equal(quiet.date, daysAgo(1));
  assert.match(quiet.prompt, /<这一天的对话>（[^\n]*）\n（这一天没有聊天。）\n<\/这一天的对话>\n<这一天的专注>\n陪对方专注了 1 次，共 25 分钟。\n<\/这一天的专注>\n请写这一天的日记。$/);
  assert.match(quiet.system, /\n7\. 这一天你还陪对方专注了 1 次，共 25 分钟：[^\n]*专注的时候对方在做什么，你不知道，不要猜。这一天你们没有聊天，日记就只写陪对方专注这件事，一句就好。$/);
  // 补最近 7 天：两天前那篇带着对话和专注，三天前那篇和原来一样，四天前不写。
  await f.post('/api/diary/fill', { scope: 'week' }); view = await f.settle();
  assert.deepEqual(view.entries.map(entry => entry.date), [daysAgo(1), daysAgo(2), daysAgo(3)]);
  const both = f.mock.diaryRequests.find(request => request.date === daysAgo(2)), plain = f.mock.diaryRequests.find(request => request.date === daysAgo(3));
  assert.match(both.prompt, /对方：今天在准备面试/); assert.match(both.prompt, /<\/这一天的对话>\n<这一天的专注>\n陪对方专注了 2 次，共 35 分钟。\n<\/这一天的专注>\n/);
  assert.match(both.system, /\n7\. 这一天你还陪对方专注了 2 次，共 35 分钟：[^\n]*可以在日记里提一句，不提也可以[^\n]*不要猜。$/); assert.doesNotMatch(both.system, /没有聊天/);
  assert.doesNotMatch(plain.prompt, /专注/); assert.doesNotMatch(plain.system, /\n7\. /); assert.doesNotMatch(plain.system, /专注/);
  assert.equal(f.mock.diaryRequests.length, 3, 'one request per day, and none for a day with nothing');
  // 只专注的那天也能重写；什么都没有的那天写不了。
  assert.equal((await f.post('/api/diary/rewrite', { date: daysAgo(1) })).status, 200); await f.settle();
  const nothing = await f.post('/api/diary/rewrite', { date: daysAgo(4) });
  assert.equal(nothing.status, 404); assert.match(nothing.body.error, /这一天没有对话，也没有陪你专注过/);
  // 日记关着时，只专注的日子也不写。
  assert.equal((await f.post('/api/diary/delete', { date: daysAgo(1) })).status, 200);
  assert.equal((await f.post('/api/settings', { changes: { DIARY: 'off' } })).status, 200);
  assert.deepEqual((await f.post('/api/diary/fill', { scope: 'week' })).body.pending, []); assert.equal(f.mock.diaryRequests.length, 4);
  // 提示本身：没有专注时和原来一字不差；有专注时多一条要求和正文里的一段。
  const base = { persona: 'human', date: '2026-09-29', digest: '【测试】\n对方：你好' };
  assert.deepEqual(diaryRequest({ ...base, focus: null }), diaryRequest(base)); assert.deepEqual(diaryRequest({ ...base, focus: { count: 0, minutes: 0 } }), diaryRequest(base));
  const focused = diaryRequest({ ...base, focus: { count: 3, minutes: 95 }, memories: '- 名字叫小葵' });
  assert(focused.systemPrompt.startsWith(diaryRequest(base).systemPrompt + '\n7. 这一天你还陪对方专注了 3 次，共 95 分钟：'));
  assert.match(focused.prompt, /对方：你好\n<\/这一天的对话>\n<这一天的专注>\n陪对方专注了 3 次，共 95 分钟。\n<\/这一天的专注>\n<关于对方的记忆>/);
  assert.match(diaryRequest({ persona: 'demon', date: '2026-09-29', digest: '', focus: { count: 1, minutes: 25 } }).systemPrompt, /鬼时期的祢豆子，写得像刚学会写字的小孩子[^\n]*\n7\. [^\n]*一句就好。$/);
});

test('the upgrade backup copies the focus records with the memory and the diary', async t => {
  const directory = await mkdtemp(path.join(root, 'focus-backup-')), target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  await writeFile(path.join(target, 'data', 'memory.json'), '{"version":1,"items":[]}\n');
  await writeFile(path.join(target, 'data', 'focus.json'), '{"version":1,"sessions":[{"id":"f_synthetic-focus","startedAt":1789560000000,"minutes":25,"focusedSeconds":1500,"completed":true}]}\n');
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['memory.json', 'focus.json']);
  assert.equal(await readFile(path.join(backupDir, 'focus.json'), 'utf8'), await readFile(path.join(target, 'data', 'focus.json'), 'utf8'));
  assert.equal(manifest.files[1].sha256.length, 64); assert.equal(JSON.stringify(manifest).includes('f_synthetic-focus'), false);
});
