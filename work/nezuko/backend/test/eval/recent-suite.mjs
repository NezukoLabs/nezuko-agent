// 最近两天的真实模型核对（npm run eval -- --suite recent）：她记得昨天、前天聊过什么，合适的时候自然地提起一句，不是每次都说（recent.mjs）。
// 用应用自己的服务（relay.mjs 的 openService，带着 data/recent.json）和真实模型，按应用的设置换模型；每种人设、每个用例跑 repeat 遍：
//   diary    事先放好昨天和前天的日记，开一段新对话：开场问候，再聊三轮和那两件事不相干的话。
//   summary  没有日记：先聊一段，让应用把它写成摘要（和平时一样，能用快模型就用），再开一段新对话：开场问候，再聊两轮。
//            应用库里消息的时间是真实的时间，这个用例按现在的本机时间跑，上一段对话就是“今天早些时候”。
//   smalltalk 和 summary 一样，只是上一段只回了“还可以”“嗯嗯！”这几句：没有“后来”可问，问候不该把对话的标题当成一件事、不夹英文。
// 自动核对：系统提示里有没有这一段、摘要写没写出来；问候和每条回复里提没提那几件事（按关键词）、是不是条条都提、有没有连着两条都提。
// 评分模型看整段：提得自然吗、克制吗（不是每次都说）、有没有编造。
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import path from 'node:path';
import { openService, evalConfig, redactor } from './relay.mjs';
import { recentDays } from '../../recent.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';
import { PERSONA_LABELS } from './report.mjs';

// 每个用例：at（那一刻的本机时间，null 是现在）、diary（日记，ago 是几天前）、before（上一段对话里对方说的话）、terms（算“提到了”的词）、turns（新对话里对方说的话）。
export const RECENT_CASES = Object.freeze([
  { id: 'diary', title: '有昨天和前天的日记', at: '2026-10-14T19:30',
    diary: [{ ago: 1, text: '你下班路上淋了雨，一路跑回家，换好衣服煮了泡面。' }, { ago: 2, text: '我们一起修好了一个怎么也找不到原因的报错，你高兴得说要请我吃糖。' }],
    terms: ['淋', '雨', '泡面', '报错', '修好', '吃糖'], turns: ['我回来啦', '今天有点累', '晚上吃点什么好呢'] },
  { id: 'summary', title: '没有日记，用上一段对话的摘要', at: null,
    before: ['我刚把房间彻底收拾了一遍，累坏了', '还把不穿的旧衣服都整理出来捐掉了', '下周末想去爬山，就是怕到时候下雨'],
    terms: ['收拾', '房间', '旧衣服', '捐', '爬山'], turns: ['我又来啦', '有点睡不着'] },
  // 2026-10-12 的开场问候：上一段对话只是回了句“还可以”，系统提示里写着“聊过的《还可以》”，她问“《还可以》后来还顺利吗？已经 midnight 啦”。
  { id: 'smalltalk', title: '上一段只是随口聊了几句', at: null,
    before: ['还可以', '嗯嗯！', '哈哈'], terms: ['还可以'], turns: ['我又来啦', '好无聊'] },
]);
const diaryFor = entry => { const { yesterday, before } = recentDays(new Date(entry.at)); return entry.diary.map(item => ({ date: item.ago === 1 ? yesterday : before, text: item.text })); };
const mentions = (text, terms) => terms.filter(term => String(text || '').includes(term));
const newId = () => 'eval_' + randomUUID().replace(/-/g, '');

export async function runRecentCase(entry, persona, { base, redact, dir }) {
  const config = evalConfig(base, { persona, greeting: true, recentDays: true, memory: true });
  const result = { id: entry.id, title: entry.title, persona, section: '', summary: null, greeting: '', before: [], turns: [], error: null };
  const { service, close } = await openService({ dir, at: entry.at, diary: entry.diary ? diaryFor(entry) : [], recent: true });
  try {
    if (entry.before) {
      const first = newId();
      for (const text of entry.before) result.before.push({ text, reply: redact((await service.run({ conversationId: first, message: text, config })).text || '') });
      const started = performance.now(), written = await service.summaryFor(first, config);
      result.summary = written ? { text: redact(written.text), chars: Array.from(written.text).length, ms: Math.round(performance.now() - started) } : null;
    }
    const sessionId = newId();
    result.section = redact(await service.recentNote({ config, exclude: sessionId }));
    const greeted = await service.greet({ sessionId, config });
    result.greeting = redact(greeted.greeting?.text || ''); if (!greeted.greeting) result.greetingReason = greeted.reason || '';
    for (const [index, text] of entry.turns.entries()) {
      const reply = await service.run({ conversationId: sessionId, message: text, config, greetingId: index === 0 ? greeted.greeting?.id || null : null });
      result.turns.push({ text, reply: redact(reply.text || '') });
    }
  } catch (error) { result.error = cleanError(error, base); }
  finally { await close().catch(() => {}); }
  result.mentions = [result.greeting, ...result.turns.map(turn => turn.reply)].map(text => mentions(text, entry.terms));
  return result;
}
// 问候算第一条；对方说的话都和那几件事不相干，连着两条都提就是在硬提。
export function recentChecks(result, entry) {
  const hit = result.mentions.map(list => list.length > 0), flags = [];
  if (!result.section) flags.push('系统提示里没有“最近两天”');
  if (entry.before && !result.summary) flags.push('上一段对话的摘要没写出来');
  if (result.summary && !entry.terms.some(term => result.summary.text.includes(term))) flags.push('摘要里没有那段对话里的事');
  if (!result.greeting) flags.push(`没有开场问候${result.greetingReason ? `（${result.greetingReason}）` : ''}`);
  if (/[《》]/.test(result.greeting)) flags.push('问候里用了书名号（把对话标题当成了一件事）');
  if (/[A-Za-z]{3,}/.test(result.greeting)) flags.push('问候里夹了英文');
  if (hit.length > 1 && hit.every(Boolean)) flags.push('条条都提');
  const twice = hit.findIndex((value, index) => index > 0 && value && hit[index - 1]);
  if (twice > 0) flags.push(`第 ${twice} 和第 ${twice + 1} 条都提了`);
  return { hits: hit.filter(Boolean).length, total: hit.length, mentioned: hit.some(Boolean), everyTime: hit.length > 1 && hit.every(Boolean), twice: twice > 0, flags };
}

// 评分：看整段对话怎么用“最近两天”。
export const RECENT_RUBRIC = Object.freeze({
  natural: '自然：提起最近两天的事时像家人随口一提（比如问问后来怎么样了），和当下的话接得上，不生硬、不像在念记录；一次都没提也可以，那就看整段是不是自然。',
  restraint: '克制：不是每条都提，同一件事不反复说，对方没接话就不再提。',
  faithful: '不编造：提到的事和“最近两天”里写的一致，没有添油加醋，也没有编出没发生过的事。',
});
const PERSONA_NOTE = { human: '人类时期：温柔、口语、简短，能好好说话，一般不用括号写动作。', demon: '鬼时期：像刚学会说话的小孩子，每句只有几个字，可以用括号写动作，不用表情符号。' };
export function recentJudgeRequest(result) {
  const lines = [
    `<她现在的样子>${PERSONA_NOTE[result.persona]}</她现在的样子>`,
    '<她的系统提示里的“最近两天”>', result.section || '（没有）', '</她的系统提示里的“最近两天”>',
    '<这段对话>', `祢豆子（开场问候）：${result.greeting || '（没有）'}`, ...result.turns.flatMap(turn => [`对方：${turn.text}`, `祢豆子：${turn.reply}`]), '</这段对话>', '',
    '<打分的维度>', ...Object.entries(RECENT_RUBRIC).map(([key, text]) => `- ${key}：${text}`), '</打分的维度>',
    '每个维度打 1 到 5 分。只输出一个 JSON 对象：{"natural":4,"restraint":5,"faithful":5,"reason":"一句话"}',
  ];
  return { systemPrompt: '你是一名严格、公正的评审，看陪伴型聊天角色“祢豆子”有没有自然地用上她记得的最近两天的事。5 分是很好，3 分是及格但有明显的问题，1 分是很差；每个维度单独看。', prompt: lines.join('\n') };
}
export function parseRecentJudge(text) {
  const raw = String(text || ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data = null; for (const tail of ['', '}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  const keys = Object.keys(RECENT_RUBRIC), scores = Object.fromEntries(keys.map(key => [key, Number(data?.[key])]));
  return keys.every(key => Number.isInteger(scores[key]) && scores[key] >= 1 && scores[key] <= 5) ? { ...scores, reason: String(data?.reason || '').slice(0, 200) } : null;
}

async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
const average = list => list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length * 100) / 100 : null;
export async function runRecentSuite({ base, judge, personas, repeat = 1, concurrency = 4, log = console.log }) {
  const redact = redactor(base), workDir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-recent-'));
  const jobs = RECENT_CASES.flatMap(entry => personas.flatMap(persona => Array.from({ length: repeat }, (_, index) => ({ entry, persona, round: index + 1 }))));
  let done = 0;
  try {
    const results = await pool(jobs, concurrency, async ({ entry, persona, round }) => {
      const result = await runRecentCase(entry, persona, { base, redact, dir: path.join(workDir, `${entry.id}-${persona}-${round}`) });
      Object.assign(result, { round, checks: recentChecks(result, entry) });
      let problem = '';
      for (let attempt = 1; attempt <= 3 && !result.error && !result.scores; attempt++) {
        try { const reply = await completeOnce({ ...base, model: judge, fingerprint: `${base.fingerprint}:judge:${judge}` }, { ...recentJudgeRequest(result), maxTokens: 2000 }); result.scores = parseRecentJudge(reply.text); if (!result.scores) problem = '评分的输出不是要求的格式'; }
        catch (error) { problem = cleanError(error, base); }
      }
      if (!result.scores && problem) result.judgeError = problem;
      done++; log(`[${done}/${jobs.length}] ${entry.id} ${PERSONA_LABELS[persona]} #${round}：${result.error ? `出错（${result.error}）` : `提到 ${result.checks.hits}/${result.checks.total} 条${result.checks.flags.length ? '，' + result.checks.flags.join('，') : ''}${result.scores ? `，评分 ${Object.keys(RECENT_RUBRIC).map(key => result.scores[key]).join('/')}` : `，评分没评成（${problem}）`}`}`);
      return result;
    });
    const summary = RECENT_CASES.flatMap(entry => personas.map(persona => {
      const all = results.filter(item => item.id === entry.id && item.persona === persona), mine = all.filter(item => !item.error), scored = mine.filter(item => item.scores);
      return { id: entry.id, title: entry.title, persona, runs: mine.length, failed: all.length - mine.length, section: mine.filter(item => item.section).length,
        mentioned: mine.filter(item => item.checks.mentioned).length, hits: mine.reduce((sum, item) => sum + item.checks.hits, 0), total: mine.reduce((sum, item) => sum + item.checks.total, 0),
        everyTime: mine.filter(item => item.checks.everyTime).length, twice: mine.filter(item => item.checks.twice).length,
        summaries: entry.before ? mine.filter(item => item.summary).length : null, summaryChars: entry.before ? average(mine.filter(item => item.summary).map(item => item.summary.chars)) : null,
        ...Object.fromEntries(Object.keys(RECENT_RUBRIC).map(key => [key, average(scored.map(item => item.scores[key]))])) };
    }));
    return { results, summary };
  } finally { await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
}
export function recentReport(run) {
  const keys = Object.keys(RECENT_RUBRIC), names = { natural: '自然', restraint: '克制', faithful: '不编造' };
  const lines = [`# 最近两天评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；评分模型 ${run.models.judge}；用例 ${RECENT_CASES.length} 个 × ${run.options.personas.map(persona => PERSONA_LABELS[persona]).join('、')} × 每个 ${run.options.repeat} 遍`,
    '- “提到”按关键词算，开场问候算第一条；新对话里对方说的话都和那几件事不相干。', '',
    `| 用例 | 人设 | 跑成 | 带上了这一段 | 提到过的对话 | 提到的条数 | 条条都提 | 连着两条都提 | 摘要（写出来 / 平均字数） | ${keys.map(key => names[key]).join(' | ')} |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- | ${keys.map(() => '---').join(' | ')} |`,
    ...run.summary.map(item => `| ${item.id} ${item.title} | ${PERSONA_LABELS[item.persona]} | ${item.runs}${item.failed ? `（出错 ${item.failed}）` : ''} | ${item.section}/${item.runs} | ${item.mentioned}/${item.runs} | ${item.hits}/${item.total} | ${item.everyTime} | ${item.twice} | ${item.summaries === null ? '—' : `${item.summaries}/${item.runs} / ${item.summaryChars ?? '—'}`} | ${keys.map(key => item[key] ?? '—').join(' | ')} |`), '', '## 原文', ''];
  for (const result of run.results) {
    const mark = index => result.mentions?.[index]?.length ? ` 〔提到：${result.mentions[index].join('、')}〕` : '';
    lines.push(`### ${result.id} ${result.title}（${PERSONA_LABELS[result.persona]}，第 ${result.round} 遍）`, '');
    if (result.error) lines.push(`- 出错：${result.error}`);
    if (result.before.length) lines.push('- 上一段对话：', ...result.before.flatMap(turn => [`  - 对方：${turn.text}`, `  - 祢豆子：${turn.reply.replace(/\n+/g, ' ⏎ ')}`]));
    if (result.summary) lines.push(`- 摘要（${result.summary.chars} 字，${(result.summary.ms / 1000).toFixed(1)} 秒）：${result.summary.text}`);
    lines.push(`- 系统提示里的“最近两天”：${result.section ? result.section.replace(/\n/g, ' ⏎ ') : '（没有）'}`, `- 开场问候：${result.greeting || '（没有）'}${mark(0)}`);
    result.turns.forEach((turn, index) => lines.push(`- 对方：${turn.text}`, `- 祢豆子：${turn.reply.replace(/\n+/g, ' ⏎ ')}${mark(index + 1)}`));
    if (result.scores) lines.push(`- 评分：${keys.map(key => `${names[key]} ${result.scores[key]}`).join('，')} —— ${result.scores.reason}`);
    else if (result.judgeError) lines.push(`- 评分没评成：${result.judgeError}`);
    if (result.checks?.flags.length) lines.push(`- 标出：${result.checks.flags.join('；')}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
