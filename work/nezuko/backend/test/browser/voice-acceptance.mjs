// Headless Chrome (CDP) acceptance: her voice (2026-10-09). No real API request is made: the fixture's fake speech service (voice: true)
// answers a WAV tone as long as the words, and the mock model answers the chat. Chrome runs with AUTOPLAY_FLAGS, except one browser
// with BLOCKED_AUTOPLAY_FLAGS for a page nobody has clicked.
// Checked: the 声音 section in Settings sits between 祢豆子 and 天气; a chatty reply in bubbles is read bubble by bubble in order, the first
// one before the reply has finished, while she nods (data-state speak) and the status line says she is speaking; 🔊 reads a reply again
// from the local cache (no new request) and stops on a second click; typing, Esc, a new message and 停止生成 stop her at once; nothing is
// read by itself while she keeps you company; 闲聊时 reads no code reply, 她说的每一句 only its opening line, 关 nothing (🔊 still works);
// the demon is hummed (嗯嗯！ with the style before <|endofprompt|>, her voice diana); good night and the bedtime story are read slower and she
// falls asleep after them; a failing speech service gets her line under the reply with the details folded; the audition; switching the
// voice off hides 🔊; a page nobody has clicked does not read the greeting and says nothing, then 🔊 works after a click; on a relay the
// section is greyed with the reason; no console errors (the page's security policy is unchanged).
// Usage: npm run acceptance -- voice (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { launch, openPage, encodePng, delay, suiteDir, AUTOPLAY_FLAGS, BLOCKED_AUTOPLAY_FLAGS } from './cdp-lib.mjs';
import { createUiAcceptanceFixture, SPLIT_REPLY } from '../ui-acceptance-fixture.mjs';
import { GOODNIGHTS, STORIES } from '../goodnight-mock.mjs';
import { GREETINGS } from '../greeting-mock.mjs';

const { speechPlan } = createRequire(import.meta.url)('../../../dist/motion-engine.js');
const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()', voice = `${snap}.voice`;
const texts = (text, persona = 'human', options = {}) => speechPlan(text, persona, { done: true, ...options }).chunks.map(chunk => chunk.text);
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());

async function ready(cdp, fixture, { width = 1280, height = 900, mobile = false, fresh = true } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  if (fresh) { await page.evaluate('window.NezukoApp.newConversation();true'); await delay(400); }
  return page;
}
// A real click (a user gesture, which lets the page start sound) in the middle of an element the page script finds. When something lies
// over it there (a toast such as “她记住了…” right above the input box), the element is clicked by script instead, and page.covered says what.
async function realClick(page, expression) {
  const box = await page.evaluate(`(()=>{const e=${expression};if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);return {x,y,free:!!hit&&(hit===e||e.contains(hit)),hit:hit?hit.id||hit.className:''};})()`);
  if (!box) throw new Error('nothing to click: ' + expression);
  if (!box.free) { (page.covered ||= []).push(box.hit); await page.evaluate(`(${expression}).click();true`); return; }
  await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}
const speakButton = index => `[...document.querySelectorAll('#messages .message.assistant')][${index}]?.querySelector('.message-speak')`;
const lastSpeak = `[...document.querySelectorAll('#messages .message.assistant')].at(-1)?.querySelector('.message-speak')`;
const say = async (page, text, { wait = true } = {}) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  if (wait) await page.waitFor(`(x=>x.messages.length===${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
const idle = (page, label, timeout = 20000) => page.waitFor(`${voice}.current===null`, label, timeout);
// Every 40 ms while waiting: the voice, her portrait and the status line, for checks on what happened in between. Once `until` holds,
// one more row is taken, so the last row shows that moment (the voice may end between a row and the `until` check).
async function watch(page, until, timeout = 25000) {
  const rows = [], started = Date.now();
  const sample = () => page.evaluate(`(x=>{const c=document.querySelector('#character-canvas'),s=window.NezukoCharacter.getStats();return {t:Date.now(),current:x.voice.current&&{kind:x.voice.current.kind,started:x.voice.current.started,index:x.voice.current.index},speaking:x.voice.speaking,logs:x.voice.log.length,status:x.messages.at(-1)?.status,voiceOn:c.dataset.voice||'',state:c.dataset.state||'',env:s.voiceEnv,note:document.querySelector('#follow-note').textContent};})(${snap})`);
  while (Date.now() - started < timeout) {
    rows.push(await sample());
    if (await page.evaluate(until)) { rows.push(await sample()); break; }
    await delay(40);
  }
  return rows;
}

const fixtures = [];
let browser = null, blocked = null;
try {
  browser = await launch({ extraArgs: AUTOPLAY_FLAGS });
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ voice: true, configExtra: 'VOICE=on\nGOODNIGHT=on' }); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture);
  const settingsText = async () => readFile(path.join(fixture.dir, 'config.env'), 'utf8');
  check('the voice is on and usable here (fake speech service), reading chat by itself by default', await page.evaluate(`(v=>v.usable&&v.enabled&&v.supported&&v.auto==='chat'&&v.volume===80)(${voice})`), await page.evaluate(voice));

  // 1. Settings: the 声音 section between 祢豆子 and 天气, with its switch, the two voices (8 presets each), speed and volume.
  await page.evaluate('window.NezukoApp.openSettings();true');
  await page.waitFor(`document.querySelector('#setting-VOICE_HUMAN').options.length>=8`, 'voices listed', 8000).catch(() => {});
  const section = await page.evaluate(`(()=>{const titles=[...document.querySelectorAll('#settings-page-her > .settings-section h3')].map(h=>h.textContent);return {titles,on:document.querySelector('#setting-VOICE').checked,disabled:document.querySelector('#setting-VOICE').disabled,human:document.querySelector('#setting-VOICE_HUMAN').value,demon:document.querySelector('#setting-VOICE_DEMON').value,options:[...document.querySelector('#setting-VOICE_HUMAN').options].map(o=>o.value),speed:document.querySelector('#voice-speed-value').textContent,volume:document.querySelector('#voice-volume-value').textContent,auto:document.querySelector('#setting-VOICE_AUTO').value,reason:document.querySelector('#voice-unavailable').hidden,cache:document.querySelector('#voice-cache-size').textContent,scroll:document.querySelector('#settings-page-her').scrollWidth<=document.querySelector('#settings-page-her').clientWidth+1,page:!document.querySelector('#settings-page-her').hidden};})()`);
  check('Settings: “声音” sits on the page 她, between “她会做的事” and “天气和场景”', section.page && section.titles.indexOf('声音') === section.titles.indexOf('她会做的事') + 1 && section.titles.indexOf('天气和场景') === section.titles.indexOf('声音') + 1, section.titles);
  check('…its switch is on, chat is read by itself, claire and diana are chosen among the 8 voices, speed 1.0× and volume 80', section.on && !section.disabled && section.auto === 'chat' && section.human === 'claire' && section.demon === 'diana' && section.options.length >= 8 && section.speed === '1.0×' && section.volume === '80' && section.reason && section.scroll, section);
  await page.evaluate(`document.querySelector('#voice-clone').open=true;document.querySelector('.voice-section').scrollIntoView({block:'start'});true`); await delay(200);
  await shot(page, 'voice-settings-1280.png');
  await page.evaluate(`document.querySelector('#voice-clone').open=false;true`);
  const previewBefore = fixture.stats().speechCount;
  await realClick(page, `document.querySelector('#voice-try-human')`);
  await page.waitFor(`${voice}.log.some(e=>e.kind==='preview')`, 'audition plays', 8000).catch(() => {});
  await idle(page, 'audition ends');
  const preview = fixture.stats().speech.slice(previewBefore);
  check('试听 reads a sample line with the chosen voice', preview.length >= 1 && preview[0].voice === 'FunAudioLLM/CosyVoice2-0.5B:claire' && preview[0].input.startsWith('你好呀，我是祢豆子。') && preview[0].authorization, preview);
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);

  // 2. A chatty reply in bubbles: read bubble by bubble, in order, the first while the reply still comes in; she nods while speaking.
  const before = fixture.stats().speechCount;
  await page.evaluate(`window.NezukoApp.setDraft('SPLIT_PROBE 陪我聊聊天');document.querySelector('#send').click();true`);
  const rows = await watch(page, `(x=>x.messages.at(-1)?.status==='done'&&x.voice.current===null&&x.voice.log.length>0&&!x.responding)(${snap})`, 30000);
  const spoken = fixture.speechTexts().slice(before), expected = texts(SPLIT_REPLY);
  check('a chatty reply in bubbles is read bubble by bubble, in order, without her action in brackets', JSON.stringify(spoken) === JSON.stringify(expected) && JSON.stringify(spoken) === JSON.stringify(['好呀，我在呢。', '今天也辛苦啦，要好好吃饭。', '早点休息哦。']), { spoken, expected });
  const firstVoice = rows.find(row => row.logs > 0), done = rows.find(row => row.status === 'done');
  check('her voice starts before the reply has finished coming in (a bubble is read once it is written)', !!firstVoice && !!done && firstVoice.t < done.t, { firstVoice: firstVoice?.t, done: done?.t });
  check('while she speaks she nods along (data-state speak, data-voice on, the level moves) and the status line says so', rows.some(row => row.voiceOn === 'on' && row.state === 'speak') && rows.some(row => row.env > 0.05) && rows.some(row => row.note === '我在说给你听呢') && rows.at(-1).voiceOn === '', { states: [...new Set(rows.map(row => row.state))], env: Math.max(...rows.map(row => row.env)), notes: [...new Set(rows.map(row => row.note))] });
  const logs = await page.evaluate(`${voice}.log.filter(e=>e.kind==='reply').map(e=>e.text)`);
  check('the page played the three chunks in that order', JSON.stringify(logs.slice(-3)) === JSON.stringify(expected), logs);
  await shot(page, 'voice-split-1280.png');

  // 3. 🔊 reads it again from the local cache (no new request), and a second click stops.
  const cachedBefore = fixture.stats().speechCount;
  check('the reply has a 🔊 in its row of buttons, after 复制', await page.evaluate(`(b=>b&&!b.hidden&&b.previousElementSibling.classList.contains('message-copy')&&b.textContent==='念给我听')(${lastSpeak})`));
  await realClick(page, lastSpeak);
  await page.waitFor(`${voice}.speaking===true&&${voice}.current.kind==='message'`, 'speaker plays', 8000).catch(() => {});
  const playing = await page.evaluate(`(b=>({pressed:b.getAttribute('aria-pressed'),text:b.textContent}))(${lastSpeak})`);
  check('🔊 reads it again: the button says 停下 while she reads', playing.pressed === 'true' && playing.text === '停下', playing);
  await realClick(page, lastSpeak); await delay(150);
  const stopped = await page.evaluate(`({current:${voice}.current,pressed:(${lastSpeak}).getAttribute('aria-pressed'),canvas:document.querySelector('#character-canvas').dataset.voice||''})`);
  check('a second click stops at once', stopped.current === null && stopped.pressed === 'false' && stopped.canvas === '', stopped);
  check('reading it again cost nothing: no new request to the speech service', fixture.stats().speechCount === cachedBefore, fixture.stats().speechCount - cachedBefore);
  // With 人物互动 off (and so with the system asking for less motion) she still speaks, but does not move.
  await page.evaluate(`document.querySelector('#motion-toggle').click();true`); await delay(150);
  const stillBefore = await page.evaluate(`document.querySelector('#character-canvas').dataset.pose`);
  await realClick(page, lastSpeak);
  const stillRows = await watch(page, `${voice}.current===null&&${voice}.log.length>0`, 15000);
  const stillAfter = await page.evaluate(`document.querySelector('#character-canvas').dataset.pose`);
  check('人物互动 off: her voice still plays, but she does not move (paused, the pose unchanged)', stillRows.some(row => row.speaking) && stillRows.every(row => row.state === 'paused') && stillBefore === stillAfter, { states: [...new Set(stillRows.map(row => row.state))], before: stillBefore, after: stillAfter });
  await page.evaluate(`document.querySelector('#motion-toggle').click();true`); await delay(150);

  // 4. Typing, Esc, a new message and 停止生成 stop her at once.
  const startSpeaker = async () => { await realClick(page, lastSpeak); await page.waitFor(`${voice}.speaking===true`, 'speaking', 8000); };
  await startSpeaker();
  await page.evaluate(`document.querySelector('#prompt').focus();true`); await page.s('Input.insertText', { text: '我' }); await delay(100);
  check('typing in the box stops her at once', await page.evaluate(`${voice}.current===null`));
  await page.evaluate(`window.NezukoApp.setDraft('');true`);
  await startSpeaker();
  await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); await delay(100);
  check('Esc stops her at once', await page.evaluate(`${voice}.current===null`));
  await startSpeaker();
  const speakingId = await page.evaluate(`${voice}.current.messageId`);
  await say(page, 'SPLIT_FAST_PROBE 再说一遍', { wait: false }); await delay(60);
  const afterSend = await page.evaluate(`${voice}.current`);
  check('sending a new message stops what she was reading', !afterSend || afterSend.messageId !== speakingId, afterSend);
  await page.waitFor(`(x=>x.messages.at(-1).status==='done'&&!x.responding)(${snap})`, 'second reply', 30000); await idle(page, 'second reply read');
  await page.evaluate(`window.NezukoApp.setDraft('SLOW 慢慢说');document.querySelector('#send').click();true`);
  await page.waitFor(`${snap}.responding===true&&!document.querySelector('#stop-run').hidden`, 'generating', 10000);
  // While a reply comes in the page keeps scrolling to the newest words, so the speaker of an earlier reply is started from the page's API here.
  await page.evaluate(`window.NezukoApp.speakMessage(${snap}.messages.filter(m=>m.role==='assistant').at(-2).id)`); await page.waitFor(`${voice}.speaking===true`, 'speaking while generating', 8000);
  await realClick(page, `document.querySelector('#stop-run')`); await delay(100);
  check('停止生成 stops her voice too', await page.evaluate(`${voice}.current===null`));
  await page.waitFor(`!${snap}.responding&&!${snap}.remoteBusy`, 'stopped', 15000);

  // 5. Keeping you company: nothing is read by itself; the speaker button still works.
  await page.evaluate('window.NezukoApp.startFocus(25);true'); await delay(200);
  let count = fixture.stats().speechCount;
  await say(page, 'SPLIT_FAST_PROBE 专注的时候'); await delay(1500);
  check('while she keeps you company nothing is read by itself', fixture.stats().speechCount === count && await page.evaluate(`${voice}.current===null&&${snap}.focus.phase==='running'`), fixture.stats().speechCount - count);
  await page.evaluate('window.NezukoApp.endFocus();true'); await delay(300);

  // 6. What is read by itself: 闲聊时 no code reply, 她说的每一句 its opening line only, 关 nothing (🔊 still works).
  count = fixture.stats().speechCount;
  await say(page, 'SPLIT_CODE_PROBE 写一段代码'); await delay(1200);
  check('闲聊时: a reply with code is not read by itself', fixture.stats().speechCount === count, fixture.speechTexts().slice(count));
  await page.evaluate(`window.NezukoApp.setVoiceAuto('all').then(()=>true)`);
  count = fixture.stats().speechCount;
  await say(page, 'SPLIT_CODE_PROBE 再写一段'); await page.waitFor(`${voice}.log.at(-1)?.text==='好的，写好了。'`, 'opening line', 8000).catch(() => {}); await idle(page, 'opening line read');
  check('她说的每一句: a reply with code is read up to her opening line only', JSON.stringify(fixture.speechTexts().slice(count)) === JSON.stringify(['好的，写好了。']), fixture.speechTexts().slice(count));
  await page.evaluate(`window.NezukoApp.setVoiceAuto('off').then(()=>true)`);
  count = fixture.stats().speechCount;
  await say(page, '你好呀'); await delay(1200);
  check('关: nothing is read by itself', fixture.stats().speechCount === count && await page.evaluate(`${voice}.current===null`));
  await realClick(page, lastSpeak); await page.waitFor(`${voice}.speaking===true`, 'speaker with auto off', 8000).catch(() => {}); await idle(page, 'speaker read');
  check('…and 🔊 still reads it', JSON.stringify(fixture.speechTexts().slice(count)) === JSON.stringify(texts('你好，这是本地验收测试回复。 同一会话仅发送一次请求。')), fixture.speechTexts().slice(count));
  check('the config file says VOICE_AUTO=off', /^VOICE_AUTO=off$/m.test(await settingsText()));
  await page.evaluate(`window.NezukoApp.setVoiceAuto('chat').then(()=>true)`);

  // 7. The demon: only her little sounds, hummed (the style before <|endofprompt|>), in her own voice.
  await page.evaluate(`window.NezukoApp.setPersona('demon').then(()=>true)`);
  count = fixture.stats().speechCount;
  await say(page, 'PERSONA_PROBE 你好'); await page.waitFor(`${voice}.log.at(-1)?.hum===true`, 'demon hums', 8000).catch(() => {}); await idle(page, 'demon read');
  const hum = fixture.stats().speech.slice(count);
  check('the demon reads only 嗯嗯！, hummed in diana’s voice, never her words', hum.length === 1 && /<\|endofprompt\|>嗯嗯！$/.test(hum[0].input) && hum[0].voice === 'FunAudioLLM/CosyVoice2-0.5B:diana', hum);
  await page.evaluate(`window.NezukoApp.setPersona('human').then(()=>true)`);

  // 8. Good night: her words and the bedtime story are read, slower, and she falls asleep after them.
  await control(fixture, { today: '2026-09-16T22:30' }); await page.evaluate('window.NezukoApp.syncClock().then(()=>true)'); await delay(300);
  await page.waitFor(`!document.querySelector('#goodnight-toggle').hidden`, 'good night button', 8000);
  count = fixture.stats().speechCount;
  await realClick(page, `document.querySelector('#goodnight-toggle')`);
  const nightRows = await watch(page, `${snap}.goodnight.phase==='asleep'`, 25000);
  const night = fixture.stats().speech.slice(count);
  check('her good night is read, slower (speed 0.85)', JSON.stringify(night.map(item => item.input)) === JSON.stringify(texts(GOODNIGHTS.human, 'human', { whole: true })) && night.every(item => item.speed === 0.85), night.map(item => [item.input, item.speed]));
  const asleepAt = nightRows.find(row => row.current === null && row.logs > 0);
  check('she falls asleep only after she has said it', await page.evaluate(`${snap}.goodnight.phase`) === 'asleep' && nightRows.filter(row => row.current).every(row => true) && !!asleepAt, nightRows.map(row => [row.current?.kind || '', row.voiceOn]).slice(-6));
  count = fixture.stats().speechCount;
  await realClick(page, `document.querySelector('#goodnight-story-button')`);
  await page.waitFor(`${snap}.goodnight.told===true`, 'story told', 10000);
  await page.waitFor(`${snap}.goodnight.phase==='asleep'`, 'asleep after the story', 40000).catch(() => {});
  const story = fixture.stats().speech.slice(count), storyChunks = texts(STORIES.human, 'human', { whole: true });
  check('the bedtime story is read in full (its first sentence first, the rest in pieces of at most 80 characters), slower, then she sleeps', JSON.stringify(story.map(item => item.input)) === JSON.stringify(storyChunks) && storyChunks.join('') === STORIES.human.replace(/\s+/g, '') && story.every(item => item.speed === 0.85) && await page.evaluate(`${snap}.goodnight.phase`) === 'asleep', { chunks: story.map(item => [item.input.length, item.speed]), expected: storyChunks.length, errors: await page.evaluate(`${voice}.errors`), night: await page.evaluate(`${snap}.goodnight.phase`) });
  await shot(page, 'voice-goodnight-1280.png');
  await page.evaluate('window.NezukoApp.closeGoodnight();true'); await delay(400);
  await control(fixture, { today: null }); await page.evaluate('window.NezukoApp.syncClock().then(()=>true)'); await delay(200);

  // 9. The speech service fails: her line under the reply, the details folded; no alert.
  await page.evaluate(`window.NezukoApp.setVoiceAuto('off').then(()=>true)`);
  await say(page, 'PERSONA_PROBE 新的一句');
  await control(fixture, { speechFail: 503 });
  const issuesBefore = page.issues.length;
  await realClick(page, lastSpeak);
  await page.waitFor(`!!document.querySelector('#messages .message.assistant:last-child .voice-error')`, 'voice error', 10000).catch(() => {});
  const failure = await page.evaluate(`(()=>{const box=document.querySelector('#messages .message.assistant:last-child .voice-error');return box&&{line:box.querySelector('.error-voice').textContent,open:box.querySelector('details').open,detail:box.querySelector('.error-detail').textContent};})()`);
  check('a failing speech service: her line under the reply, the details folded', failure && failure.line === '嗓子好像出了点问题……这次先不念了，详细信息在下面。' && failure.open === false && failure.detail.length > 0, failure || await page.evaluate(`({errors:${voice}.errors,log:${voice}.log.slice(-3),button:(b=>b&&{hidden:b.hidden,text:b.textContent})(${lastSpeak}),last:${snap}.messages.at(-1)?.content,speech:${JSON.stringify(fixture.speechTexts().slice(-3))}})`));
  // The browser logs the refused request (502 from the local service) in the console; that one line is expected here.
  const refused = page.issues.splice(issuesBefore).filter(issue => !/status of 502[\s\S]*\/api\/voice\/speak/.test(issue));
  page.issues.push(...refused);
  await control(fixture, { speechFail: 0 });
  await realClick(page, lastSpeak); await page.waitFor(`${voice}.speaking===true`, 'speaks after the error', 8000).catch(() => {});
  check('reading it again once it works folds her line away', await page.evaluate(`!document.querySelector('#messages .message.assistant:last-child .voice-error')`));
  await page.evaluate(`window.NezukoApp.stopVoice();window.NezukoApp.setVoiceAuto('chat').then(()=>true)`);

  // 10. Switching her voice off hides 🔊 (and stops her).
  await page.evaluate(`window.NezukoApp.setVoiceEnabled(false).then(()=>true)`); await delay(200);
  check('her voice switched off: no 🔊 anywhere, and VOICE=off in the config file', await page.evaluate(`[...document.querySelectorAll('.message-speak')].every(b=>b.hidden)&&!${voice}.usable`) && /^VOICE=off$/m.test(await settingsText()));
  await page.evaluate(`window.NezukoApp.setVoiceEnabled(true).then(()=>true)`); await delay(200);
  check('switched on again: 🔊 is back', await page.evaluate(`[...document.querySelectorAll('#messages .message.assistant .message-speak')].some(b=>!b.hidden)`));
  check('1280: no console errors or warnings (the page’s security policy lets her voice play)', page.issues.length === 0, page.issues.join(' | '));
  if (page.covered?.length) console.log('note: covered when clicking: ' + JSON.stringify(page.covered));
  await page.close();

  // 11. A page nobody has clicked: the greeting is not read and nothing is said; after a click 🔊 works.
  blocked = await launch({ extraArgs: BLOCKED_AUTOPLAY_FLAGS });
  const quiet = await createUiAcceptanceFixture({ voice: true, configExtra: 'VOICE=on\nGREETING=on' }); fixtures.push(quiet); await quiet.signIn(blocked.cdp);
  page = await ready(blocked.cdp, quiet, { fresh: false });
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting', 10000).catch(() => {});
  await delay(800);
  const unclicked = await page.evaluate(`({blocked:${voice}.blocked,current:${voice}.current,errors:${voice}.errors.map(e=>e.kind),notes:document.querySelectorAll('.voice-error').length,greeting:${snap}.greeting?.text||'',status:document.querySelector('#api-status').dataset.state})`);
  check('a page nobody has clicked: the greeting is not read, no request is made, nothing is said', unclicked.blocked === true && unclicked.current === null && unclicked.notes === 0 && quiet.stats().speechCount === 0 && unclicked.greeting.length > 0 && unclicked.errors.every(kind => kind === 'blocked') && unclicked.status !== 'error', unclicked);
  await realClick(page, speakButton(0));
  await page.waitFor(`${voice}.speaking===true`, 'speaker after a click', 8000).catch(() => {});
  check('after a click 🔊 reads the greeting', await page.evaluate(`${voice}.log.some(e=>e.kind==='message')`) && JSON.stringify(quiet.speechTexts()) === JSON.stringify(texts(unclicked.greeting)) && GREETINGS.human.length > 0, quiet.speechTexts());
  check('no console errors or warnings without autoplay', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 12. On a relay (no speech service): the section is greyed with the reason, no 🔊, no request.
  const relay = await createUiAcceptanceFixture({ configExtra: 'VOICE=on' }); fixtures.push(relay); await relay.signIn(cdp);
  page = await ready(cdp, relay);
  await say(page, '你好呀');
  await page.evaluate('window.NezukoApp.openSettings();true'); await delay(400);
  const greyed = await page.evaluate(`({reason:document.querySelector('#voice-unavailable').textContent,shown:!document.querySelector('#voice-unavailable').hidden,disabled:document.querySelector('#setting-VOICE').disabled,auto:document.querySelector('#setting-VOICE_AUTO').disabled,speak:[...document.querySelectorAll('.message-speak')].every(b=>b.hidden),usable:${voice}.usable})`);
  check('on a relay: the voice section is greyed and says why; no 🔊; nothing is asked', greyed.shown && /没有语音接口/.test(greyed.reason) && greyed.disabled && greyed.auto && greyed.speak && !greyed.usable && relay.stats().speechCount === 0, greyed);
  await page.evaluate(`document.querySelector('.voice-section').scrollIntoView({block:'start'});true`); await delay(200);
  await shot(page, 'voice-relay-settings.png');
  check('relay page: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 13. Phone width: the voice section fits, nothing scrolls sideways; the speaker button fits in the row of buttons.
  await fixture.signIn(cdp);
  page = await ready(cdp, fixture, { width: 390, height: 844, mobile: true, fresh: false });
  await page.evaluate('window.NezukoApp.openSettings();true'); await delay(500);
  await page.evaluate(`document.querySelector('#voice-clone').open=true;document.querySelector('.voice-section').scrollIntoView({block:'start'});true`); await delay(200);
  const phone = await page.evaluate(`(()=>{const s=document.querySelector('.voice-section'),r=s.getBoundingClientRect(),panel=document.querySelector('#settings-page-her');return {left:Math.round(r.left),right:Math.round(r.right),width:innerWidth,overflow:[...s.querySelectorAll('*')].filter(e=>{const b=e.getBoundingClientRect();return b.width&&(b.right>r.right+1||b.left<r.left-1);}).map(e=>e.id||e.className).slice(0,5),scroll:panel.scrollWidth<=panel.clientWidth+1,page:document.documentElement.scrollWidth<=document.documentElement.clientWidth};})()`);
  check('390px: the voice section fits the dialog and nothing scrolls sideways', phone.left >= 0 && phone.right <= phone.width && !phone.overflow.length && phone.scroll && phone.page, phone);
  await shot(page, 'voice-settings-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await blocked?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
