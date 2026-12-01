// 陪你专注：每一次专注的记录。计时在页面里做（按开始时刻算剩余时间，见 dist/motion-engine.js 的 focus 系列函数），到点或提前结束时页面把
// 这一次交给本地服务，记在 data/focus.json（和 memory.json、diary.json 一样：进程内排成一队，先写同目录的临时文件再改名），不进数据库
// （应用库结构仍是版本 1）。这里放存储、校验和统计；小本子里的次数和时长、聊天系统提示里的那一行、写日记时带上的专注情况都从这里来，
// 怎么用由 application.mjs 决定。这个功能自己不调用模型。
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';

// minMinutes、maxMinutes：一轮专注可以定多长；keepSeconds：提前结束时，专注不到这么久的不记；days：小本子里统计最近几天；
// sessions：文件里最多留多少次（最早的先丢）；slackMs：页面报来的时间和服务的时钟最多差多少；maxAgeMs：多久以前开始的专注不再收。
export const FOCUS_LIMITS = Object.freeze({ minMinutes: 5, maxMinutes: 120, keepSeconds: 300, days: 7, sessions: 5000, slackMs: 5000, maxAgeMs: 7 * 86400000 });
const problem = (status, message) => Object.assign(new Error(message), { status });
const pad = value => String(value).padStart(2, '0');
const localDate = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
const FOCUS_ID = /^f_[-a-zA-Z0-9]{8,64}$/;

// 文件里的一次专注：{id, startedAt, minutes, focusedSeconds, completed}。startedAt 是开始的时刻（毫秒），minutes 是定的时长，
// focusedSeconds 是真正专注的秒数（不算暂停；完成的就是定的时长），completed 是有没有专注到点。读不懂的那一条丢掉。
function readSession(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !FOCUS_ID.test(raw.id)) return null;
  const { startedAt, minutes, focusedSeconds } = raw;
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0) return null;
  if (!Number.isInteger(minutes) || minutes < FOCUS_LIMITS.minMinutes || minutes > FOCUS_LIMITS.maxMinutes) return null;
  if (!Number.isInteger(focusedSeconds) || focusedSeconds < 0 || focusedSeconds > minutes * 60) return null;
  return { id: raw.id, startedAt, minutes, focusedSeconds, completed: raw.completed === true };
}
// 页面报来的一次专注，按服务的时钟 now（毫秒）核对：开始的时刻不能在将来，也不能太久以前；专注的时长不能比从开始到现在还长。
// 完成的按定的时长算；提前结束且不到 keepSeconds 的不记（skip:'short'）。格式不对的抛 400。
export function prepareSession(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem(400, '专注记录的格式不正确。');
  if (typeof input.id !== 'string' || !FOCUS_ID.test(input.id)) throw problem(400, '专注记录的标识无效。');
  const { startedAt, minutes } = input;
  if (!Number.isInteger(minutes) || minutes < FOCUS_LIMITS.minMinutes || minutes > FOCUS_LIMITS.maxMinutes) throw problem(400, `专注时长需要是 ${FOCUS_LIMITS.minMinutes} 到 ${FOCUS_LIMITS.maxMinutes} 分钟之间的整数。`);
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > now + FOCUS_LIMITS.slackMs) throw problem(400, '专注开始的时间不对。');
  if (startedAt < now - FOCUS_LIMITS.maxAgeMs) throw problem(400, '这次专注是很久以前的了，不再记录。');
  if (typeof input.completed !== 'boolean') throw problem(400, '专注记录的格式不正确。');
  const focusedSeconds = input.completed ? minutes * 60 : input.focusedSeconds;
  if (!Number.isInteger(focusedSeconds) || focusedSeconds < 0 || focusedSeconds > minutes * 60) throw problem(400, '专注的时长不对。');
  if (focusedSeconds * 1000 > now - startedAt + FOCUS_LIMITS.slackMs) throw problem(400, '专注的时长和开始的时间对不上。');
  if (!input.completed && focusedSeconds < FOCUS_LIMITS.keepSeconds) return { skip: 'short' };
  return { session: { id: input.id, startedAt, minutes, focusedSeconds, completed: input.completed } };
}

// focus.json：{version:1, sessions:[{id,startedAt,minutes,focusedSeconds,completed}]}，按开始的时刻排。
export function createFocusStore(file) {
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw problem(500, '无法读取专注记录 data/focus.json。'); }
    let data;
    try { data = JSON.parse(raw.replace(/^﻿/, '')); }
    catch { throw problem(500, '专注记录 data/focus.json 已损坏，读不出来。下一次专注记下来时会重新开始记。'); }
    const sessions = new Map();
    for (const session of (Array.isArray(data?.sessions) ? data.sessions : []).map(readSession)) if (session && !sessions.has(session.id)) sessions.set(session.id, session);
    return [...sessions.values()];
  }
  async function save(sessions) {
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    const kept = [...sessions].sort((a, b) => a.startedAt - b.startedAt).slice(-FOCUS_LIMITS.sessions);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify({ version: 1, sessions: kept }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await replaceFile(temp, file);
    } catch {
      await rm(temp, { force: true });
      throw problem(500, '无法写入专注记录 data/focus.json，请确认磁盘空间，以及文件没有被其他程序占用。');
    }
  }
  return {
    file,
    // 全部记录，按开始的时刻排。
    list: () => serialize(file, async () => (await load()).sort((a, b) => a.startedAt - b.startedAt)),
    // 记下一次专注。同一个标识只记一次（页面重发、两个窗口同时到点时不会记两遍）；文件读不出来时从这一次重新开始记。
    // 返回 {recorded:true, session}，或 {recorded:false, reason:'short'|'duplicate'}。
    add: (input, now = Date.now()) => serialize(file, async () => {
      const prepared = prepareSession(input, now);
      if (prepared.skip) return { recorded: false, reason: prepared.skip };
      let sessions = []; try { sessions = await load(); } catch {}
      if (sessions.some(session => session.id === prepared.session.id)) return { recorded: false, reason: 'duplicate' };
      await save([...sessions, prepared.session]);
      return { recorded: true, session: { ...prepared.session } };
    }),
  };
}

// ---- 统计 ----
// 几次专注加起来：次数，和专注的分钟数（秒数先加起来，再四舍五入到分钟）。
const total = sessions => ({ count: sessions.length, minutes: Math.round(sessions.reduce((sum, session) => sum + session.focusedSeconds, 0) / 60) });
// 本机时间的某一天（YYYY-MM-DD）里的专注：{count, minutes}。一次专注算在它开始的那一天。
export const focusOn = (sessions, date) => total(sessions.filter(session => localDate(session.startedAt) === date));
// 有专注记录的日子（本机日期），从 from（毫秒，含）到 to（毫秒，不含）。
export const focusDates = (sessions, from, to) => [...new Set(sessions.filter(session => session.startedAt >= from && session.startedAt < to).map(session => localDate(session.startedAt)))];
// 给小本子的：今天和最近 days 天（含今天）的次数和分钟数，以及这几天每一天的。
export function focusSummary(sessions, now = new Date(), days = FOCUS_LIMITS.days) {
  const dates = [];
  for (let back = days - 1; back >= 0; back--) { const day = new Date(now); day.setDate(day.getDate() - back); dates.push(localDate(day)); }
  const today = dates.at(-1), recent = sessions.filter(session => dates.includes(localDate(session.startedAt)));
  return { today: { date: today, ...focusOn(sessions, today) }, recent: { days, ...total(recent) }, days: dates.map(date => ({ date, ...focusOn(sessions, date) })) };
}
// 每轮聊天的系统提示里，接在时间那一行后面的一行：今天有专注记录时才有。
export const focusLine = ({ count = 0, minutes = 0 } = {}) => count > 0
  ? `今天你已经陪用户专注了 ${count} 次，共 ${minutes} 分钟（用户在页面上开了专注计时，你在旁边安静地陪着；专注时用户在做什么，你不知道）。和当前话题无关时不必提起。`
  : '';
