// 用量和花费（设置的第四页“用量”）：每一次真正发给模型服务的请求，按天、按用途、按模型记下请求数、输入和输出的 token、画了几张和估算的花费，
// 存在 data/usage.json；只有数字、用途和模型名，不存任何聊天内容。余额现在查不了，见下面的 balanceOf。
// 在哪里记：pi-session.mjs 的供应方包装（聊天、压缩摘要、后台的一次性请求都经过它；它知道重发以后实际回答的模型，也拿得到 Pi 从流式回复最后一块
// 读出的用量），application.mjs 的画画服务（按张数），和 voice.mjs 的她说话（按合成的字节数）、语音输入（按录音的秒数）；念过的、从缓存里放的不算，
// 不记。存储由 server.mjs 按应用库旁边的 usage.json 建好，交给 Pi 适配器、应用服务和语音服务；这里没有
// 默认的路径：评测（test/eval/relay.mjs）另起的服务不传就不记，测试的服务都在自己的临时目录里，所以都不会写进桌面的记录。
// 写盘：新记的先放在内存里，有新的就在 flushMs 以后合并进文件一次（读出文件、加上这段时间的、去掉 keepDays 以前的、写临时文件再改名，
// 改名遇到文件被占用时等一下再试），关服务时再合并一次。没写成的留在内存里等下一次，所以文件一时读不出来，也不会把以前的记录冲掉。
import { readFile, writeFile, rm, mkdir, copyFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serialize, replaceFile } from './settings.mjs';
import { MODEL_ID, PROVIDERS } from './config.mjs';

// keepDays：留多少天；flushMs：新记的多久合并进文件一次。
export const USAGE_LIMITS = Object.freeze({ keepDays: 400, flushMs: 30000 });

// 硅基流动 2026-10-08 的标价（元）：对话模型是每百万 token 的输入价和输出价，画画的模型是每张。价格只在这里写一处，改价时一起改 PRICE_DATE。
// 只有接的是硅基流动时按它算；不在表里的模型、中转站的模型只记 token 数，不估花费。
// 缓存命中：官网的价格说明里没有写缓存命中的价格，用量里有缓存命中的 token 时也按输入价算，算出来的是上限，页面上写“按上限估”。
export const PRICE_DATE = '2026-10-08';
// 语音的模型（她说话、语音输入）是 2026-10-09 加的，标价也是那天查的（官网价格页“语音模型”一栏）：语音合成按输入文字的 UTF-8 字节数计费，
// 每千字节 0.05 元（kilobyte；一个汉字 3 字节，约 0.00015 元一个字），两个合成模型一样；语音识别的六个模型都免费（second 是每秒的价，0）。
export const SPEECH_PRICE_DATE = '2026-10-09';
export const PRICES = Object.freeze({
  'Pro/moonshotai/Kimi-K2.6': Object.freeze({ input: 6.5, output: 27 }),
  'Qwen/Qwen3.6-35B-A3B': Object.freeze({ input: 1.8, output: 10.8 }),
  'Qwen/Qwen3.6-27B': Object.freeze({ input: 3, output: 18 }),
  'Qwen/Qwen3.5-122B-A10B': Object.freeze({ input: 0.8, output: 6.4 }),
  'Tongyi-MAI/Z-Image-Turbo': Object.freeze({ image: 0.1 }),
  'Qwen/Qwen-Image': Object.freeze({ image: 0.3 }),
  'Kwai-Kolors/Kolors': Object.freeze({ image: 0 }),
  'FunAudioLLM/CosyVoice2-0.5B': Object.freeze({ kilobyte: 0.05 }),
  'fnlp/MOSS-TTSD-v0.5': Object.freeze({ kilobyte: 0.05 }),
  ...Object.fromEntries(['FunAudioLLM/SenseVoiceSmall', 'Qwen/Qwen3-ASR-1.7B', 'XingChenAGI/XingChenASR-V3.2', 'XingChenAGI/XingChenASR-V3.2-Ultra', 'XingChenAGI/XingChenASR-Diarize-V3.0', 'XingChenAGI/XingChenGSR-V1.0'].map(model => [model, Object.freeze({ second: 0 })])),
});
export const priceOf = (provider, model) => provider === PROVIDERS.siliconflow.id && Object.hasOwn(PRICES, model) ? PRICES[model] : null;
// 一次的估算花费（元）：输入（含缓存命中，见上）和输出按每百万 token 的价，画画按张，语音合成按千字节，语音识别按秒。没有标价时是 0。
export function costOf(price, { input = 0, cached = 0, output = 0, images = 0, bytes = 0, seconds = 0 } = {}) {
  if (!price) return 0;
  return ((input + cached) * (price.input || 0) + output * (price.output || 0)) / 1e6 + images * (price.image || 0) + bytes * (price.kilobyte || 0) / 1000 + seconds * (price.second || 0);
}

// 用途。聊天按实际回答的模型分主模型和快模型；压缩摘要按摘要的系统提示认；后台的一次性请求由调用的地方说明；分不清的记作“其他”。
export const PURPOSES = Object.freeze({
  'chat-main': '聊天（主模型）', 'chat-fast': '聊天（快模型）', compaction: '压缩摘要',
  memory: '整理记忆（每轮）', 'memory-tidy': '整理记忆（每天一次）',
  greeting: '开场问候', recent: '最近两天', life: '小日子', week: '最近一周', goodnight: '晚安和睡前故事', onboarding: '第一次见面', reminder: '提醒时说的那句话', diary: '日记',
  drawing: '画画', speech: '她说话', listen: '语音输入', other: '其他',
});
// 她的后台小事：页面上合成一行，下面再一项一项列出来。
export const CHORES = Object.freeze(['greeting', 'recent', 'life', 'week', 'goodnight', 'onboarding', 'reminder', 'diary']);
const ROWS = Object.freeze([
  ...['chat-main', 'chat-fast', 'compaction', 'memory', 'memory-tidy'].map(id => ({ id, label: PURPOSES[id], purposes: [id] })),
  { id: 'chores', label: '她的后台小事', purposes: CHORES },
  ...['drawing', 'speech', 'listen', 'other'].map(id => ({ id, label: PURPOSES[id], purposes: [id] })),
]);

// Pi 的用量（{input, output, cacheRead, cacheWrite}，input 不含缓存命中）换成这里记的：输入（含写入缓存的）、缓存命中、输出。
// 没有用量、或者全是 0（中途停止、出错时常常这样）时是 null：这次只记次数。
export function tokensOf(usage) {
  const number = value => Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const tokens = { input: number(usage?.input) + number(usage?.cacheWrite), cached: number(usage?.cacheRead), output: number(usage?.output) };
  return tokens.input + tokens.cached + tokens.output > 0 ? tokens : null;
}

// 一格（一天、一种用途、一个模型）：请求数、拿不到用量的请求数、三种 token、画了几张、合成了多少字节的文字、识别了几秒的录音、估算花费；
// priced 是这个模型有标价，upper 是花费里有按输入价算的缓存命中。
const NUMBERS = ['requests', 'noUsage', 'input', 'cached', 'output', 'images', 'bytes', 'seconds', 'cost'];
const blank = () => ({ requests: 0, noUsage: 0, input: 0, cached: 0, output: 0, images: 0, bytes: 0, seconds: 0, cost: 0, priced: false, upper: false });
function addInto(target, entry) {
  for (const key of NUMBERS) target[key] += entry[key] || 0;
  target.priced ||= entry.priced === true; target.upper ||= entry.upper === true;
  return target;
}
const DAY = /^\d{4}-\d{2}-\d{2}$/, UNKNOWN_MODEL = '（不知道的模型）';
const pad = value => String(value).padStart(2, '0');
export const localDate = value => { const date = new Date(value); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; };
const shift = (day, days) => { const [y, m, d] = day.split('-').map(Number); return localDate(new Date(y, m - 1, d + days)); };
// 读文件里的记录：只留认得出来的日子、用途和模型，数字不对的当 0。
function readDays(raw) {
  const days = {};
  for (const [date, purposes] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (!DAY.test(date) || !purposes || typeof purposes !== 'object') continue;
    for (const [purpose, models] of Object.entries(purposes)) {
      if (!Object.hasOwn(PURPOSES, purpose) || !models || typeof models !== 'object') continue;
      for (const [model, entry] of Object.entries(models)) {
        if (!MODEL_ID.test(model) && model !== UNKNOWN_MODEL || !entry || typeof entry !== 'object') continue;
        const clean = blank();
        for (const key of NUMBERS) clean[key] = Number.isFinite(entry[key]) && entry[key] > 0 ? entry[key] : 0;
        clean.priced = entry.priced === true; clean.upper = entry.upper === true;
        addInto(((days[date] ||= {})[purpose] ||= {})[model] ||= blank(), clean);
      }
    }
  }
  return days;
}
function mergeDays(into, from) {
  for (const [date, purposes] of Object.entries(from)) for (const [purpose, models] of Object.entries(purposes)) for (const [model, entry] of Object.entries(models))
    addInto(((into[date] ||= {})[purpose] ||= {})[model] ||= blank(), entry);
  return into;
}
const round = value => Math.round(value * 1e6) / 1e6;

// 页面上的样子（纯函数）：今天、最近 7 天（含今天）、本月（1 号到今天）三段，每一行用途的请求数、token、张数和估算花费，合计，
// 本月按模型的用量，以及要不要写“按上限估”、有几次只记了次数、有没有没标价的模型。
export function usageReport(days, { today = localDate(Date.now()) } = {}) {
  const weekStart = shift(today, -6), month = today.slice(0, 7);
  const periods = { today: date => date === today, week: date => date >= weekStart && date <= today, month: date => date.startsWith(month) && date <= today };
  const sums = Object.fromEntries(Object.keys(periods).map(name => [name, { purposes: {}, models: {}, total: blank() }]));
  for (const [date, purposes] of Object.entries(days)) for (const [name, inside] of Object.entries(periods)) {
    if (!inside(date)) continue;
    for (const [purpose, models] of Object.entries(purposes)) for (const [model, entry] of Object.entries(models)) {
      addInto(sums[name].purposes[purpose] ||= blank(), entry); addInto(sums[name].models[model] ||= blank(), entry); addInto(sums[name].total, entry);
    }
  }
  const cell = entry => ({ requests: entry.requests, noUsage: entry.noUsage, tokens: entry.input + entry.cached + entry.output, images: entry.images, bytes: entry.bytes, seconds: entry.seconds, cost: round(entry.cost), priced: entry.priced, upper: entry.upper });
  const sumOf = (name, ids) => ids.reduce((total, id) => addInto(total, sums[name].purposes[id] || blank()), blank());
  const cells = ids => Object.fromEntries(Object.keys(periods).map(name => [name, cell(sumOf(name, ids))]));
  const rows = ROWS.map(row => ({ id: row.id, label: row.label, ...cells(row.purposes), ...(row.purposes.length > 1 ? { parts: row.purposes.map(id => ({ id, label: PURPOSES[id], ...cells([id]) })) } : {}) }));
  const models = Object.entries(sums.month.models).map(([model, entry]) => ({ model, requests: entry.requests, input: entry.input, cached: entry.cached, output: entry.output, images: entry.images, bytes: entry.bytes, seconds: entry.seconds, cost: round(entry.cost), priced: entry.priced, upper: entry.upper }))
    .sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.model.localeCompare(b.model));
  const total = Object.fromEntries(Object.keys(periods).map(name => [name, cell(sums[name].total)]));
  return { today, weekStart, month, priceDate: PRICE_DATE, speechPriceDate: SPEECH_PRICE_DATE, rows, total, models,
    notes: { upper: Object.values(total).some(item => item.upper), noUsage: total.month.noUsage, unpriced: models.filter(item => !item.priced && item.input + item.cached + item.output + item.bytes + item.seconds > 0).map(item => item.model) } };
}

// 余额（给页面的说法）：硅基流动查余额的接口 GET /v1/user/info 在 2026-08-14 停用了（2026-10-08 实测回 410，code 20092“This endpoint is deprecated
// and is no longer available.”）；它的发布说明里说以后会有账户级的新接口，到 2026-10-08 还没有。所以现在不发请求，页面上说清楚查不了、去控制台看；
// 新接口出来以后在这里接上（带着密钥由本地服务去问，密钥不出本地服务）。别的模型服务一直查不了。
export const BALANCE_RETIRED = '2026-08-14';
export function balanceOf(config) {
  if (config?.provider === PROVIDERS.siliconflow.id) return { supported: false, provider: PROVIDERS.siliconflow.id, retired: BALANCE_RETIRED };
  return { supported: false, provider: config?.provider || PROVIDERS.zeoapi.id };
}

// file：data/usage.json。now：服务的时钟（按它分日子；测试会换）。
export function createUsageStore(file, { now = () => Date.now(), flushMs = USAGE_LIMITS.flushMs } = {}) {
  let pending = {}, dirty = false, timer = null, closed = false;
  async function load() {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    // 文件坏了（不是一时读不出来）：留一份 usage.json.broken，从头记。
    try { return readDays(JSON.parse(raw.replace(/^﻿/, '')).days); } catch { try { await copyFile(file, file + '.broken'); } catch {} return {}; }
  }
  async function save(days) {
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, JSON.stringify({ version: 1, priceDate: PRICE_DATE, days }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await replaceFile(temp, file);
    } catch (error) { await rm(temp, { force: true }); throw error; }
  }
  function schedule() { if (timer || closed) return; timer = setTimeout(() => { timer = null; void flush(); }, flushMs); timer.unref?.(); }
  // 把内存里的合并进文件。没写成的放回内存，稍后再试。
  async function flush() {
    clearTimeout(timer); timer = null;
    if (!dirty) return false;
    const batch = pending; pending = {}; dirty = false;
    try {
      await serialize(file, async () => {
        const days = mergeDays(await load(), batch), oldest = shift(localDate(now()), -USAGE_LIMITS.keepDays);
        for (const date of Object.keys(days)) if (date < oldest) delete days[date];
        await save(days);
      });
      return true;
    } catch { pending = mergeDays(batch, pending); dirty = true; schedule(); return false; }
  }
  return {
    file,
    // 记一次请求。purpose：用途（PURPOSES 的键，不认识的记作“其他”）；provider、model：模型服务和实际回答的模型；usage：Pi 的用量（没有就只记次数）；
    // images：画好的张数；bytes：语音合成的文字有多少 UTF-8 字节；seconds：语音识别的录音有几秒（模型服务回的）；
    // billed 为 false 的是没收费的请求（画画没画出来、语音被拒绝），只记次数。
    record({ purpose = 'other', provider = '', model = '', usage = null, images = 0, bytes = 0, seconds = 0, billed = true } = {}) {
      const id = Object.hasOwn(PURPOSES, purpose) ? purpose : 'other', name = MODEL_ID.test(String(model)) ? String(model) : UNKNOWN_MODEL;
      const whole = value => billed && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
      const tokens = tokensOf(usage), count = Number.isSafeInteger(images) && images > 0 ? images : 0, size = whole(bytes), length = whole(seconds), price = priceOf(provider, name);
      const entry = { ...blank(), requests: 1, noUsage: billed && !tokens && !count && !size && !length ? 1 : 0, ...(tokens || {}), images: count, bytes: size, seconds: length, cost: costOf(price, { ...(tokens || {}), images: count, bytes: size, seconds: length }), priced: Boolean(price), upper: Boolean(price && tokens?.cached) };
      addInto(((pending[localDate(now())] ||= {})[id] ||= {})[name] ||= blank(), entry);
      dirty = true; schedule();
    },
    flush,
    // 给页面的：文件里的加上内存里还没写进去的。
    async report() {
      let saved = {}; try { saved = await serialize(file, load); } catch {}
      return usageReport(mergeDays(saved, pending), { today: localDate(now()) });
    },
    // 关服务：不再定时，把内存里的写进去。
    async close() { closed = true; clearTimeout(timer); timer = null; await flush(); },
  };
}
