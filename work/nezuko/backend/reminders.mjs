// 提醒和待办：她可以帮对方设提醒（到点在设提醒的那段对话里叫对方）、记待办（没有时间，做完了标成完成）。
// 存在 data/reminders.json（和 memory.json 一样：进程内排成一队，先写同目录的临时文件再改名），不进数据库（应用库结构仍是版本 1）。
// 时间一律存绝对时间戳（毫秒），按服务的本机时区显示；“明早八点”这类说法由模型按系统提示里的本机时间换算成带时区的 ISO 时间，这里只解析和校验。
// 这里放存储、校验、重复提醒的下一次、给模型的四个工具（Pi 的 AgentTool，参数用 TypeBox）、到点时她说的那句话的提示词，以及给模型和页面的说法；
// 什么时候检查、怎么送达（写进对话、页面提示）由 application.mjs 和 server.mjs 负责。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Type, StringEnum } from '@earendil-works/pi-ai';
import { serialize, replaceFile } from './settings.mjs';
import { systemPromptFor, personaOf } from './persona.mjs';

// chars：文字最多多少字；active：同时有效（还没到点）的提醒最多几条；todos：没做完的待办最多几条；lateMs：服务没开着时，过了点多久以内的还补发，
// 更早的标成错过；noticeMs：过了点这么久才送到就算晚了，她要说明；keep：已提醒、错过、完成和取消的记录最多留几条（最早的先丢）；tickMs：多久检查一次；
// listed：系统提示和工具结果里每种最多列几条；timeoutMs、maxTokens、replyChars：到点时生成她那句话最多等多久、输出上限、最多留多少字。
export const REMINDER_LIMITS = Object.freeze({ chars: 100, active: 50, todos: 50, lateMs: 12 * 3600000, noticeMs: 2 * 60000, keep: 200, tickMs: 20000, listed: 10, timeoutMs: 25000, maxTokens: 500, replyChars: 120 });
export const REPEATS = Object.freeze({ none: '不重复', daily: '每天', weekdays: '工作日', weekly: '每周' });
export const REMINDER_STATUSES = Object.freeze({ pending: '待提醒', fired: '已提醒', missed: '错过了', done: '已完成', cancelled: '已取消' });
// 到点时请模型说那句话的系统提示以这句开头；模拟模型靠它把这种请求和聊天请求分开，就像识别开场问候那样。
export const REMINDER_SYSTEM_PREFIX = '这一次是到点提醒';
export const REMINDER_TOOL_NAMES = Object.freeze(['set_reminder', 'add_todo', 'list_reminders', 'cancel_or_done']);
const problem = (status, message) => Object.assign(new Error(message), { status });
const pad = value => String(value).padStart(2, '0');
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const ID = /^[rt][0-9a-f]{6}$/;
const clean = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
// 找待办和提醒时忽略空白和标点：“买猫粮。”和“买 猫粮”算同一件。
const plain = text => String(text).replace(/[\s，。,.!！?？、；;：:“”"'‘’（）()]/g, '').toLowerCase();

// ---- 时间 ----
// 模型给的时间：带时区的 ISO 8601（“2026-10-04T08:00:00+08:00”，秒可以省，也认“Z”和空格分隔）；不带时区的按本机时间。
// 带的时区和现在本机的时区一样时，按本机的钟点算（模型照着系统提示里的时区写，跨过夏令时的那几天也还是那个钟点）；不一样（比如写成 Z）时按它写的绝对时间算。
// 日子或钟点不存在（2 月 30 日、25 点）时返回 null。
const ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
export function parseWhen(text, now = Date.now()) {
  const match = ISO.exec(String(text ?? '').trim()); if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number), second = Number(match[6] ?? 0), zone = match[7];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const real = new Date(Date.UTC(year, month - 1, day)); if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) return null;
  const offset = !zone ? null : /^z$/i.test(zone) ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2)));
  const localOffset = -new Date(now).getTimezoneOffset();
  if (offset === null || offset === localOffset) return new Date(year, month - 1, day, hour, minute, second).getTime();
  return Date.UTC(year, month - 1, day, hour, minute, second) - offset * 60000;
}
// 现在往后一年（按日历）：提醒最远设到这时。
const yearAfter = now => { const date = new Date(now); date.setFullYear(date.getFullYear() + 1); return date.getTime(); };
const dayStart = value => { const date = new Date(value); return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(); };
// “10月4日 星期日（明天）08:00”；不是今年的加上年份。
export function whenText(at, now = Date.now()) {
  const date = new Date(at), days = Math.round((dayStart(at) - dayStart(now)) / 86400000);
  const near = { [-1]: '昨天', 0: '今天', 1: '明天', 2: '后天' }[days] || '';
  return `${date.getFullYear() !== new Date(now).getFullYear() ? date.getFullYear() + '年' : ''}${date.getMonth() + 1}月${date.getDate()}日 ${WEEKDAYS[date.getDay()]}${near ? `（${near}）` : ''} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
const clock = at => { const date = new Date(at); return `${pad(date.getHours())}:${pad(date.getMinutes())}`; };
// 工作日的提醒落在周末时，挪到下一个星期一的同一个钟点。
const weekday = at => { const date = new Date(at); while ([0, 6].includes(date.getDay())) date.setDate(date.getDate() + 1); return date.getTime(); };
// 重复提醒的下一次：从这一次的时间按本机日历往后数（每天、工作日、每周），钟点不变，取第一个晚于 after 的。
export function nextAt(at, repeat, after = at) {
  if (!REPEATS[repeat] || repeat === 'none') return null;
  const date = new Date(at);
  for (let guard = 0; guard < 800 && date.getTime() <= after; guard++) {
    date.setDate(date.getDate() + (repeat === 'weekly' ? 7 : 1));
    if (repeat === 'weekdays') while ([0, 6].includes(date.getDay())) date.setDate(date.getDate() + 1);
  }
  return date.getTime();
}

// ---- 存储 ----
// reminders.json：{version:1, items:[…]}。每一条：id（提醒 r 开头、待办 t 开头，后面 6 位）、kind（reminder 或 todo）、text、at（到期的时刻，
// 待办没有）、repeat、conversationId（设在哪段对话，null 是在页面上设的）、status（pending、fired、missed、done、cancelled）、createdAt、
// firedAt（提醒的时刻）、endedAt（完成或取消的时刻）、late（服务没开着、晚了才补发）、messageId 和 deliveredTo（她那句话写在哪段对话的哪条消息）、
// seen（页面已经提示过）、noted（错过的已经在聊天里提过）。重复提醒每次到点留下这一条记录，另起一条下一次的。读不懂的那一条丢掉。
function readItem(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ID.test(raw.id) || !['reminder', 'todo'].includes(raw.kind)) return null;
  const text = clean(raw.text); if (!text) return null;
  const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  const at = raw.kind === 'reminder' ? stamp(raw.at) : null; if (raw.kind === 'reminder' && !at) return null;
  const status = REMINDER_STATUSES[raw.status] && !(raw.kind === 'todo' && ['fired', 'missed'].includes(raw.status)) ? raw.status : 'pending';
  return { id: raw.id, kind: raw.kind, text: Array.from(text).slice(0, REMINDER_LIMITS.chars).join(''), at, repeat: raw.kind === 'reminder' && REPEATS[raw.repeat] ? raw.repeat : 'none',
    conversationId: typeof raw.conversationId === 'string' && /^[-a-zA-Z0-9_]{1,128}$/.test(raw.conversationId) ? raw.conversationId : null, status,
    createdAt: stamp(raw.createdAt) || Date.now(), firedAt: stamp(raw.firedAt), endedAt: stamp(raw.endedAt), late: raw.late === true,
    messageId: typeof raw.messageId === 'string' && raw.messageId.length <= 160 ? raw.messageId : null, deliveredTo: typeof raw.deliveredTo === 'string' && /^[-a-zA-Z0-9_]{1,128}$/.test(raw.deliveredTo) ? raw.deliveredTo : null,
    seen: raw.seen === true, noted: raw.noted === true };
}
const copy = item => ({ ...item });
const active = item => item.status === 'pending';
// 先按到期时间，再按创建时间。
const byTime = (a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.createdAt - b.createdAt;

export function createReminderStore(file, { redact = value => String(value ?? '') } = {}) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw problem(500, '无法读取提醒和待办 data/reminders.json。'); }
    let data; try { data = JSON.parse(raw.replace(/^﻿/, '')); } catch { throw problem(500, '提醒和待办 data/reminders.json 已损坏，读不出来。'); }
    const items = [], ids = new Set();
    for (const item of (Array.isArray(data?.items) ? data.items : []).map(readItem)) if (item && !ids.has(item.id)) { ids.add(item.id); items.push(item); }
    return items;
  }
  async function save(items) {
    // 已经结束的（提醒过、错过、完成、取消）最多留 keep 条，最早的先丢；还有效的都留着。
    const ended = items.filter(item => !active(item)).sort((a, b) => (a.firedAt || a.endedAt || a.createdAt) - (b.firedAt || b.endedAt || b.createdAt));
    const drop = new Set(ended.slice(0, Math.max(0, ended.length - REMINDER_LIMITS.keep)));
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify({ version: 1, items: items.filter(item => !drop.has(item)) }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await replaceFile(temp, file);
    } catch {
      await rm(temp, { force: true });
      throw problem(500, '无法写入提醒和待办 data/reminders.json，请确认磁盘空间，以及文件没有被其他程序占用。');
    }
  }
  const newId = (items, kind) => { let id; do id = (kind === 'todo' ? 't' : 'r') + randomBytes(3).toString('hex'); while (items.some(item => item.id === id)); return id; };
  const prepare = value => {
    const text = clean(redact(String(value ?? '')));
    if (!text) throw problem(400, '要提醒的事不能是空的。');
    if (Array.from(text).length > REMINDER_LIMITS.chars) throw problem(400, `要提醒的事最多 ${REMINDER_LIMITS.chars} 个字，说得短一点。`);
    return text;
  };
  // 找一条还有效的：按 id，或者按内容里的关键词（只认出一条时才算）。都没有时抛出带说明的错误。
  function pick(items, { id, text } = {}) {
    if (typeof id === 'string' && id.trim()) {
      const item = items.find(entry => entry.id === id.trim().toLowerCase());
      if (!item) throw problem(404, `没有 id 是 ${clean(id).slice(0, 12)} 的提醒或待办，可以先用 list_reminders 看看。`);
      return item;
    }
    const key = plain(text || ''); if (!key) throw problem(400, '要说清是哪一条：给 id，或者给内容里的关键词。');
    const found = items.filter(active).filter(item => plain(item.text).includes(key) || key.includes(plain(item.text)));
    if (found.length === 1) return found[0];
    if (!found.length) throw problem(404, `没有找到内容里有“${clean(text).slice(0, 20)}”的提醒或待办。`);
    throw problem(409, `有 ${found.length} 条都对得上：${found.slice(0, 5).map(item => `${item.id} ${item.text}`).join('；')}。请用 id 指明是哪一条。`);
  }
  return {
    file,
    list: () => serialize(file, async () => (await load()).map(copy)),
    // 设提醒：at 是模型给的时间（字符串）或页面给的时刻（毫秒）；必须在 now 之后、一年以内。同样的内容和时间已经有一条有效的，就是那一条（模型重复调用不会设两条）。
    addReminder: ({ at, text, repeat = 'none', conversationId = null }, now = Date.now()) => serialize(file, async () => {
      const items = await load(), body = prepare(text);
      if (repeat !== undefined && repeat !== null && !REPEATS[repeat]) throw problem(400, '重复方式只能是 none、daily、weekdays、weekly 之一。');
      let when = typeof at === 'number' ? at : parseWhen(at, now);
      if (!Number.isSafeInteger(when)) throw problem(400, '时间的格式不对：要带时区的 ISO 时间，比如 2026-10-04T08:00:00+08:00。');
      if (repeat === 'weekdays') when = weekday(when);
      if (when <= now) throw problem(400, `这个时间（${whenText(when, now)}）已经过去了，现在是 ${whenText(now, now)}，换一个以后的时间吧。`);
      if (when > yearAfter(now)) throw problem(400, '提醒最远只能设到一年以后。');
      const same = items.find(item => active(item) && item.kind === 'reminder' && item.at === when && plain(item.text) === plain(body));
      if (same) return { item: copy(same), existed: true };
      if (items.filter(item => active(item) && item.kind === 'reminder').length >= REMINDER_LIMITS.active) throw problem(409, `同时有效的提醒最多 ${REMINDER_LIMITS.active} 条，先取消一些不用的吧。`);
      const item = { id: newId(items, 'reminder'), kind: 'reminder', text: body, at: when, repeat: repeat || 'none', conversationId: conversationId || null, status: 'pending', createdAt: now, firedAt: null, endedAt: null, late: false, messageId: null, deliveredTo: null, seen: false, noted: false };
      items.push(item); await save(items); return { item: copy(item), existed: false };
    }),
    // 记待办：没有时间。一样的待办还没做完时就是那一条。
    addTodo: ({ text, conversationId = null }, now = Date.now()) => serialize(file, async () => {
      const items = await load(), body = prepare(text);
      const same = items.find(item => active(item) && item.kind === 'todo' && plain(item.text) === plain(body));
      if (same) return { item: copy(same), existed: true };
      if (items.filter(item => active(item) && item.kind === 'todo').length >= REMINDER_LIMITS.todos) throw problem(409, `没做完的待办最多 ${REMINDER_LIMITS.todos} 条，先把做完的标掉吧。`);
      const item = { id: newId(items, 'todo'), kind: 'todo', text: body, at: null, repeat: 'none', conversationId: conversationId || null, status: 'pending', createdAt: now, firedAt: null, endedAt: null, late: false, messageId: null, deliveredTo: null, seen: false, noted: false };
      items.push(item); await save(items); return { item: copy(item), existed: false };
    }),
    // 取消提醒，或者把待办标成完成（action 可以指定 cancel 或 done；不指定时提醒是取消，待办是完成）。已经结束的那一条原样返回。
    end: ({ id, text, action } = {}, now = Date.now()) => serialize(file, async () => {
      const items = await load(), item = pick(items, { id, text });
      if (!active(item)) return { item: copy(item), already: true };
      const status = action === 'cancel' ? 'cancelled' : action === 'done' ? (item.kind === 'todo' ? 'done' : 'cancelled') : item.kind === 'todo' ? 'done' : 'cancelled';
      Object.assign(item, { status, endedAt: now }); await save(items); return { item: copy(item), already: false };
    }),
    // 到点了：这一条记为已提醒（late：晚了才补发），重复的另起一条下一次（晚于 now）。返回 {item, next}。这一条已经不是待提醒（刚被取消）时返回 null。
    fire: (id, { firedAt, late = false, messageId = null, deliveredTo = null }, now = Date.now()) => serialize(file, async () => {
      const items = await load(), item = items.find(entry => entry.id === id);
      if (!item || item.status !== 'pending' || item.kind !== 'reminder') return null;
      Object.assign(item, { status: 'fired', firedAt, late, messageId, deliveredTo, seen: false });
      const next = item.repeat !== 'none' ? { ...item, id: newId(items, 'reminder'), at: nextAt(item.at, item.repeat, now), status: 'pending', createdAt: now, firedAt: null, endedAt: null, late: false, messageId: null, deliveredTo: null, seen: false, noted: false } : null;
      if (next) items.push(next);
      await save(items); return { item: copy(item), next: next && copy(next) };
    }),
    // 错过了（过点超过 lateMs 才发现，服务那时没开着）：记为错过，重复的另起一条下一次。
    miss: (id, now = Date.now()) => serialize(file, async () => {
      const items = await load(), item = items.find(entry => entry.id === id);
      if (!item || item.status !== 'pending' || item.kind !== 'reminder') return null;
      Object.assign(item, { status: 'missed', endedAt: now, noted: false });
      const next = item.repeat !== 'none' ? { ...item, id: newId(items, 'reminder'), at: nextAt(item.at, item.repeat, now), status: 'pending', createdAt: now, endedAt: null, firedAt: null, late: false, messageId: null, deliveredTo: null, seen: false, noted: false } : null;
      if (next) items.push(next);
      await save(items); return { item: copy(item), next: next && copy(next) };
    }),
    // 页面已经提示过这几条（seen），或者聊天时已经提过这几条错过的（noted）。
    mark: (ids, field) => serialize(file, async () => {
      if (!['seen', 'noted'].includes(field)) throw new Error('unknown mark');
      const items = await load(), wanted = new Set(Array.isArray(ids) ? ids : []); let changed = 0;
      for (const item of items) if (wanted.has(item.id) && !item[field]) { item[field] = true; changed++; }
      if (changed) await save(items); return changed;
    }),
  };
}

// ---- 给模型的四个工具 ----
// Pi 的 AgentTool（AgentHarnessTool）：参数用 TypeBox，失败时直接抛出（Pi 把说明交还模型，页面的工具记录标成失败）。feature 让 Pi 适配器按 config.env 的
// REMINDERS 决定这一轮给不给模型这些工具。工具在 toolContext.reminders 里拿到这一轮的提醒服务（application.mjs 的 reminderTools），
// 提醒关着或这一轮没有时说明提醒关着。结果的第一行是给人看的（页面上那一小行），后面是给模型的话。
const serviceOf = toolContext => { const service = toolContext?.reminders; if (!service) throw new Error('提醒功能现在关着，没法设提醒或记待办。可以请对方在设置里打开“提醒和待办”。'); return service; };
const result = (lines, details = {}) => ({ content: [{ type: 'text', text: lines.filter(Boolean).join('\n') }], details });
const repeatText = repeat => repeat && repeat !== 'none' ? REPEATS[repeat] : '不重复';
export function listText(items, now = Date.now(), limit = REMINDER_LIMITS.listed) {
  const upcoming = items.filter(item => item.kind === 'reminder' && active(item)).sort(byTime), todos = items.filter(item => item.kind === 'todo' && active(item)).sort(byTime);
  const lines = [];
  lines.push(upcoming.length ? `还没到的提醒 ${upcoming.length} 条：${upcoming.slice(0, limit).map(item => `${item.id} ${whenText(item.at, now)} ${item.text}（${repeatText(item.repeat)}）`).join('；')}${upcoming.length > limit ? '；……' : ''}。` : '还没到的提醒：没有。');
  lines.push(todos.length ? `没做完的待办 ${todos.length} 条：${todos.slice(0, limit).map(item => `${item.id} ${item.text}`).join('；')}${todos.length > limit ? '；……' : ''}。` : '没做完的待办：没有。');
  return lines;
}
export function reminderTools() {
  const tool = (name, label, description, parameters, execute) => ({ name, label, description, parameters, feature: 'reminders', replay: 'safe', execute: async (toolCallId, params, onUpdate, toolContext) => execute(params || {}, serviceOf(toolContext)) });
  return [
    tool('set_reminder', '设提醒', '帮对方设一个到点提醒：到了那个时间，你会在这段对话里提醒对方。对方说“提醒我……”“到时候叫我……”时用。时间按系统提示里的当前本机时间和时区换算成具体时刻，必须是以后的时间，最远一年。设好后用你的口吻简短确认时间和事情。',
      Type.Object({
        at: Type.String({ description: '提醒的时刻，带时区的 ISO 8601，例如 2026-10-04T08:00:00+08:00。按系统提示里的当前本机时间换算“半小时后”“明早八点”“下周五下午三点”这类说法，时区写成系统提示里的那个。' }),
        text: Type.String({ description: '到点时提醒对方什么，简短，最多 100 个字，例如“带伞”“给妈妈打电话”。' }),
        repeat: Type.Optional(StringEnum(['none', 'daily', 'weekdays', 'weekly'], { description: '重复方式：none 不重复（默认）、daily 每天、weekdays 工作日（周一到周五）、weekly 每周同一天。' })),
      }),
      async (params, service) => {
        const { item, existed } = await service.setReminder(params);
        return result([`${existed ? '这个提醒已经设过了' : '设好了提醒'}：${whenText(item.at, service.now())}，${item.text}，${repeatText(item.repeat)}。`, `（id ${item.id}。到点时会在这段对话里提醒对方。用你自己的口吻简短确认时间和事情就好，不用提 id。）`], { reminder: { id: item.id, at: item.at, text: item.text, repeat: item.repeat } });
      }),
    tool('add_todo', '记待办', '帮对方记一件要做、但没有具体时间的事（待办），比如“买猫粮”。对方说“记一下要……”“别让我忘了……”又没说时间时用；有时间的用 set_reminder。记好后简短确认。',
      Type.Object({ text: Type.String({ description: '要做的事，简短，最多 100 个字，例如“买猫粮”。' }) }),
      async (params, service) => {
        const { item, existed } = await service.addTodo(params);
        return result([`${existed ? '这件事已经在待办里了' : '记进了待办'}：${item.text}。`, `（id ${item.id}。待办没有时间，不会到点提醒；对方说做完了时用 cancel_or_done 标成完成。简短确认就好。）`], { todo: { id: item.id, text: item.text } });
      }),
    tool('list_reminders', '看提醒和待办', '列出还没到的提醒和没做完的待办（带 id）。对方问“我有哪些提醒”“待办还有什么”，或者你要取消、完成某一条却不知道 id 时用。',
      Type.Object({}),
      async (params, service) => result([...listText(await service.list(), service.now()), '（给对方说的时候用自然的话，不用念 id。）'])),
    tool('cancel_or_done', '取消或完成', '取消一个提醒，或者把一件待办标成完成。对方说“不用提醒了”“那个提醒取消吧”“猫粮买好了”时用。给 id（系统提示或 list_reminders 里有），或者给内容里的关键词；action 不给时，提醒是取消、待办是完成。',
      Type.Object({
        id: Type.Optional(Type.String({ description: '提醒（r 开头）或待办（t 开头）的 id。' })),
        text: Type.Optional(Type.String({ description: '没有 id 时，用内容里的关键词找，比如“猫粮”。' })),
        action: Type.Optional(StringEnum(['cancel', 'done'], { description: 'cancel 取消（不用做了），done 完成（做完了）。' })),
      }),
      async (params, service) => {
        const { item, already } = await service.end(params), now = service.now();
        const what = item.kind === 'todo' ? `待办“${item.text}”` : `提醒“${whenText(item.at, now)} ${item.text}”`;
        return result([already ? `${what}之前已经${REMINDER_STATUSES[item.status]}了。` : `${item.status === 'done' ? '标成完成了' : '取消了'}：${what}。`, '（用你自己的口吻简短说一声就好。）'], { ended: { id: item.id, status: item.status } });
      }),
  ];
}

// ---- 每轮系统提示里的几行 ----
// 有提醒或待办时才有：告诉她现在有哪些（带 id，好直接取消或完成），平时不要主动提。错过的提醒（服务那时没开着）单独一行，请她这次轻轻提一句。
export function reminderLines(items, now = Date.now()) {
  const lines = [], current = items.filter(active);
  if (current.length) lines.push(`对方的提醒和待办（用工具设、取消或完成；对方说起时再用，平时不要主动提）：${listText(current, now).join('')}`);
  const missed = items.filter(item => item.status === 'missed' && !item.noted).sort(byTime);
  if (missed.length) lines.push(`前一阵本地服务没开着，这些提醒到点时没能提醒对方：${missed.slice(0, REMINDER_LIMITS.listed).map(item => `${whenText(item.at, now)} ${item.text}`).join('；')}。这一次回复里顺带轻轻提一句（比如说那会儿没能提醒，问问后来有没有记得），一两句就好，不用反复道歉。`);
  return lines;
}

// 开场问候的要求里关于待办的一条（application.mjs 决定哪天提：大约一半的日子，一天最多一次）：顺口提一件，不要像在催。
export function todoGreetingRule(todos) {
  const list = todos.slice(0, 3).map(item => `“${item.text}”`).join('、');
  return list ? `对方的待办清单里有：${list}。这次打招呼可以顺口提一句其中一件（比如问问做了没有），只提一件，说得轻一点，不要像在催。` : '';
}

// ---- 到点时她说的那句话 ----
// 按当前人设、本机时间和记忆（context，buildSystemContext 给的）请模型写一两句；late 是晚了多少毫秒（服务没开着，现在才补发），晚了超过两分钟就要说明晚了。
export function reminderRequest({ persona, context = '', item, now = Date.now(), late = 0 }) {
  const demon = personaOf(persona) === 'demon', behind = late > REMINDER_LIMITS.noticeMs;
  const rules = [
    '提醒的要求：',
    `1. 对方之前请你在 ${whenText(item.at, now)} 提醒“${item.text}”。现在到点了，你在聊天里提醒对方这件事。`,
    behind ? `2. 你晚了：本来该在 ${clock(item.at)} 提醒的，现在才说（本地服务那时没开着）。要说明晚了，比如“刚才 ${clock(item.at)} 该提醒你${item.text}的……”，然后再提醒。` : '2. 直接提醒，不用寒暄太多。',
    '3. 只说一两句，加起来不超过五十个字；只输出你要说的话（和括号里的动作），不加引号、标题、名字或任何说明，不用 Markdown。',
    '4. 提醒的事要说清楚，原样带上；不要编造对方现在在做什么。',
    demon ? '5. 用你鬼时期的样子说：只说几个字，可以拉拉对方的袖子、用括号写一个动作，可以来一声“嗯嗯！”。' : '5. 用你人类时期的样子说：口语、温柔，像家里人随口叮嘱一句。',
  ].join('\n');
  const systemPrompt = [`${REMINDER_SYSTEM_PREFIX}：对方之前请你到点提醒一件事，现在到点了。下面是你平时的样子和规矩，还有现在的时间和你记得的事，照着它们说。`, systemPromptFor(persona), context, rules].filter(Boolean).join('\n\n');
  return { systemPrompt, prompt: `（到点了：${item.text}）` };
}
// 模型没说成时用的句子。
export function reminderFallback({ persona, item, late = 0 }) {
  const behind = late > REMINDER_LIMITS.noticeMs;
  if (personaOf(persona) === 'demon') return behind ? `（拉拉你的袖子）${clock(item.at)}…晚了。${item.text}…！嗯嗯！` : `（拉拉你的袖子）到点了…${item.text}！嗯嗯！`;
  return behind ? `刚才 ${clock(item.at)} 该提醒你${item.text}的……我晚了一会儿，别忘了哦。` : `到点啦，提醒你：${item.text}。别忘了哦。`;
}
// 整理模型的输出：去掉名字前缀、整句的引号和 Markdown 记号，空行合并成换行；超过 replyChars 字时在句末截断，找不到句末就不要。
const ENDINGS = ['。', '！', '？', '!', '?', '…', '～', '）'];
export function cleanReminder(raw, { redact = value => String(value ?? '') } = {}) {
  let text = redact(String(raw ?? '')).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  text = text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/^(?:灶门)?(?:祢豆子|提醒)\s*[:：]\s*/u, '').replace(/^[#>*\-\s]+/u, '');
  if (/^[“"「『][^“”"「」『』]*[”"」』]$/u.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/[ \t]*\n\s*/g, '\n').trim();
  const chars = Array.from(text);
  if (chars.length > REMINDER_LIMITS.replyChars) {
    const cut = chars.slice(0, REMINDER_LIMITS.replyChars).join(''), end = Math.max(...ENDINGS.map(mark => cut.lastIndexOf(mark)));
    text = end >= 4 ? cut.slice(0, end + 1).trim() : '';
  }
  return text;
}

// ---- 给页面的 ----
// GET /api/reminders：还没到的提醒、没做完的待办、最近的记录（已提醒、错过、完成、取消，新的在前）和页面还没提示过的已提醒（unseen）。
export function publicReminder(item, now = Date.now()) {
  return { id: item.id, kind: item.kind, text: item.text, at: item.at, when: item.at ? whenText(item.at, now) : '', repeat: item.repeat, repeatText: item.kind === 'reminder' ? repeatText(item.repeat) : '', status: item.status, statusText: REMINDER_STATUSES[item.status], createdAt: item.createdAt, firedAt: item.firedAt, endedAt: item.endedAt, late: item.late, conversationId: item.deliveredTo || item.conversationId, messageId: item.messageId };
}
export function remindersView(items, { enabled = true, now = Date.now(), history = 30 } = {}) {
  const view = item => publicReminder(item, now);
  return {
    enabled, now,
    upcoming: items.filter(item => item.kind === 'reminder' && active(item)).sort(byTime).map(view),
    todos: items.filter(item => item.kind === 'todo' && active(item)).sort(byTime).map(view),
    history: items.filter(item => !active(item)).sort((a, b) => (b.firedAt || b.endedAt || b.createdAt) - (a.firedAt || a.endedAt || a.createdAt) || (b.at ?? 0) - (a.at ?? 0)).slice(0, history).map(view),
    unseen: items.filter(item => item.status === 'fired' && !item.seen).sort((a, b) => a.firedAt - b.firedAt).map(view),
    limits: { chars: REMINDER_LIMITS.chars, active: REMINDER_LIMITS.active, todos: REMINDER_LIMITS.todos },
  };
}
