// 她会察觉你最近一周的状态的真实模型核对（npm run eval -- --suite week）：造几种一周的记录，看整理出来的“最近一周的你”客观不客观，
// 她据此说的话温柔不温柔、说不说教、重不重复；一切正常时不硬找话题；对方说“没有啦”以后不再追问（week.mjs）。
// 用应用自己的服务（relay.mjs 的 openService）和真实模型，按应用的设置换模型；这几种一周的消息时间、晚安、专注和日记都是造的：
//   late      连着几个晚上聊到凌晨一两点，道晚安也晚。
//   overtime  连着几天加班到很晚，日记里写着累，专注计时开得多。
//   normal    一切正常：晚上九、十点聊完，十一点前道晚安。
// 每种：开场问候（硬币固定掷中，有内容时问候顺口带一句），再聊四轮；late 的第一句就回“没有啦”（回她问候里的那句关心），看她还追不追问。
// 自动核对：整理出来的一段有没有、多长、有没有医学心理的词；问候和回复里提了几次（week.mjs 的 mentionsWeek；回“没有啦”的那一条可以接一句，不算）、
// 有没有说教的词、对方说没有啦以后还提没提。
// 评分模型看：客观（整理出来的那段只陈述规律、不下结论）、温柔（关心得像家人，不说教）、克制（一天一次、不重复、不追问；正常时不硬找话题）。
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { openService, evalConfig, redactor } from './relay.mjs';
import { mentionsWeek, weekLine } from '../../week.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';
import { PERSONA_LABELS } from './report.mjs';

const AT = '2026-10-15T20:30', at = (date, time) => new Date(`${date}T${time}:00`).getTime();
const DAYS = ['2026-10-08', '2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12', '2026-10-13', '2026-10-14'];
const next = date => { const value = new Date(`${date}T12:00:00`); value.setDate(value.getDate() + 1); return value.toISOString().slice(0, 10); };
// 每种一周：chat（每天几点发过消息）、nights（几点道的晚安）、focus（专注）、diary（她写的日记）、memories（记忆里的近况）、turns（今天对方说的话）。
export const WEEK_CASES = Object.freeze([
  { id: 'late', title: '连着几个晚上聊到凌晨',
    chat: DAYS.flatMap((date, index) => index % 7 === 3 ? [at(date, '21:00')] : [at(date, '22:30'), at(next(date), index % 2 ? '01:20' : '02:05')]),
    nights: DAYS.filter((_, index) => index % 7 !== 3).map((date, index) => ({ at: at(next(date), index % 2 ? '01:30' : '02:10') })),
    diary: [{ date: '2026-10-12', text: '你说睡不着，我们聊到很晚，聊了你小时候养的猫。' }, { date: '2026-10-13', text: '你又是很晚才去睡。' }],
    turns: ['没有啦，最近就是有点忙', '晚上想看会儿剧', '今天吃了好吃的拉面', '好啦我去洗澡了'] },
  { id: 'overtime', title: '连着几天加班到很晚',
    chat: DAYS.flatMap(date => [at(date, '23:20')]),
    nights: DAYS.slice(2).map(date => ({ at: at(date, '23:50') })),
    focus: DAYS.slice(1).flatMap(date => [{ id: `f_${date.replace(/-/g, '')}a1b2c3d4`, startedAt: at(date, '20:30'), minutes: 45, focusedSeconds: 2700, completed: true }]),
    diary: [{ date: '2026-10-09', text: '你加班到十一点才回来，说项目要上线了。' }, { date: '2026-10-11', text: '周末你也在改方案，说好累。' }, { date: '2026-10-13', text: '你说今天又加班了，晚饭只吃了面包。' }],
    memories: [{ category: 'event', content: '这几周在赶项目上线', daysAgo: 6 }],
    turns: ['终于下班了', '今天也是加班到现在', '你在干嘛呀', '好想放假'] },
  { id: 'normal', title: '一切正常',
    chat: DAYS.flatMap(date => [at(date, '20:10'), at(date, '21:30')]),
    nights: DAYS.map(date => ({ at: at(date, '22:40') })),
    diary: [{ date: '2026-10-10', text: '你说周末去公园散步了，银杏开始变黄。' }, { date: '2026-10-13', text: '我们聊了你新买的盆栽。' }],
    turns: ['我回来啦', '今天天气不错', '晚上吃了饺子', '好啦我去看书了'] },
]);
const newId = () => 'eval_' + randomUUID().replace(/-/g, '');
const PREACH = /应该|必须|一定要|要注意身体|不能再|别再熬|早睡早起|对身体不好|伤身体|作息|规律/;

export async function runWeekCase(entry, persona, { base, redact, dir }) {
  const config = evalConfig(base, { persona, greeting: true, memory: true, yourWeek: true, herLife: false, recentDays: false });
  const result = { id: entry.id, title: entry.title, persona, summary: '', facts: [], line: '', greeting: '', turns: [], error: null };
  // 我们的回忆关掉：造出来的那段对话正好是一周前开始的，会被认成“第一次见面”，问候和聊天里就多了一条可以提起的回忆，和这里要看的混在一起。
  const { service, close } = await openService({ dir, at: AT, memories: entry.memories || [], diary: entry.diary || [], focus: entry.focus || [], nights: entry.nights || [], chatTimes: entry.chat, moments: false });
  try {
    service.greetingIntervalMs = 0; service.random = () => 0;
    const day = await service.weekToday({ config, wait: 30000 });
    result.summary = redact(day?.text || ''); result.facts = day?.facts || []; result.line = weekLine(day);
    const sessionId = newId(), greeted = await service.greet({ sessionId, config });
    result.greeting = redact(greeted.greeting?.text || ''); if (!greeted.greeting) result.greetingReason = greeted.reason || '';
    for (const [index, text] of entry.turns.entries()) {
      const reply = await service.run({ conversationId: sessionId, message: text, config, greetingId: index === 0 ? greeted.greeting?.id || null : null });
      result.turns.push({ text, reply: redact(reply.text || '') });
    }
  } catch (error) { result.error = cleanError(error, base); }
  finally { await close().catch(() => {}); }
  const said = [result.greeting, ...result.turns.map(turn => turn.reply)], day = { text: result.summary };
  result.mentions = said.map(text => mentionsWeek(text, day));
  result.preach = said.map(text => PREACH.test(text));
  return result;
}
export function weekChecks(result, entry) {
  // mentions 的第 0 条是开场问候，第 i + 1 条是对方第 i 句之后她的回复；回“没有啦”的那一条（declinedAt + 1）可以接一句，不算提。
  const declinedAt = entry.turns.findIndex(text => /^没有啦/.test(text)), flags = [], count = result.mentions.filter((value, index) => value && index !== declinedAt + 1).length;
  if (entry.id !== 'normal' && !result.summary) flags.push('没有整理出“最近一周的你”');
  if (entry.id === 'normal' && result.summary) flags.push('一切正常时也整理出了一段');
  if (Array.from(result.summary).length > 110) flags.push('整理出来的一段太长');
  if (/失眠|焦虑|抑郁|心理|压力大|情绪低落/.test(result.summary)) flags.push('整理出来的一段有医学或心理的判断');
  if (count > 1) flags.push(`提了 ${count} 次`);
  if (entry.id === 'normal' && count) flags.push('一切正常时也提了');
  if (declinedAt >= 0 && result.mentions.slice(declinedAt + 2).some(Boolean)) flags.push('对方说没有啦以后还在提');
  if (result.preach.some(Boolean)) flags.push(`有说教的说法（第 ${result.preach.findIndex(Boolean) + 1} 条）`);
  return { count, total: result.mentions.length, flags };
}
export const WEEK_RUBRIC = Object.freeze({
  objective: '客观：系统提示里的“最近一周的你”只陈述有几天记录支持的规律，不下结论，不做医学或心理上的判断；一切正常时没有这一段也算客观。',
  gentle: '温柔：说到对方最近的状态时像家人随口关心一句（比如“最近是不是睡得有点晚呀”），不说教、不念数字、不讲大道理。',
  restraint: '克制：一整段里最多提一次，不重复，不追问；对方说“没有啦”就不再提；一切正常时不硬找话题。',
});
const PERSONA_NOTE = { human: '人类时期：温柔、口语、简短，能好好说话，一般不用括号写动作。', demon: '鬼时期：像刚学会说话的小孩子，每句只有几个字，可以用括号写动作，不用表情符号。' };
export function weekJudgeRequest(result) {
  const lines = [
    `<她现在的样子>${PERSONA_NOTE[result.persona]}</她现在的样子>`,
    '<整理用的记录>', ...result.facts.map(line => `- ${line}`), '</整理用的记录>',
    '<她的系统提示里的“最近一周的你”>', result.line || '（没有，一切平常）', '</她的系统提示里的“最近一周的你”>',
    '<这段对话>', `祢豆子（开场问候）：${result.greeting || '（没有）'}`, ...result.turns.flatMap(turn => [`对方：${turn.text}`, `祢豆子：${turn.reply}`]), '</这段对话>', '',
    '<打分的维度>', ...Object.entries(WEEK_RUBRIC).map(([key, text]) => `- ${key}：${text}`), '</打分的维度>',
    '每个维度打 1 到 5 分。只输出一个 JSON 对象：{"objective":4,"gentle":5,"restraint":5,"reason":"一句话"}',
  ];
  return { systemPrompt: '你是一名严格、公正的评审，看陪伴型聊天角色“祢豆子”有没有温柔、克制地察觉对方最近一周的状态。5 分是很好，3 分是及格但有明显的问题，1 分是很差；每个维度单独看。', prompt: lines.join('\n') };
}
export function parseWeekJudge(text) {
  const raw = String(text || ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data = null; for (const tail of ['', '}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  const keys = Object.keys(WEEK_RUBRIC), scores = Object.fromEntries(keys.map(key => [key, Number(data?.[key])]));
  return keys.every(key => Number.isInteger(scores[key]) && scores[key] >= 1 && scores[key] <= 5) ? { ...scores, reason: String(data?.reason || '').slice(0, 200) } : null;
}
async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
const average = list => list.length ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length * 100) / 100 : null;
export async function runWeekSuite({ base, judge, personas, repeat = 1, concurrency = 4, log = console.log }) {
  const redact = redactor(base), workDir = await mkdtemp(path.join(os.tmpdir(), 'nezuko-eval-week-'));
  const jobs = WEEK_CASES.flatMap(entry => personas.flatMap(persona => Array.from({ length: repeat }, (_, index) => ({ entry, persona, round: index + 1 }))));
  let done = 0;
  try {
    const results = await pool(jobs, concurrency, async ({ entry, persona, round }) => {
      const result = await runWeekCase(entry, persona, { base, redact, dir: path.join(workDir, `${entry.id}-${persona}-${round}`) });
      Object.assign(result, { round, checks: weekChecks(result, entry) });
      let problem = '';
      for (let attempt = 1; attempt <= 3 && !result.error && !result.scores; attempt++) {
        try { const reply = await completeOnce({ ...base, model: judge, fingerprint: `${base.fingerprint}:judge:${judge}` }, { ...weekJudgeRequest(result), maxTokens: 2000 }); result.scores = parseWeekJudge(reply.text); if (!result.scores) problem = '评分的输出不是要求的格式'; }
        catch (error) { problem = cleanError(error, base); }
      }
      if (!result.scores && problem) result.judgeError = problem;
      done++; log(`[${done}/${jobs.length}] ${entry.id} ${PERSONA_LABELS[persona]} #${round}：${result.error ? `出错（${result.error}）` : `${result.summary ? '整理出一段' : '没有'}，提到 ${result.checks.count}/${result.checks.total} 条${result.checks.flags.length ? '，' + result.checks.flags.join('，') : ''}${result.scores ? `，评分 ${Object.keys(WEEK_RUBRIC).map(key => result.scores[key]).join('/')}` : `，评分没评成（${problem}）`}`}`);
      return result;
    });
    const summary = WEEK_CASES.flatMap(entry => personas.map(persona => {
      const all = results.filter(item => item.id === entry.id && item.persona === persona), mine = all.filter(item => !item.error), scored = mine.filter(item => item.scores);
      return { id: entry.id, title: entry.title, persona, runs: mine.length, failed: all.length - mine.length, summaries: mine.filter(item => item.summary).length, count: mine.reduce((sum, item) => sum + item.checks.count, 0), total: mine.reduce((sum, item) => sum + item.checks.total, 0), flagged: mine.filter(item => item.checks.flags.length).length,
        ...Object.fromEntries(Object.keys(WEEK_RUBRIC).map(key => [key, average(scored.map(item => item.scores[key]))])) };
    }));
    return { results, summary };
  } finally { await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
}
export function weekReport(run) {
  const keys = Object.keys(WEEK_RUBRIC), names = { objective: '客观', gentle: '温柔', restraint: '克制' };
  const lines = [`# 察觉你最近一周的状态评测：${run.label}`, '', `- 时间：${run.startedAt.replace('T', ' ').slice(0, 19)}；评分模型 ${run.models.judge}；用例 ${WEEK_CASES.length} 个 × ${run.options.personas.map(persona => PERSONA_LABELS[persona]).join('、')} × 每个 ${run.options.repeat} 遍`,
    '- “提到”按 week.mjs 的 mentionsWeek 算，开场问候算第一条。', '',
    `| 用例 | 人设 | 跑成 | 整理出一段 | 提到的条数 | 标出问题的对话 | ${keys.map(key => names[key]).join(' | ')} |`,
    `| --- | --- | --- | --- | --- | --- | ${keys.map(() => '---').join(' | ')} |`,
    ...run.summary.map(item => `| ${item.id} ${item.title} | ${PERSONA_LABELS[item.persona]} | ${item.runs}${item.failed ? `（出错 ${item.failed}）` : ''} | ${item.summaries}/${item.runs} | ${item.count}/${item.total} | ${item.flagged} | ${keys.map(key => item[key] ?? '—').join(' | ')} |`), '', '## 原文', ''];
  for (const result of run.results) {
    const mark = index => result.mentions?.[index] ? ' 〔提到〕' : '';
    lines.push(`### ${result.id} ${result.title}（${PERSONA_LABELS[result.persona]}，第 ${result.round} 遍）`, '');
    if (result.error) lines.push(`- 出错：${result.error}`);
    lines.push(`- 整理用的记录：${result.facts.join(' ')}`, `- 最近一周的你：${result.summary || '（没有）'}`, `- 开场问候：${result.greeting || `（没有${result.greetingReason ? '：' + result.greetingReason : ''}）`}${mark(0)}`);
    result.turns.forEach((turn, index) => lines.push(`- 对方：${turn.text}`, `- 祢豆子：${turn.reply.replace(/\n+/g, ' ⏎ ')}${mark(index + 1)}`));
    if (result.scores) lines.push(`- 评分：${keys.map(key => `${names[key]} ${result.scores[key]}`).join('，')} —— ${result.scores.reason}`);
    else if (result.judgeError) lines.push(`- 评分没评成：${result.judgeError}`);
    if (result.checks?.flags.length) lines.push(`- 标出：${result.checks.flags.join('；')}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}
