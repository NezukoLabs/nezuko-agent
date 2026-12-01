// 猜拳和弹额头的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型）。快速戳脸颊和鼻尖 5 下：第 4 下警告、第 5 下弹额头
// （状态小字、flick 状态、屏幕中间的“咚”、画面轻轻一抖、人物往前凑），之后几秒不理戳脸，再恢复；摸头不计数；系统要求减少动画时不抖。
// 猜拳：立绘旁边的按钮打开小面板，出拳马上出结果（不发请求、不写聊天记录），人物跟着笑、吓一跳、脸红，刷新后战绩还在；
// 对话布局里按钮点得到（宽屏），手机上从“互动玩法”打开。两种人设；390px 放得下；控制台没有报错。
// 用法：npm run acceptance -- rps（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
async function api(route, body) {
  const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const posts = () => Object.entries(fixture.stats().api).filter(([key]) => key.startsWith('POST ')).reduce((sum, [, count]) => sum + count, 0);
const snap = 'window.NezukoApp.snapshot()';
// 从页面一开始就记下：状态小字的每一次变化、body 什么时候带上了抖动的类、出现过几个“咚”。
const RECORDER = "window.__notes=[];window.__shakes=0;window.__bangs=0;document.addEventListener('DOMContentLoaded',()=>{const n=document.querySelector('#follow-note');new MutationObserver(()=>{const t=n.textContent;if(window.__notes.at(-1)!==t)window.__notes.push(t);}).observe(n,{childList:true,characterData:true,subtree:true});new MutationObserver(()=>{if(document.body.classList.contains('flick-shake'))window.__shakes++;}).observe(document.body,{attributes:true,attributeFilter:['class']});new MutationObserver(records=>{for(const r of records)for(const node of r.addedNodes)if(node.classList?.contains('flick-bang'))window.__bangs++;}).observe(document.querySelector('#interaction-effects'),{childList:true});});";
async function open(cdp, { width = 1280, height = 900, mobile = false, reduced = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; page.mobile = mobile;
  if (reduced) await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  // This browser remembers the conversation an earlier page opened; start each page on the welcome page, where no
  // chat lies over her face.
  await page.evaluate('window.NezukoApp.newConversation();true');
  await delay(600);
  return page;
}
// 一个可点区域的中心（屏幕坐标）。
const centre = (page, zone) => page.evaluate(`(()=>{const r=document.querySelector('.character-hotspot[data-zone="${zone}"]').getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`);
async function tap(page, { x, y }) {
  if (page.mobile) {
    await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
}
const state = page => page.evaluate(`({state:document.querySelector('#character-canvas').dataset.state,note:document.querySelector('#follow-note').textContent,pose:JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}'),shakes:window.__shakes,bangs:window.__bangs,notes:window.__notes.slice()})`);
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const HUMAN = ['human', '再戳就弹你额头啦！', '（弹）哼！', '被你戳到啦'], DEMON = ['demon', '（鼓起脸）嗯！再戳…弹！', '（弹）嗯！', '唔…'];
// 快速戳 5 下（脸颊和鼻尖轮流），看警告、弹额头、之后不理和恢复。结束时等过 6 秒的计数窗口。
async function flickRound(page, [persona, warn, flick, poked], { shake = true, label = persona, picture = '' } = {}) {
  const zones = {}; for (const name of ['cheekLeft', 'nose', 'cheekRight']) zones[name] = await centre(page, name);
  const before = await state(page);
  for (const [index, name] of ['cheekLeft', 'nose', 'cheekRight', 'cheekLeft', 'nose'].entries()) {
    await tap(page, zones[name]);
    if (index === 4 && picture) { await delay(180); await shot(page, picture); await delay(370); } else await delay(index === 3 ? 700 : 550);
  }
  const after = await state(page), fresh = after.notes.slice(before.notes.length);
  check(`${label}: the fourth quick poke gets the warning`, fresh.includes(warn), fresh);
  check(`${label}: the fifth gets a flick: her line, the flick state, a "咚", she leans in`, fresh.includes(flick) && after.bangs > before.bangs && after.state === 'flick' && after.pose.scale > 1.01, { state: after.state, bangs: after.bangs, scale: after.pose.scale, notes: fresh });
  check(`${label}: the page ${shake ? 'shakes a little' : 'does not shake (less motion)'}`, shake ? after.shakes > before.shakes : after.shakes === 0, after.shakes);
  await tap(page, zones.cheekLeft); await delay(300);
  const ignored = await state(page);
  check(`${label}: right after the flick a poke is ignored`, ignored.state !== 'cheek' && ignored.notes.length === after.notes.length, { state: ignored.state, notes: ignored.notes.slice(after.notes.length) });
  await delay(4300); await tap(page, zones.cheekRight); await delay(250);
  const back = await state(page);
  check(`${label}: a few seconds later she answers pokes again`, back.notes.at(-1) === poked, back.notes.slice(-2));
  await delay(6200);
}
const round = async (page, hand, roll) => {
  await page.evaluate(`Math.random=()=>${roll};document.querySelector('#rps-${hand}').click();true`); await delay(120);
  return page.evaluate(`({result:document.querySelector('#rps-result').textContent,words:document.querySelector('#rps-words').textContent,score:document.querySelector('#rps-score').textContent,note:document.querySelector('#follow-note').textContent})`);
};
const reached = async (page, expression, label, timeout = 2500) => { try { await page.waitFor(expression, label, timeout); return true; } catch { return false; } };
const pose = key => `JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}').${key}`;

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  // 1. 1280，人类时期：弹额头，摸头不计数。
  let page = await open(cdp);
  await flickRound(page, HUMAN, { label: '1280 human', picture: 'flick-1280.png' });
  {
    const zones = { crown: await centre(page, 'crown'), cheekLeft: await centre(page, 'cheekLeft'), nose: await centre(page, 'nose') };
    const before = await state(page);
    for (const name of ['cheekLeft', 'crown', 'nose', 'crown', 'cheekLeft', 'crown', 'nose']) { await tap(page, zones[name]); await delay(560); }
    const now = await state(page), fresh = now.notes.slice(before.notes.length);
    check('patting her head in between does not count: the fourth poke is only the warning', fresh.includes('再戳就弹你额头啦！') && fresh.includes('嗯嗯…再摸摸头吧') && !fresh.includes('（弹）哼！') && now.bangs === before.bangs, fresh);
    await delay(6200);
  }
  // 2. 猜拳：按钮在立绘旁边、没被挡住；面板里三种拳；按随机数出三种结果，状态小字和人物跟着变。
  const toggle = await page.evaluate(`(()=>{const t=document.querySelector('#rps-toggle'),r=t.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {text:t.textContent.trim(),right:Math.round(innerWidth-r.right),bottom:Math.round(innerHeight-r.bottom),free:!!hit&&t.contains(hit)};})()`);
  check('the ✊ 猜拳 button sits beside her at the right edge and nothing covers it', toggle.text === '✊猜拳' && toggle.free && toggle.right < 40, toggle);
  const postsBefore = posts(), upstreamBefore = fixture.stats().upstreamCount;
  await page.evaluate(`document.querySelector('#rps-toggle').click();true`);
  const panel = await page.evaluate(`(()=>{const p=document.querySelector('#rps-panel'),r=p.getBoundingClientRect();return {open:!p.hidden&&r.width>0,expanded:document.querySelector('#rps-toggle').getAttribute('aria-expanded'),note:p.querySelector('.rps-note').textContent,hands:[...p.querySelectorAll('.rps-hand')].map(b=>b.textContent.trim()),score:document.querySelector('#rps-score').textContent,inside:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight};})()`);
  check('the button opens the panel: three hands, the little note, the score', panel.open && panel.inside && panel.expanded === 'true' && panel.note === '祢豆子猜拳从来没输过' && panel.hands.join('|') === '✊石头|✌️剪刀|✋布' && panel.score === '你 0 胜，她 0 胜', panel);
  await shot(page, 'rps-panel-1280.png');
  let played = await round(page, 'rock', 0.1);
  check('she wins most rounds: her hand, her proud words, the score, her line under the portrait', played.result === '你出石头，她出布——她赢了。' && played.words === '嘿嘿，我可是从来没输过哦' && played.score === '你 0 胜，她 1 胜' && played.note === '我出布，我赢啦', played);
  check('winning, she smiles with her eyes closed', await reached(page, `${pose('closed')}>0.85`, 'smiling'));
  await delay(1500);
  played = await round(page, 'scissors', 0.95);
  check('now and then you win, and she is surprised', played.result === '你出剪刀，她出布——你赢了。' && played.words === '怎么会……再来一次！' && played.score === '你 1 胜，她 1 胜' && played.note === '我出布……你赢了', played);
  check('losing, she starts', await reached(page, `${pose('wide')}>0.1`, 'startled'));
  check('and blushes', await reached(page, `${pose('blush')}>0.5`, 'blushing'));
  await delay(1500);
  played = await round(page, 'paper', 0.75);
  check('a draw now and then', played.result === '你出布，她出布——平手。' && played.words === '一样的！再来一次嘛' && played.score === '你 1 胜，她 1 胜，平手 1 次' && played.note === '我也出布，平手', played);
  check('playing sends nothing to the service and writes nothing into the chat', posts() === postsBefore && fixture.stats().upstreamCount === upstreamBefore && await page.evaluate(`${snap}.messages.length`) === 0, fixture.stats().api);
  await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));true`); await delay(100);
  check('Esc folds the panel away', await page.evaluate(`document.querySelector('#rps-panel').hidden&&document.querySelector('#rps-toggle').getAttribute('aria-expanded')==='false'`));
  check('1280 human: no page errors', page.issues.length === 0, page.issues.join(' | '));
  // 刷新：战绩还在；点面板外面收起。
  await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true`, 'reloaded'); await delay(300);
  await page.evaluate(`document.querySelector('#rps-toggle').click();true`);
  check('after a refresh the score is still there', await page.evaluate(`document.querySelector('#rps-score').textContent`) === '你 1 胜，她 1 胜，平手 1 次');
  await tap(page, { x: 60, y: 600 }); await delay(150);
  check('a press outside the panel folds it away', await page.evaluate(`document.querySelector('#rps-panel').hidden`));
  // 对话布局（宽屏）：按钮在聊天栏右边，照样点得到。
  await page.evaluate(`window.NezukoApp.setDraft('你好');document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===2&&!x.responding&&x.messages.at(-1).status==='done')(${snap})`, 'a reply', 20000);
  const inChat = await page.evaluate(`(()=>{const t=document.querySelector('#rps-toggle'),r=t.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {conversation:document.body.classList.contains('in-conversation'),free:!!hit&&t.contains(hit)};})()`);
  check('in a conversation at 1280 the button is still free to press', inChat.conversation && inChat.free, inChat);
  check('1280 after a refresh: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 3. 鬼时期：弹额头和猜拳都是短句和括号。
  check('switching to the demon Nezuko', (await api('/api/settings', { changes: { PERSONA: 'demon' } })).status === 200);
  page = await open(cdp);
  await flickRound(page, DEMON, { label: '1280 demon' });
  await page.evaluate(`document.querySelector('#rps-toggle').click();true`);
  played = await round(page, 'rock', 0.2);
  check('demon: her rock-paper-scissors words are little sounds', played.result === '你出石头，她出布——她赢了。' && played.words === '嗯嗯！（得意地挺起胸）' && played.note === '（布）嗯嗯！赢！' && played.score === '你 1 胜，她 2 胜，平手 1 次', played);
  await shot(page, 'rps-demon-1280.png');
  check('1280 demon: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 4. 系统要求减少动画：人物互动默认关着，戳脸没有反应；手动打开以后照样会弹额头，只是画面不抖。
  check('switching back to the human Nezuko', (await api('/api/settings', { changes: { PERSONA: 'human' } })).status === 200);
  page = await open(cdp, { reduced: true });
  {
    const cheek = await centre(page, 'cheekLeft'), before = await state(page);
    for (let n = 0; n < 5; n++) { await tap(page, cheek); await delay(300); }
    const idle = await state(page);
    check('less motion, interactions off: pokes do nothing', idle.bangs === 0 && !idle.notes.slice(before.notes.length).some(text => /弹|戳/.test(text)), idle.notes);
  }
  await page.evaluate(`document.querySelector('#motion-toggle').click();true`); await delay(400);
  await flickRound(page, HUMAN, { shake: false, label: 'less motion' });
  check('less motion: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 5. 390px，两种人设：按钮和面板放得下，手指快速戳 5 下也会弹额头；对话里从“互动玩法”打开面板。
  for (const [persona, lines] of [['demon', DEMON], ['human', HUMAN]]) {
    check(`390px ${persona}: persona set`, (await api('/api/settings', { changes: { PERSONA: persona } })).status === 200);
    page = await open(cdp, { width: 390, height: 844, mobile: true });
    await page.evaluate(`document.querySelector('#rps-toggle').click();true`); await delay(150);
    const fit = await page.evaluate(`(()=>{const t=document.querySelector('#rps-toggle').getBoundingClientRect(),p=document.querySelector('#rps-panel').getBoundingClientRect(),hit=document.elementFromPoint(t.left+t.width/2,t.top+t.height/2);return {scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,height:innerHeight,free:!!hit&&document.querySelector('#rps-toggle').contains(hit),toggle:{left:Math.round(t.left),right:Math.round(t.right),top:Math.round(t.top),bottom:Math.round(t.bottom)},panel:{left:Math.round(p.left),right:Math.round(p.right),top:Math.round(p.top),bottom:Math.round(p.bottom)}};})()`);
    check(`390px ${persona}: the button is free to press, it and the panel fit, nothing scrolls sideways`, fit.free && fit.scroll <= fit.client && fit.toggle.left >= 0 && fit.toggle.right <= fit.client && fit.panel.left >= 0 && fit.panel.right <= fit.client && fit.panel.top >= 0 && fit.panel.bottom <= fit.toggle.top, fit);
    await shot(page, `rps-panel-390-${persona}.png`);
    await page.evaluate(`document.querySelector('#rps-close').click();true`); await delay(100);
    check(`390px ${persona}: the × folds it away`, await page.evaluate(`document.querySelector('#rps-panel').hidden`));
    await flickRound(page, lines, { label: `390px ${persona}`, picture: `flick-390-${persona}.png` });
    if (persona === 'human') {
      await page.evaluate(`window.NezukoApp.setDraft('你好');document.querySelector('#send').click();true`);
      await page.waitFor(`(x=>x.messages.length===2&&!x.responding&&x.messages.at(-1).status==='done')(${snap})`, 'a reply on the phone', 20000);
      await page.evaluate(`document.querySelector('#interaction-help').click();true`); await delay(200);
      await page.evaluate(`document.querySelector('#rps-from-guide').click();true`); await delay(200);
      const guided = await page.evaluate(`(()=>{const p=document.querySelector('#rps-panel').getBoundingClientRect();return {guide:document.querySelector('#interaction-guide').open,open:!document.querySelector('#rps-panel').hidden,inside:p.left>=0&&p.right<=innerWidth&&p.top>=0&&p.bottom<=innerHeight};})()`);
      check('390px in a conversation: the interaction guide opens the panel and closes itself', !guided.guide && guided.open && guided.inside, guided);
      played = await round(page, 'scissors', 0.5);
      check('390px: a round from there works as well', played.result === '你出剪刀，她出石头——她赢了。' && played.score === '你 1 胜，她 3 胜，平手 1 次', played);
      await shot(page, 'rps-from-guide-390.png');
    }
    check(`390px ${persona}: no page errors`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
