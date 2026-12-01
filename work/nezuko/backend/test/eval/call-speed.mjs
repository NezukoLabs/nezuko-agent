// 打电话的测速：node test/eval/call-speed.mjs [--label 第一轮] [--full] [--models a,b,c]
// 识别：test/tmp/call-bench/audio 里的 20 句（call-voices.ps1 用 Windows 自带的中文语音生成，2026-10-10）逐句交给硅基流动的语音识别，三个模型都测，
//   走应用自己的 voice.mjs 的 listen（和按住说话一样的请求、一样去掉标记），一句一句来、不并发；记每次用时、认出来的字和字错率。识别免费。
// --full 再测她开口要多久：快模型回一句短话、写出第一句话要多久（5 次，应用的 ApplicationService 和 Pi，按场合换模型照旧：闲聊走快模型）；
//   CosyVoice2 流式合成的第一块声音要多久（5 次，voice.mjs 的 speak，每次一句没念过的话，缓存是空的）。这两样按标价花几分钱。
// 结果写到 test/tmp/call-bench/<时间>-<标签>.json，打印每个模型的中位数、P90、最慢和准不准，以及“你说完 → 她开口”的估算。
// 配置照 relay.mjs 的 loadRelayConfig（桌面 config.env 的临时副本，读完就删，密钥不打印）。
import { readFile, readdir, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadRelayConfig, evalConfig, openService, redactor, costMeter } from './relay.mjs';
import { createVoiceService } from '../../voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), benchDir = path.join(here, '..', 'tmp', 'call-bench'), audioDir = path.join(benchDir, 'audio');
const args = process.argv.slice(2), option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : null; };
export const ASR_MODELS = Object.freeze(['FunAudioLLM/SenseVoiceSmall', 'XingChenAGI/XingChenASR-V3.2', 'Qwen/Qwen3-ASR-1.7B']);
const models = (option('--models') || ASR_MODELS.join(',')).split(',').map(item => item.trim()).filter(Boolean), label = option('--label') || 'run', full = args.includes('--full');
// 准不准：去掉标点、空白、符号和表情，常见的汉字数字换成阿拉伯数字（两边一样换），再按字算编辑距离。
const DIGITS = { 零: '0', 一: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' };
export const normalize = text => Array.from(String(text || '').replace(/[\p{P}\p{S}\s]/gu, '').replace(/[零一二两三四五六七八九十]/g, char => DIGITS[char]).toLowerCase());
export function cer(said, expected) {
  const a = normalize(said), b = normalize(expected); if (!b.length) return a.length ? 1 : 0;
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) { const next = [i]; for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); row = next; }
  return Math.round(row[b.length] / b.length * 1000) / 1000;
}
const sorted = list => list.filter(Number.isFinite).sort((a, b) => a - b);
export const median = list => { const s = sorted(list); if (!s.length) return null; const mid = s.length >> 1; return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2); };
export const p90 = list => { const s = sorted(list); return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)] : null; };
const seconds = ms => ms === null ? '—' : (ms / 1000).toFixed(2) + ' 秒';
// 第一句话写完：出现句末的标点（或者换行）时。能念：页面念回复用的 speechPlan（dist/motion-engine.js）切出的第一块可以念了的时候
// （后面一句已经开始，或者这一段说完、下一段来了几个字；太短的“嗯嗯！”带上后面一句）。“你说完 → 她开口”按能念算。
const FIRST_END = /[。！？!?…～~\n]/;
const { speechPlan } = createRequire(import.meta.url)('../../../dist/motion-engine.js');

async function main() {
  const base = await loadRelayConfig(), redact = redactor(base), sentences = JSON.parse(await readFile(path.join(here, 'call-sentences.json'), 'utf8'));
  const files = (await readdir(audioDir)).filter(name => /^\d{2}\.wav$/.test(name)).sort();
  if (files.length !== sentences.length) throw new Error(`测试录音和句子对不上（${files.length} 对 ${sentences.length}），先跑 call-voices.ps1。`);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'nezuko-call-speed-')), meter = costMeter(), voice = createVoiceService({ cacheDir: path.join(scratch, 'voice-cache'), usage: meter });
  const result = { label, at: new Date().toISOString(), asr: [], llm: [], tts: [] };
  try {
    for (const model of models) {
      const config = { ...base, voiceInputModel: model };
      for (const [index, name] of files.entries()) {
        const audio = await readFile(path.join(audioDir, name)), started = performance.now();
        let text = '', error = '';
        try { text = (await voice.listen(config, { audio, type: 'audio/wav' })).text; } catch (problem) { error = redact(String(problem?.message || problem)); }
        const ms = Math.round(performance.now() - started), expected = sentences[index];
        result.asr.push({ model, file: name, expected, text, ms, cer: error ? 1 : cer(text, expected), exact: !error && cer(text, expected) === 0, error });
        console.log(`${model} ${name} ${seconds(ms)} ${error ? '出错：' + error : `“${text}”${cer(text, expected) ? `（应为“${expected}”）` : ''}`}`);
      }
    }
    if (full) {
      // 快模型回一句短话：第一个字、第一句话写完的时刻（从发出去算）。
      const config = evalConfig(base, { persona: 'human', greeting: false });
      const { service, close } = await openService({ dir: path.join(scratch, 'llm'), life: false, moments: false, week: false, usage: meter });
      try {
        for (const [index, message] of ['我回来啦', '今天好累呀', '你在干嘛呢', '晚上吃什么好', '嗯嗯，好的'].entries()) {
          let first = null, sentence = null, speakable = null, text = '', model = ''; const started = performance.now();
          let reply = null, error = '';
          try { reply = await service.run({ conversationId: 'eval_' + randomUUID().replace(/-/g, ''), message, config, onEvent: event => {
            if (event.type === 'meta') model = event.model;
            if (event.type !== 'delta') return; const now = Math.round(performance.now() - started); text += event.text;
            if (first === null) first = now; if (sentence === null && FIRST_END.test(text)) sentence = now;
            if (speakable === null && speechPlan(text, 'human', { done: false }).chunks.some(chunk => chunk.ready)) speakable = now;
          } }); } catch (problem) { error = redact(String(problem?.message || problem)); }
          const done = Math.round(performance.now() - started);
          if (error) { result.llm.push({ n: index + 1, message, model, error, doneMs: done }); console.log(`快模型 ${index + 1}：出错（${done} 毫秒）：${error}`); continue; }
          result.llm.push({ n: index + 1, message, model, firstMs: first, sentenceMs: sentence ?? done, speakMs: speakable ?? done, doneMs: done, reply: redact(reply.text || '').slice(0, 120) });
          console.log(`快模型 ${index + 1}：第一个字 ${seconds(first)}，第一句话 ${seconds(sentence ?? done)}，能念 ${seconds(speakable ?? done)}，写完 ${seconds(done)}（${model}）“${redact(reply.text || '').slice(0, 40)}”`);
        }
      } finally { await close().catch(() => {}); }
      // CosyVoice2 流式合成：每次一句没念过的话，从发出去到拿到第一块声音。
      const lines = ['你回来啦，今天辛苦了。', '嗯嗯，我在听呢。', '晚上想吃点热乎的吗？', '那我们一起想想周末去哪儿吧。', '好呀，我陪着你。'];
      for (const [index, text] of lines.entries()) {
        const started = performance.now(); let error = '';
        try { await voice.speak({ ...base, voice: true }, { text, persona: 'human' }); } catch (problem) { error = redact(String(problem?.message || problem)); }
        const ms = Math.round(performance.now() - started);
        // 等这一段收完再测下一次（speak 拿到第一块就回，后面还在下载），免得两段同时合成互相拖慢。
        for (let waited = 0; voice.stats().jobs && waited < 30000; waited += 100) await new Promise(resolve => setTimeout(resolve, 100));
        result.tts.push({ n: index + 1, text, ms, error, model: base.voiceModel });
        console.log(`CosyVoice2 ${index + 1}：第一块声音 ${seconds(ms)}${error ? '，出错：' + error : ''}`);
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
  result.cost = meter.total();
  // 汇总：每个识别模型的中位数、P90、最慢、全对几句、平均字错率；快模型和第一块声音的中位数；“你说完 → 她开口”的估算（安静 0.8 秒判断说完 + 识别 + 能念的第一块 + 第一块声音）。
  result.summary = models.map(model => { const rows = result.asr.filter(row => row.model === model), ok = rows.filter(row => !row.error); return { model, runs: rows.length, failed: rows.length - ok.length, median: median(ok.map(row => row.ms)), p90: p90(ok.map(row => row.ms)), max: Math.max(...ok.map(row => row.ms)), exact: ok.filter(row => row.exact).length, cer: Math.round(ok.reduce((sum, row) => sum + row.cer, 0) / Math.max(1, ok.length) * 1000) / 1000 }; });
  if (full) {
    const answered = result.llm.filter(row => !row.error);
    result.llmSummary = { failed: result.llm.length - answered.length, first: median(answered.map(row => row.firstMs)), sentence: median(answered.map(row => row.sentenceMs)), sentenceP90: p90(answered.map(row => row.sentenceMs)), speak: median(answered.map(row => row.speakMs)), speakP90: p90(answered.map(row => row.speakMs)) };
    result.ttsSummary = { first: median(result.tts.filter(row => !row.error).map(row => row.ms)), p90: p90(result.tts.filter(row => !row.error).map(row => row.ms)) };
    result.total = result.summary.map(item => ({ model: item.model, median: 800 + item.median + result.llmSummary.speak + result.ttsSummary.first, p90: 800 + item.p90 + (result.llmSummary.speakP90 ?? result.llmSummary.speak) + (result.ttsSummary.p90 ?? result.ttsSummary.first) }));
  }
  await mkdir(benchDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15), out = path.join(benchDir, `${stamp}-${label}.json`);
  await writeFile(out, JSON.stringify(result, null, 2) + '\n');
  console.log('\n| 模型 | 中位数 | P90 | 最慢 | 全对 | 平均字错率 | 出错 |\n| --- | --- | --- | --- | --- | --- | --- |');
  for (const item of result.summary) console.log(`| ${item.model} | ${seconds(item.median)} | ${seconds(item.p90)} | ${seconds(item.max)} | ${item.exact}/${item.runs} | ${(item.cer * 100).toFixed(1)}% | ${item.failed} |`);
  if (full) {
    console.log(`\n快模型：第一个字中位数 ${seconds(result.llmSummary.first)}，第一句话中位数 ${seconds(result.llmSummary.sentence)}（P90 ${seconds(result.llmSummary.sentenceP90)}），能念的第一块中位数 ${seconds(result.llmSummary.speak)}（P90 ${seconds(result.llmSummary.speakP90)}）；CosyVoice2 第一块声音中位数 ${seconds(result.ttsSummary.first)}（P90 ${seconds(result.ttsSummary.p90)}）。`);
    for (const item of result.total) console.log(`你说完 → 她开口（${item.model}）：中位数约 ${seconds(item.median)}，P90 约 ${seconds(item.p90)}`);
  }
  console.log(`\n按标价估约 ${result.cost.cost} 元（${result.cost.requests} 个计费请求）。结果：${path.relative(path.join(here, '..', '..'), out)}`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
