// 页面里的设置：读取有效配置、校验改动、原子地改写 config.env。
// 改写时保留 BOM、换行方式、注释、未知的键和原有顺序；替换文件之前先把新内容解析回来核对，再用读配置的同一套规则检查一遍。
// API Key 只写不读：页面只能知道“已设置”，拿不到它的内容。
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readConfig, MODEL_ID, VOICE_ID, providerOf } from './config.mjs';

const integer = (label, min, max) => ({ type: 'integer', label, min, max });
// 她的声音：开关和自动念、两种人设的音色、语速（带小数）和音量（voice.mjs）。
const voice = label => ({ type: 'voice', label });
export const SETTINGS = Object.freeze({
  API_BASE_URL: { type: 'url', label: '接口地址' },
  API_MODEL: { type: 'model', label: '模型' },
  API_KEY: { type: 'secret', label: 'API Key' },
  API_MODEL_OPTIONS: { type: 'models', label: '常用模型' },
  FAST_MODEL: { type: 'model', label: '快速模型' },
  AUTO_SWITCH_MODEL: { type: 'choice', label: '按场合自动换模型', values: ['on', 'off'] },
  MEMORY_FAST_MODEL: { type: 'choice', label: '整理记忆用快模型', values: ['on', 'off'] },
  MAX_OUTPUT_TOKENS: integer('单次回复上限', 64, 32768),
  REQUEST_TIMEOUT_SECONDS: integer('回复超时', 1, 600),
  MAX_CONCURRENT_RUNS: integer('同时生成上限', 1, 16),
  MODEL_CONTEXT_WINDOW: integer('上下文窗口', 8000, 2000000),
  CONTEXT_COMPACTION: { type: 'choice', label: '自动压缩', values: ['on', 'off'] },
  MEMORY: { type: 'choice', label: '长期记忆', values: ['on', 'off'] },
  PERSONA: { type: 'choice', label: '祢豆子的状态', values: ['human', 'demon'] },
  GREETING: { type: 'choice', label: '开场问候', values: ['on', 'off'] },
  DIARY: { type: 'choice', label: '小本子的日记', values: ['on', 'off'] },
  WEATHER: { type: 'choice', label: '天气', values: ['on', 'off'] },
  WEATHER_CITY: { type: 'city', label: '所在城市' },
  WEATHER_LATITUDE: { type: 'coordinate', label: '所在城市的纬度', limit: 90 },
  WEATHER_LONGITUDE: { type: 'coordinate', label: '所在城市的经度', limit: 180 },
  SCENE: { type: 'choice', label: '场景跟着天气和季节', values: ['on', 'off'] },
  GOODNIGHT: { type: 'choice', label: '晚安', values: ['on', 'off'] },
  CHAT_SPLIT: { type: 'choice', label: '分条回复', values: ['on', 'off'] },
  REMINDERS: { type: 'choice', label: '提醒和待办', values: ['on', 'off'] },
  RECENT_DAYS: { type: 'choice', label: '记得最近两天', values: ['on', 'off'] },
  QUICK_REPLIES: { type: 'choice', label: '快捷回复', values: ['on', 'off'] },
  CHAT_DETAILS: { type: 'choice', label: '聊天里显示模型名和上下文用量', values: ['on', 'off'] },
  HER_LIFE: { type: 'choice', label: '她自己的小日子', values: ['on', 'off'] },
  YOUR_WEEK: { type: 'choice', label: '察觉你最近的状态', values: ['on', 'off'] },
  IMAGES: { type: 'choice', label: '画画', values: ['on', 'off'] },
  GIFTS: { type: 'choice', label: '特别的日子送你一张画', values: ['on', 'off'] },
  IMAGE_MODEL: { type: 'model', label: '画画用的模型' },
  IMAGE_HISTORY_TURNS: integer('图片发给模型的条数', 1, 20),
  VOICE: { type: 'choice', label: '她的声音', values: ['on', 'off'] },
  VOICE_AUTO: { type: 'choice', label: '自动念出来', values: ['off', 'chat', 'all'] },
  VOICE_MODEL: { type: 'model', label: '语音合成用的模型' },
  VOICE_HUMAN: voice('人类时期的音色'),
  VOICE_DEMON: voice('鬼时期的音色'),
  VOICE_SPEED: { type: 'decimal', label: '语速', min: 0.5, max: 2 },
  VOICE_VOLUME: integer('音量', 0, 100),
  VOICE_INPUT: { type: 'choice', label: '语音输入', values: ['on', 'off'] },
  VOICE_INPUT_SEND: { type: 'choice', label: '说完直接发送', values: ['on', 'off'] },
  VOICE_INPUT_MODEL: { type: 'model', label: '语音识别用的模型' },
  CALL_INPUT_MODEL: { type: 'model', label: '打电话时语音识别用的模型' },
  THINKING_LEVEL: { type: 'choice', label: '深度思考档位', values: ['low', 'medium', 'high'] },
  SEARCH_CONNECT_TIMEOUT_SECONDS: integer('联网连接超时', 1, 180),
  SEARCH_TIMEOUT_SECONDS: integer('联网无进展超时', 1, 180),
  SEARCH_MAX_OUTPUT_TOKENS: integer('联网回复上限', 64, 8192),
  DOCUMENT_MAX_CHARS: integer('每份文档上限', 1000, 400000),
  DOCUMENT_TOTAL_CHARS: integer('每条消息的文档上限', 1000, 800000),
});
export const READ_ONLY = Object.freeze(['PORT', 'API_PROTOCOL']);
const MAX_MODEL_OPTIONS = 12;
const problem = (status, message) => Object.assign(new Error(message), { status });

// 页面看到的有效配置（默认值和超范围回退都已算进去），不含 API Key。
export function settingsView(config) {
  return {
    settings: {
      API_BASE_URL: config.baseUrl, API_MODEL: config.model, API_MODEL_OPTIONS: config.modelOptions, FAST_MODEL: config.fastModel, AUTO_SWITCH_MODEL: config.modelRouting ? 'on' : 'off', MEMORY_FAST_MODEL: config.memoryFast ? 'on' : 'off',
      MAX_OUTPUT_TOKENS: config.maxOutputTokens, REQUEST_TIMEOUT_SECONDS: Math.round(config.timeoutMs / 1000), MAX_CONCURRENT_RUNS: config.maxConcurrentRuns,
      MODEL_CONTEXT_WINDOW: config.contextWindow, CONTEXT_COMPACTION: config.compaction ? 'on' : 'off', MEMORY: config.memory ? 'on' : 'off', PERSONA: config.persona, GREETING: config.greeting ? 'on' : 'off', DIARY: config.diary ? 'on' : 'off', THINKING_LEVEL: config.thinkingLevel,
      WEATHER: config.weather ? 'on' : 'off', WEATHER_CITY: config.weatherCity, WEATHER_LATITUDE: config.weatherLatitude, WEATHER_LONGITUDE: config.weatherLongitude, SCENE: config.scene ? 'on' : 'off', GOODNIGHT: config.goodnight ? 'on' : 'off', CHAT_SPLIT: config.chatSplit ? 'on' : 'off', REMINDERS: config.reminders ? 'on' : 'off', RECENT_DAYS: config.recentDays ? 'on' : 'off', QUICK_REPLIES: config.quickReplies ? 'on' : 'off', CHAT_DETAILS: config.chatDetails ? 'on' : 'off', HER_LIFE: config.herLife ? 'on' : 'off', YOUR_WEEK: config.yourWeek ? 'on' : 'off',
      SEARCH_CONNECT_TIMEOUT_SECONDS: Math.round(config.searchConnectTimeoutMs / 1000), SEARCH_TIMEOUT_SECONDS: Math.round(config.searchTimeoutMs / 1000), SEARCH_MAX_OUTPUT_TOKENS: config.searchMaxOutputTokens,
      DOCUMENT_MAX_CHARS: config.documentMaxChars, DOCUMENT_TOTAL_CHARS: config.documentTotalChars,
      IMAGES: config.images ? 'on' : 'off', GIFTS: config.gifts ? 'on' : 'off', IMAGE_MODEL: config.imageModel, IMAGE_HISTORY_TURNS: config.imageTurns,
      VOICE: config.voice ? 'on' : 'off', VOICE_AUTO: config.voiceAuto, VOICE_MODEL: config.voiceModel, VOICE_HUMAN: config.voiceHuman, VOICE_DEMON: config.voiceDemon, VOICE_SPEED: config.voiceSpeed, VOICE_VOLUME: config.voiceVolume,
      VOICE_INPUT: config.voiceInput ? 'on' : 'off', VOICE_INPUT_SEND: config.voiceInputSend ? 'on' : 'off', VOICE_INPUT_MODEL: config.voiceInputModel, CALL_INPUT_MODEL: config.callInputModel,
    },
    apiKeySet: !config.missing.includes('API_KEY'),
    // 协议和模型服务跟着接口地址走（config.mjs 的 providerOf），只读；drawing 是这一轮能不能画（硅基流动、画画开着、有画画模型），voice 是模型服务有没有语音接口。
    readOnly: { PORT: config.port, API_PROTOCOL: config.protocol },
    provider: { id: config.provider, name: config.providerName, webSearch: config.webSearch !== false, drawing: config.drawing === true, voice: config.voiceSupported === true },
    limits: Object.fromEntries(Object.entries(SETTINGS).filter(([, field]) => ['integer', 'decimal', 'choice'].includes(field.type)).map(([key, field]) => [key, field.type === 'choice' ? { values: field.values } : { min: field.min, max: field.max }])),
  };
}

function normalizeUrl(value) {
  const text = String(value ?? '').trim();
  let url; try { url = new URL(text); } catch { throw problem(400, '接口地址不是有效的网址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw problem(400, '接口地址需要是 http 或 https 开头、不含账号密码和查询参数的地址。');
  const href = url.href.replace(/\/+$/, '');
  if (/\/responses$/.test(href)) throw problem(400, '接口地址请填到 /v1，不要包含 /responses。');
  if (/\/chat\/completions$/.test(href)) throw problem(400, '接口地址请填到 /v1，不要包含 /chat/completions。');
  if (href.length > 300 || /[\s"'`\\#]/.test(href)) throw problem(400, '接口地址过长或含有不能写入 config.env 的字符。');
  return href;
}
const hostOf = value => { try { return new URL(value).host.toLowerCase(); } catch { return ''; } };

// 校验页面提交的改动，返回要写入 config.env 的字符串值。current 是当前有效配置，读不出来时为 null。
export function validateChanges(input, current) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem(400, '设置格式不正确。');
  const entries = Object.entries(input);
  if (!entries.length) throw problem(400, '没有要保存的改动。');
  if (entries.length > Object.keys(SETTINGS).length) throw problem(400, '设置项过多。');
  const updates = {};
  for (const [key, raw] of entries) {
    if (READ_ONLY.includes(key)) throw problem(400, '端口和协议只能直接在 config.env 里修改。');
    const field = SETTINGS[key]; if (!field) throw problem(400, `不认识的设置项：${String(key).slice(0, 40)}。`);
    if (typeof raw === 'string' && /[\r\n\0]/.test(raw)) throw problem(400, `${field.label}不能包含换行。`);
    if (field.type === 'integer') {
      const number = typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
      if (!Number.isSafeInteger(number) || number < field.min || number > field.max) throw problem(400, `${field.label}需要是 ${field.min} 到 ${field.max} 之间的整数。`);
      updates[key] = String(number);
    } else if (field.type === 'choice') {
      const value = ['CONTEXT_COMPACTION', 'MEMORY', 'GREETING', 'DIARY', 'WEATHER', 'SCENE', 'GOODNIGHT', 'CHAT_SPLIT', 'REMINDERS', 'AUTO_SWITCH_MODEL', 'MEMORY_FAST_MODEL', 'RECENT_DAYS', 'QUICK_REPLIES', 'CHAT_DETAILS', 'HER_LIFE', 'YOUR_WEEK', 'IMAGES', 'GIFTS', 'VOICE', 'VOICE_INPUT', 'VOICE_INPUT_SEND'].includes(key) && typeof raw === 'boolean' ? (raw ? 'on' : 'off') : String(raw ?? '').trim().toLowerCase();
      if (!field.values.includes(value)) throw problem(400, `${field.label}只能是 ${field.values.join('、')} 之一。`);
      updates[key] = value;
    } else if (field.type === 'decimal') {
      // 带小数的数（语速）：最多两位小数，写进去的是去掉多余的 0 以后的样子（1、0.85、1.2）。
      const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim(), number = Number(text);
      if (!/^\d{1,2}(\.\d{1,2})?$/.test(text) || number < field.min || number > field.max) throw problem(400, `${field.label}需要是 ${field.min} 到 ${field.max} 之间的数，最多两位小数。`);
      updates[key] = String(Math.round(number * 100) / 100);
    } else if (field.type === 'voice') {
      const value = String(raw ?? '').trim();
      if (!VOICE_ID.test(value)) throw problem(400, `${field.label}需要是预置音色的名字（比如 claire），或者用录音做的音色（speech: 开头）。`);
      updates[key] = value;
    } else if (field.type === 'city') {
      // 所在城市的名字：文字、数字，中间可以有空格和 . · - ' ( )；空的表示清掉。
      const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
      if (value && (Array.from(value).length > 40 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .·'’()（）-]*$/u.test(value))) throw problem(400, '所在城市的名字最多 40 个字，只能有文字、数字、空格和 . · - \' ( )。');
      updates[key] = value;
    } else if (field.type === 'coordinate') {
      // 经纬度：普通的小数，保留四位（约 10 米）；空的表示清掉。
      const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim(), number = Number(text);
      if (text && (!/^-?\d{1,3}(\.\d{1,10})?$/.test(text) || Math.abs(number) > field.limit)) throw problem(400, `${field.label}不对。`);
      updates[key] = text ? String(Math.round(number * 10000) / 10000) : '';
    } else if (field.type === 'url') updates[key] = normalizeUrl(raw);
    else if (field.type === 'model') {
      const value = String(raw ?? '').trim();
      if (!MODEL_ID.test(value)) throw problem(400, '模型名需要是 1 到 128 个字符的字母、数字或 . _ : / @ + - 符号。');
      updates[key] = value;
    } else if (field.type === 'models') {
      const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(',')).map(item => String(item ?? '').trim()).filter(Boolean);
      if (list.some(item => !MODEL_ID.test(item))) throw problem(400, '常用模型里有无效的模型名，多个模型请用逗号分隔。');
      const unique = [...new Set(list)];
      if (unique.length > MAX_MODEL_OPTIONS) throw problem(400, `常用模型最多 ${MAX_MODEL_OPTIONS} 个。`);
      updates[key] = unique.join(',');
    } else if (field.type === 'secret') {
      const value = String(raw ?? '').trim();
      if (!value) throw problem(400, 'API Key 不能清空。要停用请直接编辑 config.env。');
      if (value.length < 8 || value.length > 512 || !/^[\x21-\x7e]+$/.test(value) || /["'`\\#]/.test(value)) throw problem(400, 'API Key 需要 8 到 512 个字符，不能有空格、中文、引号、反斜杠或 # 号。');
      if (/^(your_api_key|sk-xxx)/i.test(value)) throw problem(400, '请填写真实的 API Key。');
      updates[key] = value;
    }
  }
  // 所在城市要和它的经纬度一起保存（在设置里搜索后选一个）；把城市清空时，经纬度一起清掉。
  const place = ['WEATHER_CITY', 'WEATHER_LATITUDE', 'WEATHER_LONGITUDE'];
  if (place.some(key => key in updates)) {
    if (updates.WEATHER_CITY === '') { updates.WEATHER_LATITUDE = ''; updates.WEATHER_LONGITUDE = ''; }
    else if (!place.every(key => updates[key])) throw problem(400, '所在城市要和它的经纬度一起保存：请在设置里搜索城市，再从结果里选一个。');
  }
  // 换了中转站的主机，就必须同时给这个中转站的密钥：旧密钥不能被带去新的地址。
  if (updates.API_BASE_URL && !updates.API_KEY && (!current || hostOf(updates.API_BASE_URL) !== hostOf(current.baseUrl))) throw problem(400, '更换中转站地址时，需要同时填写这个中转站的 API Key。');
  // 换到另一种模型服务（中转站和硅基流动之间）时：协议跟着写上（config.env 里原来写着 API_PROTOCOL 时也就不会和新地址对不上）；
  // 原来的模型名在那边用不了，提交里没给的主模型、快模型、常用模型和画画模型换成那边的默认，上下文窗口换成那边的默认（硅基流动 65536，中转站 131072）。
  // config.env 里手写了 API_PROVIDER（经过代理接硅基流动）时模型服务固定是它，改地址只换地址。
  if (updates.API_BASE_URL && !current?.providerForced) {
    const next = providerOf(updates.API_BASE_URL), before = current ? current.provider || providerOf(current.baseUrl).id : null;
    if (before !== next.id) {
      updates.API_PROTOCOL = next.protocol;
      if (!('API_MODEL' in updates)) updates.API_MODEL = next.model;
      if (!('FAST_MODEL' in updates)) updates.FAST_MODEL = next.fastModel;
      if (!('API_MODEL_OPTIONS' in updates)) updates.API_MODEL_OPTIONS = [...new Set([next.model, next.fastModel])].join(',');
      if (!('IMAGE_MODEL' in updates) && next.imageModel) updates.IMAGE_MODEL = next.imageModel;
      if (!('MODEL_CONTEXT_WINDOW' in updates)) updates.MODEL_CONTEXT_WINDOW = String(next.contextWindow);
    }
  }
  // 换模型时把新旧两个模型都记进常用模型，方便切回去；提交里明确给了常用模型列表时以提交的为准。
  if (updates.API_MODEL && !('API_MODEL_OPTIONS' in updates)) {
    const remembered = [...new Set([...(current?.modelOptions || []), ...(current?.model ? [current.model] : []), updates.API_MODEL])];
    updates.API_MODEL_OPTIONS = remembered.slice(-MAX_MODEL_OPTIONS).join(',');
  }
  return updates;
}

// 把改动写进 config.env：只替换对应键的最后一行（解析时最后一行生效），没有的键追加在末尾。
export function applyUpdates(raw, updates) {
  const bom = raw.startsWith('﻿'), body = bom ? raw.slice(1) : raw;
  const eol = body.includes('\r\n') ? '\r\n' : body.includes('\n') ? '\n' : process.platform === 'win32' ? '\r\n' : '\n';
  const lines = body.length ? body.split(/\r?\n/) : [];
  const trailing = lines.length && lines[lines.length - 1] === '' ? lines.pop() : null;
  for (const [key, value] of Object.entries(updates)) {
    const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    let index = -1; for (let i = lines.length - 1; i >= 0; i--) if (pattern.test(lines[i])) { index = i; break; }
    if (index >= 0) lines[index] = `${key}=${value}`; else lines.push(`${key}=${value}`);
  }
  if (trailing !== null || lines.length) lines.push('');
  return (bom ? '﻿' : '') + lines.join(eol);
}

// 用写好的临时文件替换目标文件。Windows 上，刚写好的文件常被杀毒软件或索引服务短暂打开，这时改名覆盖会失败（EPERM、EACCES、EBUSY），
// 稍等就好：隔 30、60、90……毫秒再试，最多试 tries 次（共约 1.4 秒）。config.env 和 data/ 下的几个 JSON 文件都这样写。move 只有测试会换。
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
export async function replaceFile(temp, file, { tries = 10, move = rename } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await move(temp, file); }
    catch (error) { if (!BUSY.has(error?.code) || attempt >= tries) throw error; await new Promise(resolve => setTimeout(resolve, attempt * 30)); }
  }
}

// 同一个文件的读写排成一队，避免两次保存交错。config.env 和记忆文件 memory.json 都用它。
const queues = new Map();
export function serialize(file, task) {
  const next = (queues.get(file) || Promise.resolve()).catch(() => {}).then(task);
  queues.set(file, next); next.finally(() => { if (queues.get(file) === next) queues.delete(file); }).catch(() => {});
  return next;
}

export function createSettingsStore(file) {
  return {
    read: () => serialize(file, async () => settingsView(await readConfig(file))),
    save: input => serialize(file, async () => {
      let current = null; try { current = await readConfig(file); } catch {}
      const updates = validateChanges(input, current);
      let raw = ''; try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw problem(500, '无法读取 config.env。'); }
      const next = applyUpdates(raw, updates), parsed = parseEnv(next.replace(/^﻿/, ''));
      for (const [key, value] of Object.entries(updates)) if (parsed[key] !== value) throw problem(400, `${SETTINGS[key]?.label || key}的值无法安全写入 config.env。`);
      const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
      try {
        await writeFile(temp, next, { encoding: 'utf8', flag: 'wx' });
        try { await readConfig(temp); } catch (error) { throw problem(400, error.message); }
        await replaceFile(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        if (error.status) throw error;
        throw problem(500, '无法写入 config.env，请确认文件没有被其他程序锁住。');
      }
      return { ...settingsView(await readConfig(file)), saved: Object.keys(updates) };
    }),
  };
}
