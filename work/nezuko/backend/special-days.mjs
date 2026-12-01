// 特别的日子：用户的生日（从长期记忆的“个人信息”里认出来）、和用户认识的纪念日（以历史里最早那段对话的日期为准）、
// 她自己的生日（12 月 28 日）和节日。日期一律按本机时间；农历用 Node 自带的 Intl 中国历法换算，不引入新库；清明按节气算。
// 这里只算“今天是什么日子”、拼给模型和页面的说法，不读写文件：开场问候（greeting.mjs）、每轮系统提示里时间那一行（memory.mjs 的
// buildSystemContext）和页面的装饰（GET /api/today）怎么用它，由 application.mjs 和 server.mjs 决定。

const pad = value => String(value).padStart(2, '0');
// 公历的一天：{year, month, day}，月份从 1 开始。now 按本机时间取年月日。
export const civilDate = (now = new Date()) => ({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() });
export const isoDate = ({ year, month, day }) => `${year}-${pad(month)}-${pad(day)}`;
const shift = ({ year, month, day }, days) => { const date = new Date(Date.UTC(year, month - 1, day + days)); return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }; };
const sameDay = (a, b) => a.year === b.year && a.month === b.month && a.day === b.day;
const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

// ---- 农历 ----
// 公历某一天的农历月日 {month, day, leap}。按那一天的正午（UTC）换算，结果和机器的时区无关；农历本身按中国的时间推算。
const LUNAR = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
const LUNAR_MONTHS = Object.freeze({ 正: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 冬: 11, 十二: 12, 腊: 12 });
function icuLunar({ year, month, day }) {
  const parts = {};
  for (const part of LUNAR.formatToParts(new Date(Date.UTC(year, month - 1, day, 12)))) parts[part.type] = part.value;
  const name = String(parts.month || ''), key = name.replace(/^闰/, '').replace(/月$/, '');
  return { month: /^\d+$/.test(key) ? Number(key) : LUNAR_MONTHS[key] || 0, day: Number(parts.day) || 0, leap: name.startsWith('闰') };
}
// Intl（ICU）推算新月的精度有限：新月落在北京时间午夜前后几分钟时，偶尔把初一算早或算晚一天，2027 年和 2030 年的春节就是这样。
// 下面是 2000–2100 年里这样的月份，[官方的初一, ICU 算的初一]，是和按 Meeus《天文算法》第 49 章算出的新月时刻（北京时间）逐月比出来的；
// 2057 年 9 月 28 日的新月离午夜只有几秒，算不准，照 ICU 的来。闰月的位置 2000–2062 年逐年核对过，都和 ICU 一致。
// 只在 ICU 的初一正好是表里那一天时才改，以后 ICU 算对了也不会改错。
const MONTH_FIXES = Object.freeze([['2012-08-17', '2012-08-18'], ['2018-11-08', '2018-11-07'], ['2027-02-06', '2027-02-07'], ['2030-02-03', '2030-02-02'], ['2070-03-12', '2070-03-13']]);
const fromIso = iso => { const [year, month, day] = iso.split('-').map(Number); return { year, month, day }; };
const daysBetween = (from, to) => Math.round((Date.UTC(to.year, to.month - 1, to.day) - Date.UTC(from.year, from.month - 1, from.day)) / 86400000);
export function lunarDate(date) {
  const found = icuLunar(date), iso = isoDate(date), start = isoDate(shift(date, 1 - found.day));
  for (const [official, icu] of MONTH_FIXES) {
    // ICU 把初一算晚了一天：官方的初一那天，ICU 还当成上个月的最后一天。
    if (iso >= official && iso < icu) return { ...icuLunar(fromIso(icu)), day: daysBetween(fromIso(official), date) + 1 };
    if (start !== icu) continue;
    // 这个月的日子按官方的初一重新数；ICU 把初一算早了一天时，它的“初一”其实是上个月的最后一天（三十）。
    const day = daysBetween(fromIso(official), date) + 1;
    if (day >= 1) return { ...found, day };
    const before = icuLunar(shift(date, -1));
    return { month: before.month, day: before.day + 1, leap: before.leap };
  }
  return found;
}

// 清明（太阳到达黄经 15°）在 4 月 4 日或 5 日。用节气的通用公式 [Y×0.2422+C]−[Y/4]：Y 是年份的后两位，C 在 21 世纪是 4.81、
// 20 世纪是 5.59。和按太阳视黄经算出的北京时间日期逐年核对过，1950–2099 年全部一致；这个范围以外返回 0，不算清明。
export function qingmingDay(year) {
  if (!Number.isInteger(year) || year < 1950 || year > 2099) return 0;
  const y = year % 100;
  return Math.floor(y * 0.2422 + (year >= 2000 ? 4.81 : 5.59)) - Math.floor(y / 4);
}

// ---- 节日 ----
// 名字，和开场问候里说起它时的提示。阳历的按月日；农历的按正月初一这样的月日，闰月里的日子不算；除夕是正月初一的前一天
// （腊月有时只有 29 天，不能找“腊月三十”）；清明按节气。几个节日撞在同一天时按这里的顺序。
export const FESTIVALS = Object.freeze({
  newyear: { name: '元旦', hint: '新年的第一天' },
  eve: { name: '除夕', hint: '大年夜，一家人团圆、守岁的日子' },
  spring: { name: '春节', hint: '过年了，可以拜个年' },
  lantern: { name: '元宵节', hint: '正月十五，吃汤圆、看花灯' },
  valentine: { name: '情人节', hint: '你把对方当成家人，轻轻提一句就好，不要说成恋人' },
  qingming: { name: '清明节', hint: '扫墓、怀念故去亲人的日子，语气安静温和一些，不说“快乐”' },
  dragonboat: { name: '端午节', hint: '吃粽子、赛龙舟' },
  qixi: { name: '七夕', hint: '牛郎织女相会的日子；你把对方当成家人，轻轻提一句就好' },
  midautumn: { name: '中秋节', hint: '赏月、吃月饼、家人团圆' },
  national: { name: '国庆节', hint: '国庆放假的日子' },
  christmas: { name: '圣诞节', hint: '轻松地提一句就好' },
  yearend: { name: '跨年夜', hint: '今年的最后一天，今晚跨年' },
});
export function festivalsOn(date) {
  const lunar = lunarDate(date), next = lunarDate(shift(date, 1)), found = new Set();
  const solar = (month, day) => date.month === month && date.day === day;
  const lunarDay = (month, day) => !lunar.leap && lunar.month === month && lunar.day === day;
  if (solar(1, 1)) found.add('newyear');
  if (!next.leap && next.month === 1 && next.day === 1) found.add('eve');
  if (lunarDay(1, 1)) found.add('spring');
  if (lunarDay(1, 15)) found.add('lantern');
  if (solar(2, 14)) found.add('valentine');
  if (date.month === 4 && date.day === qingmingDay(date.year)) found.add('qingming');
  if (lunarDay(5, 5)) found.add('dragonboat');
  if (lunarDay(7, 7)) found.add('qixi');
  if (lunarDay(8, 15)) found.add('midautumn');
  if (solar(10, 1)) found.add('national');
  if (solar(12, 25)) found.add('christmas');
  if (solar(12, 31)) found.add('yearend');
  return Object.keys(FESTIVALS).filter(id => found.has(id));
}

// ---- 生日 ----
export const HER_BIRTHDAY = Object.freeze({ month: 12, day: 28 });
// 一到三十一的中文数字（五、十二、二十一、廿三、卅、初八），也认阿拉伯数字；认不出来是 0。
const DIGITS = Object.freeze({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 });
function numberOf(text) {
  const value = String(text).replace(/^初/, '').replace(/^廿/, '二十').replace(/^卅/, '三十');
  if (/^\d{1,2}$/.test(value)) return Number(value);
  const match = value.match(/^([一二两三四五六七八九])?(十)?([一二三四五六七八九])?$/);
  if (!value || !match) return 0;
  const [, tens, ten, ones] = match;
  if (!ten) return ones ? 0 : DIGITS[tens] || 0;
  return (tens ? DIGITS[tens] : 1) * 10 + (ones ? DIGITS[ones] : 0);
}
const MONTH = '(正|冬|腊|十[一二]?|[一二三四五六七八九]|1[0-2]|0?[1-9])';
const DAY = '(初[一二三四五六七八九十]|[二三]?十[一二三四五六七八九]?|廿[一二三四五六七八九]?|卅|[一二三四五六七八九]|3[01]|[12]\\d|0?[1-9])';
// “3月5日”“三月五号”“农历八月初三”“1998年3月5日”（月份和日子可以是数字或中文），以及“3.5”“3/5”“1998-03-05”。
const WORD_DATE = new RegExp(`(?<!\\d)(?:\\d{2,4}年)?(闰)?${MONTH}月份?${DAY}(?!\\d)(?:日|号)?`, 'g');
const NUMBER_DATE = /(?<![\d.])(?:\d{4}[./\-年])?(1[0-2]|0?[1-9])[./\-](3[01]|[12]\d|0?[1-9])(?![\d.])/g;
const LUNAR_WORDS = /农历|阴历|旧历/, SOLAR_WORDS = /阳历|公历|新历|国历/;
// 说的是别人的生日（“妈妈的生日”“和姐姐同一天生日”）不算。
const OTHERS = /妈|爸|母亲|父亲|爷|奶|姥|外公|外婆|哥|姐|弟|妹|儿子|女儿|孩子|宝宝|老公|老婆|丈夫|妻子|对象|男友|女友|男朋友|女朋友|朋友|同学|同事|室友|老师|领导|猫|狗|宠物|他|她|它/;
// 一段话里的第一个日期：{calendar:'solar'|'lunar', month, day}。写着农历（或用正月、腊月、初几、廿几这些农历的叫法）就按农历，
// 写着阳历、公历就按阳历；同一段里有两个日期时，日期前面紧挨着的说法优先。日子超出那个月的天数（阳历按闰年算，农历最多三十）就不算。
function firstDate(clause, whole) {
  const found = [];
  for (const match of clause.matchAll(WORD_DATE)) found.push({ at: match.index, month: numberOf(LUNAR_MONTHS[match[2]] ?? match[2]), day: numberOf(match[3]), lunarNames: /^(正|冬|腊)$/.test(match[2]) || /^(初|廿|卅)/.test(match[3]) });
  for (const match of clause.matchAll(NUMBER_DATE)) found.push({ at: match.index, month: Number(match[1]), day: Number(match[2]), lunarNames: false });
  for (const item of found.sort((a, b) => a.at - b.at)) {
    const before = clause.slice(Math.max(0, item.at - 4), item.at);
    const lunar = LUNAR_WORDS.test(before) ? true : SOLAR_WORDS.test(before) ? false : item.lunarNames || LUNAR_WORDS.test(whole) && !SOLAR_WORDS.test(whole);
    if (item.month < 1 || item.month > 12 || item.day < 1 || item.day > (lunar ? 30 : daysInMonth(2024, item.month))) continue;
    return { calendar: lunar ? 'lunar' : 'solar', month: item.month, day: item.day };
  }
  return null;
}
// 从一条记忆里认出用户的生日：看写着“生日”“出生”的那一小句（逗号、句号之间）。认不出来返回 null。
export function parseBirthday(text) {
  const whole = String(text ?? '').replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\s+/g, '');
  for (const mention of whole.matchAll(/生日|出生|诞生/g)) {
    const start = Math.max(...['，', ',', '。', '；', ';', '！', '!', '？', '?'].map(mark => whole.lastIndexOf(mark, mention.index))) + 1;
    const rest = whole.slice(start), end = rest.search(/[，,。；;！!？?]/);
    const clause = end < 0 ? rest : rest.slice(0, end);
    if (OTHERS.test(whole.slice(start, mention.index))) continue;
    const date = firstDate(clause, whole);
    if (date) return date;
  }
  return null;
}
// 长期记忆里用户的生日：“个人信息”一类里写着生日的那条（最近更新的优先）。{calendar, month, day, text}，text 是那条记忆的原文。
export function birthdayFrom(items = []) {
  const candidates = (Array.isArray(items) ? items : []).filter(item => item?.category === 'identity' && typeof item.content === 'string' && /生日|出生|诞生/.test(item.content));
  for (const item of candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    const date = parseBirthday(item.content);
    if (date) return { ...date, text: item.content };
  }
  return null;
}
const isLeapYear = year => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
// 生日是不是这一天。阳历 2 月 29 日的生日，平年在 2 月 28 日过；农历按那个月的日子，闰月不算，这个月没有生日那天（小月没有三十）时在月底那天过。
export function isBirthdayOn(birthday, date) {
  if (!birthday) return false;
  if (birthday.calendar === 'lunar') {
    const lunar = lunarDate(date);
    if (lunar.leap || lunar.month !== birthday.month) return false;
    return lunar.day === birthday.day || birthday.day > lunar.day && lunarDate(shift(date, 1)).day === 1;
  }
  if (date.month !== birthday.month) return false;
  return date.day === birthday.day || birthday.month === 2 && birthday.day === 29 && date.day === 28 && !isLeapYear(date.year);
}

// ---- 认识纪念日 ----
// 从第一段对话那天算起：满一个月、满 100 天、满半年、满一年，之后每满一年。满几个月、几年按日历往后数，那个月没有这一天时
// （比如 1 月 31 日往后一个月）取那个月的最后一天；满 100 天是往后数 100 天（第一天算第 0 天）。
const YEARS = ['', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十'];
export function anniversaryOn(first, date) {
  if (!first || !date) return null;
  const plusMonths = count => { const total = first.month - 1 + count, year = first.year + Math.floor(total / 12), month = total % 12 + 1; return { year, month, day: Math.min(first.day, daysInMonth(year, month)) }; };
  if (sameDay(plusMonths(1), date)) return { id: 'month', label: '认识满一个月' };
  if (sameDay(shift(first, 100), date)) return { id: 'days100', label: '认识满 100 天' };
  if (sameDay(plusMonths(6), date)) return { id: 'halfyear', label: '认识满半年' };
  const years = date.year - first.year;
  if (years >= 1 && sameDay(plusMonths(12 * years), date)) return { id: `year${years}`, years, label: `认识${years < YEARS.length ? YEARS[years] : ' ' + years + ' '}周年` };
  return null;
}

// ---- 今天 ----
// 今天的特别日子，按用户的生日、纪念日、她的生日、节日的顺序：{date:'2026-09-25', days:[…]}。birthday 来自 birthdayFrom；
// since 是历史里最早那段对话的时间（毫秒），没有对话时不算纪念日。
export const SPECIAL_KINDS = Object.freeze(['birthday', 'anniversary', 'her-birthday', 'festival']);
export function specialDaysOn({ now = new Date(), birthday = null, since = null } = {}) {
  const today = civilDate(now), days = [];
  if (isBirthdayOn(birthday, today)) days.push({ kind: 'birthday', id: 'birthday', source: birthday.text || '' });
  const first = Number.isSafeInteger(since) && since > 0 ? civilDate(new Date(since)) : null;
  const anniversary = first && anniversaryOn(first, today);
  if (anniversary) days.push({ kind: 'anniversary', id: anniversary.id, label: anniversary.label, since: isoDate(first) });
  if (today.month === HER_BIRTHDAY.month && today.day === HER_BIRTHDAY.day) days.push({ kind: 'her-birthday', id: 'her-birthday' });
  for (const id of festivalsOn(today)) days.push({ kind: 'festival', id });
  return { date: isoDate(today), days };
}
// 三种说法：page 是页面上她自己的口吻（“今天是你的生日”），model 是给模型的（“今天是用户的生日”），short 是状态小字里的短说法。
function words(day) {
  if (day.kind === 'birthday') return { page: '你的生日', model: '用户的生日', short: '你的生日' };
  if (day.kind === 'anniversary') return { page: `我们${day.label}的日子`, model: `你和用户${day.label}的日子`, short: day.label };
  if (day.kind === 'her-birthday') return { page: '我的生日', model: '你（祢豆子）自己的生日', short: '我的生日' };
  const name = FESTIVALS[day.id]?.name || '';
  return { page: name, model: name, short: name };
}
// 每轮系统提示里时间那一行后面补的一句，例如“今天是用户的生日，也是中秋节。”；不是特别的日子时是空的。
export const specialDayLine = days => days.length ? `今天是${days.map(day => words(day).model).join('，也是')}。` : '';
// 给页面的：{date, days:[{kind,id,label,short}], text:'今天是中秋节'}，不带记忆的原文。
export function publicSpecialDays({ date, days }) {
  const list = days.map(day => ({ kind: day.kind, id: day.id, label: words(day).page, short: words(day).short }));
  return { date, days: list, text: list.length ? '今天是' + list.map(day => day.label).join('，也是') : '' };
}
const chineseDate = iso => { const [year, month, day] = String(iso).split('-').map(Number); return `${year}年${month}月${day}日`; };
// 特别的日子里当天第一次开场问候的要求：就说这件事，几件撞在一起时按顺序都说到；按当前人设的口吻；不编造记忆里没有的事。
export function specialGreetingRule(days, persona) {
  if (!days?.length) return '';
  const lines = days.map(day => {
    if (day.kind === 'birthday') return `- 对方的生日：长期记忆里记着“${day.source}”。祝对方生日快乐。`;
    if (day.kind === 'anniversary') return `- 你们${day.label}：你们的第一段对话是在${chineseDate(day.since)}。可以说说你很高兴认识对方。`;
    if (day.kind === 'her-birthday') return '- 你自己的生日（12 月 28 日）：可以开心地、有点害羞地告诉对方。';
    return `- ${FESTIVALS[day.id].name}：${FESTIVALS[day.id].hint}。`;
  });
  return [
    `今天是特别的日子：${days.map(day => words(day).model).join('，也是')}。这次打招呼就说这件事${days.length > 1 ? '，下面几件都要说到，按这个顺序' : ''}，还是一两句：`,
    ...lines,
    persona === 'demon' ? '用你鬼时期的样子说：只说几个字，用括号写动作，可以来一声“嗯嗯！”。' : '用你人类时期的样子说：好好说话，口语、温柔。',
    '只说今天是什么日子和你的心意；对方今天怎么过、在做什么、收到了什么，记忆里没有的一概不说。',
  ].join('\n');
}
