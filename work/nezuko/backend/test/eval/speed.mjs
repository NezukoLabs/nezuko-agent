// 中转站测速：每个模型 × 几种推理强度 × 两类消息，各测几次，记下第一个字出来的时间和整条回复的时间。在 work/nezuko/backend 下：
//   npm run speed                                   中转站上的全部模型，四种推理强度，每种 3 次
//   npm run speed -- --models gpt-5.5,gpt-6-sol     只测这几个模型
//   npm run speed -- --efforts default,low --reps 5 只测这几种推理强度、每种 5 次
//   npm run speed -- --concurrency 2                同时发几个请求（默认 3；并发多了中转站可能排队，数会偏大）
// 推理强度：default 是不传推理字段（深度思考关着时应用原来的做法，模型用它自己的默认强度），none、minimal、low 是在请求里写 reasoning.effort。
// 两类消息都用真实的人设系统提示（人类时期，开着分条回复和提醒，带上本机时间和一段长期记忆）和提醒的四个工具，和聊天的请求一样：
//   chat：一句闲聊；serious：一个认真的代码问题。
// 请求走 Pi 的 models.streamSimple（和聊天同一个 Responses 实现），不经过应用的会话；配置和 run-eval.mjs 一样从桌面的 config.env 复制后读取。
// 结果写在 test/tmp/eval/speed-<时间>/：results.json 和 report.md。
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, createProvider, envApiKeyAuth, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { loadRelayConfig } from './relay.mjs';
import { systemPromptFor } from '../../persona.mjs';
import { buildSystemContext } from '../../memory.mjs';
import { reminderTools } from '../../reminders.mjs';
import { cleanError } from '../../config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), backendDir = path.resolve(here, '..', '..');
export const EFFORTS = Object.freeze(['default', 'none', 'minimal', 'low']);
export const MESSAGES = Object.freeze({
  chat: '今天下班路上突然下雨了，没带伞，一路跑回来的',
  serious: '这段 Python 为什么会报错？应该怎么改？\n\nnums = [1, 2, 3]\nfor i in range(len(nums) + 1):\n    print(nums[i])',
});
// 和真实用户差不多的一段长期记忆。
const MEMORIES = ['名字叫小葵', '在杭州做设计', '养了一只叫团子的橘猫', '最喜欢草莓蛋糕', '不太能吃辣', '最近在学吉他，每天练半小时', '10月20日（星期二）要去体检', '妈妈在老家开小卖部', '晚上常常加班到十点以后', '周末喜欢去西湖边散步', '希望祢豆子提醒自己早点睡', '在准备软考，十一月考试']
  .map((content, index) => ({ id: `m${String(index).padStart(8, '0')}`, content, category: index < 2 ? 'identity' : 'preference', origin: 'auto', source: null, createdAt: Date.now() - index * 86400000, updatedAt: Date.now() - index * 86400000 }));

function parseArgs(argv) {
  const options = { models: null, efforts: [...EFFORTS], reps: 3, concurrency: 3, config: null, kinds: Object.keys(MESSAGES) };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], value = () => { const next = argv[++i]; if (next === undefined) throw new Error(`${arg} 后面要跟一个值。`); return next; };
    if (arg === '--models') options.models = value().split(',').map(item => item.trim()).filter(Boolean);
    else if (arg === '--efforts') options.efforts = value().split(',').map(item => item.trim()).filter(item => EFFORTS.includes(item));
    else if (arg === '--kinds') options.kinds = value().split(',').map(item => item.trim()).filter(item => MESSAGES[item]);
    else if (arg === '--reps') options.reps = Number(value());
    else if (arg === '--concurrency') options.concurrency = Number(value());
    else if (arg === '--config') options.config = value();
    else throw new Error(`不认识的参数 ${arg}。`);
  }
  if (!(Number.isInteger(options.reps) && options.reps >= 1 && options.reps <= 20)) throw new Error('--reps 要在 1 到 20 之间。');
  if (!(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 8)) throw new Error('--concurrency 要在 1 到 8 之间。');
  if (!options.efforts.length || !options.kinds.length) throw new Error('没有要测的推理强度或消息。');
  return options;
}
export async function relayModels(config) {
  const response = await fetch(config.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + config.apiKey } });
  if (!response.ok) throw new Error(`拉模型列表失败：HTTP ${response.status}`);
  return ((await response.json())?.data || []).map(item => String(item.id)).filter(Boolean).sort();
}
const relayModel = (config, id) => ({ id, name: id, provider: 'zeoapi', api: 'openai-responses', baseUrl: config.baseUrl, reasoning: false, input: ['text', 'image'], contextWindow: 131072, maxTokens: config.maxOutputTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsDeveloperRole: false }, thinkingLevelMap: { off: null } });

// 一次请求：从发出到第一个字（text_delta）、到结束各用了多少毫秒，输出多少字，推理用了多少 token。
async function measure(models, model, { systemPrompt, tools, text, effort, timeoutMs }) {
  const started = performance.now(); let first = null, message = null, failure = null;
  try {
    const stream = models.streamSimple(model, { systemPrompt, messages: [{ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }], tools }, {
      maxTokens: model.maxTokens, timeoutMs, maxRetries: 0, cacheRetention: 'none', sessionId: randomUUID(),
      onPayload: payload => { const next = { ...payload }; if (effort !== 'default') next.reasoning = { effort }; else delete next.reasoning; return next; },
    });
    for await (const event of stream) {
      if (event.type === 'text_delta' && first === null) first = performance.now();
      if (event.type === 'done') message = event.message;
      if (event.type === 'error') failure = event.error?.errorMessage || '请求失败';
    }
  } catch (error) { failure = String(error?.message || error); }
  const total = performance.now() - started;
  if (failure || !message) return { ok: false, error: failure || '没有回复', total: Math.round(total) };
  const reply = (message.content || []).filter(part => part.type === 'text').map(part => part.text).join('');
  return { ok: true, ttft: first === null ? null : Math.round(first - started), total: Math.round(total), chars: Array.from(reply.replace(/\s+/g, '')).length, reasoning: message.usage?.reasoning ?? null, output: message.usage?.output ?? null, stop: message.stopReason, sample: reply.slice(0, 80) };
}
const median = list => { const sorted = list.filter(Number.isFinite).sort((a, b) => a - b); if (!sorted.length) return null; const mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2); };
const seconds = value => value === null || value === undefined ? '—' : (value / 1000).toFixed(1);
// 不支持某个推理强度时中转站回 400：这一组剩下的几次就不测了。
const unsupported = error => /\b400\b|unsupported|not supported|invalid.{0,40}(effort|reasoning)|does not support/i.test(String(error || ''));

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv), config = await loadRelayConfig(options.config || undefined);
  const available = await relayModels(config), ids = options.models || available;
  const credentials = new InMemoryCredentialStore(), models = createModels({ credentials });
  await credentials.modify('zeoapi', async () => ({ type: 'api_key', key: config.apiKey }));
  const catalog = ids.map(id => relayModel(config, id));
  models.setProvider(createProvider({ id: 'zeoapi', name: 'Zeo API', models: catalog, auth: { apiKey: envApiKeyAuth('Local relay API key', ['NEZUKO_API_KEY']) }, api: openAIResponsesApi() }));
  const context = await buildSystemContext({ store: { list: async () => MEMORIES }, enabled: true, now: new Date('2026-10-14T20:30:00') });
  const systemPrompt = `${systemPromptFor('human', { split: true, reminders: true })}\n\n${context}`;
  const tools = reminderTools().map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  // 把每一次请求排成一队、打乱顺序，几组在差不多的时间段里测，中转站一时的快慢不会只落在一组上。
  const jobs = [];
  for (const id of ids) for (const effort of options.efforts) for (const kind of options.kinds) for (let rep = 1; rep <= options.reps; rep++) jobs.push({ id, effort, kind, rep });
  for (let i = jobs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [jobs[i], jobs[j]] = [jobs[j], jobs[i]]; }
  const startedAt = new Date(), dir = path.join(backendDir, 'test', 'tmp', 'eval', `speed-${startedAt.toISOString().replace(/[-:]/g, '').slice(0, 15)}`);
  await mkdir(dir, { recursive: true });
  console.log(`测速：${ids.length} 个模型（${ids.join('、')}）× 推理强度 ${options.efforts.join('、')} × 消息 ${options.kinds.join('、')} × 每种 ${options.reps} 次，共 ${jobs.length} 个请求，同时 ${options.concurrency} 个。`);
  const results = [], skip = new Set(); let next = 0, done = 0;
  await Promise.all(Array.from({ length: options.concurrency }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++], group = `${job.id}|${job.effort}`;
      if (skip.has(group)) { results.push({ ...job, ok: false, error: '这个推理强度不被接受，没有再测', skipped: true }); continue; }
      const result = await measure(models, catalog.find(item => item.id === job.id), { systemPrompt, tools, text: MESSAGES[job.kind], effort: job.effort, timeoutMs: config.timeoutMs });
      if (!result.ok) { result.error = cleanError(new Error(result.error), config); if (unsupported(result.error)) skip.add(group); }
      results.push({ ...job, ...result });
      done++;
      console.log(`[${done}] ${job.id} ${job.effort} ${job.kind}：${result.ok ? `首字 ${seconds(result.ttft)} 秒，共 ${seconds(result.total)} 秒，${result.chars} 字，推理 ${result.reasoning ?? '—'} token` : `失败（${result.error}）`}`);
    }
  }));
  // 每个模型 × 推理强度一行：两类消息各自的首字和整条（中位数，括号里是最快到最慢），推理 token（中位），失败几次。
  const rows = [];
  for (const id of ids) for (const effort of options.efforts) {
    const mine = results.filter(item => item.id === id && item.effort === effort), row = { id, effort, failed: mine.filter(item => !item.ok).length, errors: [...new Set(mine.filter(item => !item.ok).map(item => item.error))] };
    for (const kind of options.kinds) {
      const ok = mine.filter(item => item.kind === kind && item.ok), ttfts = ok.map(item => item.ttft).filter(Number.isFinite);
      row[kind] = { n: ok.length, ttft: median(ttfts), min: ttfts.length ? Math.min(...ttfts) : null, max: ttfts.length ? Math.max(...ttfts) : null, total: median(ok.map(item => item.total)), reasoning: median(ok.map(item => item.reasoning)), chars: median(ok.map(item => item.chars)) };
    }
    rows.push(row);
  }
  const lines = [`# 中转站测速（${startedAt.toLocaleString('zh-CN', { hour12: false })}）`, '', `每种组合 ${options.reps} 次，同时 ${options.concurrency} 个请求；数字是中位数（秒），括号里是最快–最慢。推理强度 default 是不传推理字段（模型自己的默认）。`, '',
    `| 模型 | 推理强度 | ${options.kinds.map(kind => `${kind} 首字 | ${kind} 整条 | ${kind} 推理 token`).join(' | ')} | 失败 |`, `| --- | --- | ${options.kinds.map(() => '--- | --- | ---').join(' | ')} | --- |`];
  for (const row of rows) lines.push(`| ${row.id} | ${row.effort} | ${options.kinds.map(kind => { const item = row[kind]; return item.n ? `${seconds(item.ttft)}（${seconds(item.min)}–${seconds(item.max)}） | ${seconds(item.total)} | ${item.reasoning ?? '—'}` : '— | — | —'; }).join(' | ')} | ${row.failed ? `${row.failed}：${row.errors.join('；').slice(0, 120)}` : ''} |`);
  lines.push('', '## 每次请求', '', '| 模型 | 推理强度 | 消息 | 首字 | 整条 | 字数 | 推理 token | 开头 |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const item of [...results].sort((a, b) => a.id.localeCompare(b.id) || a.effort.localeCompare(b.effort) || a.kind.localeCompare(b.kind) || a.rep - b.rep)) lines.push(`| ${item.id} | ${item.effort} | ${item.kind} | ${item.ok ? seconds(item.ttft) : '失败'} | ${seconds(item.total)} | ${item.chars ?? ''} | ${item.reasoning ?? ''} | ${item.ok ? String(item.sample || '').replace(/\s+/g, ' ').replace(/\|/g, '｜') : String(item.error || '').slice(0, 80)} |`);
  await writeFile(path.join(dir, 'results.json'), JSON.stringify({ startedAt: startedAt.toISOString(), options, models: ids, rows, results }, null, 2) + '\n');
  await writeFile(path.join(dir, 'report.md'), lines.join('\n') + '\n');
  console.log('\n' + lines.slice(0, 6 + rows.length).join('\n') + `\n\n报告：${path.relative(backendDir, path.join(dir, 'report.md'))}`);
  return { rows, results };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error?.message || String(error)); process.exitCode = 1; });
