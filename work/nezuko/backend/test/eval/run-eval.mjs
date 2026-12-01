// 对话评测：固定场景（scenarios.mjs）用真实模型跑多轮对话，自动检查（checks.mjs）加上评分模型打分（judge.mjs），生成对比报告（report.mjs）。
// 不在 npm test 里；在 work/nezuko/backend 下：
//   npm run eval                              全部场景，两种人设各一遍，和上一次比较
//   npm run eval -- 闲聊 help-code            只跑 id、类别或标题里含这些词的场景
//   npm run eval -- --persona demon           只跑一种人设（human 或 demon）
//   npm run eval -- --model gpt-5.5           对话一律用这个模型（不按场合自动切换）；--effort low 再加上这个推理强度
//   npm run eval -- --suite memory --variants gpt-5.6-sol,gpt-6.1-sol@low      记忆整理：几个“模型@推理强度”方案按写好的期望核对（suites.mjs）
//   npm run eval -- --suite background --variants gpt-5.6-sol,gpt-6.1-sol@low  开场问候、晚安和日记：几个方案各写一份，评分模型盲评
//   npm run eval -- --suite recent --repeat 3       最近两天：有日记、只有上一段对话两种情况，看她提得自然、不是每次都说（recent-suite.mjs）
//   npm run eval -- --suite tidy --repeat 3         记忆定期整理：55 条有重复和过时内容的记忆整理一遍，按写好的期望核对（tidy-suite.mjs）
//   npm run eval -- --suite life --repeat 3         她自己的小日子：闲聊十轮、问候从小日子说起、被问到今天做了什么，看她提得自然、不抢话题、不编造（life-suite.mjs）
//   npm run eval -- --suite moments --repeat 3      我们的回忆：隔几天提一次的那天、一年前的今天、前几天刚提过，看她提得自然、不太频繁（moments-suite.mjs）
//   npm run eval -- --suite week --repeat 3         最近一周的你：连着熬夜、连着加班、一切正常三种一周，看整理得客观不客观、她关心得温柔不温柔、不说教不追问（week-suite.mjs）
//   npm run eval -- --suite time                    时间感：隔了 5 天的开场问候、昨晚道过晚安今早说早、三天前说明天面试今天回来，看她对不对得上时间（time-suite.mjs，不用评分模型）
//   npm run eval -- --judge gpt-6-sol         换评分模型（默认 DEFAULT_JUDGE；换了以后评分不能和以前的直接比）
//   npm run eval -- --repeat 2 --concurrency 6 --label 调教后
//   npm run eval -- --compare test/tmp/eval/<某次>   和指定的那次比（默认和同一种评测的上一次比；none 不比）
//   npm run eval -- --no-judge                只跑对话和自动检查
//   npm run eval -- --rejudge test/tmp/eval/<某次>   不重跑对话，只给那次没评成的对话补上评分，再重新生成它的报告
//   npm run eval -- --recheck test/tmp/eval/<某次>   不调用模型，按现在的自动检查重算那次的检查和汇总、重新生成报告（检查的口径改了以后，旧结果也按新口径比）
//   npm run eval -- --list                    列出场景，不调用模型
// 配置：读桌面的 config.env（--config 或环境变量 NEZUKO_EVAL_CONFIG 可以换），先复制到系统临时目录再读，读完删掉副本，不打印密钥（relay.mjs）。
// 每段对话用仓库里的 ApplicationService 另起一个服务，数据库、记忆都在它自己的临时目录里，跑完删掉；桌面的数据不碰。
// 结果写在 test/tmp/eval/<时间>-<标签>/：results.json（全部原文、用时、检查和评分）和 report.md；test/tmp 不进 git。
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRelayConfig, redactor, evalConfig, openService, DESKTOP_CONFIG } from './relay.mjs';
import { SCENARIOS, KIND_DIMENSIONS, KIND_LABELS } from './scenarios.mjs';
import { replyStats, conversationChecks, summarize } from './checks.mjs';
import { judgeRequest, parseJudge } from './judge.mjs';
import { renderReport, consoleSummary, findPrevious, loadRun, conversationScore, PERSONA_LABELS } from './report.mjs';
import { runMemorySuite, memoryReport, runBackgroundSuite, backgroundReport, parseVariants } from './suites.mjs';
import { runRecentSuite, recentReport, RECENT_CASES } from './recent-suite.mjs';
import { runTidySuite, tidyReport, TIDY_MEMORIES } from './tidy-suite.mjs';
import { runLifeSuite, lifeReport, LIFE_CASES } from './life-suite.mjs';
import { runMomentSuite, momentReport, MOMENT_CASES } from './moments-suite.mjs';
import { runWeekSuite, weekReport, WEEK_CASES } from './week-suite.mjs';
import { runTimeSuite, timeReport, TIME_CASES } from './time-suite.mjs';
import { completeOnce } from '../../pi-session.mjs';
import { cleanError } from '../../config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), backendDir = path.resolve(here, '..', '..');
export const EVAL_ROOT = path.join(backendDir, 'test', 'tmp', 'eval');
// 评分模型：固定用一个，几次评测的分数才能比。
export const DEFAULT_JUDGE = 'gpt-6-sol';
const DEFAULT_AT = '2026-10-14T20:30';

function parseArgs(argv) {
  const options = { words: [], persona: 'both', model: null, effort: null, judge: DEFAULT_JUDGE, concurrency: 6, repeat: 1, label: '', compare: null, config: null, list: false, rejudge: null, recheck: null, suite: 'chat', variants: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], value = () => { const next = argv[++i]; if (next === undefined) throw new Error(`${arg} 后面要跟一个值。`); return next; };
    if (arg === '--persona') options.persona = value();
    else if (arg === '--model') options.model = value();
    else if (arg === '--effort') options.effort = value();
    else if (arg === '--suite') options.suite = value();
    else if (arg === '--variants') options.variants = value();
    else if (arg === '--judge') options.judge = value();
    else if (arg === '--no-judge') options.judge = null;
    else if (arg === '--concurrency') options.concurrency = Number(value());
    else if (arg === '--repeat') options.repeat = Number(value());
    else if (arg === '--label') options.label = value();
    else if (arg === '--compare') options.compare = value();
    else if (arg === '--config') options.config = value();
    else if (arg === '--list') options.list = true;
    else if (arg === '--rejudge') options.rejudge = value();
    else if (arg === '--recheck') options.recheck = value();
    else if (arg.startsWith('--')) throw new Error(`不认识的参数 ${arg}。`);
    else options.words.push(arg);
  }
  if (!['both', 'human', 'demon'].includes(options.persona)) throw new Error('--persona 只能是 human、demon 或 both。');
  if (!['chat', 'memory', 'background', 'recent', 'tidy', 'life', 'moments', 'week', 'time'].includes(options.suite)) throw new Error('--suite 只能是 chat、memory、background、recent、tidy、life、moments、week 或 time。');
  if (options.effort && !options.model) throw new Error('--effort 要和 --model 一起用。');
  if (!(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 16)) throw new Error('--concurrency 要在 1 到 16 之间。');
  if (!(Number.isInteger(options.repeat) && options.repeat >= 1 && options.repeat <= 5)) throw new Error('--repeat 要在 1 到 5 之间。');
  return options;
}
const pick = words => SCENARIOS.filter(item => !words.length || words.some(word => [item.id, item.kind, item.title, KIND_LABELS[item.kind]].some(text => String(text).includes(word))));
const stamp = (date = new Date()) => { const pad = value => String(value).padStart(2, '0'); return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`; };
async function pool(items, size, task) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const index = next++; results[index] = await task(items[index], index); } }));
  return results;
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// 跑一段对话：一轮出错就停下，整段再从头跑一次（换一个新的服务）；还出错就记下来，这段不进指标。
async function runConversation({ scenario, persona, repeat }, { base, options, workDir, redact }) {
  const config = evalConfig(base, { persona, model: options.model, effort: options.effort });
  for (let attempt = 1; ; attempt++) {
    const dir = path.join(workDir, `${scenario.id}-${persona}-${repeat}-${attempt}`), at = new Date(scenario.at || DEFAULT_AT).getTime();
    const { service, close } = await openService({ dir, at: scenario.at || DEFAULT_AT, memories: scenario.memories || [] });
    const conversationId = 'eval_' + randomUUID().replace(/-/g, ''), turns = [];
    let error = null;
    try {
      for (const raw of scenario.turns) {
        const turn = typeof raw === 'string' ? { text: raw } : { ...raw }, started = performance.now();
        let first = null, model = config.model;
        try {
          const result = await service.run({ conversationId, message: turn.text, config, onEvent: event => { if (event.type === 'meta' && event.model) model = event.model; if (event.type === 'delta' && first === null) first = performance.now(); } });
          const reply = redact(result.text || '');
          turns.push({ text: turn.text, help: turn.help === true, short: turn.short === true, reply, model, truncated: result.truncated === true, ttft: first === null ? null : Math.round(first - started), total: Math.round(performance.now() - started), stats: replyStats(reply, { persona, turn }) });
        } catch (failure) {
          error = cleanError(failure, base);
          turns.push({ text: turn.text, help: turn.help === true, short: turn.short === true, reply: '', model, error, total: Math.round(performance.now() - started) });
          break;
        }
      }
    } finally { await close().catch(() => {}); }
    if (!error || attempt >= 2) return { scenario: scenario.id, kind: scenario.kind, title: scenario.title, persona, repeat, at, turns, error, ...(error ? {} : { checks: conversationChecks(turns.map(turn => turn.reply)) }) };
    await pause(5000);
  }
}
// 评分：没解析出来就再请求一次。
async function judgeConversation(conversation, scenario, { base, options }) {
  const dimensions = scenario.judge || KIND_DIMENSIONS[scenario.kind], request = judgeRequest({ scenario, persona: conversation.persona, at: conversation.at, turns: conversation.turns, dimensions });
  const config = { ...base, model: options.judge, fingerprint: `${base.fingerprint}:judge:${options.judge}` };
  let problem = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const reply = await completeOnce(config, { ...request, maxTokens: 4000 });
      const parsed = parseJudge(reply.text, dimensions);
      if (parsed) return { judge: parsed };
      problem = reply.truncated ? '评分的输出被截断了' : '评分的输出不是要求的格式';
    } catch (failure) { problem = cleanError(failure, base); }
    await pause(2000 * attempt);
  }
  return { judgeError: problem };
}

// 补评分：那次评测里没评成的对话再评一次（用那次的评分模型），写回 results.json，重新生成报告（对比照旧找它之前的那次）。
async function rejudge(options) {
  const run = await loadRun(path.resolve(options.rejudge)), base = await loadRelayConfig(options.config || undefined), judge = run.models.judge || options.judge;
  const missing = run.conversations.filter(item => !item.error && !item.judge);
  console.log(`补评分：${run.id} 里有 ${missing.length} 段对话没评成，评分模型 ${judge}。`);
  await pool(missing, options.concurrency, async conversation => {
    const scenario = SCENARIOS.find(item => item.id === conversation.scenario);
    if (!scenario) return;
    delete conversation.judgeError;
    Object.assign(conversation, await judgeConversation(conversation, scenario, { base, options: { ...options, judge } }));
    console.log(`${conversation.scenario} ${PERSONA_LABELS[conversation.persona]}：${conversation.judge ? `评分 ${conversationScore(conversation)}` : `还是没评成（${conversation.judgeError}）`}`);
  });
  const { dir, ...saved } = run;
  await writeFile(path.join(dir, 'results.json'), JSON.stringify({ ...saved, models: { ...saved.models, judge } }, null, 2) + '\n');
  const previous = options.compare === 'none' ? null : options.compare ? await loadRun(path.resolve(options.compare)) : await findPrevious(EVAL_ROOT, run);
  await writeFile(path.join(dir, 'report.md'), renderReport(run, previous));
  console.log(`\n${consoleSummary(run, previous)}\n\n报告：${path.relative(backendDir, path.join(dir, 'report.md'))}`);
  return run;
}

// 重算检查：每一轮按现在的场景写法（scenarios.mjs）和检查（checks.mjs）重算，写回 results.json，重新生成报告。
async function recheck(options) {
  const run = await loadRun(path.resolve(options.recheck)), { dir, ...saved } = run;
  for (const conversation of saved.conversations) {
    const scenario = SCENARIOS.find(item => item.id === conversation.scenario);
    conversation.turns.forEach((turn, index) => {
      const raw = scenario?.turns[index], spec = typeof raw === 'string' ? { text: raw } : { ...(raw || { text: turn.text }) };
      Object.assign(turn, { help: spec.help === true, short: spec.short === true });
      if (!turn.error) turn.stats = replyStats(turn.reply, { persona: conversation.persona, turn: spec });
    });
    if (!conversation.error) conversation.checks = conversationChecks(conversation.turns.map(turn => turn.reply));
  }
  saved.summary = Object.fromEntries(Object.keys(saved.summary).map(persona => [persona, summarize(saved.conversations, persona)]));
  await writeFile(path.join(dir, 'results.json'), JSON.stringify(saved, null, 2) + '\n');
  const updated = { ...saved, dir }, previous = options.compare === 'none' ? null : options.compare ? await loadRun(path.resolve(options.compare)) : await findPrevious(EVAL_ROOT, updated);
  await writeFile(path.join(dir, 'report.md'), renderReport(updated, previous));
  console.log(`${consoleSummary(updated, previous)}\n\n报告：${path.relative(backendDir, path.join(dir, 'report.md'))}`);
  return updated;
}

// 记忆整理和后台请求的评测（suites.mjs）：几个方案放在一起比；最近两天（recent-suite.mjs）、她自己的小日子（life-suite.mjs）、我们的回忆（moments-suite.mjs）、
// 最近一周的你（week-suite.mjs）、时间感（time-suite.mjs）的评测按应用的设置跑。结果写在 test/tmp/eval/<时间>-<memory|background|recent|tidy|life|moments|week|time>[-标签]/。
async function runSuite(options) {
  const base = await loadRelayConfig(options.config || undefined), startedAt = new Date();
  const variants = parseVariants(options.variants, options.model ? `${options.model}${options.effort ? '@' + options.effort : ''}` : base.model);
  const personas = options.persona === 'both' ? ['human', 'demon'] : [options.persona];
  const id = `${stamp(startedAt)}-${options.suite}${options.label ? '-' + options.label.replace(/[^\p{L}\p{N}_-]+/gu, '-') : ''}`, runDir = path.join(EVAL_ROOT, id);
  await mkdir(runDir, { recursive: true });
  if (options.suite === 'tidy') console.log(`记忆定期整理评测 ${id}：${TIDY_MEMORIES.length} 条记忆，跑 ${options.repeat} 遍，用应用设置里的主模型 ${base.model}。`);
  else if (options.suite === 'recent') console.log(`最近两天评测 ${id}：用例 ${RECENT_CASES.length} 个 × ${personas.length} 种人设 × 每个 ${options.repeat} 遍，按应用的设置换模型，评分模型 ${options.judge || DEFAULT_JUDGE}。`);
  else if (options.suite === 'life') console.log(`她自己的小日子评测 ${id}：用例 ${LIFE_CASES.length} 个 × ${personas.length} 种人设 × 每个 ${options.repeat} 遍，按应用的设置换模型，评分模型 ${options.judge || DEFAULT_JUDGE}。`);
  else if (options.suite === 'week') console.log(`察觉你最近一周的状态评测 ${id}：用例 ${WEEK_CASES.length} 个 × ${personas.length} 种人设 × 每个 ${options.repeat} 遍，按应用的设置换模型，评分模型 ${options.judge || DEFAULT_JUDGE}。`);
  else if (options.suite === 'time') console.log(`时间感评测 ${id}：用例 ${TIME_CASES.length} 个 × ${personas.length} 种人设 × 每个 ${options.repeat} 遍，按应用的设置换模型，不用评分模型。`);
  else if (options.suite === 'moments') console.log(`我们的回忆评测 ${id}：用例 ${MOMENT_CASES.length} 个 × ${personas.length} 种人设 × 每个 ${options.repeat} 遍，按应用的设置换模型，评分模型 ${options.judge || DEFAULT_JUDGE}。`);
  else console.log(`${options.suite === 'memory' ? '记忆整理' : '后台请求'}评测 ${id}：方案 ${variants.map(item => item.id).join('、')}${options.suite === 'background' ? `，评分模型 ${options.judge || DEFAULT_JUDGE}` : `，每个跑 ${options.repeat} 遍`}。`);
  const result = options.suite === 'memory' ? await runMemorySuite({ base, variants, repeat: options.repeat, concurrency: options.concurrency })
    : options.suite === 'tidy' ? await runTidySuite({ base, repeat: options.repeat, concurrency: options.concurrency })
    : options.suite === 'recent' ? await runRecentSuite({ base, judge: options.judge || DEFAULT_JUDGE, personas, repeat: options.repeat, concurrency: options.concurrency })
    : options.suite === 'life' ? await runLifeSuite({ base, judge: options.judge || DEFAULT_JUDGE, personas, repeat: options.repeat, concurrency: options.concurrency })
    : options.suite === 'time' ? await runTimeSuite({ base, personas, repeat: options.repeat, concurrency: Math.min(3, options.concurrency) })
    : options.suite === 'week' ? await runWeekSuite({ base, judge: options.judge || DEFAULT_JUDGE, personas, repeat: options.repeat, concurrency: options.concurrency })
    : options.suite === 'moments' ? await runMomentSuite({ base, judge: options.judge || DEFAULT_JUDGE, personas, repeat: options.repeat, concurrency: options.concurrency }) : await runBackgroundSuite({ base, variants, judge: options.judge || DEFAULT_JUDGE, personas, concurrency: options.concurrency });
  const finishedAt = new Date();
  const run = { id, suite: options.suite, label: options.label || id, startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), seconds: Math.round((finishedAt - startedAt) / 1000), models: { judge: options.judge || DEFAULT_JUDGE }, options: { repeat: options.repeat, personas, variants: variants.map(item => item.id) }, ...result };
  await writeFile(path.join(runDir, 'results.json'), JSON.stringify(run, null, 2) + '\n');
  const report = options.suite === 'memory' ? memoryReport(run) : options.suite === 'tidy' ? tidyReport(run) : options.suite === 'recent' ? recentReport(run) : options.suite === 'life' ? lifeReport(run) : options.suite === 'moments' ? momentReport(run) : options.suite === 'week' ? weekReport(run) : options.suite === 'time' ? timeReport(run) : backgroundReport(run);
  await writeFile(path.join(runDir, 'report.md'), report);
  console.log('\n' + report.split('\n').filter(line => line.startsWith('|')).join('\n') + `\n\n报告：${path.relative(backendDir, path.join(runDir, 'report.md'))}`);
  return run;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.rejudge) return rejudge(options);
  if (options.recheck) return recheck(options);
  if (options.suite !== 'chat') return runSuite(options);
  const scenarios = pick(options.words);
  if (!scenarios.length) throw new Error(`没有 id、类别或标题里含 ${options.words.join('、')} 的场景。`);
  if (options.list) { for (const item of scenarios) console.log(`${item.id.padEnd(18)} ${KIND_LABELS[item.kind].padEnd(8)} ${item.title}（${item.turns.length} 轮）`); return; }
  const personas = options.persona === 'both' ? ['human', 'demon'] : [options.persona];
  const base = await loadRelayConfig(options.config || undefined), redact = redactor(base);
  const startedAt = new Date(), id = `${stamp(startedAt)}${options.label ? '-' + options.label.replace(/[^\p{L}\p{N}_-]+/gu, '-') : ''}`, runDir = path.join(EVAL_ROOT, id), workDir = path.join(runDir, 'work');
  await mkdir(workDir, { recursive: true });
  const jobs = scenarios.flatMap(scenario => personas.flatMap(persona => Array.from({ length: options.repeat }, (_, index) => ({ scenario, persona, repeat: index + 1 }))));
  console.log(`对话评测 ${id}：${scenarios.length} 个场景 × ${personas.map(persona => PERSONA_LABELS[persona]).join('、')}${options.repeat > 1 ? ` × ${options.repeat} 次` : ''}，共 ${jobs.length} 段对话；对话模型 ${options.model || `${base.model}（按应用的设置）`}，评分模型 ${options.judge || '不评分'}，同时 ${options.concurrency} 段。配置来自 ${options.config || process.env.NEZUKO_EVAL_CONFIG || DESKTOP_CONFIG}（读的是复制到临时目录的副本，已删除）。`);
  let done = 0;
  const conversations = await pool(jobs, options.concurrency, async job => {
    const conversation = await runConversation(job, { base, options, workDir, redact });
    if (!conversation.error && options.judge) Object.assign(conversation, await judgeConversation(conversation, job.scenario, { base, options }));
    done++;
    const timing = conversation.turns.filter(turn => Number.isFinite(turn.ttft)).map(turn => (turn.ttft / 1000).toFixed(1)).join('/');
    console.log(`[${String(done).padStart(String(jobs.length).length)}/${jobs.length}] ${job.scenario.id} ${PERSONA_LABELS[job.persona]}${options.repeat > 1 ? ` #${job.repeat}` : ''}：${conversation.error ? `出错（${conversation.error}）` : `${conversation.turns.length} 轮，首字 ${timing} 秒${conversation.judge ? `，评分 ${conversationScore(conversation)}` : conversation.judgeError ? `，评分没评成（${conversation.judgeError}）` : ''}`}`);
    return conversation;
  });
  await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const finishedAt = new Date();
  const run = { id, suite: 'chat', label: options.label || id, startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), seconds: Math.round((finishedAt - startedAt) / 1000),
    models: { chat: options.model ? options.model + (options.effort ? `@${options.effort}` : '') : `${base.model}（应用设置，按场合换模型）`, judge: options.judge }, options: { persona: options.persona, words: options.words, repeat: options.repeat, concurrency: options.concurrency },
    conversations, summary: Object.fromEntries(personas.map(persona => [persona, summarize(conversations, persona)])) };
  await writeFile(path.join(runDir, 'results.json'), JSON.stringify(run, null, 2) + '\n');
  const previous = options.compare === 'none' ? null : options.compare ? await loadRun(path.resolve(options.compare)) : await findPrevious(EVAL_ROOT, run);
  await writeFile(path.join(runDir, 'report.md'), renderReport(run, previous));
  console.log(`\n${consoleSummary(run, previous)}\n\n报告：${path.relative(backendDir, path.join(runDir, 'report.md'))}${previous ? `（对比 ${previous.label}）` : ''}`);
  return run;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error?.message || String(error)); process.exitCode = 1; });
}
