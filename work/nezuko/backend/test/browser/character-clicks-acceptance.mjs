// Headless Chrome (CDP) acceptance: touching her face, beside the chat or through the chat messages that lie over it
// (character.js, pointerPlace and onWords). Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Since 2026-10-10 the chat keeps her face clear (app.js placeChat): where there is room it stands at the left and she at the
// right, on a phone it starts below her chin. Only a window that fits neither (narrow and short) keeps the chat in the middle,
// over her face. There a message is the page only where it shows something (its words, buttons, links, pictures, code,
// tables); a click on its empty space reaches her.
// For the human and the demon portrait at 1536×730 (a 1920×1080 screen at 125 %), with the opening greeting on: the chat
// stands beside her; just opened and after NORMAL and LONG replies nothing of it lies over her cheeks, nose or head, and
// each reacts; dragging over a reply's words selects them and Ctrl+C copies them without touching her; the copy, edit and
// regenerate buttons work and do not touch her.
// At 960×540 (fits neither), both portraits: just opened, what lies over the middle of each zone decides; after replies,
// at the scroll positions where they lie over her face, a reply's empty space (inside the bubble beside a short line, and
// the row beside the bubble) reacts and its words do not; the wheel over her face scrolls the chat.
// Links and code (the Markdown test service), 1536×730: a link, the copy-code button, code, inline code and a table do not
// touch her, the copy-code button still copies, and the empty space of the reply reaches her.
// Then 1366×657, 1920×960, 390×844 and 844×390 (finger taps on the phone), just opened and after replies: what lies over the
// middle of each zone decides whether she reacts; on the phone held upright nothing lies over her face; held sideways
// (fits neither) a long reply covers her face, a tap on its empty space reaches her and a tap on its words does not.
// No console errors or warnings anywhere.
// Her own little days are off here (HER_LIFE=off): the greeting is always the mock's one-line greeting, so the zones it covers stay put
// (a greeting starting from her day wraps to two lines at 390px and moves the line of buttons under it near her cheek).
// Usage: npm run acceptance -- character-clicks (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { createMarkdownUiFixture } from '../markdown-ui-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()', canvas = `document.querySelector('#character-canvas')`;
const FACE = ['cheekLeft', 'nose', 'cheekRight'];
// What she says and shows when a zone is touched (the status line under her, canvas.dataset.state).
const LINES = { human: { cheek: '被你戳到啦', nose: '诶？鼻尖有点痒', pet: '嗯嗯…再摸摸头吧' }, demon: { cheek: '唔…', nose: '嗯？！', pet: '嗯嗯～' } };
const STATE = { cheekLeft: 'cheek', cheekRight: 'cheek', nose: 'nose', crown: 'pet' };
const lineOf = (persona, zone) => LINES[persona][STATE[zone]];

// In the page, measured apart from character.js: what lies at a point for the click rules. control: a control or panel
// of the page, or what a message shows (its buttons, links, pictures, code, tables, folding panels, the edit box);
// words: well inside a line of a message's words (3 px within the line's ends, the line as tall as its line height);
// empty: in a message, 8 px or more from its words (greeting: in the greeting; bubble: inside the message's bubble);
// edge: in between; outside: not in a message; her: nothing of the page, her own touch zone is on top. __zone(name): the
// middle of the zone's part on screen, and points within 55 % of its radii, nearest to the middle first.
const PROBE = `(()=>{window.__probe=(x,y)=>{
  const top=document.elementFromPoint(x,y);if(!top)return {kind:'none',chain:''};
  const chain=[];for(let n=top;n&&chain.length<3;n=n.parentElement)chain.push(n.tagName.toLowerCase()+(n.classList.length?'.'+[...n.classList].join('.'):''));
  const message=top.closest('.message'),at={chain:chain.join(' < ')};
  if(top.closest('.character-stage'))return {kind:'her',...at};
  if(top.closest('button,a,input,textarea,select,form,.rail,.welcome,.composer-area,dialog')||message&&top.closest('img,video,pre,code,table,summary,.markdown-code-block,.markdown-table-scroll,.message-edit'))return {kind:'control',...at};
  if(!message)return {kind:'outside',...at};
  let inside=false,near=Infinity;
  const walker=document.createTreeWalker(message,NodeFilter.SHOW_TEXT);
  for(let t=walker.nextNode();t;t=walker.nextNode()){
    if(!t.data.trim())continue;
    const box=t.parentElement.getBoundingClientRect();if(box.bottom<y-60||box.top>y+60)continue;
    const range=document.createRange();range.selectNodeContents(t);
    const lineHeight=parseFloat(getComputedStyle(t.parentElement).lineHeight);
    for(const r of range.getClientRects()){
      if(!r.width||!r.height)continue;
      const grow=lineHeight>r.height?(lineHeight-r.height)/2:0,rowTop=r.top-grow,rowBottom=r.bottom+grow;
      if(x>=r.left+3&&x<=r.right-3&&y>=rowTop+2&&y<=rowBottom-2)inside=true;
      near=Math.min(near,Math.hypot(Math.max(r.left-x,0,x-r.right),Math.max(rowTop-y,0,y-rowBottom)));
    }
  }
  return {kind:inside?'words':near>=8?'empty':'edge',greeting:message.classList.contains('greeting'),bubble:Boolean(top.closest('.message-body')),...at};
};
window.__zone=name=>{
  const r=document.querySelector('.character-hotspot[data-zone="'+name+'"]').getBoundingClientRect();
  const x0=r.left+r.width/2,y0=(Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2,rx=r.width/2*.55,ry=r.height/2*.55,points=[];
  for(let j=-3;j<=3;j++)for(let i=-3;i<=3;i++){
    const x=Math.round(r.left+r.width/2+i/3*rx),y=Math.round(r.top+r.height/2+j/3*ry);
    if(i*i+j*j>9||x<0||y<0||x>=innerWidth||y>=innerHeight)continue;
    points.push({x,y,d:Math.hypot(x-x0,y-y0),...window.__probe(x,y)});
  }
  return {name,points:points.sort((a,b)=>a.d-b.d)};
};
// Every click that reaches her, as the zone it touched ('background' elsewhere), from the motion engine itself.
const P=window.NezukoMotion.MotionEngine.prototype;
if(!P.click.probe){const click=P.click,wrapped=function(...args){const zone=click.apply(this,args);window.__clicks.push(zone);return zone;};wrapped.probe=true;P.click=wrapped;}
window.__clicks=[];return true;})()`;
// Scroll the chat down its height and note, for each part of her face, the first place where a reply's empty space
// (inside its bubble, or the row beside it) or a message's words lie over it; stop once all are found.
const SCAN = `(()=>{const list=document.querySelector('#messages'),max=list.scrollHeight-list.clientHeight,found={};
  for(let top=0;top<=max+39;top+=40){list.scrollTop=Math.min(top,max);
    for(const name of ${JSON.stringify(FACE)}){const row=found[name]||(found[name]={});
      for(const p of window.__zone(name).points){
        const kind=p.kind==='words'?'words':p.kind==='empty'&&!p.greeting?(p.bubble?'bubble':'row'):'';
        if(kind&&!row[kind])row[kind]={top:list.scrollTop,x:p.x,y:p.y,chain:p.chain};
      }}
    if(${JSON.stringify(FACE)}.every(name=>found[name].bubble&&found[name].row&&found[name].words))break;}
  return {max,found};})()`;
// The places a scan found, one per part of her face and kind.
const spotsOf = found => FACE.flatMap(zone => ['bubble', 'row', 'words'].filter(kind => found[zone]?.[kind]).map(kind => ({ zone, kind, ...found[zone][kind] })));
const EMPTY = { bubble: 'inside its bubble beside a short line', row: 'the row beside its bubble' };

async function ready(cdp, url, { width, height, mobile = false, greeting = true }) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  await page.waitFor(`${canvas}.dataset.renderer==='webgl'`, 'renderer', 20000);
  if (greeting) await page.waitFor(`${snap}.greeting?.status==='ready'&&!document.querySelector('#messages .message.greeting.pending')`, 'the greeting', 15000);
  await page.evaluate(PROBE); await delay(1500);
  return page;
}
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 60000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const seen = page => page.evaluate(`({clicks:window.__clicks.splice(0),state:${canvas}.dataset.state,note:document.querySelector('#follow-note').textContent})`);
// A real click: the mouse moves there, rests, presses and lets go; or a finger taps (touch: pointer events and a click
// of pointerType touch). Then what reached her, her state and her status line.
async function touch(page, { x, y }, { finger = false } = {}) {
  await page.evaluate('window.__clicks=[];true');
  if (finger) {
    await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await delay(40);
    await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await delay(160);
    await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  await delay(260);
  return seen(page);
}
// She reacted as that zone; or nothing reached her (and she shows no touch). Waiting afterwards lets a reaction end
// (a poke shows for 1.2 s, a petting for 1.65 s) before the next click looks at her state.
const reacted = (result, zone, persona) => JSON.stringify(result.clicks) === JSON.stringify([zone]) && (result.state === STATE[zone] || result.note === lineOf(persona, zone));
const quiet = result => result.clicks.length === 0 && !['cheek', 'nose', 'pet'].includes(result.state);
const rest = zone => delay(zone === 'crown' ? 1900 : 1000);
const middleOf = (page, name) => page.evaluate(`window.__zone(${JSON.stringify(name)}).points[0]`);
// A finger near the top bar's buttons may be taken for them (Chrome's touch adjustment): on a phone, touch her head
// at least 12 px below the bar.
const headForFinger = page => page.evaluate(`(()=>{const bar=document.querySelector('.topbar').getBoundingClientRect().bottom;return window.__zone('crown').points.find(p=>p.y>=bar+12)||null;})()`);
// While the chat follows the newest reply, any change in it (a button's label, a note) scrolls it back to the bottom,
// and a scroll by script does not stop that. A turn of the wheel does, as when you scroll up to read.
async function stopFollowing(page) {
  const box = await page.evaluate(`(()=>{const r=document.querySelector('#messages').getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`);
  await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', ...box, deltaX: 0, deltaY: -120 }); await delay(250);
}
const scrollTo = async (page, top) => { await page.evaluate(`document.querySelector('#messages').scrollTop=${top};true`); await delay(250); };
const centre = (page, selector) => page.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),text:e.textContent};})()`);

// What lies over the middle of each zone decides: empty space and anything outside the messages react, words and
// controls do not; the edge of the words is left out. Just opened, some part of her face must be free to touch.
async function looksRight(page, label, persona, { finger = false, opened = false } = {}) {
  const rows = [];
  for (const zone of [...FACE, 'crown']) {
    const at = finger && zone === 'crown' ? await headForFinger(page) : await middleOf(page, zone);
    if (!at || at.kind === 'edge' || at.kind === 'none') { rows.push({ zone, at, skipped: true }); continue; }
    const result = await touch(page, at, { finger }), expect = ['empty', 'outside', 'her'].includes(at.kind);
    rows.push({ zone, kind: at.kind, chain: at.chain, expect: expect ? 'reacts' : 'quiet', pass: expect ? reacted(result, zone, persona) : quiet(result), result });
    await rest(zone);
  }
  check(`${label}: over each zone the page decides: its empty space and the rest react, words and controls do not`, rows.every(row => row.skipped || row.pass) && (!opened || rows.some(row => FACE.includes(row.zone) && row.expect === 'reacts')), rows);
}
// A place a scan found: scrolled back there, it must still be what the scan saw; its empty space reacts, its words do not.
async function tryAt(page, spot, label, persona, { finger = false } = {}) {
  await scrollTo(page, spot.top);
  const at = await page.evaluate(`window.__probe(${spot.x},${spot.y})`), result = await touch(page, spot, { finger });
  if (spot.kind === 'words') check(`${label}: ${finger ? 'a tap' : 'a click'} on the words over her ${spot.zone} does not touch her`, at.kind === 'words' && quiet(result), { spot, at, ...result });
  // 在很矮的窗口里（844×390）快捷回复、按钮那一行出现或收起会让内容挪几像素，回到那里时点到的可能变成聊天区的空白：同样是空白，同样点到她。
  else check(`${label}: ${spot.zone} under a reply's empty space (${EMPTY[spot.kind]}) reacts${finger ? ' to a tap' : ''}`, ['empty', 'outside'].includes(at.kind) && reacted(result, spot.zone, persona), { spot, at, ...result });
  await rest(spot.zone);
}
// The chat keeps her face clear: over the middle of her cheeks, nose and head there is nothing of the page (her own touch
// zone, or the empty page), and each reacts.
async function looksClear(page, label, persona, { finger = false } = {}) {
  const rows = [];
  for (const zone of [...FACE, 'crown']) {
    const at = finger && zone === 'crown' ? await headForFinger(page) : await middleOf(page, zone);
    const result = at ? await touch(page, at, { finger }) : null;
    rows.push({ zone, kind: at?.kind, chain: at?.chain, pass: ['her', 'outside'].includes(at?.kind) && reacted(result, zone, persona), result });
    await rest(zone);
  }
  check(`${label}: nothing of the chat lies over her cheeks, nose or head, and each reacts`, rows.every(row => row.pass), rows);
}
// A point in the middle of a long line of words in the last reply, scrolled into view.
const wordsOf = page => page.evaluate(`(()=>{const body=document.querySelector('#messages .message.assistant:last-child .message-body');body.scrollIntoView({block:'center'});
  const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
  for(let t=walker.nextNode();t;t=walker.nextNode()){if(t.data.trim().length<12)continue;const range=document.createRange();range.selectNodeContents(t);
    const r=[...range.getClientRects()].find(line=>line.width>220);if(r)return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};}
  return null;})()`);
const layoutOf = page => page.evaluate(`({beside:document.body.classList.contains('chat-beside'),below:document.body.classList.contains('chat-below')})`);

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  // 1. Both portraits at 1536×730 (a 1920×1080 screen at 125 %): the chat stands beside her, nothing of it lies over her face.
  for (const persona of ['human', 'demon']) {
    const fixture = await createUiAcceptanceFixture({ configExtra: persona === 'demon' ? 'GREETING=on\nHER_LIFE=off\nPERSONA=demon' : 'GREETING=on\nHER_LIFE=off' }); fixtures.push(fixture); await fixture.signIn(cdp);
    const page = await ready(cdp, fixture.url, { width: 1536, height: 730 });
    const label = `${persona} 1536×730`;
    check(`${label}: the chat stands beside her`, (await layoutOf(page)).beside, await layoutOf(page));
    await looksClear(page, `${label} just opened`, persona);
    await shot(page, `opened-${persona}-1536.png`);
    for (const text of ['NORMAL 你好呀', 'LONG 讲个长一点的', 'NORMAL 今天有点累', 'NORMAL 陪我聊聊天吧']) await say(page, text);
    await delay(500); await stopFollowing(page);
    await looksClear(page, `${label} chatted`, persona);
    // Dragging over a reply's words selects them, and Ctrl+C copies them; she is not touched.
    const spot = await wordsOf(page);
    check(`${label} chatted: the last reply has a long line of words`, Boolean(spot), spot);
    if (spot) {
      await page.evaluate(`window.__copied=null;document.addEventListener('copy',()=>{window.__copied=getSelection().toString();},{once:true});window.__clicks=[];true`);
      const from = { x: spot.x - 80, y: spot.y }, to = { x: spot.x + 80, y: spot.y };
      await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from }); await delay(160);
      await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
      for (let k = 1; k <= 8; k++) { await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(from.x + (to.x - from.x) * k / 8), y: from.y, button: 'left', buttons: 1 }); await delay(25); }
      await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
      await delay(200);
      const selected = await page.evaluate(`(()=>{const s=getSelection(),text=s.toString(),node=s.anchorNode&&(s.anchorNode.nodeType===3?s.anchorNode.parentElement:s.anchorNode);return {text,inReply:Boolean(node&&node.closest('.message.assistant .message-body')&&node.closest('.message-body').textContent.includes(text))};})()`);
      await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 2, commands: ['copy'] });
      await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 2 });
      await delay(100);
      const copied = await page.evaluate('window.__copied'), after = await seen(page);
      check(`${label} chatted: dragging over a reply's words selects them and Ctrl+C copies them, without touching her`, selected.text.length >= 4 && selected.inReply && copied === selected.text && quiet(after), { selected, copied, ...after });
      await page.evaluate('getSelection().removeAllRanges();true'); await delay(1000);
    }
    // The buttons of the messages work and do not touch her: copy, edit (then cancel) and regenerate.
    await scrollTo(page, 1e9);
    const copy = await centre(page, '#messages .message.assistant:last-child .message-copy:not(.message-regenerate)');
    const copyResult = await touch(page, copy), copyLabel = await page.evaluate(`document.querySelector('#messages .message.assistant:last-child .message-copy:not(.message-regenerate) span').textContent`);
    check(`${label}: the copy button of a reply works and does not touch her`, ['已复制', '请选中文字复制'].includes(copyLabel) && quiet(copyResult), { copyLabel, ...copyResult });
    const edit = await centre(page, '#messages .message.user:nth-last-child(2) .message-edit-start:not([hidden])');
    const editResult = edit ? await touch(page, edit) : null;
    const editing = await page.evaluate(`Boolean(document.querySelector('#messages .message.user .message-edit'))`);
    const cancel = await centre(page, '#messages .message-edit .message-edit-cancel');
    const cancelResult = cancel ? await touch(page, cancel) : null;
    const closed = await page.evaluate(`!document.querySelector('#messages .message-edit')`);
    check(`${label}: the edit button opens the edit box and cancel closes it, without touching her`, editResult && cancelResult && editing && closed && quiet(editResult) && quiet(cancelResult), { editing, closed, editResult, cancelResult });
    const regenerate = await centre(page, '#messages .message.assistant:last-child .message-regenerate:not([hidden])');
    const count = await page.evaluate(`${snap}.messages.length`), oldReply = await page.evaluate(`${snap}.messages.at(-1).id`);
    const regenerateResult = regenerate ? await touch(page, regenerate) : null;
    let regenerated = false; try { await page.waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done'&&x.messages.at(-1).id!==${JSON.stringify(oldReply)})(${snap})`, 'regenerated', 15000); regenerated = true; } catch {}
    check(`${label}: the regenerate button writes the reply again and does not touch her`, regenerateResult && regenerated && quiet(regenerateResult), { regenerated, regenerateResult });
    await shot(page, `chatted-${persona}-1536.png`);
    check(`${label}: no console errors or warnings`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  // 1b. Both portraits at 960×540, a window where the chat fits neither beside her nor below her chin: it stays in the
  // middle over her face, as before. Just opened, what lies over each zone decides; after replies, a reply's empty space
  // and its words lie over her cheeks and nose somewhere: the empty space reacts, the words do not; the wheel scrolls the chat.
  for (const persona of ['human', 'demon']) {
    const fixture = await createUiAcceptanceFixture({ configExtra: persona === 'demon' ? 'GREETING=on\nHER_LIFE=off\nPERSONA=demon' : 'GREETING=on\nHER_LIFE=off' }); fixtures.push(fixture); await fixture.signIn(cdp);
    const page = await ready(cdp, fixture.url, { width: 960, height: 540 });
    const label = `${persona} 960×540`, place = await layoutOf(page);
    check(`${label}: neither fits, so the chat stays in the middle`, !place.beside && !place.below, place);
    await looksRight(page, `${label} just opened`, persona, { opened: true });
    await shot(page, `opened-${persona}-960.png`);
    for (const text of ['NORMAL 你好呀', 'LONG 讲个长一点的', 'NORMAL 今天有点累', 'NORMAL 陪我聊聊天吧']) await say(page, text);
    await delay(500); await stopFollowing(page);
    const { max, found } = await page.evaluate(SCAN), spots = spotsOf(found);
    const empties = spots.filter(spot => spot.kind !== 'words'), words = spots.filter(spot => spot.kind === 'words');
    check(`${label} chatted: scrolling the chat, a reply's empty space and its words each lie over her cheeks and nose somewhere`, FACE.every(zone => empties.some(row => row.zone === zone) && words.some(row => row.zone === zone)), { max, found });
    for (const spot of empties) {
      await tryAt(page, spot, `${label} chatted`, persona);
      if (spot === empties[0]) { await scrollTo(page, spot.top); await shot(page, `chatted-empty-${persona}-960.png`); }
    }
    for (const spot of words) await tryAt(page, spot, `${label} chatted`, persona);
    // The wheel over her face, on a message, scrolls the chat.
    const wheelAt = empties[0] || words[0];
    if (wheelAt) {
      await stopFollowing(page); await scrollTo(page, Math.max(wheelAt.top, 400));
      const before = await page.evaluate(`document.querySelector('#messages').scrollTop`);
      await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: wheelAt.x, y: wheelAt.y }); await delay(120);
      await page.evaluate('window.__clicks=[];true');
      await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: wheelAt.x, y: wheelAt.y, deltaX: 0, deltaY: -300 }); await delay(400);
      const after = await page.evaluate(`document.querySelector('#messages').scrollTop`), wheelResult = await seen(page);
      check(`${label}: the wheel over her face scrolls the chat`, after < before && quiet(wheelResult), { before, after, ...wheelResult });
    }
    await shot(page, `chatted-${persona}-960.png`);
    check(`${label}: no console errors or warnings`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  // 2. Links, code and tables (the Markdown test service's reply), 1536×730.
  {
    const fixture = await createMarkdownUiFixture(); fixtures.push(fixture); await fixture.signIn(cdp);
    const page = await ready(cdp, fixture.url, { width: 1536, height: 730 });
    await say(page, '看看 Markdown');
    await page.waitFor(`document.querySelector('#messages .message.assistant:last-child .markdown-code-copy')`, 'the rendered Markdown', 10000);
    await stopFollowing(page);
    // A link: the page keeps it from opening example.org here, but it gets the click.
    await page.evaluate(`window.__linkClicks=[];document.addEventListener('click',event=>{const a=event.target.closest('a[href^="https://example.org"]');if(a){event.preventDefault();window.__linkClicks.push(a.textContent);}},true);true`);
    const reply = '#messages .message.assistant:last-child';
    const link = await centre(page, `${reply} .message-body a[href="https://example.org/docs"]`);
    const linkResult = await touch(page, link), linkClicks = await page.evaluate('window.__linkClicks');
    check('Markdown: a link in a reply gets the click and does not touch her', linkClicks.length === 1 && quiet(linkResult), { link, linkClicks, ...linkResult });
    const copyCode = await centre(page, `${reply} .markdown-code-copy`);
    const copyCodeResult = await touch(page, copyCode);
    const copyCodeLabel = await page.evaluate(`document.querySelector(${JSON.stringify(reply + ' .markdown-code-copy')}).textContent`);
    check('Markdown: the copy-code button still copies and does not touch her', ['已复制', '复制失败'].includes(copyCodeLabel) && quiet(copyCodeResult), { copyCodeLabel, ...copyCodeResult });
    const code = await page.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(reply + ' pre')}).getBoundingClientRect();return {x:Math.round(r.right-24),y:Math.round(r.bottom-12)};})()`);
    check('Markdown: the empty part of a code block does not touch her', quiet(await touch(page, code)), code);
    for (const [name, selector] of [['inline code', ':not(pre)>code'], ['a table cell', 'td']]) {
      const at = await centre(page, `${reply} ${selector}`);
      check(`Markdown: ${name} does not touch her`, at && quiet(await touch(page, at)), at);
    }
    // The empty space beside the heading, inside the reply's bubble, still reaches her (here as a flower, or a zone).
    const blank = await page.evaluate(`(()=>{const h=document.querySelector(${JSON.stringify(reply + ' h3')});h.scrollIntoView({block:'center'});const body=h.closest('.message-body').getBoundingClientRect(),range=document.createRange();range.selectNodeContents(h);const r=range.getBoundingClientRect();return {x:Math.round(Math.min(body.right-20,r.right+60)),y:Math.round(r.top+r.height/2),room:Math.round(body.right-r.right)};})()`);
    const blankAt = await page.evaluate(`window.__probe(${blank.x},${blank.y})`), blankResult = await touch(page, blank);
    check('Markdown: the empty space beside a short heading in the reply reaches her', blank.room > 50 && blankAt.kind === 'empty' && blankResult.clicks.length === 1, { blank, blankAt, ...blankResult });
    await shot(page, 'markdown-1536.png');
    check('Markdown: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  // 3. Other sizes: just opened, then after replies.
  for (const [width, height, persona, finger] of [[1366, 657, 'human', false], [1920, 960, 'demon', false], [390, 844, 'human', true], [844, 390, 'human', true]]) {
    const fixture = await createUiAcceptanceFixture({ configExtra: persona === 'demon' ? 'GREETING=on\nHER_LIFE=off\nPERSONA=demon' : 'GREETING=on\nHER_LIFE=off' }); fixtures.push(fixture); await fixture.signIn(cdp);
    const page = await ready(cdp, fixture.url, { width, height, mobile: finger });
    const label = `${persona} ${width}×${height}${finger ? ' (finger taps)' : ''}`;
    await looksRight(page, `${label} just opened`, persona, { finger, opened: true });
    await shot(page, `opened-${persona}-${width}.png`);
    for (const text of finger ? ['NORMAL 你好呀', 'LONG 讲个长一点的'] : ['NORMAL 你好呀']) await say(page, text);
    await delay(500);
    await looksRight(page, `${label} after replies`, persona, { finger });
    await shot(page, `chatted-${persona}-${width}.png`);
    // On a phone held upright the chat starts below her chin: nothing lies over her face. Held sideways it fits neither and
    // the long reply covers her face: a tap on its empty space reaches her, a tap on its words does not.
    if (finger && height > width) await looksClear(page, `${label} after replies`, persona, { finger });
    if (finger && width > height) {
      await stopFollowing(page);
      const spots = spotsOf((await page.evaluate(SCAN)).found), empty = spots.find(spot => spot.kind !== 'words'), onWords = spots.find(spot => spot.kind === 'words');
      check(`${label} after replies: scrolling the chat, a reply's empty space and its words lie over her face somewhere`, empty && onWords, spots);
      for (const spot of [empty, onWords]) if (spot) await tryAt(page, spot, `${label} after replies`, persona, { finger });
    }
    check(`${label}: no console errors or warnings`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  const upstream = fixtures.filter(fixture => fixture.stats).flatMap(fixture => fixture.stats().upstream);
  check('only the mock model was asked', upstream.length > 0 && upstream.every(record => record.model === 'gpt-6-astra'), upstream.length);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
