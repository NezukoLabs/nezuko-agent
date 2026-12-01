// 别让消息挡住她的脸的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型按 control.replies 依次回写好的话；2026-10-10，方案 C）。
// 先聊一段 16 条的长对话（长短混着、有分条回复）、一段两轮的短对话和一段一轮的对话，再在各种窗口下打开：
// - 放得下时（1280×800、1440×900、1920×1080、1366×657、1024×768，侧栏开着）：聊天栏靠左、宽 420 到 760，她的脸整个在聊天栏右边、在窗口里，
//   没有一条消息压在脸上，月亮跟着她，右边的按钮不压她能摸的地方，不横着滚；
// - 放不下、窗口够高时（390×844、760×1000）：消息区从她下巴下面开始，没有消息压在脸上；一轮的对话贴着下面（760×1000 下量）；
// - 又窄又矮（900×540、844×390）：照旧居中；欢迎页照旧（聊天栏居中，她在原来的地方）；
// - 1280 下收起、展开侧栏：聊天栏跟着挪，脸一直露着；
// - 打开页面时她不滑动，你按过鼠标或键盘以后进出对话她有半秒的挪动；系统要求减少动态效果时没有；
// - 点她的鼻尖她有反应；她脸红时脸露着；晚上说晚安时月光照在她脸上；
// - 控制台没有报错。截图放在 test/tmp/browser/face-clear/。
// 用法：npm run acceptance -- face-clear（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const LONG = [
  ['我回来啦', '你回来啦！\n\n今天辛苦了，先喝口水歇一歇吧。'],
  ['今天开了一整天的会，脑袋都要炸了', '一整天的会也太累了……先把肩膀放松下来，慢慢深呼吸几次。晚上要是还有精神，我们就聊点轻松的；要是累了，就早点洗个热水澡睡觉。明天的事明天再说，今天你已经很努力啦。'],
  ['嗯嗯', '嗯，我在呢。'],
  ['你今天做了什么呀', '我今天和哥哥一起去山下的镇子上卖炭啦。\n\n路上看到一棵桂花树开得正好，香香的，我偷偷摘了一小枝。\n\n（把桂花递给你）给你闻闻～'],
  ['好香！我也想去镇子上看看', '好呀，等你休息好了，我们一起去。镇子口有一家卖团子的小铺，三色团子可好吃了，我请你吃！'],
  ['那说好了，周末去', '说好了！\n\n（伸出小拇指）拉钩～'],
  ['帮我列一下明天要带的东西：会议材料、雨伞、充电器', '好的，明天要带的：\n\n1. 会议材料（今晚就放进包里）\n2. 雨伞，天气预报说下午有雨\n3. 充电器和数据线\n\n出门前我再提醒你一次哦。'],
  ['谢谢你，有你真好', '嘿嘿……\n\n能帮到你，我也很开心。'],
];
const SHORT = [['在吗', '在呀！\n\n怎么啦？'], ['今天好累', '辛苦啦……\n\n要不要先歇一会儿？我陪着你。']];
const TINY = [['晚上好', '晚上好呀。']];
const BESIDE = [[1280, 800], [1440, 900], [1920, 1080], [1366, 657], [1024, 768]], BELOW = [[390, 844], [760, 1000]], NEITHER = [[900, 540], [844, 390]];

const fixture = await createUiAcceptanceFixture({ configExtra: 'GOODNIGHT=on' });
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const snap = 'window.NezukoApp.snapshot()';
const DAY = '2026-10-10T15:00:00', NIGHT = '2026-10-10T23:00:00';
const clockTo = async (page, moment) => { await control({ today: moment }); if (page) await page.evaluate('window.NezukoApp.syncClock().then(()=>true)'); await delay(250); };

// 页面里量一遍：摆法、主区域、聊天栏、消息区、她的脸（立绘 1024×1536 里脸左右 300–724、头顶 17、下巴 510）、看得见的消息压在脸上的面积、
// 月亮的中线、右边按钮有没有压到她能摸的地方、横着滚不滚、她的框的 left 和动画时长。
const MEASURE = `(()=>{const r=e=>{const b=e.getBoundingClientRect();return {left:b.left,top:b.top,right:b.right,bottom:b.bottom,width:b.width,height:b.height};};
  const m=document.querySelector('#character-mover').getBoundingClientRect(),w=m.width,h=m.height;
  const face={left:m.left+w*300/1024,right:m.left+w*724/1024,top:m.top+h*17/1536,bottom:m.top+h*510/1536};
  const box=r(document.querySelector('#messages')),cut=(a,b)=>({left:Math.max(a.left,b.left),right:Math.min(a.right,b.right),top:Math.max(a.top,b.top),bottom:Math.min(a.bottom,b.bottom)}),area=x=>Math.max(0,x.right-x.left)*Math.max(0,x.bottom-x.top);
  const parts=[...document.querySelectorAll('#messages .message.user .message-body,#messages .reply-bubble,#messages .message.assistant .message-body:not(.reply-split),#messages .message-actions')].map(n=>cut(n.getBoundingClientRect(),box));
  const covered=parts.reduce((sum,p)=>sum+area(cut(p,face)),0);
  const moon=r(document.querySelector('.ambient .moon-disc')),side=[...document.querySelectorAll('#side-actions .side-toggle')].filter(b=>!b.hidden).map(r);
  const zones=[...document.querySelectorAll('.character-hotspot')].map(z=>({zone:z.dataset.zone,r:r(z)}));
  const list=[...document.querySelectorAll('#messages > .message')].map(r);
  return {beside:document.body.classList.contains('chat-beside'),below:document.body.classList.contains('chat-below'),glide:document.body.classList.contains('chat-glide'),
    view:{width:innerWidth,height:innerHeight,scroll:document.documentElement.scrollWidth},main:r(document.querySelector('main')),column:r(document.querySelector('.workspace')),
    conversation:r(document.querySelector('#conversation')),messages:box,face,faceCentre:(face.left+face.right)/2,covered:Math.round(covered),moonCentre:moon.left+moon.width/2,
    sideOverZones:zones.filter(z=>side.some(s=>area(cut(s,z.r))>1)).map(z=>z.zone),first:list[0]||null,last:list.at(-1)||null,
    floatLeft:parseFloat(getComputedStyle(document.querySelector('#character-float')).left),transition:getComputedStyle(document.querySelector('#character-float')).transitionDuration};})()`;
const round = value => Array.isArray(value) ? value.map(round) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === 'number' ? Math.round(item) : round(item)])) : value;
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;

let browser = null;
try {
  await clockTo(null, DAY);
  browser = await launch(); await fixture.signIn(browser.cdp);
  const open = async (width, height, { id = null, reduced = false } = {}) => {
    const issues = [], page = await openPage(browser.cdp, { width, height, mobile: width < 500, issues });
    page.issues = issues;
    if (reduced) await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await page.navigate(fixture.url);
    await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready', 20000);
    if (id) {
      await page.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(id)});true`);
      await page.waitFor(`${snap}.sessionId===${JSON.stringify(id)}&&!${snap}.viewLoading&&${snap}.messages.length>0&&!document.querySelector('#messages .reply-typing')`, 'the conversation', 15000);
      await delay(600);
      await page.evaluate(`(()=>{const m=document.querySelector('#messages');m.scrollTop=m.scrollHeight;return true;})()`); await delay(300);
    } else { await page.evaluate('window.NezukoApp.newConversation();true'); await delay(500); }
    return page;
  };
  const measure = async page => round(await page.evaluate(MEASURE));
  const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
  const say = async (page, said, reply) => {
    await control({ replies: [reply] });
    const before = await page.evaluate(`${snap}.messages.length`);
    await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(said)});document.querySelector('#send').click();true`);
    await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'the reply', 30000);
    await page.waitFor(`!document.querySelector('#messages .reply-typing')`, 'all bubbles', 15000); await delay(300);
  };
  // 按一下 Shift（页面上什么都不会发生，只算“你动过页面”）。
  const shift = async page => { await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }); await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }); await delay(50); };
  const press = async (page, x, y) => { await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }); };

  // ---- 1. 聊三段对话（1920 宽）；欢迎页照旧 ----
  const ids = {};
  {
    const page = await open(1920, 1080);
    const welcome = await measure(page);
    check('the welcome page is as before: no new layout, the column in the middle, she in her place', !welcome.beside && !welcome.below && near(welcome.column.left + welcome.column.width / 2, welcome.main.left + welcome.main.width / 2, 2), { column: welcome.column, main: welcome.main });
    check('opened without touching anything, she has no glide yet', !welcome.glide && welcome.transition === '0s', welcome.transition);
    await shot(page, 'welcome-1920.png');
    for (const [name, turns] of [['tiny', TINY], ['short', SHORT], ['long', LONG]]) {
      await page.evaluate('window.NezukoApp.newConversation();true'); await delay(400);
      for (const [said, reply] of turns) await say(page, said, reply);
      ids[name] = await page.evaluate(`${snap}.sessionId`);
    }
    check('three conversations: one turn, two turns and eight turns (16 messages)', await page.evaluate(`${snap}.messages.length`) === 16 && Object.values(ids).every(Boolean), ids);
    check('1920: no console errors while chatting', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }

  // ---- 2. 放得下：聊天栏靠左，她在右边 ----
  for (const [width, height] of BESIDE) {
    const page = await open(width, height, { id: ids.long }), at = await measure(page), size = `${width}×${height}`;
    check(`${size}: the chat moves aside (chat-beside)`, at.beside && !at.below, { beside: at.beside, below: at.below });
    check(`${size}: the column starts at the left of the main area, 420 to 760 wide`, near(at.column.left, at.main.left) && at.column.width >= 420 && at.column.width <= 760, { column: at.column, main: at.main });
    check(`${size}: her whole face is right of the chat and inside the window`, at.messages.right + 16 <= at.face.left && at.face.right <= width + 1 && at.face.left >= at.column.right, { messages: at.messages.right, column: at.column.right, face: at.face });
    check(`${size}: no message covers her face`, at.covered === 0, at.covered);
    check(`${size}: the moon follows her`, near(at.moonCentre, at.faceCentre, 3), { moon: at.moonCentre, face: at.faceCentre });
    check(`${size}: the buttons on the right do not cover where she can be touched, and nothing scrolls sideways`, at.sideOverZones.length === 0 && at.view.scroll <= width, { zones: at.sideOverZones, scroll: at.view.scroll });
    check(`${size}: no console errors`, page.issues.length === 0, page.issues.join(' | '));
    await shot(page, `chat-${width}.png`);
    if (width === 1280) {
      // 收起侧栏：聊天栏跟着往左挪，脸照样露着；再展开：回到原来的位置。
      await page.evaluate(`document.querySelector('#sidebar-collapse').click();true`); await delay(900);
      const folded = await measure(page);
      check('1280: with the sidebar folded the chat follows it to the left and her face stays clear', folded.beside && folded.column.left < at.column.left - 100 && near(folded.column.left, folded.main.left) && folded.covered === 0 && folded.messages.right + 16 <= folded.face.left, { before: at.column.left, after: folded.column.left, face: folded.face.left });
      await shot(page, 'chat-1280-sidebar-folded.png');
      await page.evaluate(`document.querySelector('#history-toggle').click();true`); await delay(900);
      const back = await measure(page);
      check('1280: with the sidebar back the chat and she are where they were', back.beside && near(back.column.left, at.column.left) && near(back.faceCentre, at.faceCentre, 2), { column: back.column.left, face: back.faceCentre });
      // 点她的鼻尖：她有反应（脸上没有消息挡着）。
      const nose = await page.evaluate(`(r=>({x:r.left+r.width/2,y:r.top+r.height/2}))(document.querySelector('.character-hotspot[data-zone="nose"]').getBoundingClientRect())`);
      const free = await page.evaluate(`(()=>{const n=document.querySelector('.character-hotspot[data-zone="nose"]').getBoundingClientRect(),hit=document.elementFromPoint(n.left+n.width/2,n.top+n.height/2);return !hit.closest('#messages')&&!hit.closest('.workspace');})()`);
      await press(page, nose.x, nose.y);
      const reacted = await page.waitFor(`document.querySelector('#follow-note').textContent==='诶？鼻尖有点痒'`, 'her nose', 4000).then(() => true, () => false);
      check('1280: nothing of the chat lies on her nose, and a click there reaches her', free && reacted, { free, note: await page.evaluate(`document.querySelector('#follow-note').textContent`) });
      // 她脸红的时候：脸露着。
      await delay(1500);
      await page.evaluate(`window.dispatchEvent(new CustomEvent('nezuko:cue',{detail:{cue:'blush'}}));true`);
      const blushing = await page.waitFor(`JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}').blush>0.75`, 'blushing', 8000).then(() => true, () => false);
      const blush = await measure(page);
      check('1280: while she blushes her face is in full view', blushing && blush.covered === 0, { blushing, covered: blush.covered });
      await shot(page, 'blush-1280.png');
      // 晚上说晚安：月光照在她脸上（在旁边，不在中间）。
      await clockTo(page, NIGHT);
      await page.evaluate(`document.querySelector('#goodnight-toggle').click();true`); await delay(900);
      const moon = await page.evaluate(`(()=>{const v=document.querySelector('#goodnight');return {open:!v.hidden,x:parseFloat(v.style.getPropertyValue('--moon-x'))};})()`), lit = await measure(page);
      check('1280 at night: saying good night, the moonlight falls on her face beside the chat', moon.open && near(moon.x, lit.faceCentre, 4) && lit.beside, { moon, face: lit.faceCentre });
      await shot(page, 'goodnight-1280.png');
      await page.evaluate(`document.querySelector('#goodnight-stay').click();true`); await delay(400);
      await clockTo(page, DAY);
    }
    await page.close();
  }

  // ---- 3. 放不下、窗口够高：消息区从她下巴下面开始 ----
  for (const [width, height] of BELOW) {
    const page = await open(width, height, { id: ids.long }), at = await measure(page), size = `${width}×${height}`;
    check(`${size}: the chat starts below her chin (chat-below)`, at.below && !at.beside && at.conversation.top >= at.face.bottom - 1, { conversation: at.conversation.top, chin: at.face.bottom });
    check(`${size}: no message covers her face, nothing scrolls sideways`, at.covered === 0 && at.view.scroll <= width, { covered: at.covered, scroll: at.view.scroll });
    check(`${size}: no console errors`, page.issues.length === 0, page.issues.join(' | '));
    await shot(page, `chat-${width}.png`);
    await page.close();
  }
  {
    const page = await open(760, 1000, { id: ids.tiny }), at = await measure(page);
    check('760×1000: a one-turn conversation sits at the bottom, by the input box, with room above it', at.below && at.last && at.messages.bottom - at.last.bottom < 60 && at.first.top - at.messages.top > 100, { first: at.first, last: at.last, messages: at.messages });
    await shot(page, 'tiny-760.png');
    const short = await open(390, 844, { id: ids.short }), two = await measure(short);
    check('390: a two-turn conversation does not touch her face either', two.below && two.covered === 0, two.covered);
    await shot(short, 'short-390.png');
    await page.close(); await short.close();
  }

  // ---- 4. 又窄又矮：照旧 ----
  for (const [width, height] of NEITHER) {
    const page = await open(width, height, { id: ids.long }), at = await measure(page), size = `${width}×${height}`;
    check(`${size}: neither fits, so the chat stays in the middle as before`, !at.beside && !at.below && near(at.column.left + at.column.width / 2, at.main.left + at.main.width / 2, 2), { column: at.column, main: at.main });
    check(`${size}: no console errors`, page.issues.length === 0, page.issues.join(' | '));
    await shot(page, `chat-${width}x${height}.png`);
    await page.close();
  }

  // ---- 5. 挪动的动画：按过鼠标以后进对话她滑过去，半秒；减少动态效果时直接到 ----
  {
    const page = await open(1280, 800);
    const centre = await measure(page);
    await shift(page);
    const glide = await measure(page);
    check('after a key press she glides: half a second', glide.glide && /0\.5s/.test(glide.transition), glide.transition);
    await control({ replies: ['好呀。'] });
    await page.evaluate(`window.NezukoApp.setDraft('我们聊聊天');document.querySelector('#send').click();true`);
    await delay(150);
    const moving = await measure(page);
    await page.waitFor(`(x=>x.messages.length>=2&&!x.responding&&x.messages.at(-1).status==='done')(${snap})`, 'the reply', 20000); await delay(900);
    const settled = await measure(page);
    check('starting a chat from the welcome page, she glides from her place to the side', settled.beside && moving.floatLeft > centre.floatLeft + 5 && moving.floatLeft < settled.floatLeft - 5, { from: centre.floatLeft, during: moving.floatLeft, to: settled.floatLeft });
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(900);
    const home = await measure(page);
    check('a new conversation brings her back to the middle of the welcome page', !home.beside && near(home.floatLeft, centre.floatLeft, 1), { home: home.floatLeft, before: centre.floatLeft });
    check('glide: no console errors', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
    const still = await open(1280, 800, { reduced: true });
    await shift(still);
    await control({ replies: ['好呀。'] });
    await still.evaluate(`window.NezukoApp.setDraft('我们聊聊天');document.querySelector('#send').click();true`);
    await delay(150);
    const quick = await measure(still);
    check('with reduced motion she is beside the chat at once, without gliding', quick.beside && quick.transition === '0s' && quick.covered === 0, { transition: quick.transition, beside: quick.beside });
    await still.close();
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
