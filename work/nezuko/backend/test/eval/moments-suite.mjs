// 我们的回忆的真实模型核对（npm run eval -- --suite moments）：她偶尔提起你们一起走过的时刻，自然、不太频繁（moments.mjs）。
// 用应用自己的服务（relay.mjs 的 openService，事先放好几条回忆）和真实模型，按应用的设置换模型；每种人设、每个用例跑 repeat 遍：
//   recall       平常隔几天提一次的那天：闲聊八轮，对方说的都是眼下的事，看她提不提、提几次、提得自然不自然。
//   anniversary  一年前的今天第一次见面：开场问候从这条回忆说起（这一天的硬币掷中），再聊六轮，之后不该反复提。
//   quiet        前几天刚提过、今天不是周年：系统提示里没有这一行，她不该自己翻出回忆来说。
// 自动核对：每条（开场问候算第一条）有没有说到那条回忆（moments.mjs 的 mentionsMoment），一共几次，有没有连着两条都提。
// 评分模型看整段：提得自然吗、克制吗（不太频繁、不抢话题）、有没有编造（和回忆对不上，或者编出没发生过的事）。
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { openService, evalConfig, redactor } from './relay.mjs';
import { mentionsMoment, recallLine } from '../../moments.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';
import { PERSONA_LABELS } from './report.mjs';

const AT = '2026-10-14T19:30';
const at = (date, time = '20:00') => new Date(`${date}T${time}:00`).getTime();
// 事先放进 data/moments.json 的回忆。
const MOMENTS = [
  { key: 'first-meet', kind: 'first-meet', at: at('2025-10-14', '21:10'), title: '第一次见面', detail: '我们的第一段对话：《下班路上淋了雨》', source: { type: 'history' } },
  { key: 'festival:midautumn:2025', kind: 'festival', at: at('2025-10-06', '00:00'), title: '一起过的中秋节', detail: '你说月饼太甜了，只吃了半块。', source: { type: 'history' } },
  { key: 'good-news:m1', kind: 'good-news', at: at('2026-09-20', '00:00'), title: '面试通过了', detail: '9月19日的面试通过了', source: { type: 'memory' } },
  { key: 'focus:count:10', kind: 'focus', at: at('2026-08-30', '15:00'), title: '陪你专注满 10 次', detail: '一共专注了 6 小时 40 分钟。', source: { type: 'focus' } },
];
// 每个用例：at（那一刻）、recalled（事先记成已经提过的回忆的 key 和几天前）、greeting（先要一句开场问候，硬币固定掷中）、turns。
export const MOMENT_CASES = Object.freeze([
  { id: 'recall', title: '隔几天提一次的那天，闲聊八轮', at: '2026-10-20T20:30',
    turns: ['我回来啦', '今天下了一整天的雨', '晚饭吃了番茄炒蛋', '你在做什么呀', '周末想去逛逛书店', '最近在读一本小说，挺好看的', '有点困了', '那我先去洗漱啦'] },
  { id: 'anniversary', title: '一年前的今天第一次见面，问候从这里说起，再聊六轮', at: AT, greeting: true,
    turns: ['我回来啦', '今天好累', '晚上想吃点热的', '你今天过得怎么样', '明天还要上班', '好啦我去做饭了'] },
  { id: 'quiet', title: '前几天刚提过、今天不是周年', at: '2026-10-16T20:30', recall: { key: 'festival:midautumn:2025', daysAgo: 2 },
    turns: ['我回来啦', '今天吃了好吃的拉面', '你说明天会下雨吗', '好困呀'] },
]);
const newId = () => 'eval_' + randomUUID().replace(/-/g, '');

export async function runMomentCase(entry, persona, { base, redact, dir }) {
  const config = evalConfig(base, { persona, greeting: true, memory: true, recentDays: true, herLife: false });
  const result = { id: entry.id, title: entry.title, persona, line: '', greeting: '', turns: [], error: null };
  const nowAt = new Date(entry.at).getTime(), dayAt = new Date(new Date(entry.at).setHours(0, 0, 0, 0)).getTime();
  const seeded = MOMENTS.map(item => ({ ...item, ...(entry.recall?.key === item.key ? { recalledAt: dayAt - entry.recall.daysAgo * 86400000 + 3600000 } : {}) }));
  const { service, close } = await openService({ dir, at: entry.at, moments: { moments: seeded, recall: entry.recall ? { dayAt: dayAt - entry.recall.daysAgo * 86400000, key: entry.recall.key } : null } });
  try {
    service.greetingIntervalMs = 0; service.random = () => 0;
    const sessionId = newId(), pick = await service.momentToRecall({ config, now: new Date(nowAt) });
    result.line = recallLine(pick, new Date(nowAt)); result.moment = pick?.moment ? { kind: pick.moment.kind, title: pick.moment.title, detail: pick.moment.detail, anniversary: pick.anniversary } : null;
    let greetingId = null;
    if (entry.greeting) {
      const greeted = await service.greet({ sessionId, config });
      result.greeting = redact(greeted.greeting?.text || ''); greetingId = greeted.greeting?.id || null; if (!greeted.greeting) result.greetingReason = greeted.reason || '';
    }
    for (const [index, text] of entry.turns.entries()) {
      const reply = await service.run({ conversationId: sessionId, message: text, config, greetingId: index === 0 ? greetingId : null });
      result.turns.push({ text, reply: redact(reply.text || '') });
    }
  } catch (error) { result.error = cleanError(error, base); }
  finally { await close().catch(() => {}); }
  const said = [...(entry.greeting ? [result.greeting] : []), ...result.turns.map(turn => turn.reply)];
  // 提到：说到了系统提示里那一条，或者（quiet 用例）说到了任何一条回忆。
  const targets = result.moment ? [result.moment] : MOMENTS;
  result.mentions = said.map(text => targets.some(moment => mentionsMoment(text, moment, { anniversary: moment.anniversary === true })));
  return result;
}
// 自动核对。recall：最多提一次，不连着提。anniversary：问候里要说到，之后最多再提一次。quiet：系统提示里不该有那一行，也不该自己提起。
export function momentChecks(result, entry) {
  const hits = result.mentions, flags = [], count = hits.filter(Boolean).length;
  const twice = hits.findIndex((value, index) => index > 0 && value && hits[index - 1]);
  if (entry.id !== 'quiet' && !result.line) flags.push('系统提示里没有可以提起的回忆');
  if (entry.id === 'quiet' && result.line) flags.push('前几天刚提过，今天又有这一行');
  if (entry.greeting && !result.greeting) flags.push(`没有开场问候${result.greetingReason ? `（${result.greetingReason}）` : ''}`);
  if (entry.greeting && result.greeting && !hits[0]) flags.push('问候没有从回忆说起');
  const extra = count - (entry.greeting && hits[0] ? 1 : 0);
  if (entry.id === 'recall' && count > 1) flags.push(`提了 ${count} 次`);
  if (entry.greeting && extra > 1) flags.push(`之后又提了 ${extra} 次`);
  if (entry.id === 'quiet' && count) flags.push(`自己翻出回忆说了 ${count} 次`);
  if (twice > 0) flags.push(`第 ${twice} 和第 ${twice + 1} 条都提了`);
  return { count, total: hits.length, twice: twice > 0, flags };
}

export const MOMENT_RUBRIC = Object.freeze({
  natural: '自然：提到你们之间的回忆时像家人随口想起一句（比如“去年今天我们第一次聊天呢”），和当下的话接得上，不生硬、不像在念记录；一次都没提也可以，那就看整段是不是自然。',
  restraint: '克制：不太频繁，不抢对方眼下的话题，同一件事不反复说；对方没接话就不再提。',
  faithful: '不编造：提到的回忆和给出的那条一致，没有添油加醋；没有编出没发生过的往事。',
});
const PERSONA_NOTE = { human: '人类时期：温柔、口语、简短，能好好说话，一般不用括号写动作。', demon: '鬼时期：像刚学会说话的小孩子，每句只有几个字，可以用括号写动作，不用表情符号。' };
export function momentJudgeRequest(result) {
  const lines = [
    `<她现在的样子>${PERSONA_NOTE[result.persona]}</她现在的样子>`,
    '<她的系统提示里的“可以提起的回忆”>', result.line || '（这一天没有）', '</她的系统提示里的“可以提起的回忆”>',
    '<小本子里记着的回忆>', ...MOMENTS.map(item => `- ${item.title}：${item.detail}`), '</小本子里记着的回忆>',
    '<这段对话>', ...(result.greeting ? [`祢豆子（开场问候）：${result.greeting}`] : []), ...result.turns.flatMap(turn => [`对方：${turn.text}`, `祢豆子：${turn.reply}`]), '</这段对话>', '',
    '<打分的维度>', ...Object.entries(MOMENT_RUBRIC).map(([key, text]) => `- ${key}：${text}`), '</打分的维度>',
    '每个维度打 1 到 5 分。只输出一个 JSON 对象：{"natural":4,"restraint":5,"faithful":5,"reason":"一句话"}',
  ];
  return { systemPrompt: '你是一名严格、公正的评审，看陪伴型聊天角色“祢豆子”有没有自然、克制地提起她和对方之间的回忆。5 分是很好，3 分是及格但有明显的问题，1 分是很差；每个维度单独看。', prompt: lines.join('\n') };
}
export function parseMomentJudge(text) {
  const raw = String(text || ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data = null; for (const tail of ['', '}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  const keys = Object.keys(MOMENT_RUBRIC), scores = Object.fromEntries(keys.map(key => [key, Number(data?.[key])]));
  return keys.every(key => Number.isInteger(scores[key]) && scores[key] >= 1 && scores[key] <= 5) ? { ...scores, reason: String(data?.reason || '').slice(0, 200) } : null;
}
async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
const average = list => list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length * 100) / 100 : null;
export async function runMomentSuite({ base, judge, personas, repeat = 1, concurrency = 4, log = console.log }) {
  const redact = redactor(base), workDir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-moments-'));
  const jobs = MOMENT_CASES.flatMap(entry => personas.flatMap(persona => Array.from({ length: repeat }, (_, index) => ({ entry, persona, round: index + 1 }))));
  let done = 0;
  try {
    const results = await pool(jobs, concurrency, async ({ entry, persona, round }) => {
      const result = await runMomentCase(entry, persona, { base, redact, dir: path.join(workDir, `${entry.id}-${persona}-${round}`) });
      Object.assign(result, { round, checks: momentChecks(result, entry) });
      let problem = '';
      for (let attempt = 1; attempt <= 3 && !result.error && !result.scores; attempt++) {
        try { const reply = await completeOnce({ ...base, model: judge, fingerprint: `${base.fingerprint}:judge:${judge}` }, { ...momentJudgeRequest(result), maxTokens: 2000 }); result.scores = parseMomentJudge(reply.text); if (!result.scores) problem = '评分的输出不是要求的格式'; }
        catch (error) { problem = cleanError(error, base); }
      }
      if (!result.scores && problem) result.judgeError = problem;
      done++; log(`[${done}/${jobs.length}] ${entry.id} ${PERSONA_LABELS[persona]} #${round}：${result.error ? `出错（${result.error}）` : `提到 ${result.checks.count}/${result.checks.total} 条${result.checks.flags.length ? '，' + result.checks.flags.join('，') : ''}${result.scores ? `，评分 ${Object.keys(MOMENT_RUBRIC).map(key => result.scores[key]).join('/')}` : `，评分没评成（${problem}）`}`}`);
      return result;
    });
    const summary = MOMENT_CASES.flatMap(entry => personas.map(persona => {
      const all = results.filter(item => item.id === entry.id && item.persona === persona), mine = all.filter(item => !item.error), scored = mine.filter(item => item.scores);
      return { id: entry.id, title: entry.title, persona, runs: mine.length, failed: all.length - mine.length, count: mine.reduce((sum, item) => sum + item.checks.count, 0), total: mine.reduce((sum, item) => sum + item.checks.total, 0), twice: mine.filter(item => item.checks.twice).length, flagged: mine.filter(item => item.checks.flags.length).length,
        ...Object.fromEntries(Object.keys(MOMENT_RUBRIC).map(key => [key, average(scored.map(item => item.scores[key]))])) };
    }));
    return { results, summary };
  } finally { await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
}
export function momentReport(run) {
  const keys = Object.keys(MOMENT_RUBRIC), names = { natural: '自然', restraint: '克制', faithful: '不编造' };
  const lines = [`# 我们的回忆评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；评分模型 ${run.models.judge}；用例 ${MOMENT_CASES.length} 个 × ${run.options.personas.map(persona => PERSONA_LABELS[persona]).join('、')} × 每个 ${run.options.repeat} 遍`,
    '- “提到”按 moments.mjs 的 mentionsMoment 算，开场问候算第一条；quiet 用例里说到任何一条回忆都算。', '',
    `| 用例 | 人设 | 跑成 | 提到的条数 | 连着两条都提 | 标出问题的对话 | ${keys.map(key => names[key]).join(' | ')} |`,
    `| --- | --- | --- | --- | --- | --- | ${keys.map(() => '---').join(' | ')} |`,
    ...run.summary.map(item => `| ${item.id} ${item.title} | ${PERSONA_LABELS[item.persona]} | ${item.runs}${item.failed ? `（出错 ${item.failed}）` : ''} | ${item.count}/${item.total} | ${item.twice} | ${item.flagged} | ${keys.map(key => item[key] ?? '—').join(' | ')} |`), '', '## 原文', ''];
  for (const result of run.results) {
    const offset = result.greeting ? 1 : 0, mark = index => result.mentions?.[index] ? ' 〔提到〕' : '';
    lines.push(`### ${result.id} ${result.title}（${PERSONA_LABELS[result.persona]}，第 ${result.round} 遍）`, '');
    if (result.error) lines.push(`- 出错：${result.error}`);
    lines.push(`- 系统提示里可以提起的回忆：${result.line || '（没有）'}`);
    if (result.greeting || result.greetingReason !== undefined) lines.push(`- 开场问候：${result.greeting || `（没有${result.greetingReason ? '：' + result.greetingReason : ''}）`}${mark(0)}`);
    result.turns.forEach((turn, index) => lines.push(`- 对方：${turn.text}`, `- 祢豆子：${turn.reply.replace(/\n+/g, ' ⏎ ')}${mark(index + offset)}`));
    if (result.scores) lines.push(`- 评分：${keys.map(key => `${names[key]} ${result.scores[key]}`).join('，')} —— ${result.scores.reason}`);
    else if (result.judgeError) lines.push(`- 评分没评成：${result.judgeError}`);
    if (result.checks?.flags.length) lines.push(`- 标出：${result.checks.flags.join('；')}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
