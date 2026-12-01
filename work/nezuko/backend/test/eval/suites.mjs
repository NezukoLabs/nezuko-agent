// 另外两种评测（run-eval.mjs 的 --suite）：几个“模型@推理强度”方案放在一起比。
//   memory      记忆整理（memory-suite.mjs）：同一组用例每个方案各跑 repeat 遍，按写好的期望自动核对，看通过率和用时。
//   background  开场问候、晚安和日记（background-suite.mjs）：每个用例、每种人设，几个方案各写一份，评分模型一起盲评（顺序打乱），看平均分和用时。
// 方案写成 gpt-5.6-sol、gpt-6.1-sol@low、gpt-6-astra@none 这样，不写推理强度就是不传推理字段（主模型平时的做法）。
import { MEMORY_CASES, MEMORY_TAGS, runMemoryCase } from './memory-suite.mjs';
import { costOf, priceOf } from '../../usage.mjs';
import { BACKGROUND_CASES, runBackgroundCase, backgroundJudgeRequest, parseBackgroundJudge, BACKGROUND_RUBRIC } from './background-suite.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';
import { PERSONA_LABELS } from './report.mjs';

export const parseVariants = (text, fallback) => String(text || fallback || '').split(',').map(item => item.trim()).filter(Boolean).map(item => { const [model, effort = ''] = item.split('@'); return { id: item, model: model.trim(), effort: effort.trim() || null }; });
async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
const median = list => { const sorted = list.filter(Number.isFinite).sort((a, b) => a - b); if (!sorted.length) return null; const mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2); };
const seconds = ms => ms === null ? '—' : (ms / 1000).toFixed(1) + ' 秒';
// 一个方案的一次性请求：和应用里一样经 completeOnce，指定模型和推理强度。
const completerFor = (base, variant) => request => completeOnce({ ...base, model: variant.model, fingerprint: `${base.fingerprint}:${variant.id}` }, { ...request, effort: variant.effort });

export async function runMemorySuite({ base, variants, repeat = 1, concurrency = 6, log = console.log }) {
  const jobs = variants.flatMap(variant => Array.from({ length: repeat }, (_, round) => MEMORY_CASES.map(entry => ({ variant, entry, round: round + 1 }))).flat());
  let done = 0;
  const results = await pool(jobs, concurrency, async ({ variant, entry, round }) => {
    // 被限流（429，硅基流动按模型限每分钟的 token 数，最低一档的快模型每分钟 4 万）时等一会儿再试，最多再试 4 次；被拒的请求不计费，不算这个方案没通过。
    let result;
    for (let attempt = 0; attempt < 5; attempt++) { result = await runMemoryCase(entry, completerFor(base, variant)); if (!result.problems.some(problem => /\b429\b|rate.?limit|TPM|RPM|频繁/i.test(problem))) break; result.limited = attempt + 1; await new Promise(resolve => setTimeout(resolve, 15000 * (attempt + 1))); }
    if (result.problems.some(problem => problem.startsWith('请求失败'))) result.problems = result.problems.map(problem => cleanError(new Error(problem), base));
    done++; log(`[${done}/${jobs.length}] ${variant.id} ${entry.id}：${result.ok ? '通过' : '没通过（' + result.problems.join('；') + '）'}，${seconds(result.ms)}`);
    return { variant: variant.id, round, ...result };
  });
  return { results, summary: memorySummary(results, variants, base) };
}
// 每个方案：通过几个、按主要看的方面（日期换算、更正旧信息、敏感信息不记、好消息）各通过几个、用时，和每次的平均 token、按标价估的平均花费（usage.mjs）。
// 一个方面只看和它有关的问题：日子不对算日期换算，moment 标错算好消息，其余（该改的没改、记了不该记的）算更正旧信息和敏感信息。请求失败的哪一方面都不算通过。
const aspectOf = problem => /的日子是/.test(problem) ? 'date' : /moment/.test(problem) ? 'moment' : 'content';
const ASPECTS = Object.freeze({ date: 'date', moment: 'moment', correct: 'content', sensitive: 'content' });
export function memorySummary(results, variants, base) {
  return variants.map(variant => {
    const mine = results.filter(item => item.variant === variant.id), counted = mine.filter(item => item.usage), average = key => counted.length ? Math.round(counted.reduce((sum, item) => sum + (item.usage[key] || 0), 0) / counted.length) : null;
    const price = priceOf(base.provider, variant.model), cost = counted.length && price ? counted.reduce((sum, item) => sum + costOf(price, item.usage), 0) / counted.length : null;
    const fine = (item, tag) => !item.problems.some(problem => problem.startsWith('请求失败') || aspectOf(problem) === ASPECTS[tag]);
    const tags = Object.fromEntries(Object.keys(MEMORY_TAGS).map(tag => { const tagged = mine.filter(item => (item.tags || []).includes(tag)); return [tag, { passed: tagged.filter(item => fine(item, tag)).length, total: tagged.length }]; }));
    return { variant: variant.id, passed: mine.filter(item => item.ok).length, total: mine.length, ms: median(mine.map(item => item.ms)), tags, input: average('input'), cached: average('cached'), output: average('output'), cost };
  });
}
export function memoryReport(run) {
  const tags = Object.keys(MEMORY_TAGS), tagCell = item => tag => item.tags?.[tag] ? `${item.tags[tag].passed}/${item.tags[tag].total}` : '—';
  const tokens = item => item.input === null || item.input === undefined ? '—' : `${item.input + (item.cached || 0)} / ${item.output}`, money = item => item.cost === null || item.cost === undefined ? '—' : `${(item.cost * 1000).toFixed(2)} 元`;
  const lines = [`# 记忆整理评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；用例 ${MEMORY_CASES.length} 个，每个方案跑 ${run.options.repeat} 遍；每次的 token 是模型服务报告的用量的平均，花费按 usage.mjs 的标价估`, '',
    `| 方案 | 通过 | ${tags.map(tag => MEMORY_TAGS[tag]).join(' | ')} | 用时（中位） | 每次 token（入 / 出） | 每 1000 次估算 |`, `| --- | --- | ${tags.map(() => '---').join(' | ')} | --- | --- | --- |`,
    ...run.summary.map(item => `| ${item.variant} | ${item.passed}/${item.total} | ${tags.map(tagCell(item)).join(' | ')} | ${seconds(item.ms)} | ${tokens(item)} | ${money(item)} |`), '', '## 没通过的', ''];
  for (const item of run.results.filter(result => !result.ok)) lines.push(`- ${item.variant} · ${item.id} ${item.title}（第 ${item.round} 遍）：${item.problems.join('；')}。改动：${JSON.stringify(item.ops)}`);
  if (!run.results.some(result => !result.ok)) lines.push('（没有）');
  return lines.join('\n') + '\n';
}

export async function runBackgroundSuite({ base, variants, judge, personas, concurrency = 6, log = console.log }) {
  const jobs = BACKGROUND_CASES.flatMap(entry => personas.map(persona => ({ entry, persona })));
  let done = 0;
  const results = await pool(jobs, Math.max(1, Math.floor(concurrency / Math.max(1, variants.length))) || 1, async ({ entry, persona }) => {
    const written = await Promise.all(variants.map(async variant => ({ variant: variant.id, ...await runBackgroundCase(entry, persona, completerFor(base, variant)) })));
    // 盲评：打乱顺序再交给评分模型，评分按原来的方案对回去。
    const order = written.map((_, index) => index).sort(() => Math.random() - 0.5), request = backgroundJudgeRequest(entry, persona, order.map(index => written[index].text));
    let scores = null, problem = '';
    for (let attempt = 1; attempt <= 3 && !scores; attempt++) {
      try { const reply = await completeOnce({ ...base, model: judge, fingerprint: `${base.fingerprint}:judge:${judge}` }, { ...request, maxTokens: 4000 }); scores = parseBackgroundJudge(reply.text, written.length); if (!scores) problem = '评分的输出不是要求的格式'; }
      catch (error) { problem = cleanError(error, base); }
    }
    if (scores) order.forEach((index, at) => { written[index].scores = scores[at]; });
    done++; log(`[${done}/${jobs.length}] ${entry.id} ${PERSONA_LABELS[persona]}：${written.map(item => `${item.variant} ${item.ok ? seconds(item.ms) : '没写出来'}`).join('，')}${scores ? '' : `，评分没评成（${problem}）`}`);
    return { id: entry.id, kind: entry.kind, title: entry.title, persona, written };
  });
  const keys = Object.keys(BACKGROUND_RUBRIC);
  const summary = variants.map(variant => {
    const mine = results.flatMap(result => result.written.filter(item => item.variant === variant.id));
    const scored = mine.filter(item => item.scores), average = key => scored.length ? Math.round(scored.reduce((sum, item) => sum + item.scores[key], 0) / scored.length * 100) / 100 : null;
    const dims = Object.fromEntries(keys.map(key => [key, average(key)]));
    return { variant: variant.id, written: mine.filter(item => item.ok).length, total: mine.length, ms: median(mine.map(item => item.ms)), ...dims, overall: scored.length ? Math.round(keys.reduce((sum, key) => sum + dims[key], 0) / keys.length * 100) / 100 : null };
  });
  return { results, summary };
}
export function backgroundReport(run) {
  const keys = Object.keys(BACKGROUND_RUBRIC);
  const lines = [`# 后台请求评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；评分模型 ${run.models.judge}；用例 ${BACKGROUND_CASES.length} 个 × ${run.options.personas.map(persona => PERSONA_LABELS[persona]).join('、')}`, '',
    `| 方案 | 写出来 | 用时（中位） | ${keys.join(' | ')} | 平均 |`, `| --- | --- | --- | ${keys.map(() => '---').join(' | ')} | --- |`,
    ...run.summary.map(item => `| ${item.variant} | ${item.written}/${item.total} | ${seconds(item.ms)} | ${keys.map(key => item[key] ?? '—').join(' | ')} | ${item.overall ?? '—'} |`), '', '## 原文', ''];
  for (const result of run.results) {
    lines.push(`### ${result.id} ${result.title}（${PERSONA_LABELS[result.persona]}）`, '');
    for (const item of result.written) lines.push(`- ${item.variant}（${seconds(item.ms)}${item.scores ? '，' + keys.map(key => `${key} ${item.scores[key]}`).join(' ') : ''}）：${item.text || '（没写出来' + (item.error ? '：' + item.error : '') + '）'}${item.scores?.reason ? ` —— ${item.scores.reason}` : ''}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
