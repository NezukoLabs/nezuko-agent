// 长期记忆的定期整理：一天最多一次，在空闲时（或者记忆多到一定条数时），用执行后端的一次性请求（adapter.complete）把记忆整理一遍：
// 合并重复的、更新过时的（比如搬了家）、已经跟进过而且过去了的近况安排归档。整理请求和每轮的记忆整理一样保持中立，不带人设。
// 真要改动时，先把 data/memory.json 和归档备份到 data/memory-backups/（留最近几份），可以在记忆页一键恢复；归档的记忆挪到
// data/memory-archive.json，不再带进对话，小本子里能看到。这里放提示词、对模型输出的核对、归档、备份和整理记录的文件；
// 什么时候整理由 application.mjs 决定，改动由 memory.mjs 的 store.tidy 写进去。
import { readFile, writeFile, rm, mkdir, readdir, copyFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { MEMORY_CATEGORIES, MEMORY_SYSTEM_PREFIX, localTime } from './memory.mjs';

// minItems：少于这么多条不整理；soonItems：多到这么多条时不等空闲，这一轮的记忆整理完就整理；idleMs：最后一轮说完后安静这么久算空闲；
// retryMs：整理失败后多久以内不再试；backups：留几份备份；archive：归档最多留多少条；maxTokens、timeoutMs：整理请求的输出上限和最多等多久；
// maxShare：一次最多动多少比例的记忆（模型的输出离谱时整个不照做）。
export const TIDY_LIMITS = Object.freeze({ minItems: 12, soonItems: 120, idleMs: 20 * 60 * 1000, retryMs: 60 * 60 * 1000, backups: 5, archive: 300, maxTokens: 6000, timeoutMs: 180000, maxShare: 0.6 });
// 整理请求的系统提示以记忆整理的那句开头（模拟模型靠它把这类请求和聊天请求分开），再写明这一次是定期整理。
export const TIDY_SYSTEM_PREFIX = `${MEMORY_SYSTEM_PREFIX}：这一次是定期整理`;
export const TIDY_PROMPT = `${TIDY_SYSTEM_PREFIX}。这些记忆会在以后所有的对话里交给祢豆子（一个陪伴型的聊天伙伴），让她记得用户是谁、在意什么、最近在经历什么。
把全部记忆看一遍，找出要合并、要更新、要归档的，只输出一个 JSON 对象，不要输出别的文字，不要用代码块。格式：
{"merge":[{"ids":["要合并的几条记忆的 id"],"category":"分类","content":"合并后的内容"}],"update":[{"id":"记忆的 id","category":"分类","content":"新的内容"}],"archive":[{"id":"记忆的 id","reason":"为什么归档"}]}
没有要改的就输出 {"merge":[],"update":[],"archive":[]}。大多数记忆不需要改动。

规则：
1. 合并：说的是同一件事、重复或者几乎重复的几条，合并成一条，把它们说到的都留下（比如“喜欢樱花”和“最喜欢樱花”合成“最喜欢樱花”；“养了一只橘猫”和“猫叫团子”合成“养了一只叫团子的橘猫”）。不是同一件事的不要合并。
2. 更新：只用于前后矛盾、后来变了的（比如以前住杭州、后来搬到了上海），以更新日子较近的为准。新旧两条都在时，用 merge 把它们合并成一条，写成现在的情况（需要时带一句以前的）；只有旧的那条时，才用 update 把它改成现在的情况。意思没变的不要改写，哪怕换个说法读起来更顺。
3. 归档：只限近况安排（event）——事情的日子已经过去、而且已经问过后来怎么样了（标着“已经问过”）的；或者事情过去一个月以上、以后聊天用不上的。名字、生日、喜好、身边的人、长期的习惯和目标不要归档。
4. 只根据这些记忆本身整理，不要编造记忆里没有的内容，不要把两件不同的事混在一起，拿不准的就不动。用户手动添加的记忆只在和别的记忆重复时合并。
5. 每条记忆写成一句简短的中文，不超过 60 个字，省略主语“用户”。分类只能是 identity（个人信息）、preference（喜好习惯）、event（近况安排）、relation（身边的人）、other（其他）之一。`;

const pad = value => String(value).padStart(2, '0');
const dayOf = at => { const date = new Date(at); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
// 整理请求的正文：当前日期和全部记忆（每行一条 JSON：分类、内容、更新的日子；近况安排带着事情的日子、可以问的日子和问过没有）。
export function tidyRequest(items, now = new Date()) {
  const lines = items.map(item => JSON.stringify({ id: item.id, category: item.category, content: item.content, updated: dayOf(item.updatedAt), ...(item.when ? { when: item.when } : {}), ...(item.followUpOn ? { followUpOn: item.followUpOn } : {}), ...(item.askedAt ? { asked: '已经问过' } : {}), ...(item.origin === 'manual' ? { origin: '用户手动添加' } : {}) }));
  return { systemPrompt: TIDY_PROMPT, prompt: [`当前日期：${localTime(now)}`, '', '<全部记忆>', ...lines, '</全部记忆>', '', `一共 ${items.length} 条。请整理。`].join('\n') };
}
// 核对模型的输出：只认已有的 id，每条记忆只能出现在一个操作里；合并至少两条；内容不能是空的；归档只限近况安排；
// 一次动到的记忆超过 maxShare 就当这次没整理。返回 {merge, update, archive}，都可以是空的。
export function parseTidy(text, items) {
  const raw = String(text ?? ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}'), empty = { merge: [], update: [], archive: [] };
  if (start < 0 || end <= start) return empty;
  let data = null; for (const tail of ['', '}', ']}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  if (!data || typeof data !== 'object') return empty;
  const known = new Map(items.map(item => [item.id, item])), used = new Set(), plan = { merge: [], update: [], archive: [] };
  const category = (value, fallback) => MEMORY_CATEGORIES[value] ? value : fallback;
  const claim = ids => { if (ids.some(id => !known.has(id) || used.has(id))) return false; ids.forEach(id => used.add(id)); return true; };
  for (const entry of Array.isArray(data.merge) ? data.merge : []) {
    const ids = [...new Set((Array.isArray(entry?.ids) ? entry.ids : []).filter(id => typeof id === 'string'))], content = String(entry?.content ?? '').trim();
    if (ids.length < 2 || !content || !claim(ids)) continue;
    plan.merge.push({ ids, content, category: category(entry.category, known.get(ids[0]).category) });
  }
  for (const entry of Array.isArray(data.update) ? data.update : []) {
    const id = entry?.id, item = known.get(id), content = String(entry?.content ?? '').trim();
    if (!item || !content || used.has(id) || content === item.content && category(entry.category, item.category) === item.category) continue;
    claim([id]); plan.update.push({ id, content, category: category(entry.category, item.category) });
  }
  for (const entry of Array.isArray(data.archive) ? data.archive : []) {
    const id = entry?.id;
    if (known.get(id)?.category !== 'event' || !claim([id])) continue;
    plan.archive.push({ id, reason: String(entry?.reason ?? '').trim().slice(0, 60) });
  }
  return used.size > Math.max(2, Math.floor(items.length * TIDY_LIMITS.maxShare)) ? empty : plan;
}
export const planSize = plan => plan.merge.length + plan.update.length + plan.archive.length;

// ---- 文件 ----
async function readJson(file, fallback) {
  let raw; try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  try { return JSON.parse(raw.replace(/^﻿/, '')); } catch { return fallback; }
}
async function writeJson(file, data) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try { await mkdir(path.dirname(file), { recursive: true }); await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); await replaceFile(temp, file); }
  catch (error) { await rm(temp, { force: true }); throw error; }
}

// 归档：data/memory-archive.json，{version:1, items:[{...记忆, archivedAt, reason}]}，新的在前，最多 archive 条。
export function createArchiveStore(file) {
  const load = async () => { const data = await readJson(file, {}); return Array.isArray(data?.items) ? data.items.filter(item => item && typeof item.id === 'string' && typeof item.content === 'string' && item.content.trim()) : []; };
  return {
    file,
    list: () => serialize(file, async () => (await load()).map(item => ({ ...item }))),
    add: entries => serialize(file, async () => { const items = [...entries.map(item => ({ ...item })), ...await load()].slice(0, TIDY_LIMITS.archive); await writeJson(file, { version: 1, items }); return items.length; }),
    replace: items => serialize(file, async () => { await writeJson(file, { version: 1, items: (Array.isArray(items) ? items : []).slice(0, TIDY_LIMITS.archive) }); }),
  };
}
// 整理的记录：data/memory-tidy.json，{version:1, lastDate, lastAt, result:{merged, updated, archived, backup}}；记忆页显示上一次整理了什么。
export function createTidyState(file) {
  return {
    file,
    get: () => serialize(file, async () => { const data = await readJson(file, {}); return { lastDate: /^\d{4}-\d{2}-\d{2}$/.test(data?.lastDate) ? data.lastDate : '', lastAt: Number(data?.lastAt) || 0, result: data?.result && typeof data.result === 'object' ? data.result : null }; }),
    put: state => serialize(file, () => writeJson(file, { version: 1, ...state })),
  };
}

// ---- 备份：data/memory-backups/ ----
// 每次真要改动之前，把 memory.json 和 memory-archive.json 原样复制一份（memory-20261014-203000.json、archive-20261014-203000.json），
// 留最近 backups 份；恢复时换回那一份（恢复之前也先备份一次，恢复本身也能撤回）。
const stampOf = at => { const date = new Date(at); return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`; };
const BACKUP_NAME = /^\d{8}-\d{6}$/;
export async function backupMemory({ dir, memoryFile, archiveFile, at = Date.now() }) {
  await mkdir(dir, { recursive: true });
  let name = stampOf(at), files = await readdir(dir);
  // 同一秒里已经有一份时往后挪一秒，名字不重复。
  for (let next = at; files.includes(`memory-${name}.json`); ) { next += 1000; name = stampOf(next); }
  for (const [file, prefix] of [[memoryFile, 'memory'], [archiveFile, 'archive']]) {
    try { await copyFile(file, path.join(dir, `${prefix}-${name}.json`)); } catch (error) { if (error.code !== 'ENOENT') throw error; if (prefix === 'memory') await writeFile(path.join(dir, `memory-${name}.json`), JSON.stringify({ version: 1, items: [] }) + '\n'); }
  }
  files = await readdir(dir);
  const names = [...new Set(files.filter(file => /^memory-\d{8}-\d{6}\.json$/.test(file)).map(file => file.slice(7, -5)))].sort().reverse();
  for (const old of names.slice(TIDY_LIMITS.backups)) for (const prefix of ['memory', 'archive']) await rm(path.join(dir, `${prefix}-${old}.json`), { force: true });
  return name;
}
// 备份的清单：新的在前，每份带上时间和里面有几条记忆。
export async function listBackups(dir) {
  let files = []; try { files = await readdir(dir); } catch { return []; }
  const names = files.filter(file => /^memory-\d{8}-\d{6}\.json$/.test(file)).map(file => file.slice(7, -5)).sort().reverse();
  const list = [];
  for (const name of names) {
    const data = await readJson(path.join(dir, `memory-${name}.json`), {}), [day, time] = name.split('-');
    const at = new Date(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)), Number(time.slice(0, 2)), Number(time.slice(2, 4)), Number(time.slice(4, 6))).getTime();
    list.push({ name, at, count: Array.isArray(data?.items) ? data.items.length : 0 });
  }
  return list;
}
// 恢复到某一份备份：先把现在的备份一份，再换回那一份的记忆和归档（那一份没有归档文件时归档清空）。返回现在这份的备份名。
export async function restoreBackup({ dir, name, store, archive, at = Date.now() }) {
  if (typeof name !== 'string' || !BACKUP_NAME.test(name)) throw Object.assign(new Error('没有这一份备份。'), { status: 404 });
  const data = await readJson(path.join(dir, `memory-${name}.json`), null);
  if (!Array.isArray(data?.items)) throw Object.assign(new Error('这一份备份已经不在了，或者读不出来。'), { status: 404 });
  // 先读出那一份的归档：现在这份备份完，最旧的那份可能正好被清掉。
  const old = await readJson(path.join(dir, `archive-${name}.json`), { items: [] });
  const saved = await backupMemory({ dir, memoryFile: store.file, archiveFile: archive.file, at });
  await store.replaceAll(data.items);
  await archive.replace(Array.isArray(old?.items) ? old.items : []);
  return saved;
}
