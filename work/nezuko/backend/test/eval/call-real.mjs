// 真实接口打几轮完整的电话：node test/eval/call-real.mjs（先 node work/package.cjs 打包页面，先跑过 call-voices.ps1 生成测试录音）
// 桌面 config.env 复制到临时目录（换成人类时期，打开她的声音和语音输入，关掉开场问候、记忆、日记、小日子这些会另外花钱的），用仓库里的后端在进程里跑，数据库是空的、
// 端口随机；无头 Chrome 的假麦克风循环放 test/tmp/call-bench/audio 里的几句真的中文（Windows 自带的语音念的），每句之间留 12 秒让她说完，最后一句只隔
// 3 秒，看她还在说时你开口能不能打断。页面上点“打电话”，记下每一轮你说完、认出来、发出去、她开口的时刻（页面的 snapshot().call.rounds），算“你说完 →
// 她开口”；最后按“用量”算这几轮花了多少（再按通话时长估打 10 分钟）。密钥不打印；结束后删掉临时目录。结果写到 test/tmp/call-real/<时间>.json。
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, copyFile, appendFile, readFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../../server.mjs';
import { browserSession, putSessionCookie } from '../auth-helper.mjs';
import { launch, openPage, encodePng, delay, fakeMicFile, AUTOPLAY_FLAGS } from '../browser/cdp-lib.mjs';
import { DESKTOP_CONFIG } from './relay.mjs';
import { readConfig } from '../../config.mjs';
import { createRedactor } from '../../secrets.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), backend = path.resolve(here, '..', '..'), outDir = path.join(backend, 'test', 'tmp', 'call-real');
const indexPath = path.resolve(backend, '../../../outputs/祢豆子Agent.html');
const audioDir = path.join(backend, 'test', 'tmp', 'call-bench', 'audio');
// 说哪几句（call-sentences.json 的序号）和说完以后隔几秒再说下一句。
const TURNS = [['04', 12], ['06', 12], ['08', 12], ['20', 3], ['18', 12]];
const snap = 'window.NezukoApp.snapshot()';

async function micFile(file) {
  const parts = [Buffer.alloc(16000 * 2)];
  for (const [name, gap] of TURNS) { const wav = await readFile(path.join(audioDir, name + '.wav')); parts.push(wav.subarray(44), Buffer.alloc(Math.round(gap * 16000) * 2)); }
  const data = Buffer.concat(parts), head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8); head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  await writeFile(file, Buffer.concat([head, data]));
  return data.length / 32000;
}

const work = await mkdtemp(path.join(os.tmpdir(), 'nezuko-call-real-')), configPath = path.join(work, 'config.env');
let app = null, browser = null, redact = text => text;
try {
  await copyFile(process.env.NEZUKO_EVAL_CONFIG || DESKTOP_CONFIG, configPath);
  await appendFile(configPath, '\nPERSONA=human\nVOICE=on\nVOICE_INPUT=on\nVOICE_AUTO=chat\nGREETING=off\nMEMORY=off\nDIARY=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nGIFTS=off\nWEATHER=off\nREMINDERS=off\n');
  const config = await readConfig(configPath); redact = createRedactor([config.apiKey]);
  if (config.provider !== 'siliconflow') throw new Error('打电话要用硅基流动，桌面的 config.env 现在接的是 ' + config.providerName);
  await mkdir(outDir, { recursive: true });
  const seconds = await micFile(path.join(work, 'mic.wav'));
  const data = path.join(work, 'data');
  app = createNezukoServer({ configPath, indexPath, dbPath: path.join(data, 'history.sqlite'), appDbPath: path.join(data, 'app.sqlite'), uploadsDir: path.join(data, 'uploads') });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
  const url = `http://127.0.0.1:${app.address().port}`, session = await browserSession(app);
  browser = await launch({ extraArgs: [...fakeMicFile(path.join(work, 'mic.wav')), ...AUTOPLAY_FLAGS] });
  await putSessionCookie(browser.cdp, url, session);
  const issues = [], page = await openPage(browser.cdp, { width: 1280, height: 800, issues });
  await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready', 30000);
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(500);
  const reason = await page.evaluate(`${snap}.call.reason`);
  if (reason) throw new Error('打不了电话：' + reason);
  const r = await page.evaluate(`(r=>({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}))(document.querySelector('#call-button').getBoundingClientRect())`);
  await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...r }); await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: 1 }); await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: 1 });
  console.log(`接通了。假麦克风一圈 ${seconds.toFixed(1)} 秒，放 ${TURNS.length} 句。`);
  // 每 100 毫秒看一次：状态变了就记下来（看得出打断）。
  const timeline = [], started = Date.now(); let last = '';
  while (Date.now() - started < (seconds + 8) * 1000) {
    const now = await page.evaluate(`(c=>({phase:c.phase,sent:c.sent,heard:c.heard,speaking:${snap}.voice.speaking,responding:${snap}.responding,level:c.level,you:c.you}))(${snap}.call)`);
    const key = `${now.phase}|${now.speaking}|${now.sent}|${now.responding}`;
    if (key !== last) { timeline.push({ t: Date.now() - started, ...now }); last = key; console.log(((Date.now() - started) / 1000).toFixed(1), now.phase, now.speaking ? '她在说' : '', now.responding ? '在写' : '', now.sent, now.you); }
    await delay(100);
  }
  await writeFile(path.join(outDir, 'call-real-1280.png'), encodePng(await page.screenshot()));
  const call = await page.evaluate(`${snap}.call`), messages = await page.evaluate(`${snap}.messages.map(m=>({role:m.role,status:m.status,content:String(m.content).slice(0,160),note:String(m.note||m.error||'').slice(0,200)}))`);
  await page.evaluate('window.NezukoApp.hangUp();true');
  const usage = await app.usage.report(), today = Object.fromEntries(usage.rows.map(row => [row.id, row.today]));
  const cost = usage.rows.reduce((sum, row) => sum + (row.today?.cost || 0), 0);
  const rounds = call.rounds.map((round, index) => ({ n: index + 1, text: round.text, spoke: round.seconds, heardMs: round.heardAt ? round.heardAt - round.saidAt : null, replyMs: round.voiceAt && round.sentAt ? round.voiceAt - round.sentAt : null, totalMs: round.voiceAt ? round.voiceAt - round.saidAt : null }));
  const result = { at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), rounds, timeline, messages, cost: Math.round(cost * 10000) / 10000, usage: today, issues };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  await writeFile(path.join(outDir, `${stamp}.json`), redact(JSON.stringify(result, null, 2)) + '\n');
  console.log('\n| 轮 | 你说的（认出来的） | 说了几秒 | 你说完 → 认出来 | 发出去 → 她开口 | 你说完 → 她开口 |\n| --- | --- | --- | --- | --- | --- |');
  for (const row of rounds) console.log(`| ${row.n} | ${row.text} | ${row.spoke} | ${row.heardMs ?? '—'} 毫秒 | ${row.replyMs ?? '—'} 毫秒 | ${row.totalMs ?? '—'} 毫秒 |`);
  console.log('\n她说的：'); for (const row of messages.filter(m => m.role === 'assistant')) console.log(`  [${row.status}] ${redact(row.content).replace(/\s+/g, ' ')}${row.note ? '（' + redact(row.note) + '）' : ''}`);
  console.log(`\n这 ${result.seconds} 秒按标价约 ${result.cost} 元；控制台问题 ${issues.length} 个。结果：${path.relative(backend, path.join(outDir, `${stamp}.json`))}`);
} catch (error) {
  console.error('出错：' + redact(String(error?.stack || error)));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (app?.listening) { app.closeAllConnections?.(); await new Promise(resolve => app.close(resolve)); await app.historyClosed; }
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
