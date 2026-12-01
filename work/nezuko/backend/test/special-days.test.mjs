import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { buildSystemContext } from '../memory.mjs';
import { greetingRequest, GREETING_SYSTEM_PREFIX } from '../greeting.mjs';
import { lunarDate, qingmingDay, festivalsOn, parseBirthday, birthdayFrom, isBirthdayOn, anniversaryOn, specialDaysOn, specialDayLine, publicSpecialDays, specialGreetingRule, FESTIVALS } from '../special-days.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { GREETINGS } from './greeting-mock.mjs';

// 特别的日子：节日（农历用 Intl 换算，闰月不算，除夕是正月初一的前一天）、清明、用户的生日（从记忆里认）、认识纪念日、她的生日，
// 撞在一起时的顺序，以及开场问候、每轮系统提示和 GET /api/today 怎么用它们。服务层的测试用进程里传入的时钟（createNezukoServer 的 now），
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const day = iso => { const [year, month, date] = iso.split('-').map(Number); return { year, month, day: date }; };
const at = (iso, time = '20:00') => new Date(`${iso}T${time}:00`);
// 一年里每个节日的日期（M/D），按日期排。
function festivalsOf(year) {
  const found = {};
  for (let time = Date.UTC(year, 0, 1); time < Date.UTC(year + 1, 0, 1); time += 86400000) {
    const date = new Date(time), civil = { year, month: date.getUTCMonth() + 1, day: date.getUTCDate() };
    for (const id of festivalsOn(civil)) (found[id] ||= []).push(`${civil.month}/${civil.day}`);
  }
  return Object.fromEntries(Object.entries(found).map(([id, dates]) => [id, dates.join(',')]));
}

test('lunar festivals over several years: leap-month years, years whose last month has 29 days, and the months ICU gets wrong', () => {
  // 官方公布的日期。2023 年闰二月、2025 年闰六月、2028 年闰五月；2025–2029 年腊月只有 29 天，没有年三十；
  // 2027、2030 年的春节 Intl 自己会算成 2 月 7 日和 2 月 2 日（新月离北京时间午夜只有几分钟），这里要是官方的 2 月 6 日和 2 月 3 日。
  const expected = {
    2023: { eve: '1/21', spring: '1/22', lantern: '2/5', dragonboat: '6/22', qixi: '8/22', midautumn: '9/29' },
    2024: { eve: '2/9', spring: '2/10', lantern: '2/24', dragonboat: '6/10', qixi: '8/10', midautumn: '9/17' },
    2025: { eve: '1/28', spring: '1/29', lantern: '2/12', dragonboat: '5/31', qixi: '8/29', midautumn: '10/6' },
    2026: { eve: '2/16', spring: '2/17', lantern: '3/3', dragonboat: '6/19', qixi: '8/19', midautumn: '9/25' },
    2027: { eve: '2/5', spring: '2/6', lantern: '2/20', dragonboat: '6/9', qixi: '8/8', midautumn: '9/15' },
    2028: { eve: '1/25', spring: '1/26', lantern: '2/9', dragonboat: '5/28', qixi: '8/26', midautumn: '10/3' },
    2029: { eve: '2/12', spring: '2/13', lantern: '2/27', dragonboat: '6/16', qixi: '8/16', midautumn: '9/22' },
    2030: { eve: '2/2', spring: '2/3', lantern: '2/17', dragonboat: '6/5', qixi: '8/5', midautumn: '9/12' },
  };
  for (const [year, dates] of Object.entries(expected)) {
    const found = festivalsOf(Number(year));
    for (const [id, date] of Object.entries(dates)) assert.equal(found[id], date, `${year} ${FESTIVALS[id].name}`);
    // 阳历的节日每年都在，每个节日一年只有一天。
    assert.deepEqual([found.newyear, found.valentine, found.national, found.christmas, found.yearend], ['1/1', '2/14', '10/1', '12/25', '12/31'], year);
    assert.equal(Object.keys(found).length, 12, `${year}: ${JSON.stringify(found)}`);
  }
  // 除夕按“正月初一的前一天”：有年三十的年份是三十，腊月只有 29 天的年份是二十九。
  assert.deepEqual(lunarDate(day('2024-02-09')), { month: 12, day: 30, leap: false });
  for (const iso of ['2025-01-28', '2026-02-16', '2027-02-05', '2028-01-25', '2029-02-12']) assert.deepEqual(lunarDate(day(iso)), { month: 12, day: 29, leap: false }, iso);
  // 2026 年的几个节日（上一个会话核对过的）和它们的农历。
  assert.deepEqual(lunarDate(day('2026-02-17')), { month: 1, day: 1, leap: false });
  assert.deepEqual(lunarDate(day('2026-09-25')), { month: 8, day: 15, leap: false });
  // 闰月里的日子不算节日：2028 年、2009 年的闰五月初五，2052 年的闰八月十五，2025 年的闰六月。
  for (const [iso, month, date] of [['2028-06-27', 5, 5], ['2009-06-27', 5, 5], ['2052-10-07', 8, 15], ['2025-07-25', 6, 1]]) {
    assert.deepEqual(lunarDate(day(iso)), { month, day: date, leap: true }, iso);
    assert.deepEqual(festivalsOn(day(iso)), [], iso);
  }
  assert.deepEqual(festivalsOn(day('2028-05-28')), ['dragonboat'], 'the regular fifth month still has its Dragon Boat day');
  // ICU 算错初一的其他月份也按官方的：2012 年七夕是 8 月 23 日，2018 年十月初一是 11 月 8 日，2030 年 2 月 2 日是腊月三十。
  assert.deepEqual(festivalsOn(day('2012-08-23')), ['qixi']); assert.deepEqual(festivalsOn(day('2012-08-24')), []);
  assert.deepEqual(lunarDate(day('2018-11-08')), { month: 10, day: 1, leap: false }); assert.deepEqual(lunarDate(day('2018-11-07')), { month: 9, day: 30, leap: false });
  assert.deepEqual(lunarDate(day('2030-02-02')), { month: 12, day: 30, leap: false }); assert.deepEqual(lunarDate(day('2027-02-06')), { month: 1, day: 1, leap: false });
  assert.deepEqual(lunarDate(day('2027-03-07')), { month: 1, day: 30, leap: false }, 'the corrected first month runs to its thirtieth day');
});

test('Qingming falls on the day of the solar term: April 4 or 5, and several festivals can share a day', () => {
  // 2000–2030 年的清明（和按太阳视黄经算出的北京时间日期一致）。
  const days = { 2000: 4, 2001: 5, 2002: 5, 2003: 5, 2004: 4, 2005: 5, 2006: 5, 2007: 5, 2008: 4, 2009: 4, 2010: 5, 2011: 5, 2012: 4, 2013: 4, 2014: 5, 2015: 5, 2016: 4, 2017: 4, 2018: 5, 2019: 5, 2020: 4, 2021: 4, 2022: 5, 2023: 5, 2024: 4, 2025: 4, 2026: 5, 2027: 5, 2028: 4, 2029: 4, 2030: 5 };
  for (const [year, date] of Object.entries(days)) {
    assert.equal(qingmingDay(Number(year)), date, year);
    assert.deepEqual(festivalsOn({ year: Number(year), month: 4, day: date }), ['qingming'], year);
    assert.deepEqual(festivalsOn({ year: Number(year), month: 4, day: date === 4 ? 5 : 4 }), [], year);
  }
  assert.equal(qingmingDay(1949), 0); assert.equal(qingmingDay(2100), 0);
  // 撞在一起的节日按节日表的顺序都算上。
  assert.deepEqual(festivalsOn(day('2020-10-01')), ['midautumn', 'national'], '2020: the Mid-Autumn Festival on National Day');
  assert.deepEqual(festivalsOn(day('2014-02-14')), ['lantern', 'valentine']);
  assert.deepEqual(festivalsOn(day('2010-02-14')), ['spring', 'valentine']);
  assert.deepEqual(festivalsOn(day('2026-09-30')), [], 'an ordinary day');
});

test('the user birthday is read from memory in many ways of writing it, and only when it is the user own', () => {
  const solar = (month, date) => ({ calendar: 'solar', month, day: date }), lunar = (month, date) => ({ calendar: 'lunar', month, day: date });
  const cases = [
    ['生日是3月5日', solar(3, 5)], ['生日是3.5', solar(3, 5)], ['生日：三月五号', solar(3, 5)], ['生日是农历八月初三', lunar(8, 3)],
    ['生日 3/5', solar(3, 5)], ['生日是12.28', solar(12, 28)], ['1998年3月5日出生', solar(3, 5)], ['生日：1998-03-05', solar(3, 5)], ['生日是 1998.3.5', solar(3, 5)],
    ['生日是十一月二十一日', solar(11, 21)], ['生日是十二月三十一号', solar(12, 31)], ['生日：１２月２８日', solar(12, 28)], ['生日2月29日', solar(2, 29)],
    ['生日是阴历腊月二十', lunar(12, 20)], ['生日是冬月初八', lunar(11, 8)], ['生日是正月十五', lunar(1, 15)], ['生日是3月初五', lunar(3, 5)],
    ['生日是八月十五（农历）', lunar(8, 15)], ['生日是十一月廿三，过农历', lunar(11, 23)], ['生日是农历三十号，八月', null],
    ['生日是阳历3月5日，农历二月初七', solar(3, 5)], ['生日是农历二月初七，阳历3月5日', lunar(2, 7)],
    ['生日是二月三十号', null], ['生日是13月5日', null], ['生日在夏天', null], ['生日快到了', null], ['喜欢3.5寸的软盘', null],
    ['妈妈的生日是5月1日', null], ['和姐姐同一天生日，都是5月1日', null], ['养的猫生日是6月1日', null],
    ['名字叫小葵，生日是3月5日，和妈妈同一天', solar(3, 5)],
  ];
  for (const [text, want] of cases) assert.deepEqual(parseBirthday(text), want, text);
  // 从记忆里找：只看“个人信息”，最近更新的那条优先；认不出来的跳过；原文带回去（问候的要求里要用）。
  const items = [
    { id: 'm00000001', category: 'relation', content: '妈妈的生日是5月1日', updatedAt: 5 },
    { id: 'm00000002', category: 'event', content: '生日是6月6日', updatedAt: 6 },
    { id: 'm00000003', category: 'identity', content: '生日是农历八月初三', updatedAt: 3 },
    { id: 'm00000004', category: 'identity', content: '生日快到了', updatedAt: 9 },
    { id: 'm00000005', category: 'identity', content: '名字叫小葵', updatedAt: 10 },
  ];
  assert.deepEqual(birthdayFrom(items), { calendar: 'lunar', month: 8, day: 3, text: '生日是农历八月初三' });
  assert.deepEqual(birthdayFrom([...items, { id: 'm00000006', category: 'identity', content: '生日是3月5日', updatedAt: 20 }]), { calendar: 'solar', month: 3, day: 5, text: '生日是3月5日' });
  assert.equal(birthdayFrom(items.filter(item => item.category !== 'identity')), null, 'only personal information counts');
  assert.equal(birthdayFrom([]), null); assert.equal(birthdayFrom(null), null);
});

test('whether a birthday is today: leap-day birthdays, lunar birthdays in short months, and leap months', () => {
  assert.equal(isBirthdayOn({ calendar: 'solar', month: 3, day: 5 }, day('2027-03-05')), true);
  assert.equal(isBirthdayOn({ calendar: 'solar', month: 3, day: 5 }, day('2027-03-06')), false);
  // 2 月 29 日的生日：平年在 2 月 28 日过，闰年照常。
  assert.equal(isBirthdayOn({ calendar: 'solar', month: 2, day: 29 }, day('2027-02-28')), true);
  assert.equal(isBirthdayOn({ calendar: 'solar', month: 2, day: 29 }, day('2028-02-28')), false);
  assert.equal(isBirthdayOn({ calendar: 'solar', month: 2, day: 29 }, day('2028-02-29')), true);
  // 农历八月初三：2026 年是 9 月 13 日。
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 8, day: 3 }, day('2026-09-13')), true);
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 8, day: 3 }, day('2026-09-14')), false);
  // 腊月三十的生日：2026 年腊月只有 29 天，就在二十九（2 月 16 日）过；2024 年有三十。
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 12, day: 30 }, day('2026-02-16')), true);
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 12, day: 30 }, day('2026-02-15')), false);
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 12, day: 30 }, day('2024-02-09')), true);
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 12, day: 30 }, day('2024-02-08')), false);
  // 闰月不算：2025 年的六月十五是 7 月 9 日，闰六月十五（8 月 8 日）不是。
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 6, day: 15 }, day('2025-07-09')), true);
  assert.equal(isBirthdayOn({ calendar: 'lunar', month: 6, day: 15 }, day('2025-08-08')), false);
  assert.equal(isBirthdayOn(null, day('2025-08-08')), false);
});

test('anniversaries count from the first conversation: a month, 100 days, half a year, a year, then every year', () => {
  const first = day('2026-08-30'), label = iso => anniversaryOn(first, day(iso))?.label || null;
  assert.equal(label('2026-09-30'), '认识满一个月');
  assert.equal(label('2026-12-08'), '认识满 100 天', 'a hundred days after the first day');
  assert.equal(label('2027-02-28'), '认识满半年', 'August 30 plus six months is the last day of February');
  assert.equal(label('2027-08-30'), '认识一周年'); assert.equal(label('2028-08-30'), '认识两周年'); assert.equal(label('2036-08-30'), '认识十周年'); assert.equal(label('2037-08-30'), '认识 11 周年');
  for (const iso of ['2026-08-30', '2026-08-31', '2026-10-30', '2026-12-07', '2026-12-09', '2027-03-02', '2027-08-29', '2025-08-30']) assert.equal(label(iso), null, iso);
  // 1 月 31 日往后一个月是 2 月的最后一天；2 月 29 日往后一年是 2 月 28 日。
  assert.equal(anniversaryOn(day('2026-01-31'), day('2026-02-28'))?.label, '认识满一个月');
  assert.equal(anniversaryOn(day('2028-02-29'), day('2029-02-28'))?.label, '认识一周年');
  assert.equal(anniversaryOn(day('2028-02-29'), day('2032-02-29'))?.label, '认识四周年');
  assert.equal(anniversaryOn(null, day('2026-09-30')), null);
});

test('days that fall together are all named, in the order: the user birthday, the anniversary, her birthday, festivals', () => {
  const birthday = { calendar: 'lunar', month: 8, day: 15, text: '生日是农历八月十五' };
  const midAutumn = specialDaysOn({ now: at('2026-09-25'), birthday, since: at('2026-08-25', '10:00').getTime() });
  assert.equal(midAutumn.date, '2026-09-25');
  assert.deepEqual(midAutumn.days.map(item => item.kind + ':' + item.id), ['birthday:birthday', 'anniversary:month', 'festival:midautumn']);
  assert.equal(specialDayLine(midAutumn.days), '今天是用户的生日，也是你和用户认识满一个月的日子，也是中秋节。');
  assert.deepEqual(publicSpecialDays(midAutumn), { date: '2026-09-25', text: '今天是你的生日，也是我们认识满一个月的日子，也是中秋节', days: [
    { kind: 'birthday', id: 'birthday', label: '你的生日', short: '你的生日' },
    { kind: 'anniversary', id: 'month', label: '我们认识满一个月的日子', short: '认识满一个月' },
    { kind: 'festival', id: 'midautumn', label: '中秋节', short: '中秋节' }] });
  assert.doesNotMatch(JSON.stringify(publicSpecialDays(midAutumn)), /农历八月十五/, 'the page does not get the memory text');
  const december = specialDaysOn({ now: at('2026-12-28'), birthday: { calendar: 'solar', month: 12, day: 28, text: '生日是12月28日' }, since: at('2025-12-28').getTime() });
  assert.deepEqual(december.days.map(item => item.kind), ['birthday', 'anniversary', 'her-birthday']);
  assert.equal(specialDayLine(december.days), '今天是用户的生日，也是你和用户认识一周年的日子，也是你（祢豆子）自己的生日。');
  // 平常的日子：什么都没有，说法也是空的。第一段对话就在今天、生日不是今天，都不算。
  const plain = specialDaysOn({ now: at('2026-09-16'), birthday, since: at('2026-09-16', '08:00').getTime() });
  assert.deepEqual(plain, { date: '2026-09-16', days: [] });
  assert.equal(specialDayLine(plain.days), ''); assert.deepEqual(publicSpecialDays(plain), { date: '2026-09-16', days: [], text: '' });
  assert.equal(specialGreetingRule([], 'human'), '');
  assert.deepEqual(specialDaysOn({ now: at('2026-12-28') }).days, [{ kind: 'her-birthday', id: 'her-birthday' }]);
});

test('the greeting on a special day is asked to say it in the current persona, without inventing; otherwise the prompt is as before', async () => {
  const days = specialDaysOn({ now: at('2026-09-25'), birthday: { calendar: 'solar', month: 9, day: 25, text: '生日是9月25日' }, since: at('2026-08-25').getTime() }).days;
  const human = specialGreetingRule(days, 'human'), demon = specialGreetingRule(days, 'demon');
  assert(human.startsWith('今天是特别的日子：用户的生日，也是你和用户认识满一个月的日子，也是中秋节。这次打招呼就说这件事，下面几件都要说到，按这个顺序'), human);
  assert.match(human, /- 对方的生日：长期记忆里记着“生日是9月25日”。祝对方生日快乐。/);
  assert.match(human, /- 你们认识满一个月：你们的第一段对话是在2026年8月25日。/);
  assert.match(human, /- 中秋节：赏月、吃月饼、家人团圆。/);
  assert.match(human, /人类时期的样子说：好好说话/); assert.match(demon, /鬼时期的样子说：只说几个字，用括号写动作，可以来一声“嗯嗯！”/);
  for (const rule of [human, demon]) assert.match(rule, /对方今天怎么过、在做什么、收到了什么，记忆里没有的一概不说/);
  const one = specialGreetingRule(specialDaysOn({ now: at('2026-04-05') }).days, 'human');
  assert.match(one, /^今天是特别的日子：清明节。这次打招呼就说这件事，还是一两句：/); assert.match(one, /不说“快乐”/);
  assert.match(specialGreetingRule(specialDaysOn({ now: at('2026-12-28') }).days, 'demon'), /- 你自己的生日（12 月 28 日）：/);
  // 问候请求：有 special 时接在打招呼的规则后面，不给说起的方向；平常的问候和原来一模一样。
  const context = await buildSystemContext({ store: null, now: at('2026-09-25'), today: specialDayLine(days) });
  const special = greetingRequest({ persona: 'human', context, recent: ['你来啦。'], special: human });
  assert(special.systemPrompt.startsWith(GREETING_SYSTEM_PREFIX + '：')); assert(special.systemPrompt.includes(human)); assert.doesNotMatch(special.systemPrompt, /这次可以从/);
  assert(special.systemPrompt.indexOf(human) < special.systemPrompt.indexOf('最近几次打招呼说过'), 'the recent greetings still come last');
  assert.match(special.systemPrompt, /以这个时间为准。今天是用户的生日，也是你和用户认识满一个月的日子，也是中秋节。/);
  const plain = { persona: 'demon', context: '当前本机时间：2026年9月16日 星期三 20:00（Asia/Shanghai，UTC+08:00）。', recent: ['a'], angle: '现在是什么时候' };
  assert.deepEqual(greetingRequest({ ...plain, special: '' }), greetingRequest(plain));
  assert.doesNotMatch(greetingRequest(plain).systemPrompt, /特别的日子/);
  // 系统提示里时间那一行：特别的日子补一句，平常和原来一样。
  const now = at('2026-09-25', '09:05');
  assert.equal(await buildSystemContext({ store: null, now, today: '' }), await buildSystemContext({ store: null, now }));
  assert.match(await buildSystemContext({ store: null, now, today: '今天是中秋节。' }), /^当前本机时间：2026年9月25日 星期五 09:05（[^\n]*）。说到今天、明天、星期几、几点、还有多久这类时间时，以这个时间为准。今天是中秋节。$/);
});

// ---- 服务 ----
async function fixture(t, extra = '', clock = null) {
  const directory = await mkdtemp(path.join(root, 'special-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>special days test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  // 她自己的小日子（HER_LIFE）关着：不然平常日子的问候可能随机从小日子说起，这里核对的是说起的方向。
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\n${extra}`);
  const f = { directory, mock, configPath, clock: clock ? { value: clock } : null };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), ...(f.clock ? { now: () => f.clock.value } : {}) });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async (route, headers = f.headers) => { const response = await fetch(f.url + route, { headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.greet = async () => (await f.post('/api/greeting', { sessionId: randomUUID() })).body;
  f.again = () => { f.app.application.lastGreetingAt = 0; };
  f.chat = async (id, message, count) => {
    assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message })).status, 202);
    for (let n = 0; n < 600; n++) { const view = (await f.get('/api/sessions/' + id)).body; if (!view.busy && view.messages?.length === count && view.messages.at(-1).status === 'done') return view; await delay(25); }
    throw new Error('the run did not settle');
  };
  f.system = () => String(f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content);
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('GET /api/today tells the page what today is, by the local date; it needs a login and the page token', async t => {
  const f = await fixture(t, '', at('2026-09-16'));
  assert.equal((await f.get('/api/today', {})).status, 401);
  assert.equal((await f.get('/api/today', { Cookie: f.headers.Cookie })).status, 403);
  // now 是服务的时钟（毫秒），页面里的倒计时跟着它走；lunar 是今天的农历，页面背景的月亮按它画月相。
  assert.deepEqual((await f.get('/api/today')).body, { date: '2026-09-16', days: [], text: '', now: at('2026-09-16').getTime(), lunar: { month: 8, day: 6, leap: false } });
  f.clock.value = at('2026-09-25', '23:59');
  assert.deepEqual((await f.get('/api/today')).body, { date: '2026-09-25', days: [{ kind: 'festival', id: 'midautumn', label: '中秋节', short: '中秋节' }], text: '今天是中秋节', now: at('2026-09-25', '23:59').getTime(), lunar: { month: 8, day: 15, leap: false } });
  f.clock.value = at('2026-12-28', '00:00');
  assert.equal((await f.get('/api/today')).body.text, '今天是我的生日');
  // 用户的生日来自记忆（个人信息）；记忆关着时不算。
  assert.equal((await f.post('/api/memory/add', { content: '生日是12月28日', category: 'identity' })).status, 200);
  assert.equal((await f.get('/api/today')).body.text, '今天是你的生日，也是我的生日');
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'off' } })).status, 200);
  assert.equal((await f.get('/api/today')).body.text, '今天是我的生日');
  // 纪念日：以历史里最早那段对话为准。
  f.app.application.store.createConversation({ title: '第一次聊天', createdAt: at('2026-11-28', '10:00').getTime() });
  f.app.application.store.createConversation({ title: '后来的聊天', createdAt: at('2026-12-01', '10:00').getTime() });
  assert.deepEqual((await f.get('/api/today')).body.days.map(item => item.label), ['我们认识满一个月的日子', '我的生日']);
});

test('on a special day the first greeting of the day says it and later ones are as usual; every chat turn is told the day', async t => {
  const f = await fixture(t, '', at('2026-09-25', '20:00'));
  const first = await f.greet();
  assert.equal(first.greeting.text, GREETINGS.human);
  let request = f.mock.greetingRequests.at(-1);
  assert.equal(request.special, '中秋节'); assert.match(request.system, /今天是特别的日子：中秋节。这次打招呼就说这件事/); assert.match(request.system, /- 中秋节：赏月、吃月饼、家人团圆。/);
  assert.doesNotMatch(request.system, /这次可以从/, 'no random opening on a special day');
  assert.match(request.system, /当前本机时间：2026年9月25日 星期五 20:00/);
  // 3 小时以后再打招呼：照常，不再专门说中秋（时间那一行里还是写着今天是中秋节）。
  f.again(); f.clock.value = at('2026-09-25', '23:30');
  await f.greet(); request = f.mock.greetingRequests.at(-1);
  assert.equal(request.special, ''); assert.match(request.system, /这次可以从/); assert.match(request.system, /以这个时间为准。今天是中秋节。/);
  // 第二天是平常的日子：什么都不说。
  f.again(); f.clock.value = at('2026-09-26', '09:00');
  await f.greet(); request = f.mock.greetingRequests.at(-1);
  assert.equal(request.special, ''); assert.doesNotMatch(request.system, /今天是/);
  // 聊天：系统提示里时间那一行后面补一句；平常的日子没有。
  f.clock.value = at('2026-09-25', '21:00');
  const id = randomUUID(); await f.chat(id, '晚上好', 2);
  assert.match(f.system(), /当前本机时间：2026年9月25日 星期五 21:00[^\n]*以这个时间为准。今天是中秋节。\n\n长期记忆/);
  f.clock.value = at('2026-09-26', '21:00'); await f.chat(id, '又是一天', 4);
  assert.match(f.system(), /以这个时间为准。\n\n长期记忆/); assert.doesNotMatch(f.system(), /今天是/);
});

test('the user birthday, the anniversary and a festival on one day: the greeting names them all in order, in the demon way', async t => {
  const f = await fixture(t, 'PERSONA=demon\n', at('2026-09-25', '19:00'));
  assert.equal((await f.post('/api/memory/add', { content: '生日是农历八月十五', category: 'identity' })).status, 200);
  f.app.application.store.createConversation({ title: '第一次聊天', createdAt: at('2026-08-25', '21:00').getTime() });
  await f.greet();
  const request = f.mock.greetingRequests.at(-1);
  assert.equal(request.special, '用户的生日，也是你和用户认识满一个月的日子，也是中秋节');
  assert.match(request.system, /下面几件都要说到，按这个顺序/); assert.match(request.system, /长期记忆里记着“生日是农历八月十五”/);
  assert.match(request.system, /你们的第一段对话是在2026年8月25日/); assert.match(request.system, /鬼时期的样子说：只说几个字/);
  assert.match(request.system, /- 个人信息：生日是农历八月十五/, 'the memory itself is in the context as before');
  // 一次失败的问候不算说过：下一次还是会说。
  f.mock.greeting.mode = 'fail'; f.again(); f.app.application.specialGreetedOn = '';
  assert.equal((await f.greet()).reason, 'failed'); assert.notEqual(f.app.application.specialGreetedOn, '2026-09-25');
  f.mock.greeting.mode = 'ok'; f.again();
  await f.greet(); assert.equal(f.mock.greetingRequests.at(-1).special, '用户的生日，也是你和用户认识满一个月的日子，也是中秋节');
});

test('with the greeting off a special day sends nothing, and nothing outside the process can change the date', async t => {
  const f = await fixture(t, 'GREETING=off\n', at('2026-10-01', '10:00'));
  assert.deepEqual(await f.greet(), { greeting: null, reason: 'off' }); assert.equal(f.mock.greetingRequests.length, 0);
  assert.equal((await f.get('/api/today')).body.text, '今天是国庆节', 'the page still gets the decoration');
  // 正式运行没有传 now：一律按本机时间。config.env 里写什么、设置接口提交什么都改不了日期。
  const g = await fixture(t, 'NOW=2026-09-25T20:00:00\nTODAY=2026-09-25\n');
  const local = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const before = local(new Date()), { body } = await g.get('/api/today'), after = local(new Date());
  assert([before, after].includes(body.date), JSON.stringify(body));
  assert.equal((await g.post('/api/settings', { changes: { NOW: '2026-09-25' } })).status, 400);
  assert(Math.abs(g.app.application.now().getTime() - Date.now()) < 1000);
});
