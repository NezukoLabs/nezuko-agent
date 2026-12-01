// 她的小本子里的日记：有对话的每一天写一篇，1 到 3 句，最多约 120 字，用她那天的口吻写她和对方之间发生的事；
// 只陪对方专注（focus.mjs）、没有聊天的日子也写一篇短的。
// 存在 data/diary.json（和 memory.json 一样：进程内排成一队，先写同目录的临时文件再改名），不进数据库（应用库结构仍是版本 1）。
// 这里放存储、提示词和对输出的整理；什么时候写、一次写几篇由 application.mjs 负责，写日记走执行后端的一次性请求（adapter.complete）。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { systemPromptFor, personaOf } from './persona.mjs';

// 写日记请求的系统提示以这句开头；模拟模型靠它把写日记的请求和聊天请求分开，就像识别记忆整理请求那样。
export const DIARY_SYSTEM_PREFIX = '这一次是写日记';
// chars：每篇最多留多少字；inputChars：交给模型的这一天的对话最多多少字；memoryChars：一起交给模型的记忆最多多少字；
// maxTokens：输出上限；days：打开小本子时往回补几天；timeoutMs：一篇最多等多久。
export const DIARY_LIMITS = Object.freeze({ chars: 120, inputChars: 6000, memoryChars: 800, maxTokens: 500, days: 7, timeoutMs: 60000 });
const problem = (status, message) => Object.assign(new Error(message), { status });
const pad = value => String(value).padStart(2, '0');
// “2026-09-29”这样真实存在的一天。
export const isDiaryDate = value => { if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false; const date = new Date(value + 'T00:00:00Z'); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; };
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
// “2026年9月29日 星期二”。
export function diaryDateText(date) { const [year, month, day] = date.split('-').map(Number), weekday = new Date(year, month - 1, day).getDay(); return `${year}年${month}月${day}日 ${WEEKDAYS[weekday]}`; }
// 本机时间的这一天从几点到几点（毫秒，含起点不含终点）。
export function dayRange(date) { const [year, month, day] = date.split('-').map(Number); return [new Date(year, month - 1, day).getTime(), new Date(year, month - 1, day + 1).getTime()]; }
export const localDateOf = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };

function readEntry(raw) {
  if (!raw || typeof raw !== 'object' || !isDiaryDate(raw.date)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return null;
  const createdAt = Number.isSafeInteger(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : Date.now();
  return { date: raw.date, persona: personaOf(raw.persona), text: Array.from(text).slice(0, DIARY_LIMITS.chars).join(''), createdAt };
}
// diary.json：{version:1, entries:[{date,persona,text,createdAt}], deleted:[date], clearedBefore:'YYYY-MM-DD'|''}。
// deleted 是删掉的那几天，clearedBefore 是清空时的那一天：这些天不再自动补写（重写可以把删掉的一天写回来）。
export function createDiaryStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return { entries: [], deleted: [], clearedBefore: '' }; throw problem(500, '无法读取日记文件 data/diary.json。'); }
    let data;
    try { data = JSON.parse(raw.replace(/^﻿/, '')); }
    catch { throw problem(500, '日记文件 data/diary.json 已损坏，读不出来。可以在小本子里清空后重新开始。'); }
    const entries = new Map();
    for (const entry of (Array.isArray(data?.entries) ? data.entries : []).map(readEntry)) if (entry) entries.set(entry.date, entry);
    const deleted = [...new Set((Array.isArray(data?.deleted) ? data.deleted : []).filter(isDiaryDate))].filter(date => !entries.has(date));
    return { entries: [...entries.values()], deleted, clearedBefore: isDiaryDate(data?.clearedBefore) ? data.clearedBefore : '' };
  }
  async function save(state) {
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    const body = { version: 1, entries: [...state.entries].sort((a, b) => a.date.localeCompare(b.date)), deleted: [...state.deleted].sort(), clearedBefore: state.clearedBefore };
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await replaceFile(temp, file);
    } catch {
      await rm(temp, { force: true });
      throw problem(500, '无法写入日记文件 data/diary.json，请确认磁盘空间，以及文件没有被其他程序占用。');
    }
  }
  return {
    file,
    // {entries（新的在前）, deleted, clearedBefore}
    read: () => serialize(file, async () => { const state = await load(); return { ...state, entries: state.entries.sort((a, b) => b.date.localeCompare(a.date)) }; }),
    // 写一篇（同一天的覆盖）；这一天从删掉的名单里拿掉。
    put: entry => serialize(file, async () => {
      const clean = readEntry(entry); if (!clean) throw problem(400, '日记内容不能为空。');
      const state = await load();
      state.entries = [...state.entries.filter(item => item.date !== clean.date), clean]; state.deleted = state.deleted.filter(date => date !== clean.date);
      await save(state); return { ...clean };
    }),
    remove: date => serialize(file, async () => {
      const state = await load(), entry = state.entries.find(item => item.date === date);
      if (!entry) throw problem(404, '这一篇日记已经不在了，可能刚被删除，请刷新小本子。');
      state.entries = state.entries.filter(item => item !== entry); state.deleted = [...new Set([...state.deleted, date])];
      await save(state); return { ...entry };
    }),
    // 清空全部：today 之前的日子都不再自动补写。文件读不出来时也照样清空。
    clear: today => serialize(file, async () => {
      let cleared = 0; try { cleared = (await load()).entries.length; } catch {}
      await save({ entries: [], deleted: [], clearedBefore: today }); return { cleared };
    }),
  };
}

// ---- 交给模型的那一天 ----
const clip = (text, max) => { const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim()); return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join(''); };
// 这一天的对话要点：按对话分组，按时间排；对方的话多留一些（最多 300 字一句），她的话少留一些（最多 160 字一句）；
// 整段最多 inputChars 字，放不下的写明还有多少条没列出。rows 来自应用库（messagesBetween），只有文字，没有文档正文。
export function dayDigest(rows, limit = DIARY_LIMITS.inputChars) {
  const groups = new Map();
  for (const row of rows) {
    const text = String(row.text || '').trim(); if (!text || !['user', 'assistant'].includes(row.role)) continue;
    if (!groups.has(row.conversationId)) groups.set(row.conversationId, { title: row.title || '一段对话', lines: [] });
    groups.get(row.conversationId).lines.push(row.role === 'user' ? `对方：${clip(text, 300)}` : `祢豆子：${clip(text, 160)}`);
  }
  const out = []; let used = 0, left = 0;
  for (const { title, lines } of groups.values()) {
    const head = `【${clip(title, 40)}】`;
    if (used + head.length > limit) { left += lines.length; continue; }
    out.push(head); used += head.length;
    for (const line of lines) { if (used + line.length + 1 > limit) { left++; continue; } out.push(line); used += line.length + 1; }
  }
  if (left) out.push(`（这一天还有 ${left} 条对话没有列出。）`);
  return out.join('\n');
}
// 一起交给模型的记忆：只是为了知道怎么称呼对方、明白对方说的事，最多 memoryChars 字，最近更新的在前。
export function diaryMemories(items = [], limit = DIARY_LIMITS.memoryChars) {
  const lines = []; let used = 0;
  for (const item of [...items].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
    const line = `- ${clip(item.content, 120)}`; if (used + line.length > limit) break; lines.push(line); used += line.length;
  }
  return lines.join('\n');
}
// focus 是这一天陪对方专注的情况 {count, minutes}（focus.mjs 的 focusOn），有专注的日子才给：多一条要求，正文里多一段，日记里可以提一句；
// 这一天只专注、没有聊天时，就只写这件事，一句就好。没有专注的日子，提示和原来一字不差。
// night 是这天夜里对方跟她道了晚安的那一句（goodnight.mjs 的 nightDiaryLine），道过晚安的日子才给，同样多一条要求和一段。
// life 是这一天她自己的小日子（life.mjs 的 lifeDiaryLine），那天有才给，同样多一条要求和一段：日记里可以顺带写一句，主要还是写和对方之间的事。
export function diaryRequest({ persona, date, digest, memories = '', focus = null, night = '', life = '' }) {
  const demon = personaOf(persona) === 'demon', focused = focus?.count > 0, quiet = focused && !digest;
  let next = 7;
  const rules = [
    '写日记的要求：',
    '1. 写 1 到 3 句，加起来不超过八十个字；只输出日记正文（和括号里画的小画），不要标题、日期、引号、“亲爱的日记”这类开头，不用 Markdown。',
    '2. 只写这一天对话里真的发生过的事：对方说过的事、你们一起做过的事（比如一起写了一段故事、聊了一部电影、帮对方改了一段代码）。对话里没有的事、没有说过的细节、对方没说出来的心情，一概不写，也不要猜。对方只是打算、只是问你的意见、还没做的事，不要写成已经做了或已经决定了。',
    '3. 可以写一点你自己的心情，比如开心、担心、想让对方早点睡，但只是一点点。',
    '4. 这是写给自己看的日记，不是对对方说话。写到对方时，记忆里有名字或想被叫的称呼就用它，没有就写“你”。不要猜对方是男是女：指代对方时不用“他”“她”，也不用把对方算在里面的“他们”“她们”，再提到时写名字，或者省掉。',
    '5. 对话里有代码、文档、知识问答这类内容时，用半句话说做了什么就好（比如“一起修好了一个报错”），不要抄代码、变量名、报错原文和文档内容；密码、密钥、证件号、手机号这类东西一概不写。',
    demon ? '6. 你现在是鬼时期的祢豆子，写得像刚学会写字的小孩子：一两句，加起来不超过四十个字，每句只有几个字，用最简单的词；可以有“嗯嗯！”，可以用括号写你在旁边画了什么，比如（画了一个笑脸）。' : '6. 你现在是人类时期的祢豆子，像平时那样好好写，口语、温柔。',
    ...(focused ? [`${next++}. 这一天你还陪对方专注了 ${focus.count} 次，共 ${focus.minutes} 分钟：对方在页面上开了专注计时，你在旁边安静地陪着。这是真的发生过的事，可以在日记里提一句，不提也可以；专注的时候对方在做什么，你不知道，不要猜。${quiet ? '这一天你们没有聊天，日记就只写陪对方专注这件事，一句就好。' : ''}`] : []),
    ...(night ? [`${next++}. ${night}这是真的发生过的事，可以在日记里提一句（比如对方几点去睡的），不提也可以；对方睡得好不好、梦见了什么，你不知道，不要猜。`] : []),
    ...(life ? [`${next++}. ${life}这是你自己这一天真的做过的小事，日记里可以顺带写半句，不写也可以；主要还是写你和对方之间的事，也不要把对方写进这件小事里。`] : []),
  ].join('\n');
  const systemPrompt = [
    `${DIARY_SYSTEM_PREFIX}：${diaryDateText(date)}这一天结束了，你在自己的小本子上写一篇短短的日记，记下这一天和对方之间发生的事。下面是你平时的样子和规矩，照着它们写。`,
    systemPromptFor(persona), rules,
  ].join('\n\n');
  const prompt = [
    `<这一天的对话>（${diaryDateText(date)}，只用来写日记）`, digest || (quiet ? '（这一天没有聊天。）' : '（没有）'), '</这一天的对话>',
    ...(focused ? ['<这一天的专注>', `陪对方专注了 ${focus.count} 次，共 ${focus.minutes} 分钟。`, '</这一天的专注>'] : []),
    ...(night ? ['<这天夜里>', night, '</这天夜里>'] : []),
    ...(life ? ['<这一天你自己的小事>', life, '</这一天你自己的小事>'] : []),
    ...(memories ? ['<关于对方的记忆>（只用来知道怎么称呼对方、明白对方说的事，不要从这里写这一天没发生的事）', memories, '</关于对方的记忆>'] : []),
    '请写这一天的日记。',
  ].join('\n');
  return { systemPrompt, prompt };
}
// 整理模型的输出：去掉名字、日期、标题这类前缀，整段的引号和 Markdown 记号，空行合并；超过 chars 字时在句末截断，找不到句末就不要。
const ENDINGS = ['。', '！', '？', '!', '?', '…', '～', '）'];
export function cleanDiary(raw, { redact = value => String(value ?? '') } = {}) {
  let text = redact(String(raw ?? '')).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  text = text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/^[#>*\-\s]+/u, '').replace(/^(?:日记|今天的日记|祢豆子的日记)\s*[:：]\s*/u, '').replace(/^\d{4}年\d{1,2}月\d{1,2}日(?:\s*(?:星期|周)[一二三四五六日天])?\s*[\n，,：:]\s*/u, '');
  if (/^[“"「『][^“”"「」『』]*[”"」』]$/u.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/[ \t]*\n\s*/g, '\n').trim();
  const chars = Array.from(text);
  if (chars.length > DIARY_LIMITS.chars) {
    const cut = chars.slice(0, DIARY_LIMITS.chars).join(''), end = Math.max(...ENDINGS.map(mark => cut.lastIndexOf(mark)));
    text = end >= 8 ? cut.slice(0, end + 1).trim() : '';
  }
  return text;
}
