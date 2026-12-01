// 对话评测的报告：results.json 里的一次评测 → report.md。和上一次（同一个评测目录里更早的一次）比较：
// 评分按维度看平均分的变化；自动检查按每项离目标范围的远近看变好还是变差（checks.mjs 的 deviation）。
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { METRICS, deviation } from './checks.mjs';
import { DIMENSIONS, KIND_LABELS } from './scenarios.mjs';

export const PERSONA_LABELS = Object.freeze({ human: '人类时期', demon: '鬼时期' });
const round = (value, digits = 2) => value === null || value === undefined || Number.isNaN(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits;
export function format(value, fmt) {
  if (value === null || value === undefined) return '—';
  if (fmt === 'pct') return `${Math.round(value * 100)}%`;
  if (fmt === 'ms') return `${(value / 1000).toFixed(1)} 秒`;
  if (fmt === 'count') return String(value);
  if (fmt === 'avg2') return value.toFixed(2);
  return String(round(value, 1));
}
const targetText = (metric, persona) => {
  const target = metric.target?.[persona]; if (!target) return '';
  const show = value => format(value, metric.fmt);
  return target.min !== undefined && target.max !== undefined ? `${show(target.min)}–${show(target.max)}` : target.min !== undefined ? `≥ ${show(target.min)}` : `≤ ${show(target.max)}`;
};
// 各维度的平均分（没评成的对话不算），以及所有维度的平均。
export function judgeAverages(conversations, persona) {
  const mine = conversations.filter(item => item.persona === persona && item.judge), result = {};
  for (const key of Object.keys(DIMENSIONS)) {
    const values = mine.map(item => item.judge.scores[key]?.score).filter(Number.isInteger);
    result[key] = values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
  }
  const present = Object.values(result).filter(value => value !== null);
  result.overall = present.length ? round(present.reduce((sum, value) => sum + value, 0) / present.length) : null;
  return result;
}
// 一段对话的平均分。
export const conversationScore = item => { const values = Object.values(item.judge?.scores || {}).map(entry => entry.score); return values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null; };

// 同一个评测目录里比 current 早的、同一种评测的最近一次。
export async function findPrevious(root, current) {
  let names = []; try { names = await readdir(root); } catch { return null; }
  const runs = [];
  for (const name of names) {
    const file = path.join(root, name, 'results.json');
    try { const data = JSON.parse(await readFile(file, 'utf8')); if (data.suite === current.suite && data.startedAt < current.startedAt && data.id !== current.id) runs.push({ ...data, dir: path.join(root, name) }); } catch {}
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] || null;
}
export async function loadRun(dir) { return { ...JSON.parse(await readFile(path.join(dir, 'results.json'), 'utf8')), dir }; }

const arrow = (now, before, digits = 2) => { if (now === null || before === null || now === undefined || before === undefined) return ''; const delta = round(now - before, digits); return delta > 0 ? `+${delta}` : delta < 0 ? `${delta}` : '±0'; };
function verdict(metric, persona, now, before) {
  const a = deviation(metric, persona, now), b = deviation(metric, persona, before);
  if (a === null || b === null) return '';
  if (a === 0 && b === 0) return '✓';
  if (a < b - 1e-9) return a === 0 ? '变好 ✓' : '变好';
  if (a > b + 1e-9) return '**变差**';
  return a === 0 ? '✓' : '不合格';
}
const quote = text => String(text || '').replace(/\r?\n/g, ' ⏎ ').slice(0, 160);

export function renderReport(run, previous = null) {
  const personas = Object.keys(PERSONA_LABELS).filter(persona => run.conversations.some(item => item.persona === persona));
  const sameJudge = previous && previous.models?.judge === run.models?.judge;
  const lines = [
    `# 对话评测报告：${run.label}`, '',
    `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}，用时 ${Math.round(run.seconds / 60)} 分钟`,
    `- 对话模型：${run.models.chat}；评分模型：${run.models.judge || '（没有评分）'}`,
    `- 场景 ${new Set(run.conversations.map(item => item.scenario)).size} 个 × ${personas.map(persona => PERSONA_LABELS[persona]).join('、')}${run.options.repeat > 1 ? ` × 每个跑 ${run.options.repeat} 次` : ''}，共 ${run.conversations.length} 段对话、${run.conversations.reduce((sum, item) => sum + item.turns.length, 0)} 轮`,
    previous ? `- 对比：上一次是 ${previous.label}（${previous.startedAt.replace('T', ' ').slice(0, 16)}，对话模型 ${previous.models.chat}）${sameJudge ? '' : `。**评分模型不同（上次 ${previous.models?.judge || '无'}），评分不能直接比**`}` : '- 对比：没有找到上一次的结果',
    ...(run.conversations.some(item => item.error) ? [`- 出错没跑完的对话：${run.conversations.filter(item => item.error).map(item => `${item.scenario}（${PERSONA_LABELS[item.persona]}）：${item.error}`).join('；')}`] : []),
    '',
  ];
  // 评分
  lines.push('## 评分（1–5，越高越好）', '');
  const header = ['维度', ...personas.flatMap(persona => previous ? [PERSONA_LABELS[persona], '上次', '变化'] : [PERSONA_LABELS[persona]])];
  lines.push(`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`);
  const now = Object.fromEntries(personas.map(persona => [persona, judgeAverages(run.conversations, persona)]));
  const before = previous ? Object.fromEntries(personas.map(persona => [persona, judgeAverages(previous.conversations, persona)])) : null;
  for (const key of [...Object.keys(DIMENSIONS), 'overall']) {
    const label = key === 'overall' ? '**平均**' : DIMENSIONS[key];
    lines.push(`| ${[label, ...personas.flatMap(persona => previous ? [format(now[persona][key], 'avg2'), format(before[persona][key], 'avg2'), arrow(now[persona][key], before[persona][key])] : [format(now[persona][key], 'avg2')])].join(' | ')} |`);
  }
  lines.push('');
  // 自动检查
  lines.push('## 自动检查', '', '目标照着人设里写的说话方式定；“变好 / 变差”看离目标范围是更近还是更远，✓ 是在范围里。', '');
  for (const persona of personas) {
    const mine = run.summary[persona], theirs = previous?.summary?.[persona];
    lines.push(`### ${PERSONA_LABELS[persona]}（${mine.conversations} 段对话、${mine.replies} 条回复）`, '');
    lines.push(previous ? '| 指标 | 目标 | 这次 | 上次 | 比较 |' : '| 指标 | 目标 | 这次 | 合格 |', previous ? '| --- | --- | --- | --- | --- |' : '| --- | --- | --- | --- |');
    for (const metric of METRICS) {
      const value = mine[metric.key], old = theirs?.[metric.key], dev = deviation(metric, persona, value);
      lines.push(previous ? `| ${metric.label} | ${targetText(metric, persona)} | ${format(value, metric.fmt)} | ${format(old, metric.fmt)} | ${verdict(metric, persona, value, old)} |` : `| ${metric.label} | ${targetText(metric, persona)} | ${format(value, metric.fmt)} | ${dev === null ? '' : dev === 0 ? '✓' : '不合格'} |`);
    }
    lines.push('');
  }
  // 按场景
  lines.push('## 按场景（这段对话各维度的平均分）', '');
  const scenarios = [...new Map(run.conversations.map(item => [item.scenario, item])).values()];
  const cell = (list, scenario, persona) => { const values = list.filter(item => item.scenario === scenario && item.persona === persona).map(conversationScore).filter(value => value !== null); return values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null; };
  const head = ['场景', '类别', ...personas.flatMap(persona => previous ? [PERSONA_LABELS[persona], '上次'] : [PERSONA_LABELS[persona]])];
  lines.push(`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`);
  for (const item of scenarios) lines.push(`| ${item.scenario} ${item.title} | ${KIND_LABELS[item.kind] || item.kind} | ${personas.flatMap(persona => previous ? [format(cell(run.conversations, item.scenario, persona), 'avg2'), format(cell(previous.conversations, item.scenario, persona), 'avg2')] : [format(cell(run.conversations, item.scenario, persona), 'avg2')]).join(' | ')} |`);
  lines.push('');
  // 被标出的回复
  const flagged = run.conversations.flatMap(item => [
    ...item.turns.flatMap((turn, index) => (turn.stats?.problems || []).map(problem => `- ${PERSONA_LABELS[item.persona]} · ${item.scenario} 第 ${index + 1} 轮：${problem}。「${quote(turn.reply)}」`)),
    ...(item.checks?.problems || []).map(problem => `- ${PERSONA_LABELS[item.persona]} · ${item.scenario}：${problem}`),
  ]);
  lines.push(`## 被标出的回复（${flagged.length} 处）`, '', ...(flagged.length ? flagged : ['（没有）']), '');
  // 低分理由
  const low = run.conversations.flatMap(item => Object.entries(item.judge?.scores || {}).filter(([, entry]) => entry.score <= 3).map(([key, entry]) => `- ${PERSONA_LABELS[item.persona]} · ${item.scenario} · ${DIMENSIONS[key]} ${entry.score} 分：${entry.reason}`));
  lines.push(`## 3 分及以下的评分理由（${low.length} 条）`, '', ...(low.length ? low : ['（没有）']), '');
  // 原文
  lines.push('## 对话原文', '');
  for (const item of run.conversations) {
    lines.push(`### ${item.scenario} ${item.title}（${PERSONA_LABELS[item.persona]}${run.options.repeat > 1 ? `，第 ${item.repeat} 次` : ''}）`, '');
    if (item.judge) lines.push(`评分：${Object.entries(item.judge.scores).map(([key, entry]) => `${DIMENSIONS[key]} ${entry.score}`).join('，')}。${item.judge.summary}`, '');
    else if (item.judgeError) lines.push(`评分没评成：${item.judgeError}`, '');
    for (const turn of item.turns) {
      lines.push(`**对方**：${turn.text.replace(/\n/g, '  \n')}`, '');
      lines.push(turn.error ? `**祢豆子**：（出错：${turn.error}）` : `**祢豆子**（${turn.model}，首字 ${format(turn.ttft, 'ms')}，共 ${format(turn.total, 'ms')}）：`, '');
      if (!turn.error) lines.push(...turn.reply.split('\n').map(line => `> ${line}`), '');
    }
  }
  return lines.join('\n') + '\n';
}

// 控制台上打印的几行：每个人设的平均分和不合格的自动检查。
export function consoleSummary(run, previous = null) {
  const out = [];
  for (const persona of Object.keys(PERSONA_LABELS).filter(item => run.summary[item])) {
    const now = judgeAverages(run.conversations, persona), before = previous ? judgeAverages(previous.conversations, persona) : null;
    out.push(`${PERSONA_LABELS[persona]}：评分平均 ${format(now.overall, 'avg2')}${before ? `（上次 ${format(before.overall, 'avg2')}）` : ''}；${Object.keys(DIMENSIONS).map(key => `${DIMENSIONS[key]} ${format(now[key], 'avg2')}`).join('，')}`);
    const failing = METRICS.filter(metric => deviation(metric, persona, run.summary[persona][metric.key]) > 0).map(metric => `${metric.label} ${format(run.summary[persona][metric.key], metric.fmt)}`);
    out.push(`  自动检查不合格：${failing.length ? failing.join('；') : '没有'}`);
  }
  return out.join('\n');
}
