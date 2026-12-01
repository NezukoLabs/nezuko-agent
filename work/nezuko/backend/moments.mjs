// 我们的回忆：小本子第四页按时间排成一条线的、你们一起走过的时刻。
// 种类：第一次见面（最早那段对话，或者第一次见面的引导做完时，取早的那个）、认识满 100 天 / 半年 / 一年（之后每满一年）、你的生日和一起过的节日
// （当天有聊天的才算）、第一次陪你专注和专注累计到 10 次、10 小时这类里程碑、第一次道晚安、记忆里值得纪念的好消息（每轮整理记忆时模型标出来的；
// 以前的记忆按几个保守的说法认），以及你在小本子里手动“记下这一刻”。
// 这些都从已有的记录里认出来（detectMoments，纯函数）：应用库里的对话和消息时间、data/focus.json、data/goodnight.json、data/onboarding.json、
// 长期记忆，那一天有日记的话用日记做一句话的细节。第一次运行时把已经发生过的一次补齐，之后每次认一遍，只加还没有的（按 key 去重），
// 删掉的记下 key，不再加回来；隐藏的留着，只是不在时间线上显示、她也不提。
// 她偶尔会提起：某个回忆的周年那天，或者隔几天一次挑一条，系统提示里带一行“可以提起的回忆”（pickRecall、recallLine）；开场问候频率更低。
// 存在 data/moments.json（和 memory.json 一样：进程内排成一队，先写同目录的临时文件再改名），不进数据库；什么时候认、怎么用由 application.mjs 决定。
// 每条消息下面的“记进回忆”也记在这里（种类还是“记下的这一刻”，来源是那段对话和那条消息）；格式没变，以前的文件照常读。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { isSensitive } from './memory.mjs';
import { festivalsOn, isBirthdayOn, FESTIVALS } from './special-days.mjs';

// 种类和小本子上的小标签。
export const MOMENT_KINDS = Object.freeze({ 'first-meet': '第一次见面', anniversary: '纪念日', birthday: '你的生日', festival: '节日', focus: '陪你专注', goodnight: '晚安', 'good-news': '好消息', manual: '记下的这一刻', gift: '她送你的画' });
// items：最多留多少条；titleChars、detailChars：标题和细节最多多少字；focusCounts、focusHours：专注累计到多少次、多少小时算里程碑；
// recallGapDays：平常隔几天提起一条；recallMinDays：多少天以前的才拿来提；recallAgainDays：提过的一条多少天里不再提；greetingShare：能提起回忆的那天，
// 开场问候有多大的机会从回忆说起（一天只掷一次）。
export const MOMENT_LIMITS = Object.freeze({ items: 500, titleChars: 30, detailChars: 60, focusCounts: [10, 50, 100, 200, 500, 1000], focusHours: [10, 50, 100, 200, 500], recallGapDays: 4, recallMinDays: 7, recallAgainDays: 30, greetingShare: 0.25 });
// 一起过的节日：和家人一起过的那些。清明是怀念故人的日子，情人节和七夕她只轻轻提一句（她把对方当成家人），都不记成“一起过的节日”。
export const MOMENT_FESTIVALS = Object.freeze(['newyear', 'eve', 'spring', 'lantern', 'dragonboat', 'midautumn', 'national', 'christmas', 'yearend']);
const DAY = 86400000;
const problem = (status, message) => Object.assign(new Error(message), { status });
const pad = value => String(value).padStart(2, '0');
const chars = text => Array.from(String(text ?? ''));
const clip = (text, max) => { const list = chars(String(text ?? '').replace(/\s+/g, ' ').trim()); return list.length > max ? list.slice(0, max - 1).join('') + '…' : list.join(''); };
export const localDateOf = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
const civil = value => { const date = new Date(value); return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }; };
const midnight = ({ year, month, day }) => new Date(year, month - 1, day).getTime();
const daysInMonth = (year, month) => new Date(year, month, 0).getDate();
const plusMonths = (first, count) => { const total = first.month - 1 + count, year = first.year + Math.floor(total / 12), month = total % 12 + 1; return { year, month, day: Math.min(first.day, daysInMonth(year, month)) }; };
const plusDays = (first, count) => civil(new Date(first.year, first.month - 1, first.day + count));
const YEARS = ['', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十'];
const yearWord = years => years < YEARS.length ? YEARS[years] : ` ${years} `;
const clockOf = value => { const date = new Date(value); return `${pad(date.getHours())}:${pad(date.getMinutes())}`; };

// ---- 好消息 ----
// 以前的记忆没有标记，补录时按几个保守的说法认（考试面试通过、拿到 offer、升职、毕业、病好了……），这一小句里有“没”“不”“未”这类否定的不算。
const GOOD_NEWS = [
  /(面试|笔试|复试|考试|考研|考公|雅思|托福|四级|六级|驾照|科目[一二三四]|答辩|论文|比赛|竞赛|评选|申请)[^，。；,;！!？?]{0,8}(通过|过了|上岸|考上|拿下|成功|得奖|获奖|拿了第一)/,
  /(拿到|收到|接到)[^，。；,;！!？?]{0,6}(offer|录取|通知书)/i,
  /(升职|加薪|转正|顺利毕业|毕业了|康复|出院|病好了|中奖了)/,
];
const NEGATION = /没|未|不|别|失败|落选|挂了|差点/;
export function goodNewsOf(content) {
  const text = String(content ?? '');
  for (const clause of text.split(/[，。；,;！!？?]/)) if (GOOD_NEWS.some(pattern => pattern.test(clause)) && !NEGATION.test(clause)) return clip(clause, MOMENT_LIMITS.titleChars);
  return '';
}

// ---- 从已有的记录里认出来 ----
// firstAt：最早那段对话的时刻；firstTitle：那段对话的标题；onboardingAt：第一次见面的引导做完的时刻（没做完是 null）；chatTimes：用户发消息的时刻；
// focus：专注记录（focus.mjs）；nights：道晚安的记录（goodnight.mjs）；birthday：记忆里的生日（special-days.mjs 的 birthdayFrom）；
// diary：日记 [{date, text}]；memories：长期记忆；now：服务的时钟。返回 [{key, kind, at, title, detail, source}]，只有已经发生过的（at 不晚于今天）。
export function detectMoments({ firstAt = null, firstTitle = '', onboardingAt = null, chatTimes = [], focus = [], nights = [], birthday = null, diary = [], memories = [], now = new Date() } = {}) {
  const today = localDateOf(now), out = [], diaryOf = date => (Array.isArray(diary) ? diary : []).find(entry => entry?.date === date)?.text || '';
  const add = (key, kind, at, title, detail, source) => { if (Number.isSafeInteger(at) && at > 0 && localDateOf(at) <= today) out.push({ key, kind, at, title: clip(title, MOMENT_LIMITS.titleChars), detail: clip(detail, MOMENT_LIMITS.detailChars), source }); };
  // 第一次见面，和从那天算起的纪念日。
  const starts = [firstAt, onboardingAt].filter(value => Number.isSafeInteger(value) && value > 0);
  if (starts.length) {
    const met = Math.min(...starts), first = civil(met), fromGuide = met === onboardingAt && met !== firstAt;
    add('first-meet', 'first-meet', met, '第一次见面', diaryOf(localDateOf(met)) || (fromGuide ? '你第一次来月下小屋，我们互相认识了。' : firstTitle ? `我们的第一段对话：《${clip(firstTitle, 20)}》` : '我们的第一段对话。'), { type: fromGuide ? 'onboarding' : 'history' });
    const marks = [['days100', '认识满 100 天', plusDays(first, 100)], ['halfyear', '认识满半年', plusMonths(first, 6)]];
    for (let years = 1; midnight(plusMonths(first, 12 * years)) <= now.getTime(); years++) marks.push([`year${years}`, `认识${yearWord(years)}周年`, plusMonths(first, 12 * years)]);
    for (const [id, title, date] of marks) { const at = midnight(date); add(id, 'anniversary', at, title, diaryOf(localDateOf(at)) || `从第一次见面算起，${title.replace(/^认识/, '')}了。`, { type: 'history' }); }
  }
  // 你的生日、一起过的节日：当天有聊天的才算。
  const chatDays = [...new Set((Array.isArray(chatTimes) ? chatTimes : []).filter(Number.isSafeInteger).map(localDateOf))].sort();
  for (const date of chatDays) {
    const [year, month, day] = date.split('-').map(Number), at = midnight({ year, month, day });
    if (birthday && isBirthdayOn(birthday, { year, month, day })) add(`birthday:${year}`, 'birthday', at, '你的生日', diaryOf(date) || `这一天我们一起过了你的生日。`, { type: 'history' });
    for (const id of festivalsOn({ year, month, day }).filter(name => MOMENT_FESTIVALS.includes(name))) add(`festival:${id}:${year}`, 'festival', at, `一起过的${FESTIVALS[id].name}`, diaryOf(date) || `这一天我们一起过了${FESTIVALS[id].name}。`, { type: 'history' });
  }
  // 陪你专注：第一次，和累计到多少次、多少小时。
  const sessions = (Array.isArray(focus) ? focus : []).filter(item => Number.isSafeInteger(item?.startedAt)).sort((a, b) => a.startedAt - b.startedAt);
  let seconds = 0;
  sessions.forEach((session, index) => {
    const before = seconds; seconds += Number(session.focusedSeconds) || 0;
    if (index === 0) add('focus:first', 'focus', session.startedAt, '第一次陪你专注', `你专注了 ${Math.max(1, Math.round((Number(session.focusedSeconds) || 0) / 60))} 分钟，我在旁边安静地陪着。`, { type: 'focus' });
    if (MOMENT_LIMITS.focusCounts.includes(index + 1)) add(`focus:count:${index + 1}`, 'focus', session.startedAt, `陪你专注满 ${index + 1} 次`, `一共专注了 ${Math.floor(seconds / 3600)} 小时 ${Math.round(seconds % 3600 / 60)} 分钟。`, { type: 'focus' });
    for (const hours of MOMENT_LIMITS.focusHours) if (before < hours * 3600 && seconds >= hours * 3600) add(`focus:hours:${hours}`, 'focus', session.startedAt, `陪你专注满 ${hours} 小时`, `这是第 ${index + 1} 次专注。`, { type: 'focus' });
  });
  // 第一次道晚安。
  const firstNight = (Array.isArray(nights) ? nights : []).filter(night => Number.isSafeInteger(night?.at)).sort((a, b) => a.at - b.at)[0];
  if (firstNight) add('goodnight:first', 'goodnight', firstNight.at, '第一次道晚安', `${clockOf(firstNight.at)}，你跟我道了晚安去睡了${firstNight.story ? '，我还讲了一个睡前故事' : ''}。`, { type: 'goodnight' });
  // 记忆里的好消息（补录：按说法认）。日子用那件事的日子，没有就用记下的那天。
  for (const item of Array.isArray(memories) ? memories : []) {
    const title = item?.category === 'relation' ? '' : goodNewsOf(item?.content);
    if (!title || isSensitive(item.content)) continue;
    const when = /^\d{4}-\d{2}-\d{2}$/.test(item.when || '') ? midnight(Object.fromEntries(['year', 'month', 'day'].map((name, index) => [name, Number(item.when.split('-')[index])]))) : item.updatedAt;
    add(`good-news:${item.id}`, 'good-news', when, title, item.content, { type: 'memory', memoryId: item.id, ...(item.source?.conversationId ? { conversationId: item.source.conversationId } : {}) });
  }
  return out;
}
// 每轮整理记忆时模型标出来的好消息（memory.mjs 的 moment）：改动的那条记忆就是它的细节。
export function goodNewsMoment(change, at) {
  const title = clip(String(change?.moment || '').replace(/[。.]+$/u, ''), MOMENT_LIMITS.titleChars);
  if (!title || !change?.id || isSensitive(title) || isSensitive(change.content)) return null;
  return { key: `good-news:${change.id}`, kind: 'good-news', at, title, detail: clip(change.content, MOMENT_LIMITS.detailChars), source: { type: 'memory', memoryId: change.id, ...(change.conversationId ? { conversationId: change.conversationId } : {}) } };
}

// ---- 她偶尔会提起 ----
// 今天可以提起的那一条。某一条的周年那天（往年的今天，至少一年前）总是它；不然隔 recallGapDays 天挑一条：至少 recallMinDays 天以前的、
// 没隐藏的、recallAgainDays 天里没提过的，最久没提过的在前，再按发生的先后。今天已经挑过的照旧用那一条。
// recall 是上一次挑的 {dayAt, id}（那天本机零点的时刻）。返回 {moment, anniversary, years, fresh, told}：fresh 是今天新挑的、要记下来；
// told 是今天已经提过了（系统提示里还留着这一行，免得她看到自己说过却找不到依据，只是请她别再主动提）。没有是 null。
export function pickRecall({ moments = [], recall = null, now = new Date() } = {}) {
  const todayAt = midnight(civil(now)), today = civil(now), age = item => todayAt - midnight(civil(item.at));
  const eligible = (Array.isArray(moments) ? moments : []).filter(item => item && !item.hidden && Number.isSafeInteger(item.at) && age(item) >= MOMENT_LIMITS.recallMinDays * DAY);
  const recalledToday = item => Boolean(item.recalledAt && item.recalledAt >= todayAt);
  const anniversary = eligible.filter(item => { const date = civil(item.at); return date.month === today.month && date.day === today.day && date.year < today.year; }).sort((a, b) => a.at - b.at)[0];
  if (anniversary) return { moment: anniversary, anniversary: true, years: today.year - civil(anniversary.at).year, fresh: recall?.dayAt !== todayAt || recall?.id !== anniversary.id, told: recalledToday(anniversary) };
  if (recall?.dayAt === todayAt) { const kept = eligible.find(item => item.id === recall.id); return kept ? { moment: kept, anniversary: false, years: 0, fresh: false, told: recalledToday(kept) } : null; }
  if (Number.isSafeInteger(recall?.dayAt) && todayAt - recall.dayAt < MOMENT_LIMITS.recallGapDays * DAY) return null;
  const next = eligible.filter(item => !item.recalledAt || todayAt - item.recalledAt >= MOMENT_LIMITS.recallAgainDays * DAY).sort((a, b) => (a.recalledAt || 0) - (b.recalledAt || 0) || a.at - b.at)[0];
  return next ? { moment: next, anniversary: false, years: 0, fresh: true, told: false } : null;
}
const dateWords = (at, now) => { const date = civil(at), today = civil(now); return `${date.year === today.year ? '' : date.year + '年'}${date.month}月${date.day}日`; };
// 系统提示里的那一行。周年那天注明一句；今天已经提过的，改成“对方问起再说”。
export function recallLine(pick, now = new Date()) {
  if (!pick?.moment) return '';
  const { moment } = pick, when = pick.anniversary ? `${yearWord(pick.years).trim()}年前的今天（${dateWords(moment.at, now)}）` : dateWords(moment.at, now);
  const head = `可以提起的回忆：${when}，${moment.title}${moment.detail ? `——${moment.detail.replace(/[。.]+$/u, '')}` : ''}。（这是你们之间真的发生过的事，记在你的小本子里。${pick.anniversary ? '今天正好是这件事的周年。' : ''}`;
  return pick.told
    ? `${head}今天已经和对方提过了：对方问起再说，不用再主动提。）`
    : `${head}今天找个合适的时候自然地提一句就好，比如“还记得……吗？”，像翻到小本子里的一页；不要每次都说，提过一次、对方没接话就不再提，也不要逐条复述。）`;
}
// 开场问候从回忆说起时的那一条要求（今天已经提过的不再从它说起）。
export const recallGreetingRule = pick => pick?.moment && !pick.told ?`这次打招呼可以从一件你们之间的回忆说起：${pick.moment.title}${pick.anniversary ? `（${yearWord(pick.years).trim()}年前的今天）` : ''}。轻轻提一句，像翻到小本子里的一页那样，说完把话头交给对方，不要长篇回忆。` : '';
// 她的一句话里有没有说到这条回忆：标题里两个字的词出现了两个以上（词少于两个时一个就算），或者细节里的词出现了两个以上（换了个说法也认得出）。
// 去掉虚字和“一起”“我们”这类常见词。
const STOP = new Set(Array.from('的了是在有和要去就也都还很会能把被让给对跟与及等这那个一二两三四五六七八九十百年月日号周星期天今明昨后前上下午晚早点分半时候最近已经正刚才再又说想做过着吧呢吗啊呀哦嘛啦我你他她它们自己对方第次满'));
const COMMON = new Set(['一起', '我们', '这一', '一天', '时候', '安静', '陪着', '旁边', '一共', '小时', '分钟', '算起', '已经', '认识', '对话']);
const termsIn = text => {
  const list = chars(text), terms = new Set();
  for (let i = 0; i < list.length - 1; i++) { const pair = list[i] + list[i + 1]; if (/[一-鿿]/.test(list[i]) && /[一-鿿]/.test(list[i + 1]) && !STOP.has(list[i]) && !STOP.has(list[i + 1]) && !COMMON.has(pair)) terms.add(pair); }
  return terms;
};
export const momentTerms = moment => termsIn(moment?.title || '');
// 几类回忆常见的说法：第一次见面（第一次聊天、初见、那天认识的）、认识纪念日（认识满……、周年）、第一次道晚安。周年那天提起时，
// “一年前的今天”“去年今天”这类说法也算。
const KIND_CUES = Object.freeze({ 'first-meet': /第一次(?:见面|聊天|说话|遇见|来)|初见|初次见面|刚认识|那天认识|认识(?:你|了)?[^，。！？]{0,6}(?:那天|一年|两年|周年)/, anniversary: /认识(?:满|了)?[^，。！？]{0,6}(?:天|半年|周年|一年)|周年/, goodnight: /第一次[^，。！？]{0,4}晚安/ });
const ANNIVERSARY_CUE = /[一两三四五六七八九十\d]+年前的今天|去年(?:的)?今天|周年/;
export function mentionsMoment(text, moment, { anniversary = false } = {}) {
  const value = String(text || ''), terms = [...momentTerms(moment)], details = [...termsIn(moment?.detail || '')].filter(term => !terms.includes(term));
  const titled = terms.length && terms.filter(term => value.includes(term)).length >= Math.min(2, terms.length);
  return Boolean(titled || details.filter(term => value.includes(term)).length >= 2 || KIND_CUES[moment?.kind]?.test(value) || anniversary && ANNIVERSARY_CUE.test(value));
}

// ---- 存储：data/moments.json ----
// {version:1, moments:[{id, key, kind, at, title, detail, source, hidden, createdAt, recalledAt, image?}], removed:[key], recall:{dayAt, id}|null, backfilledAt}
// image 只有“她送你的画”（gift，application.mjs 在特别的日子画好那张画时加）有：那张画的上传文件（upload:<id>）。
// at 是那一刻（绝对的毫秒数；按日子算的种类是那天本机的零点），显示时按本机时区换成日子；removed 是删掉的那几条的 key，不再加回来；
// recall 是上一次挑出来可以提起的那一条；backfilledAt 是第一次补录的时刻。读不出来时当作还没有（会重新补录），写的时候重新开始。
const ID = /^mo[a-f0-9]{8}$/, IMAGE = /^upload:[a-f0-9]{64}\.(png|jpg|webp)$/;
function readMoment(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ID.test(raw.id) || typeof raw.key !== 'string' || !raw.key || !MOMENT_KINDS[raw.kind]) return null;
  const title = clip(raw.title, MOMENT_LIMITS.titleChars); if (!title || !Number.isSafeInteger(raw.at) || raw.at <= 0) return null;
  const source = raw.source && typeof raw.source === 'object' ? Object.fromEntries(['type', 'conversationId', 'messageId', 'memoryId'].filter(key => typeof raw.source[key] === 'string' && /^[-a-zA-Z0-9_]{1,128}$/.test(raw.source[key])).map(key => [key, raw.source[key]])) : {};
  const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  return { id: raw.id, key: String(raw.key).slice(0, 120), kind: raw.kind, at: raw.at, title, detail: clip(raw.detail, MOMENT_LIMITS.detailChars), source, hidden: raw.hidden === true, createdAt: stamp(raw.createdAt) || raw.at, recalledAt: stamp(raw.recalledAt), ...(IMAGE.test(String(raw.image || '')) ? { image: raw.image } : {}) };
}
const copy = item => ({ ...item, source: { ...item.source } });
export function createMomentStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return { moments: [], removed: [], recall: null, backfilledAt: null, missing: true }; throw error; }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { return { moments: [], removed: [], recall: null, backfilledAt: null, missing: true }; }
    const moments = [], keys = new Set();
    for (const item of (Array.isArray(data?.moments) ? data.moments : []).map(readMoment)) if (item && !keys.has(item.key)) { keys.add(item.key); moments.push(item); }
    const recall = Number.isSafeInteger(data?.recall?.dayAt) && typeof data.recall.id === 'string' ? { dayAt: data.recall.dayAt, id: data.recall.id } : null;
    return { moments, removed: [...new Set((Array.isArray(data?.removed) ? data.removed : []).filter(key => typeof key === 'string' && key))].slice(-1000), recall, backfilledAt: Number.isSafeInteger(data?.backfilledAt) ? data.backfilledAt : null, missing: false };
  }
  async function save(state) {
    const body = { version: 1, moments: [...state.moments].sort((a, b) => a.at - b.at || a.createdAt - b.createdAt).slice(-MOMENT_LIMITS.items), removed: state.removed, recall: state.recall, backfilledAt: state.backfilledAt };
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try { await mkdir(path.dirname(file), { recursive: true }); await writeFile(temp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); await replaceFile(temp, file); }
    catch (error) { await rm(temp, { force: true }); throw error; }
  }
  const newId = moments => { let id; do id = 'mo' + randomBytes(4).toString('hex'); while (moments.some(item => item.id === id)); return id; };
  const find = (moments, id) => { const item = typeof id === 'string' ? moments.find(entry => entry.id === id) : null; if (!item) throw problem(404, '这条回忆已经不在了，可能刚被删掉，请刷新小本子。'); return item; };
  return {
    file,
    // {moments（按发生的先后）, removed, recall, backfilledAt, missing}：missing 是还没有这个文件（还没补录过）。
    read: () => serialize(file, async () => { const state = await load(); return { ...state, moments: state.moments.sort((a, b) => a.at - b.at).map(copy) }; }),
    // 认出来的几条：key 已经有的、删掉过的不加。backfill 是这次是第一次补录，记下时刻。返回加上的。
    addMany: (candidates, { now = Date.now(), backfill = false } = {}) => serialize(file, async () => {
      const state = await load(), keys = new Set([...state.moments.map(item => item.key), ...state.removed]), added = [];
      for (const candidate of Array.isArray(candidates) ? candidates : []) {
        if (!candidate || keys.has(candidate.key)) continue;
        const item = readMoment({ ...candidate, id: newId(state.moments), createdAt: now, hidden: false, recalledAt: null });
        if (!item) continue;
        keys.add(item.key); state.moments.push(item); added.push(copy(item));
      }
      if (backfill && !state.backfilledAt) state.backfilledAt = now;
      if (added.length || backfill || state.missing) await save(state);
      return added;
    }),
    // 小本子里手动“记下这一刻”：标题必填，细节可以不写；日子默认今天（at 是服务的时钟），也可以是以前的某一天。
    // 从一条消息“记进回忆”（from：{conversationId, messageId, at}，at 是那条消息说出来的时刻，application.mjs 从历史里读的）：日子就是那一天
    // （电脑的时钟往回调过、消息看起来比现在还晚时也照样记），来源记成这段对话和这条消息（source.type 'message'），key 是 message:<消息>，
    // 同一条只记一次（还在的回 409；删掉过的可以再记）。
    add: (input, now = Date.now()) => serialize(file, async () => {
      const title = String(input?.title ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), detail = String(input?.detail ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!title) throw problem(400, '先写一句这一刻是什么。');
      if (chars(title).length > MOMENT_LIMITS.titleChars) throw problem(400, `标题最多 ${MOMENT_LIMITS.titleChars} 个字。`);
      if (chars(detail).length > MOMENT_LIMITS.detailChars) throw problem(400, `细节最多 ${MOMENT_LIMITS.detailChars} 个字。`);
      if (isSensitive(title) || isSensitive(detail)) throw problem(400, '这里面像是密码、密钥、证件号、卡号或手机号，为了安全不记下来。');
      let at = now, key = '', source = { type: 'manual' };
      if (input?.from) {
        const { conversationId, messageId } = input.from;
        if (!Number.isSafeInteger(input.from.at) || input.from.at <= 0) throw problem(400, '这条消息的时间不对。');
        at = input.from.at; key = `message:${messageId}`; source = { type: 'message', conversationId, messageId };
      } else if (input?.date !== undefined && input.date !== null && input.date !== '') {
        const match = typeof input.date === 'string' ? input.date.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null, date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
        if (!date || localDateOf(date) !== input.date) throw problem(400, '日子不对。');
        if (input.date > localDateOf(now)) throw problem(400, '还没到的日子不能记。');
        at = input.date === localDateOf(now) ? now : date.getTime();
      }
      const state = await load();
      if (key && state.moments.some(item => item.key === key)) throw problem(409, '这句已经记进回忆了。');
      const id = newId(state.moments);
      const item = readMoment({ id, key: key || `manual:${id}`, kind: 'manual', at, title, detail, source, createdAt: now, hidden: false });
      if (!item) throw problem(400, '这条消息的标识不对。');
      if (key) state.removed = state.removed.filter(entry => entry !== key);
      state.moments.push(item); await save(state); return copy(item);
    }),
    // 删掉：从时间线上拿走，key 记下来，以后认出来也不再加。
    remove: id => serialize(file, async () => {
      const state = await load(), item = find(state.moments, id);
      state.moments = state.moments.filter(entry => entry !== item); state.removed = [...new Set([...state.removed, item.key])];
      if (state.recall?.id === item.id) state.recall = null;
      await save(state); return copy(item);
    }),
    // 隐藏 / 放回来：隐藏的留着，不在时间线上显示，她也不提。
    setHidden: (id, hidden) => serialize(file, async () => {
      const state = await load(), item = find(state.moments, id);
      if (item.hidden !== (hidden === true)) { item.hidden = hidden === true; await save(state); }
      return copy(item);
    }),
    // 她提起过这一条了（问候或回复里说到了）。
    markRecalled: (id, at) => serialize(file, async () => {
      const state = await load(), item = state.moments.find(entry => entry.id === id);
      if (!item) return null;
      item.recalledAt = at; await save(state); return copy(item);
    }),
    // 今天挑出来可以提起的那一条。
    setRecall: recall => serialize(file, async () => { const state = await load(); state.recall = recall && Number.isSafeInteger(recall.dayAt) && typeof recall.id === 'string' ? { dayAt: recall.dayAt, id: recall.id } : null; await save(state); return state.recall; }),
  };
}
// 给页面的：每条带上本机的日子和种类的小标签，按发生的先后；隐藏的分开放。来自一段对话的（好消息、从消息记进回忆的）带上 conversationId
// （从消息记的还有 messageId）；给了 conversationOf（对话标识 → 对话或 null）时再带上 from：那段对话现在的标题、还在不在，时间线上写“来自《标题》”。
export function momentsView(state, { conversationOf = null } = {}) {
  const from = id => { if (!conversationOf) return {}; let conversation = null; try { conversation = conversationOf(id); } catch {} return { from: { title: String(conversation?.title || ''), exists: Boolean(conversation) } }; };
  const shown = item => ({ id: item.id, kind: item.kind, label: MOMENT_KINDS[item.kind], date: localDateOf(item.at), at: item.at, title: item.title, detail: item.detail, source: item.source?.type || '', ...(item.source?.conversationId ? { conversationId: item.source.conversationId, ...(item.source.messageId ? { messageId: item.source.messageId } : {}), ...from(item.source.conversationId) } : {}), ...(item.image ? { image: item.image.slice(7) } : {}), hidden: item.hidden });
  const moments = (state?.moments || []).slice().sort((a, b) => a.at - b.at);
  return { items: moments.filter(item => !item.hidden).map(shown), hidden: moments.filter(item => item.hidden).map(shown), limits: { titleChars: MOMENT_LIMITS.titleChars, detailChars: MOMENT_LIMITS.detailChars } };
}
