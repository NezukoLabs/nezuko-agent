import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
import { detectMoments, goodNewsOf, goodNewsMoment, pickRecall, recallLine, recallGreetingRule, mentionsMoment, momentTerms, createMomentStore, momentsView, MOMENT_FESTIVALS } from '../moments.mjs';
import { parseOperations, MEMORY_EXTRACTION_PROMPT } from '../memory.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';

// 我们的回忆（moments.mjs 接到 application.mjs 和 server.mjs）：各类时刻怎么认出来、补录、去重、删掉和藏起来、手动记下一刻、她多久提起一次、
// 记忆整理时标出来的好消息、升级前的备份。全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });

const at = (date, time = '20:30') => new Date(`${date}T${time}:00`).getTime();
const day = value => { const date = new Date(value); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };

test('detect: first meeting, anniversaries, birthdays and festivals with a chat, focus milestones, the first good night, good news', () => {
  const now = new Date('2027-10-03T12:00:00');
  const focus = Array.from({ length: 12 }, (_, index) => ({ id: `f_${index}`, startedAt: at('2026-10-0' + (5 + Math.floor(index / 6)), '1' + (index % 6) + ':00'), minutes: 60, focusedSeconds: 3600, completed: true }));
  const found = detectMoments({
    firstAt: at('2026-09-20', '19:00'), firstTitle: '今天下班路上淋了雨', onboardingAt: null,
    chatTimes: [at('2026-09-20', '19:00'), at('2026-09-25', '21:00'), at('2026-10-01', '09:00'), at('2026-03-05', '10:00'), at('2027-03-05', '10:00')],
    focus, nights: [{ at: at('2026-09-21', '23:40'), story: true }, { at: at('2026-09-22', '23:00'), story: false }],
    birthday: { calendar: 'solar', month: 3, day: 5, text: '生日是3月5日' },
    diary: [{ date: '2026-09-25', text: '一起过了中秋节，你说月饼太甜了。' }],
    memories: [{ id: 'm1', category: 'event', content: '10月9日的面试通过了', when: '2026-10-09', updatedAt: at('2026-10-10') }, { id: 'm2', category: 'event', content: '面试没通过', updatedAt: at('2026-10-11') }, { id: 'm3', category: 'relation', content: '妹妹考研上岸了', updatedAt: at('2026-10-11') }],
    now,
  });
  const byKey = Object.fromEntries(found.map(item => [item.key, item]));
  assert.equal(byKey['first-meet'].title, '第一次见面'); assert.equal(byKey['first-meet'].detail, '我们的第一段对话：《今天下班路上淋了雨》'); assert.equal(byKey['first-meet'].at, at('2026-09-20', '19:00'));
  assert.equal(byKey.days100.title, '认识满 100 天'); assert.equal(day(byKey.days100.at), '2026-12-29');
  assert.equal(day(byKey.halfyear.at), '2027-03-20'); assert.equal(byKey.year1.title, '认识一周年'); assert.equal(day(byKey.year1.at), '2027-09-20');
  assert.equal(byKey['festival:midautumn:2026'].title, '一起过的中秋节'); assert.equal(byKey['festival:midautumn:2026'].detail, '一起过了中秋节，你说月饼太甜了。', 'the diary of that day is the detail');
  assert.equal(byKey['festival:national:2026'].title, '一起过的国庆节');
  assert(byKey['birthday:2026'] && byKey['birthday:2027'], 'each birthday with a chat');
  assert.equal(byKey['focus:first'].title, '第一次陪你专注'); assert.equal(byKey['focus:count:10'].title, '陪你专注满 10 次'); assert.equal(byKey['focus:hours:10'].title, '陪你专注满 10 小时');
  assert.equal(byKey['goodnight:first'].detail, '23:40，你跟我道了晚安去睡了，我还讲了一个睡前故事。');
  assert.equal(byKey['good-news:m1'].title, '10月9日的面试通过了'); assert.equal(day(byKey['good-news:m1'].at), '2026-10-09');
  assert(!byKey['good-news:m2'], 'a negated one is not good news'); assert(!byKey['good-news:m3'], 'about someone else');
  assert(found.every(item => item.at <= now.getTime()), 'nothing in the future');
  const early = detectMoments({ firstAt: at('2026-09-20'), now: new Date('2026-12-28T12:00:00') });
  assert.deepEqual(early.map(item => item.key), ['first-meet'], 'the 100 days are not there yet');
  const guided = detectMoments({ firstAt: at('2026-09-20', '19:05'), onboardingAt: at('2026-09-20', '19:00'), now: new Date('2026-09-21T10:00:00') });
  assert.equal(guided[0].detail, '你第一次来月下小屋，我们互相认识了。'); assert.equal(guided[0].source.type, 'onboarding');
  assert.deepEqual(detectMoments({ now }), []);
  assert(!MOMENT_FESTIVALS.includes('qingming') && !MOMENT_FESTIVALS.includes('valentine'));
});

test('good news: the extraction mark and the conservative words', () => {
  assert.equal(goodNewsOf('面试通过了，下周入职'), '面试通过了'); assert.equal(goodNewsOf('拿到了心仪公司的offer'), '拿到了心仪公司的offer');
  assert.equal(goodNewsOf('考试差点没过'), ''); assert.equal(goodNewsOf('喜欢樱花'), '');
  const moment = goodNewsMoment({ id: 'm9', content: '10月9日的面试通过了', moment: '面试通过了。', conversationId: 'c1' }, 5);
  assert.deepEqual(moment, { key: 'good-news:m9', kind: 'good-news', at: 5, title: '面试通过了', detail: '10月9日的面试通过了', source: { type: 'memory', memoryId: 'm9', conversationId: 'c1' } });
  assert.equal(goodNewsMoment({ id: 'm9', content: 'x', moment: '' }, 5), null);
});

test('recall: the anniversary of a moment, otherwise one every few days, old enough, not too often, not hidden', () => {
  const moments = [
    { id: 'mo00000001', key: 'first-meet', kind: 'first-meet', at: at('2025-10-14', '19:00'), title: '第一次见面', detail: '我们的第一段对话。', hidden: false, recalledAt: null },
    { id: 'mo00000002', key: 'festival:midautumn:2026', kind: 'festival', at: at('2026-09-25', '00:00'), title: '一起过的中秋节', detail: '', hidden: false, recalledAt: null },
    { id: 'mo00000003', key: 'manual:x', kind: 'manual', at: at('2026-10-10'), title: '一起看了流星雨', detail: '', hidden: false, recalledAt: null },
    { id: 'mo00000004', key: 'goodnight:first', kind: 'goodnight', at: at('2026-09-01'), title: '第一次道晚安', detail: '', hidden: true, recalledAt: null },
  ];
  const anniversary = pickRecall({ moments, now: new Date('2026-10-14T20:00:00') });
  assert.equal(anniversary.moment.id, 'mo00000001'); assert.equal(anniversary.anniversary, true); assert.equal(anniversary.years, 1); assert.equal(anniversary.fresh, true);
  assert.equal(recallLine(anniversary, new Date('2026-10-14T20:00:00')), '可以提起的回忆：一年前的今天（2025年10月14日），第一次见面——我们的第一段对话。（这是你们之间真的发生过的事，记在你的小本子里。今天正好是这件事的周年。今天找个合适的时候自然地提一句就好，比如“还记得……吗？”，像翻到小本子里的一页；不要每次都说，提过一次、对方没接话就不再提，也不要逐条复述。）');
  assert.doesNotMatch(recallLine({ ...anniversary, anniversary: false }, new Date('2026-10-20T20:00:00')), /周年/);
  const later = new Date('2026-10-20T20:00:00');
  const first = pickRecall({ moments, now: later });
  assert.equal(first.moment.id, 'mo00000001', 'the oldest never recalled, not the hidden one'); assert.equal(first.fresh, true);
  const todayAt = new Date('2026-10-20T00:00:00').getTime();
  assert.equal(pickRecall({ moments, recall: { dayAt: todayAt, id: 'mo00000001' }, now: later }).fresh, false, 'the same one all day');
  const told = pickRecall({ moments: moments.map(item => item.id === 'mo00000001' ? { ...item, recalledAt: todayAt + 3600000 } : item), recall: { dayAt: todayAt, id: 'mo00000001' }, now: later });
  assert.equal(told.moment.id, 'mo00000001'); assert.equal(told.told, true, 'told today: the line stays, so she knows what she said was real');
  assert.match(recallLine(told, later), /^可以提起的回忆：2025年10月14日，第一次见面——我们的第一段对话。（这是你们之间真的发生过的事，记在你的小本子里。今天已经和对方提过了：对方问起再说，不用再主动提。）$/);
  assert.equal(recallGreetingRule(told), '', 'and no greeting starts from it again today');
  const toldOnAnniversary = pickRecall({ moments: moments.map(item => item.id === 'mo00000001' ? { ...item, recalledAt: new Date('2026-10-14T19:00:00').getTime() } : item), recall: { dayAt: new Date('2026-10-14T00:00:00').getTime(), id: 'mo00000001' }, now: new Date('2026-10-14T21:00:00') });
  assert.equal(toldOnAnniversary.told, true); assert.equal(toldOnAnniversary.fresh, false); assert.match(recallLine(toldOnAnniversary, new Date('2026-10-14T21:00:00')), /今天正好是这件事的周年。今天已经和对方提过了/);
  assert.equal(pickRecall({ moments, recall: { dayAt: todayAt - 2 * 86400000, id: 'mo00000001' }, now: later }), null, 'not every day');
  const next = pickRecall({ moments: moments.map(item => item.id === 'mo00000001' ? { ...item, recalledAt: todayAt - 5 * 86400000 } : item), recall: { dayAt: todayAt - 5 * 86400000, id: 'mo00000001' }, now: later });
  assert.equal(next.moment.id, 'mo00000002', 'a few days later the next one; the one told lately waits');
  assert.equal(pickRecall({ moments: [moments[2]], now: new Date('2026-10-14T20:00:00') }), null, 'too new to recall');
  assert.match(recallGreetingRule(anniversary), /^这次打招呼可以从一件你们之间的回忆说起：第一次见面（一年前的今天）。轻轻提一句/);
});

test('she has brought it up when the words of its title are in what she said', () => {
  assert.deepEqual([...momentTerms({ title: '一起过的中秋节' })], ['中秋', '秋节']);
  assert.equal(mentionsMoment('还记得去年一起过的中秋节吗？', { title: '一起过的中秋节' }), true);
  assert.equal(mentionsMoment('中午吃什么呀', { title: '一起过的中秋节' }), false);
  assert.equal(mentionsMoment('第一次见面那天你好紧张', { title: '第一次见面' }), true);
  assert.equal(mentionsMoment('随便', { title: '' }), false);
  const met = { kind: 'first-meet', title: '第一次见面', detail: '我们的第一段对话：《下班路上淋了雨》' };
  assert.equal(mentionsMoment('还记得我们第一次聊天吗？那天你下班路上淋了雨', met), true, 'said another way');
  assert.equal(mentionsMoment('今天下班路上好挤', met), false, 'one word of the detail is not enough');
  assert.equal(mentionsMoment('去年中秋你说月饼太甜，只吃了半块呢', { kind: 'festival', title: '一起过的中秋节', detail: '你说月饼太甜了，只吃了半块。' }), true);
  assert.equal(mentionsMoment('我们认识满一百天啦', { kind: 'anniversary', title: '认识满 100 天', detail: '' }), true);
  // 第一次见面常见的几种说法；周年那天，“一年前的今天”“去年今天”也算。
  assert.equal(mentionsMoment('晚上好。（翻开小本子）初见那场雨……一年啦', met), true);
  assert.equal(mentionsMoment('我们也是那天认识的呀', met), true);
  assert.equal(mentionsMoment('你来啦，一年前的今天，你下班路上淋了雨', met, { anniversary: true }), true);
  assert.equal(mentionsMoment('去年今天你也说好累呢', met), false, 'not an anniversary day: the date words alone are not enough');
  assert.equal(mentionsMoment('去年今天你也说好累呢', met, { anniversary: true }), true);
  assert.equal(mentionsMoment('今天好累呀，早点休息', met, { anniversary: true }), false);
});

test('data/moments.json: added once by key, removed ones stay away, hidden ones stay but apart, manual ones are checked', async t => {
  const directory = await mkdtemp(path.join(root, 'moments-store-')), file = path.join(directory, 'data', 'moments.json');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  const store = createMomentStore(file);
  assert.equal((await store.read()).missing, true);
  const found = [{ key: 'first-meet', kind: 'first-meet', at: at('2026-09-20'), title: '第一次见面', detail: '我们的第一段对话。', source: { type: 'history' } }, { key: 'focus:first', kind: 'focus', at: at('2026-09-22'), title: '第一次陪你专注', detail: '', source: { type: 'focus' } }];
  const added = await store.addMany(found, { now: 1000, backfill: true });
  assert.equal(added.length, 2); assert.equal((await store.addMany(found, { now: 2000 })).length, 0, 'the same key once');
  const state = await store.read();
  assert.equal(state.backfilledAt, 1000); assert.equal(state.missing, false); assert.deepEqual(state.moments.map(item => item.key), ['first-meet', 'focus:first']);
  const removed = await store.remove(state.moments[1].id);
  assert.equal(removed.key, 'focus:first'); assert.equal((await store.addMany(found, { now: 3000 })).length, 0, 'a removed one does not come back');
  await store.setHidden(state.moments[0].id, true);
  const view = momentsView(await store.read());
  assert.equal(view.items.length, 0); assert.equal(view.hidden.length, 1); assert.equal(view.hidden[0].date, '2026-09-20');
  await store.setHidden(state.moments[0].id, false);
  const manual = await store.add({ title: '  一起看了流星雨  ', detail: '许了一个愿' }, at('2026-10-14'));
  assert.equal(manual.title, '一起看了流星雨'); assert.equal(manual.kind, 'manual'); assert.equal(manual.at, at('2026-10-14'));
  const past = await store.add({ title: '第一次一起做饭', date: '2026-10-01' }, at('2026-10-14'));
  assert.equal(day(past.at), '2026-10-01');
  await assert.rejects(store.add({ title: '' }), { status: 400 }); await assert.rejects(store.add({ title: '超'.repeat(31) }), { status: 400 });
  await assert.rejects(store.add({ title: '明天的事', date: '2026-10-15' }, at('2026-10-14')), { status: 400 }); await assert.rejects(store.add({ title: '手机号是13812345678' }), { status: 400 });
  await assert.rejects(store.remove('mo00000000'), { status: 404 });
  await store.setRecall({ dayAt: 5, id: manual.id }); assert.deepEqual((await store.read()).recall, { dayAt: 5, id: manual.id });
  await store.markRecalled(manual.id, 77); assert.equal((await store.read()).moments.find(item => item.id === manual.id).recalledAt, 77);
  assert.deepEqual((await readdir(path.dirname(file))).filter(name => name.endsWith('.tmp')), []);
  await writeFile(file, '{broken'); assert.equal((await store.read()).missing, true, 'a broken file reads as not there yet');
});

// ---- 接到服务里 ----
async function fixture(t, { extra = '', at: start, files = {} } = {}) {
  const directory = await mkdtemp(path.join(root, 'moments-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>moments test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(store, name), JSON.stringify(body));
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\n${extra}`);
  const f = { directory, store, mock, configPath, clock: start, file: path.join(store, 'moments.json') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => f.clock });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.service = f.app.application; f.service.greetingIntervalMs = 0; f.service.random = () => 0.99;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(started.status, 202, JSON.stringify(started.body)); const view = await f.settle(id, count); return { view, runId: started.body.runId }; };
  f.chatSystem = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  f.greetingSystem = () => String(f.mock.greetingRequests.at(-1).payload.input[0].content);
  f.saved = async () => { try { return JSON.parse(await readFile(f.file, 'utf8')); } catch { return null; } };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}
// 应用库里消息的时间是真实时钟：服务的时钟拨到真实的明天晚上，今天聊的就是“已经发生过的”。
const realTomorrow = () => { const date = new Date(); date.setDate(date.getDate() + 1); date.setHours(21, 0, 0, 0); return date.getTime(); };
const localDay = value => { const date = new Date(value); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };

test('the first run fills in what already happened; later runs add only what is new; deleted ones stay away, hidden ones stay apart, ones written by hand are checked', async t => {
  const clock = realTomorrow(), ago = days => clock - days * 86400000;
  const f = await fixture(t, { at: clock, files: {
    'focus.json': { version: 1, sessions: [{ id: 'f_moment-test-1', startedAt: ago(3), minutes: 25, focusedSeconds: 1500, completed: true }, { id: 'f_moment-test-2', startedAt: ago(2), minutes: 25, focusedSeconds: 1500, completed: true }] },
    'goodnight.json': { version: 1, nights: [{ at: ago(4), story: true }] },
    'memory.json': { version: 1, items: [{ id: 'mbirth01', content: '生日是10月1日', category: 'identity', origin: 'auto', source: null, createdAt: ago(9), updatedAt: ago(9) }, { id: 'mnews001', content: '面试通过了，下周入职', category: 'event', origin: 'auto', source: null, createdAt: ago(6), updatedAt: ago(6) }] },
  } });
  // 服务一启动就补录：还没有对话，先有专注、晚安和记忆里的好消息。
  let saved = null; for (let n = 0; n < 200 && !(saved = await f.saved()); n++) await delay(25);
  assert(saved, 'data/moments.json is written at start-up'); assert(Number.isSafeInteger(saved.backfilledAt));
  assert.deepEqual(saved.moments.map(item => item.key).sort(), ['focus:first', 'good-news:mnews001', 'goodnight:first']);
  // 聊过一次：翻开小本子时第一次见面就在了，按发生的先后。
  const id = randomUUID(); await f.say(id, '你好呀，第一次见面', 2);
  let view = (await f.get('/api/moments')).body;
  assert.deepEqual(view.items.map(item => item.title), ['面试通过了', '第一次道晚安', '第一次陪你专注', '第一次见面']);
  const first = view.items.at(-1);
  assert.equal(first.kind, 'first-meet'); assert.equal(first.label, '第一次见面'); assert.equal(first.detail, '我们的第一段对话：《你好呀，第一次见面》'); assert.equal(first.date, localDay(Date.now()));
  assert.equal(view.items[1].detail.endsWith('我还讲了一个睡前故事。'), true); assert.equal(view.items[0].source, 'memory'); assert.equal(view.items[0].detail, '面试通过了，下周入职');
  // 那天是生日也是国庆节（把这条消息挪到 10 月 1 日）：认出来生日和一起过的国庆节；再认一遍不会重复。
  const year = new Date().getFullYear(), octoberFirst = new Date(year, 9, 1, 20, 0).getTime();
  if (octoberFirst < clock) {
    f.service.store.db.prepare('UPDATE messages SET created_at=? WHERE conversation_id=?').run(octoberFirst, id);
    view = (await f.get('/api/moments')).body;
    assert(view.items.some(item => item.title === '你的生日' && item.date === `${year}-10-01`), JSON.stringify(view.items));
    assert(view.items.some(item => item.title === '一起过的国庆节' && item.date === `${year}-10-01`));
  }
  const count = view.items.length;
  assert.equal((await f.get('/api/moments')).body.items.length, count, 'the same ones once');
  // 删掉一条：不再加回来。藏起来：在藏起来的里面，放回来又在时间线上。
  const focusFirst = view.items.find(item => item.title === '第一次陪你专注');
  const removed = await f.post('/api/moments/delete', { id: focusFirst.id });
  assert.equal(removed.status, 200); assert(!removed.body.items.some(item => item.id === focusFirst.id));
  assert(!(await f.get('/api/moments')).body.items.some(item => item.title === '第一次陪你专注'), 'a deleted one does not come back');
  assert((await f.saved()).removed.includes('focus:first'));
  const hidden = await f.post('/api/moments/hide', { id: first.id, hidden: true });
  assert.deepEqual(hidden.body.hidden.map(item => item.id), [first.id]); assert(!hidden.body.items.some(item => item.id === first.id));
  assert((await f.post('/api/moments/hide', { id: first.id, hidden: false })).body.items.some(item => item.id === first.id));
  // 手动记下一刻；格式不对的回说明。
  const added = await f.post('/api/moments/add', { title: '一起看了流星雨', detail: '许了一个愿' });
  assert.equal(added.status, 200); const manual = added.body.items.find(item => item.title === '一起看了流星雨');
  assert.equal(manual.kind, 'manual'); assert.equal(manual.detail, '许了一个愿'); assert.equal(manual.date, localDay(clock));
  for (const [route, body, message] of [['/api/moments/add', { title: '' }, /先写一句/], ['/api/moments/add', { title: '明天', date: localDay(clock + 2 * 86400000) }, /还没到的日子/], ['/api/moments/add', { title: '卡号 6222020200112233445' }, /为了安全/], ['/api/moments/delete', { id: 'nope' }, /标识不对/], ['/api/moments/hide', { id: 'mo00000000', hidden: true }, /已经不在了/]]) {
    const response = await f.post(route, body); assert([400, 404].includes(response.status), route); assert.match(response.body.error, message);
  }
});

test('she brings one up on a moment\'s anniversary or every few days, not on serious turns, and the greeting starts from one now and then', async t => {
  const moment = (id, key, kind, at, title, detail = '') => ({ id, key, kind, at, title, detail, source: { type: 'history' }, hidden: false, createdAt: at, recalledAt: null });
  const files = { 'moments.json': { version: 1, moments: [moment('mo0000000a', 'first-meet', 'first-meet', new Date('2025-10-14T19:00:00').getTime(), '第一次见面', '我们的第一段对话：《下班路上淋了雨》'), moment('mo0000000b', 'festival:midautumn:2026', 'festival', new Date('2026-09-25T00:00:00').getTime(), '一起过的中秋节', '你说月饼太甜了。'), moment('mo0000000c', 'manual:mo0000000c', 'manual', new Date('2026-10-01T20:00:00').getTime(), '一起看了流星雨')], removed: [], recall: null, backfilledAt: 1 } };
  // 最近两天关着：服务的时钟定在 2026-10-14，这里聊的消息按真实时钟记；真实日子到了 10 月 12 日以后，这段对话就算“最近两天聊过的”，
  // 问候掷中时会先从它说起，轮不到回忆。
  const f = await fixture(t, { at: new Date('2026-10-14T20:30:00').getTime(), files, extra: 'RECENT_DAYS=off\n' }), id = randomUUID();
  await f.say(id, '晚上好', 2);
  assert.match(f.chatSystem(), /\n可以提起的回忆：一年前的今天（2025年10月14日），第一次见面——我们的第一段对话：《下班路上淋了雨》。（这是你们之间真的发生过的事，记在你的小本子里。今天正好是这件事的周年。今天找个合适的时候自然地提一句就好[^\n]*不要每次都说/);
  assert.equal((await f.saved()).recall.id, 'mo0000000a');
  await f.say(id, '帮我写一个 Python 函数，判断回文', 4);
  assert.doesNotMatch(f.chatSystem(), /可以提起的回忆/, 'not while she is asked for serious help');
  await f.say(id, '还在吗', 6);
  assert.match(f.chatSystem(), /可以提起的回忆：一年前的今天/, 'until she has told it, the same one all day');
  // 问候掷中：从这条回忆说起，说成了就算提过；这一天聊天时那一行还在（她知道自己说的是真的），只是改成“对方问起再说”。
  f.service.random = () => 0;
  assert((await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting);
  assert.match(f.greetingSystem(), /这次打招呼可以从一件你们之间的回忆说起：第一次见面（一年前的今天）。轻轻提一句/);
  assert.match(f.greetingSystem(), /可以提起的回忆：一年前的今天/);
  assert(Number.isSafeInteger((await f.saved()).moments.find(item => item.id === 'mo0000000a').recalledAt));
  await f.say(id, '我又来了', 8);
  assert.match(f.chatSystem(), /\n可以提起的回忆：一年前的今天（2025年10月14日），第一次见面[^\n]*今天已经和对方提过了：对方问起再说，不用再主动提。）\n/, 'told today');
  assert.doesNotMatch(f.chatSystem(), /找个合适的时候/);
  f.service.random = () => 0.99;
  // 第二天不是周年，离上一次挑的那天不到几天：不带。四天以后挑下一条（刚提过的那条等一等）。
  f.clock = new Date('2026-10-15T20:30:00').getTime(); await f.say(id, '早', 10);
  assert.doesNotMatch(f.chatSystem(), /可以提起的回忆/, 'not every day');
  f.service.random = () => 0;
  assert((await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting);
  assert.doesNotMatch(f.greetingSystem(), /可以提起的回忆|回忆说起/, 'nothing to bring up today, whatever the coin');
  f.service.random = () => 0.99;
  f.clock = new Date('2026-10-18T20:30:00').getTime(); await f.say(id, '晚上好呀', 12);
  assert.match(f.chatSystem(), /可以提起的回忆：9月25日，一起过的中秋节——你说月饼太甜了。（/);
  assert((await f.post('/api/greeting', { sessionId: randomUUID() })).body.greeting);
  assert.doesNotMatch(f.greetingSystem(), /可以提起的回忆/, 'the coin said no: the greeting does not bring it up by itself');
});

test('a reply that brings it up marks it told, and the line stays for the rest of the day', async t => {
  // 模拟模型的聊天回复固定是“你好，这是本地协议测试回复。流式输出正常。”：这条回忆的标题里有“流式”“输出”，算她说到了。
  const files = { 'moments.json': { version: 1, moments: [{ id: 'mo0000000d', key: 'manual:mo0000000d', kind: 'manual', at: new Date('2026-10-01T20:00:00').getTime(), title: '一起看流式输出', detail: '', source: { type: 'manual' }, hidden: false, createdAt: 1, recalledAt: null }], removed: [], recall: null, backfilledAt: 1 } };
  const f = await fixture(t, { at: new Date('2026-10-14T20:30:00').getTime(), files }), id = randomUUID();
  await f.say(id, '晚上好', 2);
  assert.match(f.chatSystem(), /\n可以提起的回忆：10月1日，一起看流式输出。（[^\n]*找个合适的时候/);
  let saved = null; for (let n = 0; n < 100 && !(saved = await f.saved()).moments.find(item => item.id === 'mo0000000d').recalledAt; n++) await delay(20);
  assert.equal(saved.moments.find(item => item.id === 'mo0000000d').recalledAt, f.clock);
  await f.say(id, '还在吗', 4);
  assert.match(f.chatSystem(), /\n可以提起的回忆：10月1日，一起看流式输出。（[^\n]*今天已经和对方提过了：对方问起再说，不用再主动提。）\n/);
});

test('a piece of good news marked while remembering a turn becomes a moment once', async t => {
  assert.deepEqual(parseOperations('{"operations":[{"op":"add","category":"event","content":"面试通过了","moment":"  面试 通过了  "},{"op":"add","category":"other","content":"喜欢樱花"}]}', []), [{ op: 'add', content: '面试通过了', category: 'event', moment: '面试 通过了' }, { op: 'add', content: '喜欢樱花', category: 'other' }]);
  assert.match(MEMORY_EXTRACTION_PROMPT, /9\. 用户在这一轮说了自己的一件值得纪念的好消息[^\n]*"moment"/);
  const f = await fixture(t, { at: realTomorrow() }), id = randomUUID();
  const { runId } = await f.say(id, 'GOOD_NEWS:面试通过了 moment=面试通过了', 2);
  const changes = (await f.get('/api/memory/wait?runId=' + encodeURIComponent(runId))).body.changes;
  assert.equal(changes[0].content, '面试通过了'); assert.equal(changes[0].moment, undefined, 'the note under the reply keeps only what the page shows');
  let saved = null; for (let n = 0; n < 100 && !(saved = await f.saved())?.moments?.some(item => item.kind === 'good-news'); n++) await delay(25);
  const news = saved.moments.find(item => item.kind === 'good-news');
  assert.equal(news.key, `good-news:${changes[0].id}`); assert.equal(news.title, '面试通过了'); assert.equal(news.source.conversationId, id);
  assert.equal((await f.get('/api/moments')).body.items.filter(item => item.kind === 'good-news').length, 1, 'once, though the memory also reads as good news');
});

test('“记进回忆” from a message: the day it was said, the conversation and the message as its source, once per message; too long, sensitive, unknown or unfinished messages are refused', async t => {
  const clock = realTomorrow(), f = await fixture(t, { at: clock }), store = f.service.store;
  const id = randomUUID(), { view } = await f.say(id, '今天我终于把论文交上去了！', 2), [user, reply] = view.messages;
  // 那条回复是三天前说的：回忆的日子是那一天，不是今天。
  const said = clock - 3 * 86400000 - 3600000; store.sql('UPDATE messages SET created_at=? WHERE id=?').run(said, reply.id);
  const added = await f.post('/api/moments/add', { title: '论文交上去了', detail: '辛苦啦，好好睡一觉吧。', date: '2020-01-01', from: { conversationId: id, messageId: reply.id } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const item = added.body.items.find(entry => entry.title === '论文交上去了');
  assert.deepEqual({ kind: item.kind, label: item.label, date: item.date, at: item.at, detail: item.detail, source: item.source, conversationId: item.conversationId, messageId: item.messageId, from: item.from },
    { kind: 'manual', label: '记下的这一刻', date: localDay(said), at: said, detail: '辛苦啦，好好睡一觉吧。', source: 'message', conversationId: id, messageId: reply.id, from: { title: view.conversation.title, exists: true } }, 'the day comes from the message, not from the date given');
  const saved = (await f.saved()).moments.find(entry => entry.id === item.id);
  assert.deepEqual({ key: saved.key, source: saved.source }, { key: `message:${reply.id}`, source: { type: 'message', conversationId: id, messageId: reply.id } });
  // 同一条消息再记：提醒一句，不再记一条；你自己说的那句可以另记。
  const again = await f.post('/api/moments/add', { title: '又记一次', from: { conversationId: id, messageId: reply.id } });
  assert.equal(again.status, 409); assert.equal(again.body.error, '这句已经记进回忆了。');
  assert.equal((await f.post('/api/moments/add', { title: '我交论文的那天', from: { conversationId: id, messageId: user.id } })).status, 200);
  // 和“记下这一刻”一样的规矩：标题要写、最多 30 字，细节最多 60 字，像密码、证件号、手机号的不记。
  for (const [body, status, pattern] of [
    [{ title: '', from: { conversationId: id, messageId: user.id } }, 400, /先写一句/],
    [{ title: '超'.repeat(31), from: { conversationId: id, messageId: user.id } }, 400, /最多 30 个字/],
    [{ title: '一刻', detail: '长'.repeat(61), from: { conversationId: id, messageId: user.id } }, 400, /最多 60 个字/],
    [{ title: '一刻', detail: '我的手机号是13812345678', from: { conversationId: id, messageId: reply.id } }, 400, /为了安全/],
    [{ title: '一刻', from: { conversationId: id, messageId: 'm_not_here' } }, 404, /不在了/],
    [{ title: '一刻', from: { conversationId: randomUUID(), messageId: reply.id } }, 404, /不在了/],
    [{ title: '一刻', from: { conversationId: id, messageId: 'bad id!' } }, 400, /标识不对/],
    [{ title: '一刻', from: { conversationId: id } }, 400, /标识不对/],
  ]) { const result = await f.post('/api/moments/add', body); assert.equal(result.status, status, JSON.stringify(body)); assert.match(result.body.error, pattern); }
  // 还没说完的（正在生成、停下来的）不能记。
  store.sql("UPDATE messages SET status='stopped' WHERE id=?").run(reply.id);
  const unfinished = await f.post('/api/moments/add', { title: '没说完', from: { conversationId: id, messageId: reply.id } });
  assert.equal(unfinished.status, 409); assert.match(unfinished.body.error, /还没说完/);
  store.sql("UPDATE messages SET status='done' WHERE id=?").run(reply.id);
  // 删掉以后可以再记；对话删掉以后，时间线上写着来源对话已经不在了。
  assert.equal((await f.post('/api/moments/delete', { id: item.id })).status, 200);
  const back = await f.post('/api/moments/add', { title: '论文交上去了', from: { conversationId: id, messageId: reply.id } });
  assert.equal(back.status, 200); assert.equal(back.body.items.filter(entry => entry.messageId === reply.id).length, 1);
  // 电脑的时钟往回调过（那条消息看起来比服务的“现在”还晚）：照样记，日子还是那条消息的日子。
  assert.equal((await f.post('/api/moments/delete', { id: back.body.items.find(entry => entry.messageId === user.id).id })).status, 200);
  const ahead = clock + 2 * 86400000; store.sql('UPDATE messages SET created_at=? WHERE id=?').run(ahead, user.id);
  const later = await f.post('/api/moments/add', { title: '我交论文的那天', from: { conversationId: id, messageId: user.id } });
  assert.equal(later.status, 200, JSON.stringify(later.body)); assert.equal(later.body.items.find(entry => entry.messageId === user.id).date, localDay(ahead));
  assert.equal((await f.post('/api/sessions/delete', { sessionId: id })).status, 200);
  const after = (await f.get('/api/moments')).body.items.filter(entry => entry.source === 'message');
  assert.equal(after.length, 2); assert(after.every(entry => entry.from.exists === false && entry.from.title === ''), JSON.stringify(after.map(entry => entry.from)));
  assert.equal((await f.post('/api/moments/add', { title: '对话没了', from: { conversationId: id, messageId: user.id } })).status, 404);
});

test('an old data/moments.json without moments from messages reads as before, and one written now reads back the same', async () => {
  const directory = await mkdtemp(path.join(root, 'moments-compat-')), file = path.join(directory, 'moments.json');
  try {
    const old = { version: 1, moments: [{ id: 'mo00000001', key: 'manual:mo00000001', kind: 'manual', at: at('2026-10-01'), title: '一起看了流星雨', detail: '许了一个愿', source: { type: 'manual' }, hidden: false, createdAt: at('2026-10-01'), recalledAt: null }, { id: 'mo00000002', key: 'good-news:m1', kind: 'good-news', at: at('2026-10-02'), title: '面试通过了', detail: '', source: { type: 'memory', memoryId: 'm1', conversationId: 'c_old_one' }, hidden: false, createdAt: 1, recalledAt: null }], removed: ['manual:mo00000009'], recall: null, backfilledAt: 1 };
    await writeFile(file, JSON.stringify(old));
    const store = createMomentStore(file), view = momentsView(await store.read(), { conversationOf: id => id === 'c_old_one' ? { title: '那天的聊天' } : null });
    assert.deepEqual(view.items.map(item => [item.title, item.source, item.conversationId ?? null, item.messageId ?? null, item.from ?? null]), [['一起看了流星雨', 'manual', null, null, null], ['面试通过了', 'memory', 'c_old_one', null, { title: '那天的聊天', exists: true }]]);
    await store.add({ title: '从消息记的', detail: '', from: { conversationId: 'c_new_one', messageId: 'm_reply_1', at: at('2026-10-03') } }, at('2026-10-04'));
    const written = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(written.moments.map(item => item.key), ['manual:mo00000001', 'good-news:m1', 'message:m_reply_1']); assert.deepEqual(written.removed, ['manual:mo00000009']);
    assert.deepEqual(momentsView(await createMomentStore(file).read()).items.map(item => item.date), ['2026-10-01', '2026-10-02', '2026-10-03']);
    await assert.rejects(store.add({ title: '再记一次', from: { conversationId: 'c_new_one', messageId: 'm_reply_1', at: at('2026-10-03') } }, at('2026-10-04')), { status: 409 });
    await assert.rejects(store.add({ title: '时刻不对', from: { conversationId: 'c_new_one', messageId: 'm_reply_2', at: -1 } }, at('2026-10-04')), { status: 400 });
    // 消息看起来比现在还晚（电脑的时钟往回调过）：照样记，日子是那条消息的日子。
    assert.equal((await store.add({ title: '时钟调过', from: { conversationId: 'c_new_one', messageId: 'm_reply_2', at: at('2026-10-09') } }, at('2026-10-04'))).at, at('2026-10-09'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('before an upgrade data/moments.json is copied as it is, and the manifest names it without its content', async t => {
  const directory = await mkdtemp(path.join(root, 'moments-backup-'));
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  const target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  const body = '{"version":1,"moments":[{"id":"mo00000001","key":"manual:mo00000001","kind":"manual","at":1,"title":"synthetic-moment-title","detail":"","source":{"type":"manual"},"hidden":false,"createdAt":1,"recalledAt":null}],"removed":[],"recall":null,"backfilledAt":1}\n';
  await writeFile(path.join(target, 'data', 'moments.json'), body);
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['moments.json']);
  assert.equal(await readFile(path.join(backupDir, 'moments.json'), 'utf8'), body);
  assert.equal(JSON.stringify(manifest).includes('synthetic-moment-title'), false);
});
