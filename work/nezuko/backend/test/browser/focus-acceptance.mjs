// 陪你专注的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型）。立绘旁边的“⏳ 陪我专注”打开面板，选 25 分钟开始：倒计时在走、她说一句
// 就安静下来、不跟着鼠标看、戳她只小声提醒不弹额头；收起、暂停、继续；聊天照常；刷新后接着走。用测试服务的时钟快进走完一轮：面板上是她的话、
// 花瓣、点头和笑，记录进了小本子和聊天的系统提示。休息有小倒计时、可以跳过。窗口不在前台时发通知、标题闪，回来再庆祝；没有通知权限时只闪标题。
// 提前结束不足 5 分钟不记、满 5 分钟照记。两种人设；系统要求减少动画时也正常（用浏览器自带的通知接口）；390px 放得下，对话里从输入框下面的
// 小倒计时和“互动玩法”打开；第二天写日记的请求里带着专注的次数和时长；控制台没有报错。
// 用法：npm run acceptance -- focus（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
async function api(route, body) {
  const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const focusNow = async () => (await fetch(fixture.url + '/api/focus', { headers: fixture.headers })).json();
const stats = () => fixture.stats();
const recorded = () => stats().api['POST /api/focus/record'] || 0;
const snap = 'window.NezukoApp.snapshot()', focus = `${snap}.focus`;
// 把测试服务的时钟往后拨 ms 毫秒（多拨 2 秒，因为时刻只精确到秒），再让页面对一次时钟。
const pad = value => String(value).padStart(2, '0');
const stamp = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
async function forward(page, ms) {
  const { now } = await control({});
  await control({ today: stamp(new Date(new Date(now).getTime() + ms + 2000)) });
  if (page) await page.evaluate('window.NezukoApp.syncClock().then(()=>true)');
}
const HUMAN = { persona: 'human', start: '我陪着你，加油', quiet: '安静地陪着你', hush: '嘘……先专心', warn: '再戳就弹你额头啦！', flick: '（弹）哼！', done: ['到点啦，辛苦了，起来活动一下吧', '这一轮专注完成啦，喝口水、歇一会儿吧', '好厉害，一直坚持到了最后。让眼睛休息一下吧', '时间到啦，你很努力了，去伸个懒腰吧'] };
const DEMON = { persona: 'demon', start: '嗯！（坐好）', quiet: '……（陪着）', hush: '嘘…（摇头）', warn: '（鼓起脸）嗯！再戳…弹！', flick: '（弹）嗯！', done: ['嗯嗯！（拍拍你）休息…', '（举起小手）到…点了！', '嗯！厉害！（递水）', '（轻轻拉你的袖子）休息…嗯嗯！'] };
// 从页面一开始就记下：状态小字的每一次变化、出现过几个“咚”、画面抖了几次、飘了几片花瓣、标题的每一次变化。
// 窗口有没有焦点由测试说了算（__focused）；notices 为 true 时换上假的浏览器通知：记下征求权限的次数和发出的通知，给不给权限看 __grant。
const recorder = notices => `window.__notes=[];window.__bangs=0;window.__shakes=0;window.__petals=0;window.__titles=[];window.__focused=true;document.hasFocus=()=>window.__focused;
${notices ? "window.__notices=[];window.__asked=0;window.__grant='granted';window.Notification=class{static permission='default';static requestPermission(){window.__asked++;this.permission=window.__grant;return Promise.resolve(window.__grant);}constructor(title,options){window.__notices.push({title,body:options&&options.body,tag:options&&options.tag});}close(){}};" : ''}
document.addEventListener('DOMContentLoaded',()=>{const n=document.querySelector('#follow-note');new MutationObserver(()=>{const t=n.textContent;if(window.__notes.at(-1)!==t)window.__notes.push(t);}).observe(n,{childList:true,characterData:true,subtree:true});
new MutationObserver(()=>{if(document.body.classList.contains('flick-shake'))window.__shakes++;}).observe(document.body,{attributes:true,attributeFilter:['class']});
new MutationObserver(records=>{for(const r of records)for(const node of r.addedNodes){if(node.classList&&node.classList.contains('flick-bang'))window.__bangs++;if(node.classList&&node.classList.contains('touch-petal'))window.__petals++;}}).observe(document.querySelector('#interaction-effects'),{childList:true});
new MutationObserver(()=>window.__titles.push(document.title)).observe(document.querySelector('title'),{childList:true,characterData:true,subtree:true});});`;
async function open(cdp, { width = 1280, height = 900, mobile = false, reduced = false, notices = true, fresh = true } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; page.mobile = mobile;
  if (reduced) await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: recorder(notices) });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  // 这台浏览器记着上一个页面打开的对话；每个页面从欢迎页开始，没有聊天盖在她脸上。
  if (fresh) { await page.evaluate('window.NezukoApp.newConversation();true'); await delay(600); }
  return page;
}
const reload = async page => { await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'reloaded'); await delay(500); };
const click = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const text = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
// 一个元素在屏幕上的位置、看不看得见、正中间有没有被别的东西盖住，以及它显示出来的字（不算 display:none 的子元素）。
const box = (page, selector) => page.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);const text=[...e.childNodes].map(n=>n.nodeType===3?n.data:getComputedStyle(n).display==='none'?'':n.textContent).join('').trim();return {left:Math.round(r.left),top:Math.round(r.top),right:Math.round(r.right),bottom:Math.round(r.bottom),shown:!e.hidden&&r.width>0&&r.height>0,free:!!hit&&e.contains(hit),text};})()`);
const inside = (rect, view) => rect.shown && rect.left >= 0 && rect.top >= 0 && rect.right <= view.width && rect.bottom <= view.height;
const viewport = page => page.evaluate('({width:innerWidth,height:innerHeight,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth})');
const state = page => page.evaluate(`({state:document.querySelector('#character-canvas').dataset.state,focus:document.querySelector('#character-canvas').dataset.focus||'',gaze:(document.querySelector('#character-canvas').dataset.gaze||'0,0').split(',').map(Number),pose:JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}'),note:document.querySelector('#follow-note').textContent,notes:window.__notes.slice(),bangs:window.__bangs,shakes:window.__shakes,petals:window.__petals,titles:window.__titles.slice(),title:document.title,notices:(window.__notices||[]).slice(),asked:window.__asked||0})`);
const seconds = clock => { const [minutes, rest] = String(clock).split(':').map(Number); return minutes * 60 + rest; };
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
const say = async (page, words, count) => {
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(words)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply ' + count, 30000);
};
const reached = async (page, expression, label, timeout = 3000) => { try { await page.waitFor(expression, label, timeout); return true; } catch { return false; } };
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  // 测试服务的时钟定在上午 10 点：后面快进几个小时也不会过午夜。
  await control({ today: '2026-09-16T10:00:00' });

  // ---- 1. 1280，人类时期：走完一轮 ----
  let page = await open(cdp), view = await viewport(page);
  let toggle = await box(page, '#focus-toggle'); const rps = await box(page, '#rps-toggle');
  check('the ⏳ 陪我专注 button sits beside her, right above the 猜拳 button, and nothing covers it', toggle.text === '⏳陪我专注' && toggle.free && inside(toggle, view) && toggle.bottom <= rps.top && rps.top - toggle.bottom < 24 && Math.abs(toggle.right - rps.right) <= 1, { toggle, rps });
  await tap(page, { x: Math.round((toggle.left + toggle.right) / 2), y: Math.round((toggle.top + toggle.bottom) / 2) }); await delay(200);
  let panel = await box(page, '#focus-panel');
  const setup = await page.evaluate(`({presets:[...document.querySelectorAll('.focus-preset')].map(b=>b.textContent),custom:document.querySelector('#focus-minutes').placeholder,min:document.querySelector('#focus-minutes').min,max:document.querySelector('#focus-minutes').max,start:document.querySelector('#focus-start').textContent,expanded:document.querySelector('#focus-toggle').getAttribute('aria-expanded'),running:document.querySelector('#focus-running').hidden})`);
  check('it opens a small panel: 25 minutes, 45 minutes, or your own 5–120', inside(panel, view) && panel.right <= toggle.left && setup.presets.join('|') === '25 分钟|45 分钟' && setup.custom === '5–120' && setup.min === '5' && setup.max === '120' && setup.start === '开始' && setup.expanded === 'true' && setup.running, { panel, setup });
  await shot(page, 'setup-1280.png');
  await page.evaluate(`document.querySelector('#focus-minutes').value='3';document.querySelector('#focus-start').click();true`); await delay(100);
  check('three minutes is refused, in words', await text(page, '#focus-message') === '时长需要是 5 到 120 分钟之间的整数。' && await page.evaluate(`${focus}.phase`) === 'idle');
  await click(page, '#focus-25');
  await page.waitFor(`${focus}.phase==='running'`, 'the round started');
  const startedClock = await text(page, '#focus-clock');
  let now = await state(page);
  check('25 分钟 starts the round: the countdown shows 25:00 and the first round asks for notifications once', ['25:00', '24:59'].includes(startedClock) && now.asked === 1 && await page.evaluate(`${focus}.notification`) === 'granted', { startedClock, asked: now.asked });
  await page.waitFor(`document.querySelector('#character-canvas').dataset.focus==='on'&&window.__notes.includes(${JSON.stringify(HUMAN.start)})`, 'her line', 4000).catch(() => {});
  await delay(2300);
  const later = await text(page, '#focus-clock');
  check('the countdown runs', seconds(startedClock) - seconds(later) >= 2 && seconds(startedClock) - seconds(later) <= 4, { startedClock, later });
  await shot(page, 'running-1280.png');
  // 把鼠标移到她右边很远的地方再停下：她不跟着看。
  await page.mouse(1150, 300); await delay(200); await page.mouse(1180, 320); await delay(2600);
  now = await state(page);
  check('she says her line once, then keeps quiet and looks at you, not at the pointer', now.notes.filter(note => note === HUMAN.start).length === 1 && now.note === HUMAN.quiet && now.state === 'focus' && now.focus === 'on' && Math.abs(now.gaze[0]) < 1 && Math.abs(now.pose.head) < 1.5, { state: now.state, note: now.note, gaze: now.gaze, head: now.pose.head, notes: now.notes });
  // 快速戳脸颊和鼻尖 6 下：只小声提醒一次，不警告、不弹额头。
  await click(page, '#focus-close'); await delay(150);
  {
    const zones = {}; for (const name of ['cheekLeft', 'nose', 'cheekRight']) zones[name] = await centre(page, name);
    const before = await state(page);
    for (const name of ['cheekLeft', 'nose', 'cheekRight', 'cheekLeft', 'nose', 'cheekRight']) { await tap(page, zones[name]); await delay(450); }
    now = await state(page); const fresh = now.notes.slice(before.notes.length);
    check('poking her during the round gets a whispered reminder, no warning and no flick', fresh.filter(note => note === HUMAN.hush).length === 1 && !fresh.includes(HUMAN.warn) && !fresh.includes(HUMAN.flick) && !fresh.includes('被你戳到啦') && now.bangs === 0 && now.shakes === 0 && now.state === 'focus', { fresh, bangs: now.bangs, state: now.state });
  }
  // 收起以后：输入框下面那一行留着小倒计时，点它再打开；在面板外面按一下也收起。
  let mini = await box(page, '#focus-mini');
  check('collapsed, a small countdown stays under the input box', await page.evaluate(`document.querySelector('#focus-panel').hidden`) && mini.shown && /^专注中 2[34]:\d\d$/.test(mini.text) && mini.free && (await box(page, '#focus-toggle')).text === '⏳专注中', mini);
  await shot(page, 'collapsed-1280.png');
  await tap(page, { x: Math.round((mini.left + mini.right) / 2), y: Math.round((mini.top + mini.bottom) / 2) }); await delay(150);
  check('a click on it opens the panel again', await page.evaluate(`!document.querySelector('#focus-panel').hidden&&${focus}.open`));
  await tap(page, { x: 60, y: 600 }); await delay(150);
  check('a press outside the panel folds it away, and the round goes on', await page.evaluate(`document.querySelector('#focus-panel').hidden&&${focus}.phase==='running'`));
  // 暂停、继续。
  await click(page, '#focus-mini'); await click(page, '#focus-pause'); await delay(200);
  const frozen = await text(page, '#focus-clock'); await delay(1600);
  now = await state(page);
  check('暂停 stops the clock and she is as usual again; 继续 carries on without her saying the line again', await text(page, '#focus-clock') === frozen && await page.evaluate(`${focus}.phase`) === 'paused' && await text(page, '#focus-pause') === '继续' && now.focus === '' && now.state !== 'focus', { frozen, state: now.state });
  await click(page, '#focus-pause'); await delay(1500);
  now = await state(page);
  check('继续: the clock runs on and she is quiet again', seconds(frozen) - seconds(await text(page, '#focus-clock')) >= 1 && now.focus === 'on' && now.notes.filter(note => note === HUMAN.start).length === 1, { clock: await text(page, '#focus-clock') });
  // 聊天照常能用；今天还没有记录，系统提示里没有专注那一行。
  await click(page, '#focus-close');
  await say(page, '专注的时候问一句', 2);
  mini = await box(page, '#focus-mini');
  check('chatting works during the round, and the small countdown is still there in the conversation', stats().upstream.at(-1).focus === '' && await page.evaluate(`${focus}.phase`) === 'running' && mini.shown && mini.free && /^专注中 /.test(mini.text), { upstream: stats().upstream.at(-1), mini });
  await shot(page, 'chat-1280.png');
  // 刷新：接着走，不再说开始的那一句。
  const beforeReload = seconds(await page.evaluate(`${focus}.clock`));
  await reload(page);
  now = await state(page); const afterReload = seconds(await page.evaluate(`${focus}.clock`));
  check('after a reload the same round carries on, and she does not say her line again', await page.evaluate(`${focus}.phase`) === 'running' && afterReload <= beforeReload && beforeReload - afterReload < 15 && now.focus === 'on' && !now.notes.includes(HUMAN.start) && recorded() === 0, { beforeReload, afterReload, notes: now.notes });
  // 快进 25 分钟：到点。
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(400);
  await forward(page, 25 * 60000);
  await page.waitFor(`${focus}.phase==='done'`, 'the round is over', 5000).catch(() => {});
  const done = await page.evaluate(`${focus}.done`);
  panel = await box(page, '#focus-panel'); view = await viewport(page);
  check('when the time is up the panel opens by itself with her words', !!done && HUMAN.done.includes(done.text) && done.minutes === 25 && inside(panel, view) && await text(page, '#focus-words') === done.text && await text(page, '#focus-result') === '专注了 25 分钟，已记进她的小本子。' && await text(page, '#focus-title') === '到点啦', { done, panel });
  check('she smiles', await reached(page, `JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}').closed>0.85`, 'smiling'));
  await shot(page, 'done-1280.png');
  now = await state(page);
  check('she says it under the portrait too, with a flurry of petals; no notification and no title change while you are here', now.notes.includes(done?.text) && now.petals >= 12 && now.focus === '' && now.notices.length === 0 && now.titles.length === 0, { notes: now.notes.slice(-3), petals: now.petals, titles: now.titles });
  const first = await focusNow();
  check('the round is recorded once by the local service', recorded() === 1 && first.today.count === 1 && first.today.minutes === 25 && first.recent.count === 1, { recorded: recorded(), today: first.today, recent: first.recent });
  // 到点的那一页要点过才收：在面板外面按一下不收。
  await tap(page, { x: 60, y: 600 }); await delay(150);
  check('a press outside does not fold the finished round away', await page.evaluate(`${focus}.open&&${focus}.phase==='done'`));
  // 休息 5 分钟：小倒计时，可以跳过；走完了会问要不要再来一轮。
  await click(page, '#focus-break'); await delay(1300);
  const rest = await page.evaluate(`({phase:${focus}.phase,clock:document.querySelector('#focus-clock').textContent,title:document.querySelector('#focus-title').textContent,skip:!document.querySelector('#focus-skip').hidden,pause:document.querySelector('#focus-pause').hidden,end:document.querySelector('#focus-end').hidden,mini:document.querySelector('#focus-mini').textContent,toggle:document.querySelector('#focus-toggle-text').textContent,focus:document.querySelector('#character-canvas').dataset.focus||''})`);
  check('休息 5 分钟 runs a small countdown that can be skipped', rest.phase === 'break' && /^0[45]:\d\d$/.test(rest.clock) && seconds(rest.clock) < 300 && rest.title === '休息一下' && rest.skip && rest.pause && rest.end && /^休息中 0[45]:/.test(rest.mini) && rest.toggle === '休息中' && rest.focus === '', rest);
  await shot(page, 'break-1280.png');
  await click(page, '#focus-skip'); await delay(150);
  check('跳过休息 goes back to choosing a time', await page.evaluate(`${focus}.phase==='idle'&&!document.querySelector('#focus-setup').hidden&&document.querySelector('#focus-mini').hidden`));
  await page.evaluate('window.NezukoApp.startBreak();true'); await forward(page, 5 * 60000); await delay(200);
  check('a break that runs out asks whether to go again, and is not recorded', await page.evaluate(`${focus}.phase==='idle'&&${focus}.open`) && await text(page, '#focus-message') === '休息好啦，要不要再来一轮？' && recorded() === 1);
  // 窗口不在前台时到点：发一条通知，标题闪着；她等你回来再点头、笑。她的话是四句里随机挑的，可能和第一轮那句一样，
  // 所以只看这一轮开始以后状态小字说过的话。
  const awayFrom = (await state(page)).notes.length;
  await page.evaluate('window.__focused=false;true');
  await click(page, '#focus-45');
  await page.waitFor(`${focus}.phase==='running'&&${focus}.minutes===45`, '45 minutes');
  await forward(page, 45 * 60000);
  await page.waitFor(`${focus}.phase==='done'`, 'the second round is over', 5000).catch(() => {});
  await delay(2300);
  now = await state(page); const second = await page.evaluate(`${focus}.done`);
  check('away from the window: one notification with her words, and the title flashes', now.asked === 1 && now.notices.length === 1 && now.notices[0].title === '祢豆子：到点啦，休息一下吧' && now.notices[0].body === second?.text && now.notices[0].tag === 'nezuko-focus' && now.titles.length >= 2 && now.titles.includes('【到点啦，休息一下】祢豆子 · 月下小屋') && !now.notes.slice(awayFrom).includes(second?.text), { notices: now.notices, titles: now.titles.slice(0, 4), notes: now.notes.slice(awayFrom) });
  await page.evaluate(`window.__focused=true;window.dispatchEvent(new Event('focus'));true`); await delay(400);
  now = await state(page);
  check('back at the window: the title is itself again and she says her words', now.title === '祢豆子 · 月下小屋' && now.notes.slice(awayFrom).includes(second?.text), { title: now.title, notes: now.notes.slice(awayFrom) });
  await delay(1300); check('the title stays as it is', (await state(page)).title === '祢豆子 · 月下小屋');
  // 再来一轮：和刚才一样长。马上提前结束：不足 5 分钟不记。
  await click(page, '#focus-again'); await delay(200);
  check('再来一轮 starts another round of the same length', await page.evaluate(`${focus}.phase==='running'&&${focus}.minutes===45`) && ['45:00', '44:59'].includes(await text(page, '#focus-clock')));
  await click(page, '#focus-end'); await delay(300);
  check('ended early after less than five minutes: not recorded', await text(page, '#focus-message') === '这次不到 5 分钟，就不记了。' && await page.evaluate(`${focus}.phase`) === 'idle' && recorded() === 2 && (await focusNow()).today.count === 2, { recorded: recorded() });
  // 自己定 10 分钟，专注 6 分钟后提前结束：照样记 6 分钟。
  await page.evaluate(`document.querySelector('#focus-minutes').value='10';document.querySelector('#focus-start').click();true`);
  await page.waitFor(`${focus}.phase==='running'&&${focus}.minutes===10`, 'ten minutes');
  await forward(page, 6 * 60000);
  const left = seconds(await text(page, '#focus-clock'));
  await click(page, '#focus-end'); await delay(400);
  const third = await focusNow();
  check('ended early after six minutes of a ten-minute round: six minutes are recorded', left <= 240 && left > 225 && await text(page, '#focus-message') === '这次专注了 6 分钟，已记进她的小本子。' && recorded() === 3 && third.today.count === 3 && third.today.minutes === 76, { left, today: third.today });
  // 小本子的日记那一页最上面一行。
  await click(page, '#focus-close'); await click(page, '#open-notebook');
  await page.waitFor(`${snap}.notebook.open&&${snap}.notebook.diary.loaded&&!${snap}.notebook.loading`, 'notebook open');
  const line = await box(page, '#notebook-focus'), firstInPage = await page.evaluate(`document.querySelector('#notebook-diary').firstElementChild.id`);
  check('her notebook shows today and the last seven days at the top of the diary page', line.shown && line.text === '陪你专注：今天 3 次，共 1 小时 16 分钟；最近 7 天 3 次，共 1 小时 16 分钟。' && firstInPage === 'notebook-focus', line);
  await shot(page, 'notebook-1280.png');
  await click(page, '#close-notebook'); await delay(150);
  // 聊天时她知道今天专注了几次、多久。
  await say(page, '我今天专注了多久', 2);
  check('the chat request is told how often and how long today', stats().upstream.at(-1).focus === '今天你已经陪用户专注了 3 次，共 76 分钟', stats().upstream.at(-1));
  check('1280 human: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 2. 1280，鬼时期：短句和括号；没有通知权限时只在页面里提醒，标题照样闪 ----
  check('switching to the demon Nezuko', (await api('/api/settings', { changes: { PERSONA: 'demon' } })).status === 200);
  page = await open(cdp);
  await page.evaluate(`window.__grant='denied';true`);
  await click(page, '#focus-toggle'); await page.evaluate(`document.querySelector('#focus-minutes').value='5';document.querySelector('#focus-start').click();true`);
  await page.waitFor(`${focus}.phase==='running'&&window.__notes.includes(${JSON.stringify(DEMON.start)})`, 'the demon line', 4000).catch(() => {});
  await click(page, '#focus-close'); await delay(4500);
  {
    const cheek = await centre(page, 'cheekLeft'), before = await state(page);
    for (let n = 0; n < 5; n++) { await tap(page, cheek); await delay(450); }
    now = await state(page); const fresh = now.notes.slice(before.notes.length);
    check('demon: her line as the round starts, then a quiet status line; pokes get her whisper and no flick', before.notes.filter(note => note === DEMON.start).length === 1 && before.note === DEMON.quiet && before.state === 'focus' && fresh.filter(note => note === DEMON.hush).length === 1 && !fresh.includes(DEMON.warn) && !fresh.includes(DEMON.flick) && now.bangs === 0, { before: before.notes, fresh });
  }
  await page.evaluate('window.__focused=false;true');
  await forward(page, 5 * 60000);
  await page.waitFor(`${focus}.phase==='done'`, 'the demon round is over', 5000).catch(() => {});
  await delay(1200);
  now = await state(page); const demonDone = await page.evaluate(`${focus}.done`);
  check('demon, notifications refused: no notification, the title flashes, her words are demon words', now.asked === 1 && now.notices.length === 0 && await page.evaluate(`${focus}.notification`) === 'denied' && now.titles.includes('【到点啦，休息一下】祢豆子 · 月下小屋') && !!demonDone && DEMON.done.includes(demonDone.text) && await text(page, '#focus-words') === demonDone.text, { done: demonDone, titles: now.titles.slice(0, 3) });
  await page.evaluate(`window.__focused=true;window.dispatchEvent(new Event('focus'));true`); await delay(500);
  now = await state(page);
  check('demon: back at the window she says it, with petals', now.notes.includes(demonDone?.text) && now.petals >= 12 && now.title === '祢豆子 · 月下小屋', { notes: now.notes.slice(-2), petals: now.petals });
  await shot(page, 'done-demon-1280.png');
  check('1280 demon: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 3. 系统要求减少动画（人物互动默认关着），浏览器自带的通知接口：照常计时和提醒，没有花瓣 ----
  check('switching back to the human Nezuko', (await api('/api/settings', { changes: { PERSONA: 'human' } })).status === 200);
  page = await open(cdp, { reduced: true, notices: false });
  await click(page, '#focus-toggle'); await page.evaluate(`document.querySelector('#focus-minutes').value='5';document.querySelector('#focus-start').click();true`);
  await page.waitFor(`${focus}.phase==='running'`, 'the round with less motion');
  await delay(2300);
  now = await state(page);
  check('less motion: the round runs, her line shows, and the character stays paused', seconds(await text(page, '#focus-clock')) <= 298 && now.notes.includes(HUMAN.start) && now.state === 'paused' && now.focus === 'on', { clock: await text(page, '#focus-clock'), state: now.state, notes: now.notes });
  const beforeLess = recorded();
  await forward(page, 5 * 60000);
  await page.waitFor(`${focus}.phase==='done'`, 'the round with less motion is over', 5000).catch(() => {});
  await delay(500);
  now = await state(page); const lessDone = await page.evaluate(`${focus}.done`);
  check('less motion: when the time is up the panel and her words are there, without petals', !!lessDone && HUMAN.done.includes(lessDone.text) && await text(page, '#focus-words') === lessDone.text && now.notes.includes(lessDone.text) && now.petals === 0 && recorded() === beforeLess + 1, { done: lessDone, petals: now.petals });
  await shot(page, 'done-less-motion-1280.png');
  check('less motion: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 4. 390px，两种人设：按钮和面板放得下；对话里从小倒计时和“互动玩法”打开 ----
  for (const lines of [DEMON, HUMAN]) {
    const persona = lines.persona;
    check(`390px ${persona}: persona set`, (await api('/api/settings', { changes: { PERSONA: persona } })).status === 200);
    page = await open(cdp, { width: 390, height: 844, mobile: true }); view = await viewport(page);
    toggle = await box(page, '#focus-toggle'); const hand = await box(page, '#rps-toggle');
    check(`390px ${persona}: the ⏳ button sits beside the ✊ button, free to press`, toggle.text === '⏳' && toggle.free && hand.free && inside(toggle, view) && toggle.right < hand.left && hand.left - toggle.right < 16 && Math.abs(toggle.top - hand.top) <= 2, { toggle, hand });
    await tap(page, { x: Math.round((toggle.left + toggle.right) / 2), y: Math.round((toggle.top + toggle.bottom) / 2) }); await delay(200);
    panel = await box(page, '#focus-panel'); view = await viewport(page);
    check(`390px ${persona}: the panel fits above the buttons, nothing scrolls sideways`, inside(panel, view) && panel.bottom <= toggle.top && view.scroll <= view.client, { panel, view });
    await shot(page, `setup-390-${persona}.png`);
    await page.evaluate(`document.querySelector('#focus-minutes').value='5';document.querySelector('#focus-start').click();true`);
    await page.waitFor(`${focus}.phase==='running'&&window.__notes.includes(${JSON.stringify(lines.start)})`, 'the round on the phone', 4000).catch(() => {});
    panel = await box(page, '#focus-panel');
    check(`390px ${persona}: the round starts with her line and the running panel fits`, await page.evaluate(`${focus}.phase`) === 'running' && inside(panel, view) && (await state(page)).notes.includes(lines.start), panel);
    await shot(page, `running-390-${persona}.png`);
    await click(page, '#focus-close'); await delay(150);
    mini = await box(page, '#focus-mini'); view = await viewport(page);
    check(`390px ${persona}: collapsed, the small countdown fits under the input box`, mini.shown && mini.free && inside(mini, view) && /^专注中 0[45]:\d\d$/.test(mini.text) && view.scroll <= view.client, mini);
    // 对话布局：聊天盖住了她旁边的按钮，从小倒计时或“互动玩法”打开。
    await say(page, '你好', 2);
    mini = await box(page, '#focus-mini'); view = await viewport(page);
    check(`390px ${persona} in a conversation: the small countdown is still there and free to press`, mini.shown && mini.free && inside(mini, view) && view.scroll <= view.client, { mini, view });
    await tap(page, { x: Math.round((mini.left + mini.right) / 2), y: Math.round((mini.top + mini.bottom) / 2) }); await delay(200);
    panel = await box(page, '#focus-panel');
    check(`390px ${persona} in a conversation: it opens the panel, which fits`, inside(panel, view) && await page.evaluate(`${focus}.open`), panel);
    await shot(page, `chat-390-${persona}.png`);
    await click(page, '#focus-close'); await click(page, '#interaction-help'); await delay(200);
    await click(page, '#focus-from-guide'); await delay(200);
    check(`390px ${persona} in a conversation: “互动玩法” → “现在开始” closes the guide and opens the panel`, await page.evaluate(`!document.querySelector('#interaction-guide').open&&!document.querySelector('#focus-panel').hidden`));
    await forward(page, 5 * 60000);
    await page.waitFor(`${focus}.phase==='done'`, 'the round on the phone is over', 5000).catch(() => {});
    panel = await box(page, '#focus-panel'); const words = await text(page, '#focus-words');
    check(`390px ${persona}: the finished round fits too, with her words`, inside(panel, view) && lines.done.includes(words) && (await viewport(page)).scroll <= view.client, { panel, words });
    await shot(page, `done-390-${persona}.png`);
    check(`390px ${persona}: no page errors`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }

  // ---- 5. 第二天：写昨天那篇日记的请求里带着专注的次数和时长 ----
  // 专注记录用的是测试服务的时钟（9 月 16 日），而这一套里的聊天消息记的是真实的时间，所以对测试服务来说 9 月 16 日是只专注、没聊天的一天。
  const total = await focusNow();
  await control({ today: '2026-09-17T09:00:00' });
  const filled = await api('/api/diary/fill', { scope: 'yesterday' });
  for (let n = 0; n < 100 && stats().diaryCount < 1; n++) await delay(100);
  const asked = fixture.diaryPrompts().at(-1);
  check('the next day her diary of that day is asked with the rounds in it, though there was no chat', filled.status === 200 && total.today.count >= 7 && !!asked && asked.date === '2026-09-16' && asked.prompt.includes(`（这一天没有聊天。）\n</这一天的对话>\n<这一天的专注>\n陪对方专注了 ${total.today.count} 次，共 ${total.today.minutes} 分钟。\n</这一天的专注>`) && /\n7\. 这一天你还陪对方专注了[^\n]*一句就好。$/.test(asked.system), asked && { date: asked.date, prompt: asked.prompt, total: total.today });
  check('after a day the counts for today start again, the last seven days keep them', (await focusNow()).today.count === 0 && (await focusNow()).recent.count === total.today.count, await focusNow());
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
