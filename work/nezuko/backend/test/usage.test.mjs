import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig } from '../config.mjs';
import { forgetUnavailable } from '../routing.mjs';
import { forgetModelQuirks, completeOnce } from '../pi-session.mjs';
import { PiAdapter } from '../backends/pi.mjs';
import { MEMORY_SYSTEM_PREFIX } from '../memory.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { createUsageStore, usageReport, tokensOf, costOf, priceOf, balanceOf, PRICES, PRICE_DATE, PURPOSES, CHORES } from '../usage.mjs';
import { createSiliconMock } from './siliconflow-mock.mjs';

// 用量和花费：价格表、按天按用途按模型的合并写盘、给页面的汇总、余额那一块的说法（硅基流动查余额的接口已经停用），以及服务里每一种请求按用途记在实际回答的模型上。
// 全部在 test/tmp 下的独立目录里，只用本地模拟的硅基流动；桌面的 data/usage.json 不碰。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MAIN = 'Pro/moonshotai/Kimi-K2.6', FAST = 'Qwen/Qwen3.6-35B-A3B', IMAGE = 'Tongyi-MAI/Z-Image-Turbo';
const scratch = async (t, prefix) => { const directory = await mkdtemp(path.join(root, prefix)); t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }); return directory; };
const near = (actual, expected, label) => assert(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} ≠ ${expected}`);
const listen = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return server.address().port; };

async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'usage-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>usage test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(), port = await listen(mock.server);
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nAPI_MODEL=${MAIN}\nFAST_MODEL=${FAST}\nREQUEST_TIMEOUT_SECONDS=20\nMEMORY=off\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\n${extra}`);
  const f = { directory, store, mock, configPath };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.session = await signIn(f.app); f.headers = f.session.headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  // 说一句，等这一轮和它的记忆整理都结束。
  f.say = async (id, message, count, extra = {}) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body)); const view = await f.settle(id, count); await f.app.application.memoryResult(started.body.runId); return { meta: started.body, view }; };
  f.stop = async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  t.after(async () => { forgetUnavailable(); forgetModelQuirks(); await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return f;
}
const rowOf = (report, id) => report.rows.find(row => row.id === id);
const systemOf = request => String(request.payload.messages?.[0]?.content || '');

test('prices: one table with the SiliconFlow list prices of 2026-10-08 (speech models 2026-10-09); relay and unknown models have none; cache hits count at the input price', () => {
  assert.equal(PRICE_DATE, '2026-10-08');
  const free = { second: 0 };
  assert.deepEqual(PRICES, {
    'Pro/moonshotai/Kimi-K2.6': { input: 6.5, output: 27 }, 'Qwen/Qwen3.6-35B-A3B': { input: 1.8, output: 10.8 }, 'Qwen/Qwen3.6-27B': { input: 3, output: 18 }, 'Qwen/Qwen3.5-122B-A10B': { input: 0.8, output: 6.4 },
    'Tongyi-MAI/Z-Image-Turbo': { image: 0.1 }, 'Qwen/Qwen-Image': { image: 0.3 }, 'Kwai-Kolors/Kolors': { image: 0 },
    'FunAudioLLM/CosyVoice2-0.5B': { kilobyte: 0.05 }, 'fnlp/MOSS-TTSD-v0.5': { kilobyte: 0.05 },
    'FunAudioLLM/SenseVoiceSmall': free, 'Qwen/Qwen3-ASR-1.7B': free, 'XingChenAGI/XingChenASR-V3.2': free, 'XingChenAGI/XingChenASR-V3.2-Ultra': free, 'XingChenAGI/XingChenASR-Diarize-V3.0': free, 'XingChenAGI/XingChenGSR-V1.0': free,
  });
  near(costOf(priceOf('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B'), { bytes: 1000 }), 0.05, 'speech: a thousand UTF-8 bytes');
  assert.equal(costOf(priceOf('siliconflow', 'FunAudioLLM/SenseVoiceSmall'), { seconds: 60 }), 0, 'listening is free');
  near(costOf(priceOf('siliconflow', MAIN), { input: 1e6, output: 1e6 }), 33.5, 'Kimi, a million each way');
  near(costOf(priceOf('siliconflow', FAST), { input: 500000, cached: 500000 }), 1.8, 'cache hits at the input price, an upper bound');
  near(costOf(priceOf('siliconflow', IMAGE), { images: 3 }), 0.3, 'three pictures');
  assert.equal(costOf(priceOf('siliconflow', 'Kwai-Kolors/Kolors'), { images: 2 }), 0);
  assert.equal(priceOf('zeoapi', MAIN), null, 'the relay is not priced'); assert.equal(priceOf('siliconflow', 'deepseek-ai/DeepSeek-V4-Flash'), null, 'an unknown model is not priced');
  assert.equal(costOf(null, { input: 1e6 }), 0);
  assert.deepEqual(tokensOf({ input: 100, output: 20, cacheRead: 30, cacheWrite: 5 }), { input: 105, cached: 30, output: 20 });
  assert.equal(tokensOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), null, 'a stopped reply often reports zeros: count only'); assert.equal(tokensOf(null), null);
  assert.deepEqual(Object.keys(PURPOSES), ['chat-main', 'chat-fast', 'compaction', 'memory', 'memory-tidy', 'greeting', 'recent', 'life', 'week', 'goodnight', 'onboarding', 'reminder', 'diary', 'drawing', 'speech', 'listen', 'other']);
  assert.deepEqual(CHORES, ['greeting', 'recent', 'life', 'week', 'goodnight', 'onboarding', 'reminder', 'diary']);
});

test('data/usage.json: records wait in memory and are merged into the file in one write; 400 days are kept; only numbers, purposes and model names', async t => {
  const directory = await scratch(t, 'usage-store-'), file = path.join(directory, 'data', 'usage.json');
  let clock = new Date('2026-10-08T10:00:00').getTime();
  await mkdir(path.dirname(file), { recursive: true });
  const old = { requests: 1, noUsage: 0, input: 10, cached: 0, output: 1, images: 0, cost: 0.0001, priced: true, upper: false };
  await writeFile(file, JSON.stringify({ version: 1, days: { '2025-09-02': { 'chat-main': { [MAIN]: old } }, '2026-10-07': { memory: { [MAIN]: { ...old, requests: 2, input: 2000, output: 100, cost: 0.0157 } }, unknown: { [MAIN]: old } } } }));
  const store = createUsageStore(file, { now: () => clock, flushMs: 60000 });
  store.record({ purpose: 'chat-fast', provider: 'siliconflow', model: FAST, usage: { input: 120, output: 12, cacheRead: 0, cacheWrite: 0 } });
  store.record({ purpose: 'chat-fast', provider: 'siliconflow', model: FAST, usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 0 } });
  store.record({ purpose: 'chat-main', provider: 'siliconflow', model: MAIN, usage: null });
  store.record({ purpose: 'drawing', provider: 'siliconflow', model: IMAGE, images: 1 });
  store.record({ purpose: 'drawing', provider: 'siliconflow', model: IMAGE, images: 0, billed: false });
  store.record({ purpose: 'what-is-this', provider: 'zeoapi', model: 'gpt-6-astra', usage: { input: 50, output: 5 } });
  assert.match(await readFile(file, 'utf8'), /2025-09-02/, 'nothing is written on each request');
  const before = await store.report();
  assert.equal(before.today, '2026-10-08'); assert.equal(rowOf(before, 'chat-fast').today.requests, 2, 'the report already has what is still in memory');
  assert.equal(await store.flush(), true);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, 1); assert.equal(saved.priceDate, '2026-10-08');
  assert.deepEqual(Object.keys(saved.days).sort(), ['2026-10-07', '2026-10-08'], 'the day 401 days ago is gone, yesterday is kept');
  assert.deepEqual(Object.keys(saved.days['2026-10-07']), ['memory'], 'an unknown purpose in the file is dropped');
  const today = saved.days['2026-10-08'];
  assert.deepEqual(Object.keys(today).sort(), ['chat-fast', 'chat-main', 'drawing', 'other']);
  const fast = today['chat-fast'][FAST];
  assert.deepEqual({ ...fast, cost: undefined }, { requests: 2, noUsage: 0, input: 220, cached: 20, output: 22, images: 0, bytes: 0, seconds: 0, cost: undefined, priced: true, upper: true });
  near(fast.cost, (240 * 1.8 + 22 * 10.8) / 1e6, 'the fast model at its price, the cache hits at the input price');
  assert.deepEqual(today['chat-main'][MAIN], { requests: 1, noUsage: 1, input: 0, cached: 0, output: 0, images: 0, bytes: 0, seconds: 0, cost: 0, priced: true, upper: false }, 'no usage: counted only');
  assert.deepEqual({ ...today.drawing[IMAGE], cost: Math.round(today.drawing[IMAGE].cost * 100) / 100 }, { requests: 2, noUsage: 0, input: 0, cached: 0, output: 0, images: 1, bytes: 0, seconds: 0, cost: 0.1, priced: true, upper: false }, 'a refused drawing is a request, not a picture');
  assert.deepEqual(today.other['gpt-6-astra'], { requests: 1, noUsage: 0, input: 50, cached: 0, output: 5, images: 0, bytes: 0, seconds: 0, cost: 0, priced: false, upper: false }, 'an unknown purpose is “other”, a relay model has tokens only');
  const fields = new Set(Object.values(today).flatMap(models => Object.values(models).flatMap(entry => Object.keys(entry))));
  assert.deepEqual([...fields].sort(), ['bytes', 'cached', 'cost', 'images', 'input', 'noUsage', 'output', 'priced', 'requests', 'seconds', 'upper']);
  assert.equal(await store.flush(), false, 'nothing new, nothing written');
  // 第二天：昨天的和今天的合在一起，前一次写进去的不会被冲掉。
  clock += 86400000; store.record({ purpose: 'memory', provider: 'siliconflow', model: MAIN, usage: { input: 1000, output: 50 } }); await store.close();
  const next = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(next.days).sort(), ['2026-10-07', '2026-10-08', '2026-10-09']); assert.equal(next.days['2026-10-08']['chat-fast'][FAST].requests, 2);
});

test('a write that fails keeps the records for the next one; a broken file is set aside as usage.json.broken', async t => {
  const directory = await scratch(t, 'usage-fail-'), file = path.join(directory, 'usage.json'), clock = new Date('2026-10-08T10:00:00').getTime();
  await mkdir(file); // 一个同名的文件夹：读写都会失败
  const store = createUsageStore(file, { now: () => clock, flushMs: 60000 });
  store.record({ purpose: 'chat-main', provider: 'siliconflow', model: MAIN, usage: { input: 10, output: 1 } });
  assert.equal(await store.flush(), false);
  await rm(file, { recursive: true });
  store.record({ purpose: 'chat-main', provider: 'siliconflow', model: MAIN, usage: { input: 20, output: 2 } });
  assert.equal(await store.flush(), true);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).days['2026-10-08']['chat-main'][MAIN].requests, 2, 'the failed batch was kept and written with the next one');
  await writeFile(file, '{"version":1,"days":');
  store.record({ purpose: 'diary', provider: 'siliconflow', model: FAST, usage: { input: 5, output: 5 } }); await store.close();
  assert.equal(await readFile(file + '.broken', 'utf8'), '{"version":1,"days":');
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).days['2026-10-08']), ['diary']);
});

test('the report: today, the last 7 days and this month by purpose, her chores in one row with their parts, this month by model, and the notes', () => {
  const entry = (requests, input, output, cost, extra = {}) => ({ requests, noUsage: 0, input, cached: 0, output, images: 0, cost, priced: true, upper: false, ...extra });
  const days = {
    '2026-09-26': { 'chat-main': { [MAIN]: entry(9, 9000, 900, 0.09) } },
    '2026-09-30': { 'chat-main': { [MAIN]: entry(2, 2000, 200, 0.02) } },
    '2026-10-01': { greeting: { [FAST]: entry(1, 1000, 50, 0.002) }, diary: { [FAST]: entry(1, 3000, 100, 0.0065) }, 'chat-fast': { 'gpt-6-astra': entry(1, 100, 10, 0, { priced: false }) } },
    '2026-10-03': { 'chat-fast': { [FAST]: entry(3, 3000, 300, 0.0086, { cached: 500, upper: true }) }, 'chat-main': { [MAIN]: entry(1, 0, 0, 0, { noUsage: 1 }) }, drawing: { [IMAGE]: { ...entry(2, 0, 0, 0.2), images: 2 } } },
  };
  const report = usageReport(days, { today: '2026-10-03' });
  assert.deepEqual([report.today, report.weekStart, report.month, report.priceDate, report.speechPriceDate], ['2026-10-03', '2026-09-27', '2026-10', '2026-10-08', '2026-10-09']);
  assert.deepEqual(report.rows.map(row => row.id), ['chat-main', 'chat-fast', 'compaction', 'memory', 'memory-tidy', 'chores', 'drawing', 'speech', 'listen', 'other']);
  const main = rowOf(report, 'chat-main');
  assert.deepEqual([main.today.requests, main.week.requests, main.month.requests], [1, 3, 1], 'September 30 is in the last 7 days but not in this month; September 26 in neither');
  near(main.week.cost, 0.02, 'week cost'); assert.equal(main.today.noUsage, 1);
  const chores = rowOf(report, 'chores');
  assert.equal(chores.label, '她的后台小事'); assert.deepEqual(chores.parts.map(part => part.id), CHORES);
  assert.equal(chores.month.requests, 2); near(chores.month.cost, 0.0085, 'chores cost'); assert.equal(chores.parts.find(part => part.id === 'diary').month.tokens, 3100);
  assert.equal(rowOf(report, 'drawing').today.images, 2); near(rowOf(report, 'drawing').today.cost, 0.2, 'pictures');
  assert.equal(rowOf(report, 'chat-fast').today.upper, true);
  assert.equal(report.total.month.requests, 9); near(report.total.month.cost, 0.2171, 'month total');
  assert.deepEqual(report.models.map(item => item.model), [IMAGE, FAST, 'gpt-6-astra', MAIN], 'this month by model: the dearest first, then by requests and name');
  assert.deepEqual(report.notes, { upper: true, noUsage: 1, unpriced: ['gpt-6-astra'] });
  const empty = usageReport({}, { today: '2026-10-03' });
  assert(empty.rows.every(row => row.today.requests === 0 && row.month.requests === 0)); assert.deepEqual(empty.models, []); assert.deepEqual(empty.notes, { upper: false, noUsage: 0, unpriced: [] });
});

test('balance: SiliconFlow retired its balance endpoint on 2026-08-14, so nothing is asked and the page is told so; other providers have none', () => {
  assert.deepEqual(balanceOf({ provider: 'siliconflow', providerName: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk-silicon-test-key' }), { supported: false, provider: 'siliconflow', retired: '2026-08-14' });
  assert.deepEqual(balanceOf({ provider: 'zeoapi', providerName: '中转站' }), { supported: false, provider: 'zeoapi' });
  assert.deepEqual(balanceOf(null), { supported: false, provider: 'zeoapi' }, 'config.env unreadable');
});

test('in the service: chat by the model that answered, memory, drawings by the picture; a rejected try is not counted; /api/usage gives the page the numbers', async t => {
  const f = await fixture(t, 'MEMORY=on\n'), id = randomUUID();
  await f.say(id, '今天下班路上下雨了', 2);
  f.mock.control.limited.add(FAST);
  const limited = await f.say(id, '在吗', 4);
  assert.equal(limited.view.messages[3].model, MAIN); f.mock.control.limited.clear();
  await f.say(id, 'DRAW_PROBE 画一张月下的小木屋给我看', 7);
  await f.say(id, 'DRAW_PROBE SENSITIVE', 10);
  f.mock.control.cached = 100;
  await f.say(id, '需要深想的问题', 12, { thinking: true });
  const requests = f.mock.requests, memory = requests.filter(request => systemOf(request).startsWith(MEMORY_SYSTEM_PREFIX)), chats = requests.filter(request => !memory.includes(request));
  // 每轮一次记忆整理，“在吗”这种闲话不整理（memory.mjs 的 worthRemembering）；整理先用快模型，它被限流以后歇一分钟，这期间用主模型。
  assert.deepEqual(memory.map(request => request.payload.model), [FAST, MAIN, MAIN, MAIN]);
  assert.deepEqual(f.mock.rejected.map(item => [item.model, item.reason]), [[FAST, 'limited']]);
  const { status, body } = await f.get('/api/usage');
  assert.equal(status, 200);
  const cell = id => rowOf(body, id).today;
  assert.equal(cell('chat-fast').requests, chats.filter(request => request.payload.model === FAST).length);
  assert.equal(cell('chat-main').requests, chats.filter(request => request.payload.model === MAIN).length);
  assert.equal(cell('chat-fast').requests, 1, 'only the first turn went to the fast model: then it was rate limited and rests for a minute');
  assert.equal(cell('chat-main').requests + cell('chat-fast').requests + cell('memory').requests, requests.length, 'every accepted request is counted once, the rejected one is not');
  assert.equal(cell('memory').requests, 4); assert.equal(cell('memory').tokens, 4 * (120 + 12), 'the memory updates at their tokens');
  assert.deepEqual([cell('drawing').requests, cell('drawing').images, cell('drawing').noUsage], [2, 1, 0], 'one picture drawn; the refused one is a request but not a picture');
  near(cell('drawing').cost, 0.1, 'a picture of Z-Image-Turbo');
  assert.equal(cell('chat-main').upper, true, 'the cache hits of the last turn are priced at the input price'); assert.equal(body.notes.upper, true);
  assert(Math.abs(body.total.today.cost - body.rows.reduce((sum, row) => sum + row.today.cost, 0)) < 1e-5, 'the total adds up (each figure is rounded to 6 decimals)');
  assert.deepEqual(body.models.map(item => item.model).sort(), [IMAGE, MAIN, FAST].sort());
  assert.deepEqual(body.balance, { supported: false, provider: 'siliconflow', retired: '2026-08-14' });
  assert(!JSON.stringify(body).includes(f.mock.key), 'the key never reaches the page');
  assert.deepEqual(f.mock.userInfo, [], 'the retired balance endpoint is never asked');
  // 关服务时写盘：data/usage.json 和 app.sqlite 在同一个文件夹里，只有数字、用途和模型名。
  await f.stop();
  const saved = JSON.parse(await readFile(path.join(f.store, 'usage.json'), 'utf8'));
  assert.deepEqual(Object.keys(Object.values(saved.days)[0]).sort(), ['chat-fast', 'chat-main', 'drawing', 'memory']);
  for (const words of ['下雨', '小木屋', '深想', 'SENSITIVE', f.mock.key]) assert(!JSON.stringify(saved).includes(words), `no ${words} in usage.json`);
});

test('in the service: a compaction summary is recorded as one, on the model that wrote it', async t => {
  const f = await fixture(t, 'MODEL_CONTEXT_WINDOW=8000\nCOMPACTION_RESERVE_TOKENS=1024\n'), id = randomUUID();
  f.mock.control.promptTokens = 7600;
  const big = mark => `${mark} ` + '长'.repeat(20) + 'x'.repeat(11000);
  await f.say(id, big('第一段'), 2); await f.say(id, big('第二段'), 4); await f.say(id, big('第三段'), 6);
  const summaries = f.mock.requests.filter(request => request.summary);
  assert(summaries.length >= 1, 'the small window was compacted');
  // Pi 0.86.1 把系统提示折成第一条 system 消息交给供应方：摘要请求要从那里认出来，才会关着思考、用较小的输出上限。
  for (const request of summaries) { assert.equal(request.payload.enable_thinking, false); assert(request.payload.max_tokens < 8192, `summary max_tokens ${request.payload.max_tokens}`); }
  const { body } = await f.get('/api/usage'), compaction = rowOf(body, 'compaction').today;
  assert.equal(compaction.requests, summaries.length); assert.equal(compaction.tokens, summaries.length * (7600 + 12));
  assert.equal(rowOf(body, 'chat-main').today.requests, f.mock.requests.length - summaries.length, 'the long messages went to the main model');
  assert(body.models.some(item => item.model === MAIN));
});

test('one-off requests return their usage; without a store nothing is recorded, as for the evaluations; the service keeps usage.json next to app.sqlite', async t => {
  const directory = await scratch(t, 'usage-alone-'), mock = createSiliconMock(), port = await listen(mock.server), file = path.join(directory, 'config.env');
  t.after(async () => { mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); });
  await writeFile(file, `API_BASE_URL=http://127.0.0.1:${port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nAPI_MODEL=${MAIN}\nFAST_MODEL=${FAST}\n`);
  const config = await readConfig(file);
  const alone = await completeOnce(config, { systemPrompt: '你是测试', prompt: '在吗', purpose: 'greeting' });
  assert.deepEqual(alone.usage, { input: 120, cached: 0, output: 12 }); assert.equal(alone.model, MAIN);
  assert.equal(new PiAdapter(path.join(directory, 'history.sqlite')).usage, null, 'an adapter without a store records nothing');
  const relay = await readFile(new URL('./eval/relay.mjs', import.meta.url), 'utf8');
  // 评测另起的服务不带用量的存储：默认什么都不记；要算这次评测花了多少时只交一个内存里的 costMeter，不写 data/usage.json。
  assert.match(relay, /createDefaultRegistry\(\{ nativeDbPath: file\('history\.sqlite'\), tools: reminderTools\(\), usage \}\)/, 'the evaluations build their services without a store');
  assert.match(relay, /export async function openService\(\{[^)]*usage = null \}\)/, 'by default nothing is recorded');
  assert.doesNotMatch(relay, /createUsageStore/, 'an evaluation never writes usage.json');
  const store = createUsageStore(path.join(directory, 'data', 'usage.json'), { now: () => new Date('2026-10-08T09:00:00').getTime() });
  await completeOnce(config, { systemPrompt: '你是测试', prompt: '在吗', purpose: 'greeting', model: FAST, usage: store });
  await completeOnce(config, { systemPrompt: '你是测试', prompt: '在吗', usage: store });
  const report = await store.report();
  assert.equal(rowOf(report, 'chores').parts.find(part => part.id === 'greeting').today.requests, 1); assert.equal(rowOf(report, 'other').today.requests, 1, 'a request without a purpose is “other”');
  await store.close();
  assert.deepEqual((await readdir(directory)).sort(), ['config.env', 'data']);
  const f = await fixture(t);
  assert.equal(f.app.usage.file, path.join(f.store, 'usage.json'));
});

test('before an upgrade data/usage.json is copied as it is, and the manifest names it without its content', async t => {
  const directory = await scratch(t, 'usage-backup-'), target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  const body = '{"version":1,"priceDate":"2026-10-08","days":{"2026-10-08":{"chat-main":{"synthetic-model-name":{"requests":1}}}}}\n';
  await writeFile(path.join(target, 'data', 'usage.json'), body);
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['usage.json']);
  assert.equal(await readFile(path.join(backupDir, 'usage.json'), 'utf8'), body);
  assert.equal(JSON.stringify(manifest).includes('synthetic-model-name'), false);
});
