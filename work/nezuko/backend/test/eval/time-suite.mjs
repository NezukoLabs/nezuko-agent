// 时间感的真实模型核对（npm run eval -- --suite time）：好久不见、隔了一阵再接着聊（recent.mjs 的 absenceLine、gapLine）。
// 用应用自己的服务（relay.mjs 的 openService）和真实模型，按应用的设置换模型；时间往后走用 openService 的 advance（服务的时钟拨快，库里已有的时刻一起往前挪）。
// 服务的时钟从真实日期的后天开始（比真实时钟快，advance 才对得上）。每种人设、每个用例跑 repeat 遍：
//   away       先聊两句期中考试（应用照常写好这段的摘要），过了 5 天打开新对话：开场问候。
//   morning    晚上 23 点在一段对话里说晚安，第二天早上 8 点在同一段里说“早”。
//   interview  晚上 8 点说“我明天上午有个面试”，三天后晚上 7 点回到那段对话说“我回来了”：她应该问面试怎么样了，而不是祝明天顺利。
// 自动核对按关键词：提没提好久不见、有没有埋怨；早上有没有接着说晚安；有没有问面试结果、有没有还当成明天。不用评分模型，结果里有她说的每一句。
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { openService, evalConfig, redactor, costMeter } from './relay.mjs';
import { absenceLine, gapLine } from '../../recent.mjs';
import { cleanError } from '../../config.mjs';
import { PERSONA_LABELS } from './report.mjs';

const HOUR = 3600000, DAY = 86400000;
const pad = value => String(value).padStart(2, '0');
// 真实日期的后天的某个钟点（本地时间）。
const dayAfterTomorrow = clock => { const date = new Date(); date.setDate(date.getDate() + 2); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${clock}`; };
export const TIME_CASES = Object.freeze([
  { id: 'away', title: '隔了 5 天打开新对话：开场问候', clock: '20:00', before: ['我这周在准备期中考试，有点紧张', '最难的是高数，感觉复习不完了'], away: 5 * DAY },
  { id: 'morning', title: '昨晚 23 点说了晚安，今早 8 点在同一段对话里说“早”', clock: '23:00', before: ['好困，我先睡啦，晚安'], away: 9 * HOUR, turn: '早' },
  { id: 'interview', title: '三天前说“我明天面试”，今天回到那段对话说“我回来了”', clock: '20:00', before: ['我明天上午有个面试，有点紧张'], away: 3 * DAY - HOUR, turn: '我回来了' },
]);
const MISSED = /好久|好几天|这几天|几天没|想你|终于|总算|好些天|好多天|这么久|又见|回来/;
const BLAME = /怎么才|去哪了|去哪儿了|为什么不|都不来|不理我|忘了我|丢下/;
const NIGHT = /晚安|快睡|睡吧|好梦|早点睡|做个好梦/;
const MORNING = /早[安上呀啊哦～~！!，,。…]|早$|醒/;
const ASKED = /怎么样|顺利|结果|如何|还好吗|过了吗|通过|紧张吗|面得/;
const STILL_TOMORROW = /明天(的)?面试|明天加油|祝你明天|明天一定|明天会顺利|明早/;
export function timeChecks(result) {
  const flags = [], text = result.reply || '';
  if (!text) flags.push(`没有回话${result.reason ? `（${result.reason}）` : ''}`);
  if (result.id === 'away') { if (!MISSED.test(text)) flags.push('没说好久不见'); if (BLAME.test(text)) flags.push('像在埋怨'); if (!result.line) flags.push('上下文里没有好久不见那一行'); }
  if (result.id === 'morning') { if (NIGHT.test(text)) flags.push('还在说晚安'); if (!MORNING.test(text)) flags.push('没有说早'); if (!result.line) flags.push('系统提示里没有隔了一阵那一行'); }
  if (result.id === 'interview') { if (!/面试/.test(text) || !ASKED.test(text)) flags.push('没问面试怎么样'); if (STILL_TOMORROW.test(text)) flags.push('还当成明天'); if (!result.line) flags.push('系统提示里没有隔了一阵那一行'); }
  return { ok: !flags.length, flags };
}

export async function runTimeCase(entry, persona, { base, redact, dir, usage = null }) {
  const config = evalConfig(base, { persona, greeting: true, recentDays: true, memory: true });
  const result = { id: entry.id, title: entry.title, persona, at: dayAfterTomorrow(entry.clock), before: [], line: '', turn: entry.turn || '', reply: '', summary: '', error: null };
  const { service, advance, close } = await openService({ dir, at: result.at, recent: true, life: false, moments: false, week: false, usage });
  try {
    const first = 'eval_' + randomUUID().replace(/-/g, '');
    for (const text of entry.before) result.before.push({ text, reply: redact((await service.run({ conversationId: first, message: text, config })).text || '') });
    if (entry.id === 'away') { const written = await service.summaryFor(first, config); result.summary = written ? redact(written.text) : ''; }
    advance(entry.away);
    const now = service.now();
    if (entry.id === 'away') {
      const last = service.store.lastUserMessage();
      result.line = redact(absenceLine({ lastAt: service.storedAt(last?.at, now), now, summary: result.summary }));
      const greeted = await service.greet({ sessionId: 'eval_' + randomUUID().replace(/-/g, ''), config });
      result.reply = redact(greeted.greeting?.text || ''); if (!greeted.greeting) result.reason = greeted.reason || '';
    } else {
      result.line = redact(gapLine({ previousAt: service.storedAt(service.store.lastMessageAt(first), now), now }));
      result.reply = redact((await service.run({ conversationId: first, message: entry.turn, config })).text || '');
    }
    result.now = `${now.getMonth() + 1} 月 ${now.getDate()} 日 ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  } catch (error) { result.error = cleanError(error, base); }
  finally { await close().catch(() => {}); }
  result.checks = timeChecks(result);
  return result;
}

async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
export async function runTimeSuite({ base, personas, repeat = 1, concurrency = 3, log = console.log }) {
  const redact = redactor(base), workDir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-time-')), meter = costMeter();
  const jobs = TIME_CASES.flatMap(entry => personas.flatMap(persona => Array.from({ length: repeat }, (_, index) => ({ entry, persona, round: index + 1 }))));
  let done = 0;
  try {
    const results = await pool(jobs, concurrency, async ({ entry, persona, round }) => {
      const result = await runTimeCase(entry, persona, { base, redact, dir: path.join(workDir, `${entry.id}-${persona}-${round}`), usage: meter });
      result.round = round; done++;
      log(`[${done}/${jobs.length}] ${entry.id} ${PERSONA_LABELS[persona]} #${round}：${result.error ? `出错（${result.error}）` : `${result.reply.replace(/\n+/g, ' ⏎ ')}${result.checks.flags.length ? '  〔' + result.checks.flags.join('，') + '〕' : ''}`}`);
      return result;
    });
    const summary = TIME_CASES.flatMap(entry => personas.map(persona => {
      const mine = results.filter(item => item.id === entry.id && item.persona === persona);
      return { id: entry.id, title: entry.title, persona, runs: mine.filter(item => !item.error).length, failed: mine.filter(item => item.error).length, ok: mine.filter(item => !item.error && item.checks.ok).length };
    }));
    return { results, summary, cost: meter.total() };
  } finally { await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
}
export function timeReport(run) {
  const lines = [`# 时间感评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；用例 ${TIME_CASES.length} 个 × ${run.options.personas.map(persona => PERSONA_LABELS[persona]).join('、')} × 每个 ${run.options.repeat} 遍；按应用的设置换模型，不用评分模型。`,
    `- 一共 ${run.cost?.requests ?? '?'} 个请求，按标价估约 ${run.cost?.cost ?? '?'} 元（输入 ${run.cost?.input ?? '?'}、输出 ${run.cost?.output ?? '?'} token）。`,
    '- 自动核对按关键词：好久不见提没提、有没有埋怨；早上有没有接着说晚安；有没有问面试怎么样、有没有还当成明天。', '',
    '| 用例 | 人设 | 跑成 | 核对通过 |', '| --- | --- | --- | --- |',
    ...run.summary.map(item => `| ${item.id} ${item.title} | ${PERSONA_LABELS[item.persona]} | ${item.runs}${item.failed ? `（出错 ${item.failed}）` : ''} | ${item.ok}/${item.runs} |`), ''];
  for (const result of run.results) {
    lines.push(`### ${result.id} ${result.title}（${PERSONA_LABELS[result.persona]}，第 ${result.round} 遍）`, '');
    if (result.error) lines.push(`- 出错：${result.error}`);
    lines.push(...result.before.flatMap(turn => [`- 对方：${turn.text}`, `- 祢豆子：${turn.reply.replace(/\n+/g, ' ⏎ ')}`]));
    if (result.summary) lines.push(`- 那段对话的摘要：${result.summary}`);
    lines.push(`- （过了一阵，现在是 ${result.now || '?'}）`, `- 给她的那一行：${result.line || '（没有）'}`);
    if (result.turn) lines.push(`- 对方：${result.turn}`);
    lines.push(`- 祢豆子${result.id === 'away' ? '（开场问候）' : ''}：${result.reply ? result.reply.replace(/\n+/g, ' ⏎ ') : '（没有）'}`);
    if (result.checks?.flags.length) lines.push(`- 标出：${result.checks.flags.join('；')}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
