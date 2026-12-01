// 她会察觉你最近的状态：每天整理一次“最近一周的你”（不超过约 100 字），聊天的系统提示里带一行，合适的时候她温柔地提一句。
// 先在本地把最近 7 天（按本机日历，不含今天）的记录算成几条客观的事实（weekFacts，纯函数）：哪几个晚上聊到了凌晨（深夜按本机时间算，
// 凌晨 5 点以前的消息算前一天晚上的）、几点道的晚安、陪着专注了几次、多少分钟；至少两三天都这样才写成规律，只有一天的不算。
// 再连同这几天的日记和记忆里的近况交给模型（执行后端的一次性请求，不带人设，能用快模型就用）写成一小段：只陈述有至少两三天数据支持的规律，
// 一次性的事最多带一句具体的，不下结论、不推测原因，不做任何医学或心理上的判断；一切平常时写“（没有）”，这时不带这一行。
// 一天最多提一次：她在问候或回复里说到了，这一天那一行改成“不要再主动提”（留着，免得她看到自己说过却找不到依据）；带了几轮她都没提，这一天也不再带。
// 对方在认真提问、请她帮忙时不带；她刚说起、对方回“没有啦”“还好啦”这类话，这一轮请她别再追问，这一天和接下来两天都不再提。
// 存在 data/week.json（和 memory.json 一样：进程内排成一队，先写同目录的临时文件再改名），数据只在本机；开关是 config.env 的 YOUR_WEEK（默认开）。
// 这里放事实的计算、提示词、对输出的整理、存储和“说过没有”的认法；什么时候整理、怎么用由 application.mjs 决定。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { isSensitive } from './memory.mjs';

// 整理请求的系统提示以这句开头；模拟模型靠它把这种请求和聊天请求分开。
export const WEEK_SYSTEM_PREFIX = '这一次是整理对方最近一周的状态';
// days：看最近几天；pattern：几天都这样才算规律；lateHour：几点以后算聊到很晚（凌晨，按本机时间）；nightStart、nightEnd：一个晚上从几点到第二天几点；
// chars：那一小段最多留多少字；inputChars：交给模型的日记和近况最多多少字；minChatDays：最近几天里至少聊过几天才整理；maxTokens、timeoutMs：输出上限和最多等多久；
// retryMs：没整理成以后多久内不再试；offers：一天里最多带几轮（她一直没提就不再带）；quietDays：对方说“没有啦”以后，接下来几天不提；
// greetingWaitMs：开场问候时等它整理好最多等多久；greetingShare：能用上它的那天，开场问候有多大的机会顺口带一句（一天只掷一次）；keep：文件里留几天。
export const WEEK_LIMITS = Object.freeze({ days: 7, pattern: 2, lateHour: 0, nightStart: 18, nightEnd: 5, chars: 110, inputChars: 1600, minChatDays: 2, maxTokens: 400, timeoutMs: 25000, retryMs: 10 * 60 * 1000, offers: 3, quietDays: 2, greetingWaitMs: 8000, greetingShare: 0.2, keep: 14 });
const DAY = 86400000;
const pad = value => String(value).padStart(2, '0');
const chars = text => Array.from(String(text ?? ''));
const clip = (text, max) => { const list = chars(String(text ?? '').replace(/\s+/g, ' ').trim()); return list.length > max ? list.slice(0, max - 1).join('') + '…' : list.join(''); };
export const localDateOf = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const dayName = date => { const [year, month, day] = date.split('-').map(Number), at = new Date(year, month - 1, day); return `${month}月${day}日（${WEEKDAYS[at.getDay()]}）`; };
const clockOf = value => { const date = new Date(value); return `${pad(date.getHours())}:${pad(date.getMinutes())}`; };
const startOf = (date, plus = 0) => { const [year, month, day] = date.split('-').map(Number); return new Date(year, month - 1, day + plus).getTime(); };

// ---- 事实 ----
// now：服务的时钟；chatTimes：用户发消息的时刻；focus：专注记录（focus.mjs）；nights：道晚安的记录（goodnight.mjs）；diary：日记 [{date, text}]；
// memories：长期记忆。返回 {days:[最近 7 天], chatDays, lateNights:[{night, clock}], goodnights:[{night, clock, late}], focus:{count, minutes, days},
// diary:[{date, text}], recent:[近况], lines:[给模型的事实], patterns:[规律]}。lines 里只有一天的事不写成规律。
export function weekFacts({ now = new Date(), chatTimes = [], focus = [], nights = [], diary = [], memories = [] } = {}) {
  const today = localDateOf(now), days = Array.from({ length: WEEK_LIMITS.days }, (_, index) => localDateOf(startOf(today, index - WEEK_LIMITS.days)));
  const from = startOf(days[0]), to = startOf(today);
  const times = (Array.isArray(chatTimes) ? chatTimes : []).filter(at => Number.isSafeInteger(at));
  const chatDays = [...new Set(times.filter(at => at >= from && at < to).map(localDateOf))].sort();
  // 一个晚上：那天 18 点到第二天凌晨 5 点；最后一条消息过了午夜（lateHour 点以后）就算聊到了凌晨。
  const lateNights = [];
  for (const night of days) {
    const last = times.filter(at => at >= startOf(night) + WEEK_LIMITS.nightStart * 3600000 && at < startOf(night, 1) + WEEK_LIMITS.nightEnd * 3600000).sort((a, b) => b - a)[0];
    if (last && last >= startOf(night, 1) + WEEK_LIMITS.lateHour * 3600000) lateNights.push({ night, clock: clockOf(last), at: last });
  }
  const goodnights = [];
  for (const night of days) {
    const said = (Array.isArray(nights) ? nights : []).filter(item => Number.isSafeInteger(item?.at) && item.at >= startOf(night) + WEEK_LIMITS.nightStart * 3600000 && item.at < startOf(night, 1) + WEEK_LIMITS.nightEnd * 3600000).sort((a, b) => b.at - a.at)[0];
    if (said) goodnights.push({ night, clock: clockOf(said.at), late: said.at >= startOf(night, 1) });
  }
  const sessions = (Array.isArray(focus) ? focus : []).filter(item => Number.isSafeInteger(item?.startedAt) && item.startedAt >= from && item.startedAt < to);
  const focused = { count: sessions.length, minutes: Math.round(sessions.reduce((sum, item) => sum + (Number(item.focusedSeconds) || 0), 0) / 60), days: [...new Set(sessions.map(item => localDateOf(item.startedAt)))].length };
  const entries = (Array.isArray(diary) ? diary : []).filter(entry => days.includes(entry?.date) && typeof entry.text === 'string' && entry.text.trim()).sort((a, b) => a.date.localeCompare(b.date)).map(entry => ({ date: entry.date, text: entry.text.trim() }));
  const recent = (Array.isArray(memories) ? memories : []).filter(item => item?.category === 'event' && typeof item.content === 'string' && (Number(item.updatedAt) >= from || days.includes(item.when))).map(item => item.content).slice(0, 8);
  const patterns = [], lines = [];
  if (lateNights.length >= WEEK_LIMITS.pattern) patterns.push(`最近 7 天里有 ${lateNights.length} 个晚上聊到了凌晨（${lateNights.map(item => `${dayName(item.night)}夜里 ${item.clock}`).join('、')}）。`);
  const lateGoodnights = goodnights.filter(item => item.late);
  if (lateGoodnights.length >= WEEK_LIMITS.pattern) patterns.push(`有 ${lateGoodnights.length} 个晚上过了午夜才跟她道晚安（${lateGoodnights.map(item => `${dayName(item.night)} ${item.clock}`).join('、')}）。`);
  if (focused.days >= WEEK_LIMITS.pattern) patterns.push(`有 ${focused.days} 天开了专注计时，一共 ${focused.count} 次、${focused.minutes} 分钟。`);
  lines.push(`最近 7 天（${dayName(days[0])}到${dayName(days.at(-1))}）里，有 ${chatDays.length} 天来聊过天。`, ...patterns);
  if (goodnights.length && !lateGoodnights.length) lines.push(`道过 ${goodnights.length} 次晚安，都在午夜以前（${goodnights.map(item => item.clock).join('、')}）。`);
  if (lateNights.length === 1) lines.push('只有 1 个晚上聊到了凌晨，不算规律。');
  if (focused.count && focused.days < WEEK_LIMITS.pattern) lines.push(`专注计时只在 1 天开过（${focused.count} 次），不算规律。`);
  return { days, chatDays, lateNights, goodnights, focus: focused, diary: entries, recent, lines, patterns };
}
// 值不值得请模型整理：最近几天至少聊过 minChatDays 天，而且有规律、日记或近况可看。不值得时不发请求，这一天就是“没有”。
export const weekWorthAsking = facts => facts.chatDays.length >= WEEK_LIMITS.minChatDays && Boolean(facts.patterns.length || facts.diary.length || facts.recent.length);

// ---- 提示词 ----
export function weekRequest(facts) {
  const systemPrompt = [
    `${WEEK_SYSTEM_PREFIX}：下面是对方（祢豆子陪着的那个人）最近一周的一些记录。把它整理成一小段“最近一周的对方”，以后祢豆子关心对方时参考。`,
    '要求：',
    '1. 写一小段，不超过一百个字，用“对方”称呼，客观地陈述；只输出这一小段，不加标题、引号和说明，不用 Markdown。',
    '2. 只写有至少两三天的记录都支持的规律，比如“这几天都聊到凌晨一点以后”“专注了 4 次”；只出现过一次的事，最多带一句具体的（比如“周三说工作很累”），不要写成规律。“不算规律”的那几条不要写成规律。',
    '3. 不下结论，不推测原因，不评价对方；不做任何医学或心理上的判断，不写“失眠”“焦虑”“抑郁”“压力大”“情绪低落”这类词；也不提建议。',
    '4. 只用下面给的记录，不编造；日记是祢豆子写的，里面她自己的事不算对方的。',
    '5. 如果一切都很平常、没有值得一提的规律，只输出“（没有）”。',
  ].join('\n');
  const text = [];
  let used = 0;
  for (const entry of facts.diary) { const line = `- ${dayName(entry.date)}：${clip(entry.text, 120)}`; if (used + chars(line).length > WEEK_LIMITS.inputChars) break; text.push(line); used += chars(line).length; }
  const prompt = [
    '<记录>', ...facts.lines.map(line => `- ${line}`), '</记录>',
    ...(text.length ? ['<这几天祢豆子写的日记>', ...text, '</这几天祢豆子写的日记>'] : []),
    ...(facts.recent.length ? ['<记忆里对方最近的事>', ...facts.recent.map(item => `- ${clip(item, 80)}`), '</记忆里对方最近的事>'] : []),
    '请写“最近一周的对方”。',
  ].join('\n');
  return { systemPrompt, prompt };
}
// 整理模型写的那一小段：去掉标题、引号和换行；“（没有）”、像医学或心理判断的、像敏感信息的不要；超过 chars 字在句末截断，截不出来就不要。
const JUDGED = /失眠|焦虑|抑郁|心理|障碍|症状|诊断|疾病|情绪低落|情绪问题|压力过?大|精神状态/;
export function cleanWeek(raw, { redact = value => String(value ?? '') } = {}) {
  let text = redact(String(raw ?? '')).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  text = text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/^[#>*\-\s]+/u, '').replace(/^(?:最近一周的对方|最近一周的你|最近一周)\s*[:：]\s*/u, '');
  if (/^[“"「『][^“”"「」『』]*[”"」』]$/u.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/\s*\n\s*/g, '').replace(/\s*[-–—]?\s*[^\p{Script=Han}\p{Script=Latin}\p{N}\p{P}\p{S}\s]+$/u, '').trim();
  if (!text || /^[（(]?\s*没有\s*[）)]?[。.]?$/.test(text) || JUDGED.test(text) || isSensitive(text)) return '';
  const list = chars(text);
  if (list.length > WEEK_LIMITS.chars) { const cut = list.slice(0, WEEK_LIMITS.chars).join(''), end = Math.max(...['。', '；', '！', '？'].map(mark => cut.lastIndexOf(mark))); text = end >= 10 ? cut.slice(0, end + 1) : ''; }
  return text;
}

// ---- 给模型的几种说法 ----
// 聊天的系统提示里那一行。今天已经说起过的（told），那一行还留着（免得她看到自己说过却找不到依据），只是请她别再提。
export const weekLine = (day, { told = false } = {}) => day?.text ? `最近一周的你：${day.text.replace(/对方/g, '用户')}（这是从最近几天的记录里看出来的。${told ? '今天已经关心过一次了：不要再主动提；对方自己说起时，顺着对方聊就好。' :'合适的时候温柔地提一句，像家人随口关心，不说教、不追问，不要每次都提；对方在认真问问题、请你帮忙时不提。'}）` : '';
// 对方回了“没有啦”这类话：这一轮的那一行。
export const WEEK_DECLINED_LINE = '关于最近一周的状态，对方刚才说没有、还好：不要再追问，也不要再提，接着聊对方现在想聊的。';
// 开场问候顺口带一句时的那一条要求。
export const weekGreetingRule = day => day?.text ? `这次打招呼可以温柔地带一句你察觉到的：${day.text.replace(/对方/g, '用户')}。像家人随口关心一句（比如“最近是不是睡得有点晚呀”），不说教、不追问、不念数字，说完把话头交给对方。` : '';
// 对方回的这句是不是“没有啦”“还好啦”“没事”这类：不想多说、说不是这样。
export const declinesWeek = text => /^\s*(?:没有|没|还好|还行|没事|不是|才没有|哪有|不会|没那回事|也没有|并没有)/.test(String(text || '')) || /没有啦|还好啦|没事啦|不是啦|哪有啦|别担心|不用担心|没那么/.test(String(text || ''));
// 她的一句话里有没有说到“最近一周的你”：那一小段里两个字的词出现了一个（去掉虚字和“最近”“这几天”这类词），或者说到了晚睡这类话。
const STOP = new Set(Array.from('的了是在有和要去就也都还很会能把被让给对跟与及等这那个一二两三四五六七八九十百年月日号周星期天今明昨后前上下午晚早点分半时候最近已经正刚才再又说想做过着吧呢吗啊呀哦嘛啦我你他她它们自己对方用户次'));
const COMMON = new Set(['几天', '一周', '一共', '记录', '每天', '有时', '开了', '计时', '道晚', '晚安', '分钟', '小时', '聊到', '聊天', '来聊', '天来']);
const NIGHT_WORDS = /熬夜|晚睡|睡得晚|睡得有点晚|这么晚|凌晨|半夜|深夜还|早点睡|早点休息/;
export function weekTerms(text) {
  const list = chars(text), terms = new Set();
  for (let i = 0; i < list.length - 1; i++) { const pair = list[i] + list[i + 1]; if (/[一-鿿]/.test(list[i]) && /[一-鿿]/.test(list[i + 1]) && !STOP.has(list[i]) && !STOP.has(list[i + 1]) && !COMMON.has(pair)) terms.add(pair); }
  return terms;
}
export function mentionsWeek(reply, day) {
  const value = String(reply || '');
  if (!day?.text || !value) return false;
  if (/凌晨|午夜|晚安/.test(day.text) && NIGHT_WORDS.test(value)) return true;
  return [...weekTerms(day.text)].some(term => value.includes(term));
}

// ---- 存储：data/week.json ----
// {version:1, days:[{date, text, facts, createdAt, offers, mentionedAt, declinedAt}]}：一天一份（text 为空是那天“没有”）；offers 是这一天已经带了几轮，
// mentionedAt 是她说起的时刻，declinedAt 是对方说“没有啦”的时刻；时刻都是绝对的毫秒数。最多留 keep 天。读不出来时当作还没有。
function readDay(raw) {
  if (!raw || typeof raw !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) return null;
  const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  return { date: raw.date, text: clip(raw.text, WEEK_LIMITS.chars + 10), facts: (Array.isArray(raw.facts) ? raw.facts : []).filter(line => typeof line === 'string').map(line => clip(line, 200)).slice(0, 12), createdAt: stamp(raw.createdAt) || 0, offers: Number.isInteger(raw.offers) && raw.offers > 0 ? raw.offers : 0, mentionedAt: stamp(raw.mentionedAt), declinedAt: stamp(raw.declinedAt) };
}
export function createWeekStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { return []; }
    const days = new Map();
    for (const day of (Array.isArray(data?.days) ? data.days : []).map(readDay)) if (day) days.set(day.date, day);
    return [...days.values()];
  }
  async function save(days) {
    const body = { version: 1, days: [...days].sort((a, b) => a.date.localeCompare(b.date)).slice(-WEEK_LIMITS.keep) };
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try { await mkdir(path.dirname(file), { recursive: true }); await writeFile(temp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); await replaceFile(temp, file); }
    catch (error) { await rm(temp, { force: true }); throw error; }
  }
  const change = (date, update) => serialize(file, async () => {
    const days = await load(), day = days.find(item => item.date === date);
    if (!day) return null;
    if (update(day) !== false) await save(days);
    return { ...day, facts: [...day.facts] };
  });
  return {
    file,
    list: () => serialize(file, load),
    get: date => serialize(file, async () => { const day = (await load()).find(item => item.date === date); return day ? { ...day, facts: [...day.facts] } : null; }),
    // 这一天的那一份（text 为空是“没有”）；同一天的换掉，带过、说过、说没有的记号留着。
    put: ({ date, text, facts = [], createdAt = Date.now() }) => serialize(file, async () => {
      const days = await load(), old = days.find(item => item.date === date);
      const day = readDay({ ...old, date, text, facts, createdAt });
      await save([...days.filter(item => item.date !== date), day]); return { ...day, facts: [...day.facts] };
    }),
    // 这一天又带了一轮。
    offered: date => change(date, day => { day.offers += 1; }),
    // 她说起了（只记第一次）。
    mentioned: (date, at) => change(date, day => { if (day.mentionedAt) return false; day.mentionedAt = at; }),
    // 对方说“没有啦”。
    declined: (date, at) => change(date, day => { day.declinedAt = at; }),
    // 最近一次对方说“没有啦”的时刻（今天以前的几天里）。
    lastDeclined: () => serialize(file, async () => Math.max(0, ...(await load()).map(day => day.declinedAt || 0)) || null),
  };
}
// 今天还能不能带这一行：有内容、今天还没说起过、带过的轮数没到上限、最近 quietDays 天里对方没说过“没有啦”。
export function weekOffer(day, { now = new Date(), lastDeclined = null } = {}) {
  if (!day?.text || day.mentionedAt || day.offers >= WEEK_LIMITS.offers) return false;
  const todayAt = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return !(lastDeclined && lastDeclined >= todayAt - WEEK_LIMITS.quietDays * DAY);
}
