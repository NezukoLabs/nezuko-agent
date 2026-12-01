// Headless Chrome (CDP) acceptance: voice input, hold the button and talk (2026-10-09). No real API request is made: Chrome's fake
// microphone (FAKE_MIC_FLAGS, allowed without asking) plays a WAV tone, and the fixture's fake speech service turns any recording into
// <|zh|><|HAPPY|>今天天气真好。😊. Checked: the 说话 button in the tools row and the switches in Settings; holding it records (time and level in a
// line above the box, she listens) and letting go puts the clean text at the cursor without sending; a click starts and a second click
// ends, by mouse, by keyboard and by touch on a phone; Esc cancels; under half a second is not sent; it ends by itself at the longest;
// 说完直接发送 sends it; starting to record stops her voice; her line instead of the browser's English for no microphone, no permission,
// the network down, a failing speech service and nothing heard; on a page that is not a secure address and on a relay the button is greyed
// and says why; switched off it is gone; the recording never reaches the disk or the uploads; no console errors.
// Usage: npm run acceptance -- voice-input (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir, fakeMicFile } from './cdp-lib.mjs';
import { createUiAcceptanceFixture, toneWav } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()', mic = `${snap}.mic`;
const HEARD = '今天天气真好。';
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const micFile = path.join(outDir, 'fake-mic.wav');
await writeFile(micFile, toneWav(4));

async function ready(cdp, fixture, { width = 1280, height = 900, mobile = false, insecure = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; page.mobile = mobile;
  if (insecure) await page.s('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window,'isSecureContext',{configurable:true,get:()=>false});` });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(300);
  return page;
}
const centre = page => page.evaluate(`(()=>{const r=document.querySelector('#mic-button').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
async function press(page) {
  const { x, y } = await centre(page);
  if (page.mobile) await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  else { await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); }
}
async function release(page) {
  const { x, y } = await centre(page);
  if (page.mobile) await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  else await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
const click = async page => { await press(page); await delay(80); await release(page); };
// A key press as a person does it (Enter carries its text, which is what makes a focused button click).
const key = async (page, name, code, keyCode) => { const text = name === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}; await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: keyCode, ...text }); await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode }); };
const idle = (page, label, timeout = 10000) => page.waitFor(`${mic}.phase==='idle'`, label, timeout);
const draft = (page, text, caret) => page.evaluate(`(()=>{const f=document.querySelector('#prompt');window.NezukoApp.setDraft(${JSON.stringify(text)});f.focus();f.setSelectionRange(${caret},${caret});return true;})()`);
const box = page => page.evaluate(`(()=>{const f=document.querySelector('#prompt');return {value:f.value,caret:f.selectionStart};})()`);
const note = page => page.evaluate(`({text:document.querySelector('#mic-note').textContent,shown:!document.querySelector('#mic-status').hidden,details:!!document.querySelector('#mic-note details'),open:!!document.querySelector('#mic-note details')?.open})`);

const fixtures = [];
let browser = null;
try {
  browser = await launch({ extraArgs: fakeMicFile(micFile) });
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ voice: true, configExtra: 'VOICE=on\nVOICE_AUTO=off' }); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture);

  // 1. The button and the switches.
  const button = await page.evaluate(`(()=>{const b=document.querySelector('#mic-button');return {hidden:b.hidden,disabled:b.getAttribute('aria-disabled'),label:b.textContent,after:b.previousElementSibling?.id,tools:b.parentElement.className};})()`);
  check('“说话” sits in the tools row after 上传文件, ready to use', !button.hidden && button.disabled === 'false' && button.label === '说话' && button.after === 'upload-button' && button.tools === 'web-tools', button);
  await page.evaluate('window.NezukoApp.openSettings();true'); await delay(400);
  const switches = await page.evaluate(`({on:document.querySelector('#setting-VOICE_INPUT').checked,send:document.querySelector('#setting-VOICE_INPUT_SEND').checked,model:document.querySelector('#setting-VOICE_INPUT_MODEL').value,disabled:document.querySelector('#setting-VOICE_INPUT').disabled})`);
  check('Settings: 语音输入 on, 说完直接发送 off, the speech model SenseVoiceSmall', switches.on && !switches.send && switches.model === 'FunAudioLLM/SenseVoiceSmall' && !switches.disabled, switches);
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);

  // 2. Hold to talk: time and level above the box, she listens; let go: the clean text at the cursor, nothing sent.
  await draft(page, '前面后面', 2);
  const messagesBefore = await page.evaluate(`${snap}.messages.length`);
  await press(page);
  await page.waitFor(`${mic}.phase==='recording'`, 'recording', 8000);
  const rows = [];
  for (let n = 0; n < 30; n++) { rows.push(await page.evaluate(`(m=>({elapsed:m.elapsed,level:m.level,label:m.button.label,shown:!document.querySelector('#mic-live').hidden,time:document.querySelector('#mic-time').textContent,listen:document.querySelector('#character-canvas').dataset.listen||'',state:document.querySelector('#character-canvas').dataset.state,note:document.querySelector('#follow-note').textContent}))(${mic})`)); await delay(50); }
  await shot(page, 'voice-input-recording-1280.png');
  await release(page);
  await idle(page, 'transcribed');
  check('while held: a line with how long (0:01 / 1:00) and how loud, the button says 松开结束', rows.every(row => row.shown && row.label === '松开结束') && rows.at(-1).elapsed > rows[0].elapsed && rows.some(row => row.level > 0.02) && /^0:0\d \/ 1:00$/.test(rows.at(-1).time), { first: rows[0], last: rows.at(-1), level: Math.max(...rows.map(row => row.level)) });
  check('…and she listens (data-state listen, her status line)', rows.some(row => row.listen === 'on' && row.state === 'listen') && rows.some(row => row.note === '我在听，你慢慢说'), [...new Set(rows.map(row => row.state))]);
  let typed = await box(page);
  check('let go: the clean text goes in at the cursor (marks and emoji removed), the cursor after it', typed.value === '前面' + HEARD + '后面' && typed.caret === 2 + HEARD.length, typed);
  check('…and nothing is sent', await page.evaluate(`${snap}.messages.length`) === messagesBefore);
  let request = fixture.stats().listen.at(-1);
  check('the recording went to the speech service as webm, with SenseVoiceSmall and the key', fixture.stats().listenCount === 1 && request.model === 'FunAudioLLM/SenseVoiceSmall' && request.fileType === 'audio/webm' && request.bytes > 1000 && request.authorization, request);
  check('after it: the microphone is let go and she stops listening', await page.evaluate(`document.querySelector('#character-canvas').dataset.listen===''&&document.querySelector('#mic-status').hidden`));

  // 3. Click to start, click to end: by mouse (a short press), and by keyboard (Enter).
  await draft(page, '', 0);
  await click(page);
  await page.waitFor(`${mic}.phase==='recording'`, 'recording by click', 8000); await delay(900);
  check('a short click starts and keeps recording; the button says 说完了', await page.evaluate(`${mic}.phase==='recording'&&${mic}.mode==='toggle'&&${mic}.button.label==='说完了'`));
  await click(page); await idle(page, 'clicked twice');
  check('a second click ends it and the text comes in', (await box(page)).value === HEARD, await box(page));
  await draft(page, '', 0);
  await page.evaluate(`document.querySelector('#mic-button').focus();true`);
  await key(page, 'Enter', 'Enter', 13);
  await page.waitFor(`${mic}.phase==='recording'`, 'recording by keyboard', 8000); await delay(900);
  await key(page, 'Enter', 'Enter', 13); await idle(page, 'keyboard ends');
  check('by keyboard: Enter starts, Enter again ends, the text comes in', (await box(page)).value === HEARD, await box(page));

  // 4. Esc cancels; under half a second is not sent; at the longest it ends by itself.
  await draft(page, '不变', 2);
  let count = fixture.stats().listenCount;
  await click(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording to cancel', 8000); await delay(600);
  await key(page, 'Escape', 'Escape', 27); await idle(page, 'cancelled');
  check('Esc cancels: nothing sent, the box unchanged, she says so', fixture.stats().listenCount === count && (await box(page)).value === '不变' && (await note(page)).text === '好，这段不要了。', await note(page));
  await click(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording briefly', 8000); await delay(150);
  await click(page); await idle(page, 'too short');
  check('under half a second is not sent: she did not catch it', fixture.stats().listenCount === count && (await note(page)).text === '太短啦，我没听清……按住说完再松开哦。', await note(page));
  await page.evaluate('window.NezukoApp.setMicMax(1500)');
  await draft(page, '', 0);
  await click(page);
  await page.waitFor(`${mic}.phase==='recording'`, 'recording to the end', 8000);
  await page.waitFor(`${mic}.phase==='idle'&&${mic}.heard.length>=4`, 'ends by itself', 8000).catch(() => {});
  check('at the longest it ends by itself and the text comes in (60 s; 1.5 s here)', (await box(page)).value === HEARD && fixture.stats().listenCount === count + 1, { box: await box(page), max: await page.evaluate(`${mic}.maxMs`) });
  await page.evaluate('window.NezukoApp.setMicMax(60000)');

  // 5. 说完直接发送: sent at once.
  await page.evaluate(`window.NezukoApp.setVoiceInputSend(true).then(()=>true)`);
  await draft(page, '', 0);
  const before = await page.evaluate(`${snap}.messages.length`);
  await press(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording to send', 8000); await delay(800); await release(page);
  await page.waitFor(`(x=>x.messages.length===${before + 2}&&x.messages.at(-1).status==='done')(${snap})`, 'sent', 15000).catch(() => {});
  const sent = await page.evaluate(`(x=>({count:x.messages.length,user:x.messages.filter(m=>m.role==='user').at(-1)?.content,box:document.querySelector('#prompt').value}))(${snap})`);
  check('说完直接发送: what was heard is sent right away', sent.count === before + 2 && sent.user === HEARD && sent.box === '', sent);
  await page.evaluate(`window.NezukoApp.setVoiceInputSend(false).then(()=>true)`);

  // 6. Starting to record stops her voice.
  await page.evaluate(`window.NezukoApp.speakMessage(${snap}.messages.filter(m=>m.role==='assistant').at(-1).id)`);
  await page.waitFor(`${snap}.voice.speaking===true`, 'she speaks', 8000);
  await click(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording over her voice', 8000);
  check('starting to record stops her voice at once', await page.evaluate(`${snap}.voice.current===null`));
  await key(page, 'Escape', 'Escape', 27); await idle(page, 'cancelled again');

  // 7. Her words instead of the browser's: nothing heard, a failing speech service, no permission, no microphone, the network down.
  await draft(page, '', 0);
  await control(fixture, { listenText: '<|nospeech|>😊' });
  await press(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording silence', 8000); await delay(700); await release(page); await idle(page, 'nothing heard');
  check('nothing heard: she says so and the box stays empty', (await note(page)).text === '我没听清你说了什么……再说一次好吗？' && (await box(page)).value === '', await note(page));
  await control(fixture, { listenText: '<|zh|><|HAPPY|>今天天气真好。😊', listenFail: 503 });
  const issuesBefore = page.issues.length;
  await press(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording to fail', 8000); await delay(700); await release(page); await idle(page, 'failed');
  let said = await note(page);
  check('the speech service fails: her line, the details folded', said.text.startsWith('耳朵好像出了点问题……详细信息在这里。') && said.details && !said.open && (await box(page)).value === '', said);
  page.issues.splice(issuesBefore, page.issues.length, ...page.issues.slice(issuesBefore).filter(issue => !/status of 502[\s\S]*\/api\/voice\/listen/.test(issue)));
  await control(fixture, { listenFail: 0 });
  const fake = (name, message) => page.evaluate(`navigator.mediaDevices.getUserMedia=()=>Promise.reject(new DOMException(${JSON.stringify(message)},${JSON.stringify(name)}));true`);
  await fake('NotAllowedError', 'Permission denied');
  await click(page); await idle(page, 'denied');
  check('no permission: she asks for it in her words, not the browser’s English', (await note(page)).text === '你还没让我用麦克风……在浏览器地址栏左边的小图标里允许一下就好。' && !/Permission|denied/i.test((await note(page)).text), await note(page));
  await fake('NotFoundError', 'Requested device not found');
  await click(page); await idle(page, 'no mic');
  check('no microphone: she says she could not find one', (await note(page)).text === '我没找到麦克风……插好麦克风再试一次吧。', await note(page));
  await page.evaluate(`delete navigator.mediaDevices.getUserMedia;window.__fetch=window.fetch;window.fetch=(url,init)=>String(url).includes('/api/voice/listen')?Promise.reject(new TypeError('Failed to fetch')):window.__fetch(url,init);true`);
  await press(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording without network', 8000); await delay(700); await release(page); await idle(page, 'network down');
  check('the network down: she says she did not hear it', (await note(page)).text.startsWith('网好像断了，没听到你说的话……'), await note(page));
  await page.evaluate('window.fetch=window.__fetch;true');

  // 8. The recording is never kept: nothing in the data folder, nothing uploaded.
  // (data/voice-cache holds her own voice from step 6, not your recordings.)
  const files = (await readdir(fixture.dir, { recursive: true })).map(String), audio = files.filter(name => /\.(webm|ogg|wav|m4a|mp4|opus)$/i.test(name) && !/voice-cache/.test(name));
  check('the recordings never reached the disk or the uploads', !audio.length && !fixture.stats().api['POST /api/uploads'], { audio, uploads: fixture.stats().api['POST /api/uploads'] || 0 });
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));

  // 9. Switched off: no button.
  await page.evaluate(`window.NezukoApp.setVoiceInputEnabled(false).then(()=>true)`); await delay(200);
  check('switched off in Settings: the button is gone', await page.evaluate(`document.querySelector('#mic-button').hidden`));
  await page.evaluate(`window.NezukoApp.setVoiceInputEnabled(true).then(()=>true)`); await delay(200);
  await page.close();

  // 10. A page that is not on a secure address: the button is greyed and says why; a click explains, the microphone is not asked for.
  page = await ready(cdp, fixture, { insecure: true });
  const insecure = await page.evaluate(`(b=>({disabled:b.getAttribute('aria-disabled'),title:b.title}))(document.querySelector('#mic-button'))`);
  await page.evaluate(`window.__asked=0;const g=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=c=>{window.__asked++;return g(c);};true`);
  await click(page); await delay(200);
  check('not a secure address: greyed, says why, and a click explains without asking for the microphone', insecure.disabled === 'true' && /不是在安全的地址上打开/.test(insecure.title) && /不是在安全的地址上打开/.test((await note(page)).text) && await page.evaluate('window.__asked') === 0, insecure);
  await page.close();

  // 11. Phone width: the button fits the tools row; hold with a finger.
  page = await ready(cdp, fixture, { width: 390, height: 844, mobile: true });
  const phone = await page.evaluate(`(()=>{const b=document.querySelector('#mic-button').getBoundingClientRect(),send=document.querySelector('#send').getBoundingClientRect();
    const tools=[...document.querySelectorAll('#chat-form .web-tools > *')].filter(node=>node.getClientRects().length).map(node=>{const r=node.getBoundingClientRect();return [node.id,Math.round(r.top),Math.round(r.right)];});
    return {right:b.right,width:innerWidth,scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth,tools,send:Math.round(send.left)};})()`);
  check('390px: the button fits, nothing scrolls sideways', phone.right <= phone.width && phone.scroll, phone);
  // A second line of tools would push the box up over her (hair-sway measures her sleeves there).
  check('390px: the tools stay on one line next to the send button', phone.tools.length === 4 && new Set(phone.tools.map(item => item[1])).size === 1 && Math.max(...phone.tools.map(item => item[2])) < phone.send, phone.tools);
  await draft(page, '', 0);
  await press(page); await page.waitFor(`${mic}.phase==='recording'`, 'recording by touch', 8000); await delay(900);
  await shot(page, 'voice-input-recording-390.png');
  await release(page); await idle(page, 'touch transcribed');
  check('390px: holding with a finger records and the text comes in', (await box(page)).value === HEARD, await box(page));
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 12. On a relay (no speech service): the button is greyed and says why.
  const relay = await createUiAcceptanceFixture(); fixtures.push(relay); await relay.signIn(cdp);
  page = await ready(cdp, relay);
  const greyed = await page.evaluate(`(b=>({hidden:b.hidden,disabled:b.getAttribute('aria-disabled'),title:b.title}))(document.querySelector('#mic-button'))`);
  await click(page); await delay(200);
  check('on a relay: greyed, says the provider cannot listen, nothing asked', !greyed.hidden && greyed.disabled === 'true' && /服务商听不了声音/.test(greyed.title) && /服务商听不了声音/.test((await note(page)).text) && relay.stats().listenCount === 0, greyed);
  check('relay page: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
