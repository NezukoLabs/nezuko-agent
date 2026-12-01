// 打电话的浏览器验收（无头 Chrome + ui-acceptance-fixture 的假语音服务；2026-10-10）。Chrome 的假麦克风（fakeMicFile）一直循环放一段
// “安静 1 秒 — 说 1.2 秒 — 安静 4.2 秒 — 说 1.2 秒 — 安静 6 秒”的录音（说话是一个个音高、长短都在变的音节；假的语音合成放得很小声，见下面），假的识别回 control.listenText，模拟模型按
// control.replies 依次回话，假的语音合成按字数回一段声音（每字约 0.12 秒）。检查：
// - 工具区的“打电话”（1280）、手机上右边那排里的 📞（390）；点了接通，状态、时长、静音、挂断都在，输入框和快捷回复收起来；
// - 自动分段：说完的一段编成 WAV 交给 /api/voice/listen?for=call（用 CALL_INPUT_MODEL），认出来的字当一条消息发进这段对话，系统提示里有“在打电话”；
//   她的回复念出来（“自动念出来”关着也念），字幕写着你说的和她说的；每一轮记下你说完、认出来、发出去、她开口的时刻；
// - 打断：她说话时你开口，她马上停下（这一条后面的不再念），接着听你说；她说话时通话栏有“打断她”，点一下也马上停下；
// - 发出去 12 秒她还没开口（模型服务卡住）：提示一句，回到“在听”，她后来开口照样念；
// - 静音时整整一圈录音都不发；挂断（按钮、Esc、换对话、换成鬼时期）以后放开麦克风，输入框回来；
// - 鬼时期按钮灰掉，点了说“换成人类时期再打”；她的声音关着时点了说明，“去打开”跳到设置里那一项；中转站（没有语音接口）灰掉，“去换服务商”；
// - 390 宽：通话栏在屏幕里，不横着滚；录音没有写到磁盘；控制台没有报错。截图放在 test/tmp/browser/call/。
// 用法：npm run acceptance -- call（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir, fakeMicFile, AUTOPLAY_FLAGS } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()', call = `${snap}.call`;
const LOOP_MS = 13600;
// 假麦克风里“说话”的声音：一个个音节，长 160 到 260 毫秒、中间空 30 毫秒，音高在 180 到 260 Hz 之间换（带两个泛音），响度也一起一伏。
// 一成不变的合成音会被 Chrome 的降噪在一秒左右当成噪音压掉，像说话一样一直在变的不会。
function voiceLike(seconds) {
  const rate = 16000, count = Math.round(seconds * rate), data = Buffer.alloc(count * 2);
  for (let at = 0, syllable = 0; at < count; syllable++) {
    const length = Math.round((0.16 + 0.025 * ((syllable * 7) % 5)) * rate), pitch = 180 + (syllable * 37) % 80, loud = 0.3 + 0.05 * ((syllable * 3) % 4);
    for (let i = 0; i < length && at + i < count; i++) {
      const t = i / rate, edge = Math.min(1, t / 0.02, (length - i) / rate / 0.02, (count - at - i) / rate / 0.02);
      const wave = Math.sin(2 * Math.PI * pitch * t) * 0.6 + Math.sin(4 * Math.PI * pitch * t) * 0.3 + Math.sin(6 * Math.PI * pitch * t) * 0.15;
      data.writeInt16LE(Math.round(wave * loud * edge * 32767), (at + i) * 2);
    }
    at += length + Math.round(0.03 * rate);
  }
  return data;
}
// 假麦克风的录音：16 kHz 单声道，[类型, 秒] 一段一段接起来。
function pattern(parts) {
  const data = Buffer.concat(parts.map(([kind, seconds]) => kind === 'tone' ? voiceLike(seconds) : Buffer.alloc(Math.round(seconds * 16000) * 2)));
  const head = Buffer.alloc(44); head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8); head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const micFile = path.join(outDir, 'fake-mic.wav');
await writeFile(micFile, pattern([['silence', 1.0], ['tone', 1.2], ['silence', 4.2], ['tone', 1.2], ['silence', 6.0]]));
const LONG_REPLY = '你回来啦！今天辛苦了，快坐下歇一歇。我给你倒杯热茶，你慢慢跟我说说今天都发生了什么吧。我一直在这里听着呢，不着急，想到哪儿说到哪儿就好。';

const fixtures = [];
let browser = null;
try {
  const fixture = await createUiAcceptanceFixture({ voice: true, configExtra: 'VOICE=on\nVOICE_AUTO=off\nCALL_INPUT_MODEL=Qwen/Qwen3-ASR-1.7B' }); fixtures.push(fixture);
  const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
  browser = await launch({ extraArgs: [...fakeMicFile(micFile), ...AUTOPLAY_FLAGS] }); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  const open = async (width, height, { mobile = width < 500 } = {}) => {
    const issues = [], page = await openPage(cdp, { width, height, mobile, issues }); page.issues = issues; page.mobile = mobile;
    await page.navigate(fixture.url);
    await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready', 20000);
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(400);
    return page;
  };
  const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
  // 真的点一下（给浏览器一个用户手势，声音才能放）：鼠标，手机上是手指。
  const tap = async (page, selector) => {
    const r = await page.evaluate(`(r=>({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
    if (page.mobile) { await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [r] }); await delay(40); await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
    else { await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...r }); await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: 1 }); await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: 1 }); }
    await delay(150);
  };
  const state = page => page.evaluate(`(c=>({phase:c.phase,muted:c.muted,sent:c.sent,heard:c.heard,you:c.you,her:c.her,ended:c.ended,speaking:${snap}.voice.speaking,panel:c.panel,button:c.button,notice:c.notice,kind:c.kind,reason:c.reason}))(${call})`);
  const layout = page => page.evaluate(`(()=>{const box=s=>{const e=document.querySelector(s);if(!e||e.hidden||getComputedStyle(e).display==='none')return null;const r=e.getBoundingClientRect();return {left:Math.round(r.left),right:Math.round(r.right),top:Math.round(r.top),bottom:Math.round(r.bottom)};};
    return {panel:box('#call-panel'),form:box('#chat-form'),quick:box('#quick-replies'),button:box('#call-button'),side:box('#call-side'),scroll:document.documentElement.scrollWidth,width:innerWidth};})()`);

  // ---- 1. 1280：接通、自动分段、发出去、念出来、打断 ----
  {
    const page = await open(1280, 800);
    // 她的声音小声放：Chrome 的回声消除在同一个页面大声放着声音时会把麦克风压低（真的外放、真的说话时会留着你的声音），这里量的是打断的规矩本身。
    await control({ speechQuiet: true, listenText: '<|zh|><|NEUTRAL|>我回来啦。', replies: [LONG_REPLY, '嗯嗯，你说，我在听。', '好呀。', '好呀。', '好呀。', '好呀。'] });
    const idle = await state(page), before = await layout(page);
    check('1280: 打电话 sits in the tools row, ready to use', idle.phase === 'idle' && idle.button.id === 'call-button' && !idle.button.disabled && before.button && !before.side && idle.reason === '', { idle, before });
    await tap(page, '#call-button');
    await page.waitFor(`${call}.phase==='listening'||${call}.phase==='hearing'`, 'connected', 8000).catch(() => {});
    const on = await state(page), during = await layout(page);
    check('1280: once connected the call bar shows how it goes, how long, mute and hang up; the input box and quick replies are folded away', ['listening', 'hearing'].includes(on.phase) && !on.panel.hidden && /在听/.test(on.panel.state) && /^0:0\d$/.test(on.panel.time) && during.panel && !during.form && !during.quick && on.button.pressed, { on, during });
    // 第一段：你说完 → 认字 → 发出去 → 她念。
    await page.waitFor(`${call}.sent>=1`, 'the first turn sent', 12000).catch(() => {});
    await page.waitFor(`${call}.phase==='speaking'&&${snap}.voice.speaking`, 'her voice', 10000).catch(() => {});
    const first = await state(page), stats1 = fixture.stats();
    check('1280: when you stop, what you said is recognized with the call model and sent into the conversation', first.sent >= 1 && first.you === '我回来啦。' && stats1.listen.length >= 1 && stats1.listen.every(row => row.model === 'Qwen/Qwen3-ASR-1.7B' && row.fileType === 'audio/wav' && row.bytes > 32000) && (await page.evaluate(`${snap}.messages.some(m=>m.role==='user'&&m.content==='我回来啦。')`)), { first, listen: stats1.listen });
    check('1280: that turn tells her she is on the phone', stats1.upstream.length >= 1 && stats1.upstream.every(row => row.call === true), stats1.upstream.map(row => row.call));
    check('1280: she speaks her reply even with 自动念出来 off, and the captions show both sides', first.phase === 'speaking' && first.speaking && stats1.speechCount >= 1 && first.her.startsWith('你回来啦！'), { phase: first.phase, speaking: first.speaking, her: first.her, speech: stats1.speechCount });
    await shot(page, 'speaking-1280.png');
    // 她还在说，你开口：马上停下，听你说；这一条后面的不再念。
    await control({ listenText: '<|zh|>等一下，我先说。' });
    const spokenBefore = fixture.stats().speechCount;
    await page.waitFor(`${call}.phase==='hearing'`, 'you speak over her', 9000).catch(() => {});
    await delay(300);
    const barge = await state(page);
    check('1280: when you speak while she talks, her voice stops at once and she listens', barge.phase === 'hearing' && !barge.speaking, barge);
    await page.waitFor(`${call}.sent>=2`, 'the second turn sent', 10000).catch(() => {});
    await page.waitFor(`${call}.phase==='speaking'||${call}.phase==='listening'`, 'her second reply', 10000).catch(() => {});
    await delay(1500);
    const second = await state(page), speech = fixture.stats().speech.map(row => row.input);
    check('1280: the rest of the reply she was saying is not read any more; your words go out and she answers them', second.sent >= 2 && second.you === '等一下，我先说。' && !speech.slice(spokenBefore).some(text => LONG_REPLY.slice(20).includes(text)) && speech.some(text => text.includes('你说，我在听')), { second, speech });
    // 每一轮：你说完、认出来、发出去、她开口的时刻。
    const rounds = await page.evaluate(`${call}.rounds`);
    check('1280: each turn keeps when you finished, when it was recognized and sent, and when she began to speak', rounds.length >= 2 && rounds.slice(0, 2).every(row => row.saidAt > 0 && row.heardAt >= row.saidAt && row.sentAt >= row.heardAt && row.voiceAt >= row.sentAt), rounds);
    console.log('mock rounds, you finished → she began (ms):', JSON.stringify(rounds.filter(row => row.voiceAt).map(row => row.voiceAt - row.saidAt)));
    // 静音：整整一圈录音都不发。
    await tap(page, '#call-mute');
    const muted = await state(page), sentMuted = muted.sent;
    check('1280: 静音 says so on the call bar', muted.muted && muted.panel.state === '静音中', muted);
    await delay(LOOP_MS + 1000);
    const still = await state(page);
    check('1280: while muted nothing you say is sent, for a whole round of the recording', still.muted && still.sent === sentMuted, { before: sentMuted, after: still.sent });
    await tap(page, '#call-mute');
    check('1280: 取消静音 listens again', !(await state(page)).muted);
    // 挂断：按钮。
    await tap(page, '#call-hangup');
    const off = await state(page), after = await layout(page);
    check('1280: 挂断 ends the call: the microphone is let go, the bar goes and the input box comes back', off.phase === 'idle' && off.ended === 'button' && off.panel.hidden && !after.panel && after.form && !off.button.pressed, { off, after });
    const sentAfter = off.sent; await delay(4000);
    check('1280: after hanging up nothing more is sent', (await state(page)).sent === sentAfter && fixture.stats().listen.length === (await page.evaluate(`${call}.heard`)));
    // Esc 挂断。
    await tap(page, '#call-button'); await page.waitFor(`${call}.phase!=='idle'&&${call}.phase!=='starting'`, 'connected again', 8000).catch(() => {});
    await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await delay(200);
    const escaped = await state(page);
    check('1280: Esc hangs up', escaped.phase === 'idle' && escaped.ended === 'escape', escaped);
    // 换对话挂断。
    const other = await page.evaluate(`${snap}.sessionId`);
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(300);
    await tap(page, '#call-button'); await page.waitFor(`${call}.phase!=='idle'&&${call}.phase!=='starting'`, 'connected again', 8000).catch(() => {});
    await page.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(other)});true`); await delay(500);
    const switched = await state(page);
    check('1280: switching to another conversation hangs up', switched.phase === 'idle' && switched.ended === 'switch', switched);
    // 换成鬼时期：挂断，按钮灰掉，点了说为什么。
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(300);
    await tap(page, '#call-button'); await page.waitFor(`${call}.phase!=='idle'&&${call}.phase!=='starting'`, 'connected again', 8000).catch(() => {});
    await page.evaluate(`window.NezukoApp.setPersona('demon')`); await page.waitFor(`${snap}.persona==='demon'`, 'demon', 8000).catch(() => {}); await delay(300);
    const demon = await state(page);
    check('1280: switching to the demon portrait hangs up, and the button is greyed with the reason', demon.phase === 'idle' && demon.ended === 'persona' && demon.button.disabled && /换成人类时期再打/.test(demon.button.title), demon);
    await tap(page, '#call-button');
    const demonTap = await state(page);
    check('1280 demon: a click only says 换成人类时期再打', demonTap.phase === 'idle' && demonTap.kind === 'demon' && /换成人类时期再打/.test(await page.evaluate(`document.querySelector('#call-note').textContent`)), demonTap);
    await page.evaluate(`window.NezukoApp.setPersona('human')`); await page.waitFor(`${snap}.persona==='human'`, 'human', 8000).catch(() => {}); await delay(300);
    // 她的声音关着：点了说明，“去打开”跳到设置里那一项。
    await page.evaluate('window.NezukoApp.setVoiceEnabled(false)'); await page.waitFor(`${snap}.voice.enabled===false`, 'voice off', 8000).catch(() => {});
    await tap(page, '#call-button');
    const voiceOff = await state(page);
    check('1280 with her voice off: a click says why and does not connect', voiceOff.phase === 'idle' && voiceOff.kind === 'voiceOff' && /她的声音/.test(voiceOff.notice), voiceOff);
    await tap(page, '#call-note .call-jump'); await delay(500);
    const place = await page.evaluate(`({open:document.querySelector('#connection-settings').open,page:${snap}.memory.page,revealed:${snap}.settings.revealed})`);
    check('1280: 去打开 opens Settings at her voice switch', place.open && place.page === 'her' && place.revealed === '#setting-VOICE', place);
    await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(300);
    await page.evaluate('window.NezukoApp.setVoiceEnabled(true)'); await page.waitFor(`${snap}.voice.enabled===true`, 'voice on', 8000).catch(() => {});
    // 模型服务卡住：发出去 12 秒她还没开口，提示一句，回到“在听”；她后来开口照样念。
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(300);
    await control({ listenText: '<|zh|>WAIT_PROBE 你在吗？', waitMs: 15000, replies: [] });
    await tap(page, '#call-button');
    await page.waitFor(`${call}.sent>=1`, 'the turn sent', 15000).catch(() => {});
    await tap(page, '#call-mute');
    const waiting = await state(page);
    await page.waitFor(`${call}.kind==='slow'`, 'the slow note', 16000).catch(() => {});
    const slow = await state(page);
    check('1280: when she has not begun 12 seconds after it went out, the bar says the line is bad and listens again', waiting.phase === 'thinking' && slow.kind === 'slow' && /信号好像不太好/.test(slow.notice) && slow.phase === 'listening', { waiting: waiting.phase, slow });
    await page.waitFor(`${snap}.voice.speaking`, 'her late voice', 12000).catch(() => {});
    check('1280: when her late reply comes, she still speaks it', await page.evaluate(`${snap}.voice.speaking&&${call}.phase==='speaking'`));
    await tap(page, '#call-hangup');
    check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }

  // ---- 2. 390：手机上右边那排里的 📞，通话栏在屏幕里 ----
  {
    const page = await open(390, 844);
    await control({ listenText: '<|zh|>手机上也能打。', replies: ['嗯嗯，听得到。手机上也一样，你说完我就听见了，想说什么都可以慢慢说，我一直都在这里陪着你，不着急。'] });
    const idle = await state(page), before = await layout(page);
    check('390: on a phone the call is the 📞 in the row above the input box; the tools row has no room for it', idle.button.id === 'call-side' && before.side && !before.button && !idle.button.disabled, { button: idle.button, before });
    // 2026-10-12 修过：📞 只有按下和灰掉时的样子，平时是浏览器默认的灰色方块。现在和同一排的猜拳一个样子：圆角、底色、细边。
    const looks = await page.evaluate(`(()=>{const look=s=>{const c=getComputedStyle(document.querySelector(s));return {radius:c.borderTopLeftRadius,background:c.backgroundColor,border:c.borderTopWidth+' '+c.borderTopStyle+' '+c.borderTopColor};};return {call:look('#call-side'),rps:look('#rps-toggle')};})()`);
    check('390: the 📞 looks like its neighbours in that row (round, same background and border), not a grey square', JSON.stringify(looks.call) === JSON.stringify(looks.rps), looks);
    await shot(page, 'call-idle-390.png');
    await tap(page, '#call-side');
    await page.waitFor(`${call}.sent>=1`, 'a turn on the phone', 15000).catch(() => {});
    await page.waitFor(`${call}.phase==='speaking'`, 'her voice on the phone', 10000).catch(() => {});
    const on = await state(page), during = await layout(page);
    check('390: the call bar fits the screen and nothing scrolls sideways', on.sent >= 1 && during.panel && during.panel.left >= 0 && during.panel.right <= 390 && during.scroll <= 390, { on: { phase: on.phase, sent: on.sent }, during });
    await shot(page, 'call-390.png');
    const cut = await page.evaluate(`({shown:!document.querySelector('#call-cut').hidden,speaking:${snap}.voice.speaking})`);
    await tap(page, '#call-cut'); await delay(200);
    const cutDone = await state(page);
    check('390: while she speaks the call bar has 打断她, and a tap stops her at once and listens', cut.shown && cut.speaking && !cutDone.speaking && cutDone.phase === 'listening' && (await page.evaluate(`${call}.cut`)) === 1 && (await page.evaluate(`document.querySelector('#call-cut').hidden`)), { cut, after: cutDone });
    await tap(page, '#call-hangup');
    check('390: 挂断 works on the phone too', (await state(page)).phase === 'idle');
    check('390: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  const uploads = await readdir(path.join(fixture.dir, 'data', 'uploads')).catch(() => []);
  check('the recordings never reach the disk (no uploads)', uploads.length === 0, uploads);

  // ---- 3. 中转站：没有语音接口，灰掉 ----
  {
    const relay = await createUiAcceptanceFixture(); fixtures.push(relay); await relay.signIn(cdp);
    const issues = [], page = await openPage(cdp, { width: 1280, height: 800, issues });
    await page.navigate(relay.url); await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'relay ready', 20000);
    const greyed = await state(page);
    check('on a relay the button is greyed and says to switch to SiliconFlow', greyed.button.disabled && greyed.reason === 'provider' && /硅基流动/.test(greyed.button.title), greyed.button);
    await page.evaluate(`document.querySelector('#call-button').click();true`); await delay(200);
    const note = await page.evaluate(`({text:document.querySelector('#call-note').textContent,jump:document.querySelector('#call-note .call-jump')?.textContent||''})`);
    check('on a relay a click says why, with 去换服务商', /硅基流动/.test(note.text) && note.jump === '去换服务商' && (await state(page)).phase === 'idle', note);
    check('relay: no console errors or warnings', issues.length === 0, issues.join(' | '));
    await page.close();
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
