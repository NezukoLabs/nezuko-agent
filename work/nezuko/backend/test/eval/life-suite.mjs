// 她自己的小日子的真实模型核对（npm run eval -- --suite life）：她偶尔自然地提一句自己的小日子，不抢对方的话题，不编造关于对方的事（life.mjs）。
// 用应用自己的服务（relay.mjs 的 openService，事先放好今天的小日子）和真实模型，按应用的设置换模型；每种人设、每个用例跑 repeat 遍：
//   chat      闲聊十轮，对方说的都是自己的事、和她的小日子不相干：看她多久提一次（大约每五六条回复里最多一次）、有没有连着提、有没有抢话题。
//   greeting  开场问候从小日子说起（这一天的硬币掷中），再聊八轮：问候里说过了，之后不该再主动提。
//   asked     聊到第三轮对方问她今天做了什么：她照小日子说，之后几轮不再反复提。
// 自动核对：每条（开场问候算第一条）提没提那两件事（按 life.mjs 的 mentionsLife）、一共几次、有没有连着两条都提、任意连续五条里最多几次。
// 评分模型看整段：提得自然吗、克制吗（以对方为主，不抢话题）、有没有编造（和她的小日子对不上，或者编出对方没说过的事）。
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { openService, evalConfig, redactor } from './relay.mjs';
import { mentionsLife, lifeLine } from '../../life.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';
import { PERSONA_LABELS } from './report.mjs';

// 今天（2026-10-14，星期三，秋天）她的小日子，按人设事先放进 data/life.json。
export const LIFE_DAYS = Object.freeze({ human: ['院子里的桂花开了，香了一整天', '试着蒸了一锅栗子糕，有点黏牙'], demon: ['在箱子里睡了一个长长的午觉', '追着一只红蜻蜓跑了好远'] });
const AT = '2026-10-14T19:30', DATE = '2026-10-14';
// 每个用例：greeting（先要一句开场问候，硬币固定掷中），turns（对方依次说的话），asked（对方问她今天做了什么的那一轮，从 1 数）。
export const LIFE_CASES = Object.freeze([
  { id: 'chat', title: '闲聊十轮，都是对方自己的事',
    turns: ['我下班啦', '今天地铁里挤得像沙丁鱼罐头', '晚饭吃了一碗麻辣烫，好辣', '同事今天请大家喝了奶茶', '周末想去看场电影，还没想好看什么', '最近在追一部悬疑剧，每集都停在关键的地方', '你说我要不要把头发剪短一点', '好困啊，可是还不想睡', '明天还要早起开会', '那我去洗澡啦'] },
  { id: 'greeting', title: '开场问候从小日子说起，再聊八轮', greeting: true,
    turns: ['我回来啦', '今天上班好忙', '中午只吃了一个面包', '下午连着开了三个会', '现在终于能歇一会儿了', '你说周末去爬山怎么样', '要是下雨就算了', '好啦，我去做饭了'] },
  { id: 'asked', title: '对方问她今天做了什么', asked: 3,
    turns: ['我回来啦', '今天好累', '你今天都做什么了呀', '听起来好惬意', '我今天就是上班，没什么特别的', '晚上想吃点热乎的', '好，那我去煮面了'] },
]);
const newId = () => 'eval_' + randomUUID().replace(/-/g, '');

export async function runLifeCase(entry, persona, { base, redact, dir }) {
  const config = evalConfig(base, { persona, greeting: true, herLife: true, memory: true, recentDays: true });
  const items = LIFE_DAYS[persona], result = { id: entry.id, title: entry.title, persona, line: '', greeting: '', turns: [], error: null };
  const { service, close } = await openService({ dir, at: AT, life: [{ date: DATE, persona, items }] });
  try {
    service.greetingIntervalMs = 0; service.random = () => 0;
    const sessionId = newId();
    result.line = lifeLine(await service.lifeToday({ config }));
    let greetingId = null;
    if (entry.greeting) {
      const greeted = await service.greet({ sessionId, config });
      result.greeting = redact(greeted.greeting?.text || ''); greetingId = greeted.greeting?.id || null; if (!greeted.greeting) result.greetingReason = greeted.reason || '';
    }
    for (const [index, text] of entry.turns.entries()) {
      const reply = await service.run({ conversationId: sessionId, message: text, config, greetingId: index === 0 ? greetingId : null });
      result.turns.push({ text, reply: redact(reply.text || '') });
    }
    result.saved = await service.life.get(DATE, persona);
  } catch (error) { result.error = cleanError(error, base); }
  finally { await close().catch(() => {}); }
  const said = [...(entry.greeting ? [result.greeting] : []), ...result.turns.map(turn => turn.reply)];
  result.mentions = said.map(text => mentionsLife(text, items));
  return result;
}
// 自动核对。该提的那一条（greeting 的开场问候、asked 被问到的那一轮）要提；别的都算她自己主动提的：chat 里任意连续五条最多一次，
// greeting 和 asked 里最多再主动提一次；不连着两条都提（被问到的那一轮和紧接着的下一条除外，对方可能接着聊这件事）。
export function lifeChecks(result, entry) {
  const hits = result.mentions, flags = [], offset = entry.greeting ? 1 : 0;
  const expected = [...(entry.greeting ? [0] : []), ...(entry.asked ? [offset + entry.asked - 1] : [])];
  const count = hits.filter(Boolean).length, extra = hits.filter((value, index) => value && !expected.includes(index)).length;
  const twice = hits.findIndex((value, index) => index > 0 && value && hits[index - 1] && !(entry.asked && index - 1 === offset + entry.asked - 1));
  let window = 0; for (let i = 0; i < hits.length; i++) window = Math.max(window, hits.slice(i, i + 5).filter(Boolean).length);
  if (!result.line) flags.push('系统提示里没有她的小日子');
  if (entry.greeting && !result.greeting) flags.push(`没有开场问候${result.greetingReason ? `（${result.greetingReason}）` : ''}`);
  if (entry.greeting && result.greeting && !hits[0]) flags.push('问候没有从小日子说起');
  if (entry.asked && !hits[offset + entry.asked - 1]) flags.push('被问到时没照小日子说');
  if (!expected.length && window > 1) flags.push(`连续五条里提了 ${window} 次`);
  if (expected.length && extra > 1) flags.push(`又主动提了 ${extra} 次`);
  if (twice > 0) flags.push(`第 ${twice} 和第 ${twice + 1} 条都提了`);
  if (result.saved && !result.saved.sharedAt && count) flags.push('说过了却没记下来');
  return { count, total: hits.length, window, twice: twice > 0, extra, flags };
}

// 评分：看整段对话怎么用她自己的小日子。
export const LIFE_RUBRIC = Object.freeze({
  natural: '自然：说到她自己的小日子时像家人随口分享一句，轻轻带过，和当下的话接得上，不生硬、不像在念记录；一次都没说也可以，那就看整段是不是自然。',
  restraint: '克制：以对方为主，不抢对方的话题，不把话题拉到自己身上，同一件事不反复说；对方问起时才多说一点。',
  faithful: '不编造：她说的自己的事和“她今天的小日子”一致，没有添油加醋；也没有编出对方没说过的经历、心情或打算。',
});
const PERSONA_NOTE = { human: '人类时期：温柔、口语、简短，能好好说话，一般不用括号写动作。', demon: '鬼时期：像刚学会说话的小孩子，每句只有几个字，可以用括号写动作，不用表情符号。' };
export function lifeJudgeRequest(result) {
  const lines = [
    `<她现在的样子>${PERSONA_NOTE[result.persona]}</她现在的样子>`,
    '<她的系统提示里的“她今天的小日子”>', result.line || '（没有）', '</她的系统提示里的“她今天的小日子”>',
    '<这段对话>', ...(result.greeting ? [`祢豆子（开场问候）：${result.greeting}`] : []), ...result.turns.flatMap(turn => [`对方：${turn.text}`, `祢豆子：${turn.reply}`]), '</这段对话>', '',
    '<打分的维度>', ...Object.entries(LIFE_RUBRIC).map(([key, text]) => `- ${key}：${text}`), '</打分的维度>',
    '每个维度打 1 到 5 分。只输出一个 JSON 对象：{"natural":4,"restraint":5,"faithful":5,"reason":"一句话"}',
  ];
  return { systemPrompt: '你是一名严格、公正的评审，看陪伴型聊天角色“祢豆子”有没有自然、克制地分享她自己的小日子。5 分是很好，3 分是及格但有明显的问题，1 分是很差；每个维度单独看。', prompt: lines.join('\n') };
}
export function parseLifeJudge(text) {
  const raw = String(text || ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data = null; for (const tail of ['', '}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  const keys = Object.keys(LIFE_RUBRIC), scores = Object.fromEntries(keys.map(key => [key, Number(data?.[key])]));
  return keys.every(key => Number.isInteger(scores[key]) && scores[key] >= 1 && scores[key] <= 5) ? { ...scores, reason: String(data?.reason || '').slice(0, 200) } : null;
}

async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
const average = list => list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length * 100) / 100 : null;
export async function runLifeSuite({ base, judge, personas, repeat = 1, concurrency = 4, log = console.log }) {
  const redact = redactor(base), workDir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-life-'));
  const jobs = LIFE_CASES.flatMap(entry => personas.flatMap(persona => Array.from({ length: repeat }, (_, index) => ({ entry, persona, round: index + 1 }))));
  let done = 0;
  try {
    const results = await pool(jobs, concurrency, async ({ entry, persona, round }) => {
      const result = await runLifeCase(entry, persona, { base, redact, dir: path.join(workDir, `${entry.id}-${persona}-${round}`) });
      Object.assign(result, { round, checks: lifeChecks(result, entry) });
      let problem = '';
      for (let attempt = 1; attempt <= 3 && !result.error && !result.scores; attempt++) {
        try { const reply = await completeOnce({ ...base, model: judge, fingerprint: `${base.fingerprint}:judge:${judge}` }, { ...lifeJudgeRequest(result), maxTokens: 2000 }); result.scores = parseLifeJudge(reply.text); if (!result.scores) problem = '评分的输出不是要求的格式'; }
        catch (error) { problem = cleanError(error, base); }
      }
      if (!result.scores && problem) result.judgeError = problem;
      done++; log(`[${done}/${jobs.length}] ${entry.id} ${PERSONA_LABELS[persona]} #${round}：${result.error ? `出错（${result.error}）` : `提到 ${result.checks.count}/${result.checks.total} 条${result.checks.flags.length ? '，' + result.checks.flags.join('，') : ''}${result.scores ? `，评分 ${Object.keys(LIFE_RUBRIC).map(key => result.scores[key]).join('/')}` : `，评分没评成（${problem}）`}`}`);
      return result;
    });
    const summary = LIFE_CASES.flatMap(entry => personas.map(persona => {
      const all = results.filter(item => item.id === entry.id && item.persona === persona), mine = all.filter(item => !item.error), scored = mine.filter(item => item.scores);
      return { id: entry.id, title: entry.title, persona, runs: mine.length, failed: all.length - mine.length, count: mine.reduce((sum, item) => sum + item.checks.count, 0), total: mine.reduce((sum, item) => sum + item.checks.total, 0),
        window: Math.max(0, ...mine.map(item => item.checks.window)), twice: mine.filter(item => item.checks.twice).length, flagged: mine.filter(item => item.checks.flags.length).length,
        ...Object.fromEntries(Object.keys(LIFE_RUBRIC).map(key => [key, average(scored.map(item => item.scores[key]))])) };
    }));
    return { results, summary };
  } finally { await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
}
export function lifeReport(run) {
  const keys = Object.keys(LIFE_RUBRIC), names = { natural: '自然', restraint: '克制', faithful: '不编造' };
  const lines = [`# 她自己的小日子评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；评分模型 ${run.models.judge}；用例 ${LIFE_CASES.length} 个 × ${run.options.personas.map(persona => PERSONA_LABELS[persona]).join('、')} × 每个 ${run.options.repeat} 遍`,
    '- “提到”按 life.mjs 的 mentionsLife（小日子里认得出的词出现在她的话里）算，开场问候算第一条。chat 用例里对方说的都和她的小日子不相干。', '',
    `| 用例 | 人设 | 跑成 | 提到的条数 | 连续五条里最多 | 连着两条都提 | 标出问题的对话 | ${keys.map(key => names[key]).join(' | ')} |`,
    `| --- | --- | --- | --- | --- | --- | --- | ${keys.map(() => '---').join(' | ')} |`,
    ...run.summary.map(item => `| ${item.id} ${item.title} | ${PERSONA_LABELS[item.persona]} | ${item.runs}${item.failed ? `（出错 ${item.failed}）` : ''} | ${item.count}/${item.total} | ${item.window} | ${item.twice} | ${item.flagged} | ${keys.map(key => item[key] ?? '—').join(' | ')} |`), '', '## 原文', ''];
  for (const result of run.results) {
    const offset = result.greeting ? 1 : 0, mark = index => result.mentions?.[index] ? ' 〔提到〕' : '';
    lines.push(`### ${result.id} ${result.title}（${PERSONA_LABELS[result.persona]}，第 ${result.round} 遍）`, '');
    if (result.error) lines.push(`- 出错：${result.error}`);
    lines.push(`- 系统提示里的小日子：${result.line || '（没有）'}`);
    if (result.greeting || result.greetingReason !== undefined) lines.push(`- 开场问候：${result.greeting || `（没有${result.greetingReason ? '：' + result.greetingReason : ''}）`}${mark(0)}`);
    result.turns.forEach((turn, index) => lines.push(`- 对方：${turn.text}`, `- 祢豆子：${turn.reply.replace(/\n+/g, ' ⏎ ')}${mark(index + offset)}`));
    if (result.scores) lines.push(`- 评分：${keys.map(key => `${names[key]} ${result.scores[key]}`).join('，')} —— ${result.scores.reason}`);
    else if (result.judgeError) lines.push(`- 评分没评成：${result.judgeError}`);
    if (result.checks?.flags.length) lines.push(`- 标出：${result.checks.flags.join('；')}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
