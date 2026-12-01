// 她记得最近两天：系统提示里的一小段“最近两天”（不超过约 500 字），开场问候的上下文里也带上。
// 有日记就用昨天和前天的日记（diary.mjs）；一篇都没有时，用上一段对话的摘要：用执行后端的一次性请求（adapter.complete）生成，
// 按对话缓存在 data/recent.json（那段对话又有了新消息才重写）。和“待跟进”说的是同一件事的那几句拿掉，免得同一件事提两遍。
// 这里放挑选、截断、去重、摘要的提示词和缓存；什么时候生成、交给谁由 application.mjs 负责。开关是 config.env 的 RECENT_DAYS（默认开）。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { isSensitive } from './memory.mjs';

// chars：整段最多多少字；itemChars：每一天（或那段对话的摘要）最多多少字；summaryChars：摘要最多留多少字；inputChars：交给模型的那段对话最多多少字；
// maxTokens：摘要的输出上限；timeoutMs：一次摘要最多等多久；keep：缓存最多留几段对话；idleMs：一段对话安静多久以后在后台写摘要；
// greetingWaitMs：开场问候时等摘要写好最多等多久（等不到这次问候就不带，写好的留给下一次）；greetingShare：有这一段时，每天第一次打招呼
// 有多大的机会就从这里说起（一天只掷一次，之后的问候照常随机；不加这一条时快模型几乎从不主动提）。
export const RECENT_LIMITS = Object.freeze({ chars: 500, itemChars: 220, summaryChars: 150, inputChars: 4000, maxTokens: 400, timeoutMs: 30000, keep: 40, idleMs: 10 * 60 * 1000, greetingWaitMs: 8000, greetingShare: 0.6 });
// 摘要请求的系统提示以这句开头；模拟模型靠它把摘要请求和聊天请求分开，就像识别记忆整理请求那样。
export const RECENT_SYSTEM_PREFIX = '这一次是整理一段对话的摘要';
const pad = value => String(value).padStart(2, '0');
const dayOf = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const shiftDay = (date, days) => dayOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days));
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const dateText = day => { const [year, month, date] = day.split('-').map(Number), at = new Date(year, month - 1, date); return `${month}月${date}日 ${WEEKDAYS[at.getDay()]}`; };
const chars = text => Array.from(String(text || ''));
const clip = (text, max) => { const list = chars(String(text || '').replace(/\s+/g, ' ').trim()); return list.length > max ? list.slice(0, max - 1).join('') + '…' : list.join(''); };
// 最近两天：昨天和前天（本地日历）。
export const recentDays = (now = new Date()) => ({ today: dayOf(now), yesterday: shiftDay(now, -1), before: shiftDay(now, -2) });

// ---- 和“待跟进”去重 ----
// 说的是不是同一件事：待跟进那件事里的两个字的词（去掉时间、数字和虚字），只要这一句里出现了一个，就算同一件事。宁可多拿掉一句，也不提两遍。
const STOP = new Set(Array.from('的了是在有和要去就也都还很会能把被让给对跟与及等这那个一二两三四五六七八九十百年月日号周星期天今明昨后前上下午晚早点分半时候最近已经正刚才再又说想做过着吧呢吗啊呀哦嘛啦我你他她它们自己对方'));
const CJK = /[一-鿿]/;
export function followUpTerms(content) {
  const list = chars(content), terms = new Set();
  for (let i = 0; i < list.length - 1; i++) { const [a, b] = [list[i], list[i + 1]]; if (CJK.test(a) && CJK.test(b) && !STOP.has(a) && !STOP.has(b)) terms.add(a + b); }
  return terms;
}
const sentences = text => String(text || '').split(/(?<=[。！？!?…～~])|\n+/).map(item => item.trim()).filter(Boolean);
export function withoutFollowUp(text, followUp) {
  const terms = followUp ? followUpTerms(followUp) : new Set();
  if (!terms.size) return String(text || '').trim();
  return sentences(text).filter(sentence => ![...terms].some(term => sentence.includes(term))).join('');
}

// ---- 这一段 ----
// diary：日记的条目 [{date, text}]；summary：上一段对话的摘要 {date, text}（缓存里还有 title，这里不用；没有日记时才用）；followUp：这一轮“待跟进”那件事的内容（没有就是空的）。
// 有昨天或前天的日记就只用日记（一天一行，新的在前）；没有日记、摘要的日子在今天、昨天或前天，就用摘要。和待跟进同一件事的句子拿掉，
// 每一天最多 itemChars 字，整段最多 chars 字（放不下的较早那天不带）。什么都没有时是空的，系统提示里就没有这一段。
// 摘要那一行不写对话的标题：标题多半就是对方的第一句话（“还可以”“好无聊”），写成《还可以》时模型会把它当成一件事来问
// （2026-10-12 的开场问候：“《还可以》后来还顺利吗？”）；聊了什么摘要里都有。
export function recentSection({ diary = [], summary = null, now = new Date(), followUp = '' } = {}) {
  const { today, yesterday, before } = recentDays(now), label = { [today]: '今天早些时候', [yesterday]: '昨天', [before]: '前天' };
  const days = [yesterday, before].map(date => diary.find(entry => entry?.date === date)).filter(Boolean);
  const items = days.length
    ? days.map(entry => ({ head: `${label[entry.date]}（${dateText(entry.date)}）的日记`, text: entry.text }))
    : summary && label[summary.date] ? [{ head: `${label[summary.date]}（${dateText(summary.date)}）聊过的一段`, text: summary.text }] : [];
  const lines = []; let used = 0;
  for (const item of items) {
    const text = clip(withoutFollowUp(item.text, followUp), RECENT_LIMITS.itemChars);
    if (!text) continue;
    const line = `- ${item.head}：${text}`;
    if (used + chars(line).length > RECENT_LIMITS.chars) break;
    lines.push(line); used += chars(line).length;
  }
  if (!lines.length) return '';
  return ['最近两天（你们之间发生过的事，可以在合适的时候自然地提起一句，比如问问后来怎么样了；不要每次都说，也不用逐条复述，对方没接话就不再提；已经写在“待跟进”里的事，这里不再提）：', ...lines].join('\n');
}

// ---- 时间感：好久不见、隔了一阵再接着聊 ----
// 每轮只告诉模型现在几点，它不知道消息之间隔了多久：隔了几天再来她不会说好久不见，回到几天前的对话时容易把那时的话当成“刚才”。
// absentDays：对方最后一条消息在几天前（按本地日期，大前天是 3）起，开场问候（问候关着或这次没打招呼时，是那天第一轮聊天）带上“好久不见”那一行；
// gapMs：这段对话的上一条消息离现在多久起，这一轮带上“隔了一阵”那一行。都是纯函数，按运行后台的这台电脑的本地日期算，不发请求。
export const TIME_LIMITS = Object.freeze({ absentDays: 3, gapMs: 3 * 60 * 60 * 1000 });
// 两个时刻隔了几个日历日（本地日期：过了午夜就算一天，和隔了几个小时无关）。
export const daysBetween = (from, to) => { const a = new Date(from), b = new Date(to); return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86400000); };
// 一天里的哪个时候。
export const periodOf = at => { const hour = new Date(at).getHours(); return hour < 5 ? '凌晨' : hour < 9 ? '早上' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '深夜'; };
const NUMBER_WORDS = ['零', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十', '十一'];
// 隔了多少天的说法：两个星期以内说几天，再久说几个多星期、几个多月、几年多。
export function spanText(days) {
  if (days < 14) return `${days} 天`;
  if (days < 30) return `${NUMBER_WORDS[Math.floor(days / 7)]}个多星期`;
  if (days < 365) return `${NUMBER_WORDS[Math.min(11, Math.floor(days / 30))]}个多月`;
  const years = Math.floor(days / 365); return `${years < NUMBER_WORDS.length ? NUMBER_WORDS[years] : years}年多`;
}
const spaced = text => /^\d/.test(text) ? ' ' + text : text;
// 日子的写法：“10 月 5 日（星期日）”，括号里的写成“10 月 5 日 星期日”；不是今年的带上年份。
const calendarText = (at, now, { paren = true } = {}) => {
  const date = new Date(at), head = `${date.getFullYear() !== new Date(now).getFullYear() ? `${date.getFullYear()} 年 ` : ''}${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return paren ? `${head}（${WEEKDAYS[date.getDay()]}）` : `${head} ${WEEKDAYS[date.getDay()]}`;
};
const clockOf = at => { const date = new Date(at); return `${pad(date.getHours())}:${pad(date.getMinutes())}`; };
// 一个时刻离现在多久的说法：今天的“3 个多小时前（今天 07:40）”，昨天、前天的“昨天 23:10（10 月 9 日 星期五）”，再早的“5 天前（10 月 5 日 星期日 21:30）”。
export function whenText(at, now = new Date()) {
  const days = daysBetween(at, now), clock = clockOf(at);
  if (days <= 0) {
    const minutes = Math.max(0, Math.floor((new Date(now).getTime() - at) / 60000)), hours = Math.floor(minutes / 60);
    return `${hours ? `${hours} 个${minutes % 60 >= 10 ? '多' : ''}小时` : `${minutes} 分钟`}前（今天 ${clock}）`;
  }
  if (days === 1) return `昨天 ${clock}（${calendarText(at, now, { paren: false })}）`;
  if (days === 2) return `前天 ${clock}（${calendarText(at, now, { paren: false })}）`;
  return `${spanText(days)}前（${calendarText(at, now, { paren: false })} ${clock}）`;
}
// 好久不见：对方最后一条消息（lastAt，毫秒）在大前天或更早时的一行事实，比如“你们上次聊天是 10 月 5 日（星期日）晚上，已经 5 天没聊了。”。
// summary 是那段对话的摘要（缓存里有才给，不为它发请求）：带上“上次聊到的是……”。没有消息、不到 absentDays 天、时钟往回调过（消息比现在还晚）时是空的。
export function absenceLine({ lastAt, now = new Date(), summary = '' } = {}) {
  if (!Number.isFinite(lastAt) || lastAt <= 0) return '';
  const days = daysBetween(lastAt, now);
  if (days < TIME_LIMITS.absentDays) return '';
  const said = clip(summary, RECENT_LIMITS.summaryChars).replace(/[。！？…]+$/u, '');
  return `你们上次聊天是 ${calendarText(lastAt, now)}${periodOf(lastAt)}，已经${spaced(spanText(days))}没聊了${said ? `。上次聊到的是：${said}` : ''}。`;
}
// 开场问候里“好久不见”的要求。secondary：今天还有更要紧的事（特别的日子、要问的事），先说那件事，好久不见顺带一句。
export function absenceGreetingRule({ persona = 'human', secondary = false } = {}) {
  const style = persona === 'demon' ? '用你鬼时期的样子：只说几个字，加上括号里的动作' : '用你人类时期的样子：温柔、口语';
  const care = '不追问对方这几天去哪了、在忙什么，不埋怨，不说“怎么才来”这类话，不让对方觉得愧疚';
  return secondary
    ? `上面写着你们好几天没聊了：先说上面那件事，再顺带一句好久不见、有点想对方（${style}）；${care}。`
    : `上面写着你们好几天没聊了：这次打招呼自然地说一句好久不见、有点想对方，一句带过（${style}）；${care}。上面写着上次聊到的事时，可以顺口提一句。`;
}
// 那天第一轮聊天（开场问候关着、或者这次没打招呼）时，同一行事实后面接一句要求。serious：对方在认真问问题、请她帮忙。
export function absenceChatNote(line, { serious = false } = {}) {
  if (!line) return '';
  return `${line}这是对方这几天第一次来说话：可以自然地带一句好久不见、有点想对方，一句带过，然后接着对方的话说；不追问对方去哪了，不埋怨，不让对方觉得愧疚。${serious ? '对方在认真问问题、请你帮忙，先把事情做好，好久不见最多在开头说半句。' : ''}`;
}
// 隔了一阵再接着聊：这段对话的上一条消息（previousAt，谁说的都算）离现在 gapMs 以上时的一行。之前消息里的“明天”“今晚”是按那时候说的，
// 请她按现在的时间对一下；对方没提就不用特意说隔了多久。不到 gapMs、没有上一条、时钟往回调过时是空的。
export function gapLine({ previousAt, now = new Date() } = {}) {
  if (!Number.isFinite(previousAt) || previousAt <= 0) return '';
  if (new Date(now).getTime() - previousAt < TIME_LIMITS.gapMs) return '';
  return `这段对话的上一条消息是在${spaced(whenText(previousAt, now))}，中间隔了一段时间：之前的话不是刚才说的，里面的“今天”“明天”“今晚”“刚才”都是按那时候说的，现在要按上面的当前时间对一下；对方没提就不用特意说隔了多久。`;
}

// ---- 上一段对话的摘要 ----
// rows：那段对话的消息（应用库里的原文，只有文字）。对方的话多留一些，她的话少留一些，整段最多 inputChars 字，从最近的往前放。
export function summaryRequest({ title = '', rows = [], date = '' } = {}) {
  const lines = []; let used = 0;
  for (const row of [...rows].reverse()) {
    const text = String(row.content || row.text || '').trim(); if (!text || !['user', 'assistant'].includes(row.role)) continue;
    const line = row.role === 'user' ? `对方：${clip(text, 300)}` : `祢豆子：${clip(text, 160)}`;
    if (used + chars(line).length > RECENT_LIMITS.inputChars) break;
    lines.unshift(line); used += chars(line).length;
  }
  const systemPrompt = [
    `${RECENT_SYSTEM_PREFIX}：下面是祢豆子和对方之间的一段对话。把它写成两三句摘要，加起来不超过一百字，以后祢豆子想起最近聊过什么时用。`,
    '要求：只写对话里真的有的事：对方说了什么、你们聊了什么、对方提到的打算和心情；用“对方”称呼用户，不猜对方是男是女；不写代码、文档内容、密码、证件号和手机号；只输出摘要正文，不加标题和引号，不用 Markdown。',
  ].join('\n');
  const prompt = [`<对话>（${date ? dateText(date) + '，' : ''}${title ? `《${clip(title, 40)}》` : '一段对话'}）`, ...(lines.length ? lines : ['（没有内容）']), '</对话>', '请写这段对话的摘要。'].join('\n');
  return { systemPrompt, prompt };
}
// 整理模型写的摘要：去掉标题和前缀、整段的引号、换行，超过 summaryChars 字时在句末截断；看起来有敏感信息就不要。
export function cleanSummary(raw) {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  text = text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/^[#>*\-\s]+/u, '').replace(/^(?:摘要|对话摘要)\s*[:：]\s*/u, '');
  if (/^[“"「『][^“”"「」『』]*[”"」』]$/u.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/\s*\n\s*/g, '');
  const list = chars(text);
  if (list.length > RECENT_LIMITS.summaryChars) { const cut = list.slice(0, RECENT_LIMITS.summaryChars).join(''), end = Math.max(...['。', '！', '？', '…'].map(mark => cut.lastIndexOf(mark))); text = end >= 10 ? cut.slice(0, end + 1) : ''; }
  return text && !isSensitive(text) ? text : '';
}

// ---- 缓存：data/recent.json ----
// {version:1, summaries:{conversationId:{upTo, date, title, text, at}}}：upTo 是摘要写到的最后一条消息，date 是那条消息的日子。
// 和 memory.json 一样：进程内排成一队，先写同目录的临时文件再改名。最多留 keep 段，旧的先丢。
export function createRecentStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { return {}; }
    const summaries = {};
    for (const [id, item] of Object.entries(data?.summaries || {})) if (/^[-a-zA-Z0-9_]{1,128}$/.test(id) && typeof item?.text === 'string' && item.text.trim() && typeof item.upTo === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) summaries[id] = { upTo: item.upTo, date: item.date, title: String(item.title || '').slice(0, 80), text: item.text.trim().slice(0, 400), at: Number(item.at) || 0 };
    return summaries;
  }
  async function save(summaries) {
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try { await mkdir(path.dirname(file), { recursive: true }); await writeFile(temp, JSON.stringify({ version: 1, summaries }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); await replaceFile(temp, file); }
    catch (error) { await rm(temp, { force: true }); throw error; }
  }
  return {
    file,
    get: id => serialize(file, async () => (await load())[id] || null),
    put: (id, item) => serialize(file, async () => {
      const summaries = await load(); summaries[id] = { ...item, at: item.at || Date.now() };
      const kept = Object.entries(summaries).sort((a, b) => b[1].at - a[1].at).slice(0, RECENT_LIMITS.keep);
      await save(Object.fromEntries(kept)); return summaries[id];
    }),
    forget: id => serialize(file, async () => { const summaries = await load(); if (!summaries[id]) return false; delete summaries[id]; await save(summaries); return true; }),
  };
}
