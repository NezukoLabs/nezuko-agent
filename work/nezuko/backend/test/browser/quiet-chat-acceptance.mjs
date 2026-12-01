// Headless Chrome (CDP) acceptance: the chat looks less like a tool (app.js “消息下面的操作”, “聊天里显示模型名和上下文用量”, “欢迎页的建议”;
// style.css “聊天界面少一点工具感”). Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// 1280 with a mouse: the line under each message (复制, 记进回忆, 重新生成/编辑, the model) is not shown until the mouse is over that
// message or the keyboard focus is in it; it fades in without moving any message; the last reply keeps its line, fainter. A real click on
// a shown button works and does not touch her; a double click still selects words; a click on a message's empty space still reaches her.
// The status under the input box is a faint dot (its words for screen readers and as a tooltip) and the context use hides below 70%;
// 设置 → 用量 → “聊天里显示模型名和上下文用量” (CHAT_DETAILS, saved by itself) shows them all the time; switched off again they fold away.
// 390 with a finger (touch emulation, no hover): only the last reply shows its line; a tap on a message's words opens that message's line,
// another tap closes it, a tap on another message's words moves it there, a tap elsewhere closes it; a tap on a message's empty space
// opens nothing and reaches her.
// The welcome suggestions follow the service clock and what is going on: morning, noon and late at night, rain, the Mid-Autumn Festival,
// good night after 21:30 (it opens 晚安), focus (it starts 25 minutes and then is gone), a todo, the demon's words; a chosen one goes out
// as a message and is not first next time. At 390 at most three, in one row inside the screen. Screenshots at 1280 and 390.
// No console errors or warnings.
// Usage: npm run acceptance -- quiet-chat (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const CITY = 'WEATHER_CITY=上海\nWEATHER_LATITUDE=31.2222\nWEATHER_LONGITUDE=121.4581';
async function ready(cdp, url, { width = 1280, height = 800, mobile = false, touch = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  if (touch) await page.s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  // 点到她的每一下（引擎自己记的那一格），和 character-clicks 一样。
  await page.evaluate(`(()=>{const P=window.NezukoMotion.MotionEngine.prototype;if(!P.click.probe){const click=P.click,wrapped=function(...args){const zone=click.apply(this,args);window.__clicks.push(zone);return zone;};wrapped.probe=true;P.click=wrapped;}window.__clicks=[];return true;})()`);
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const clockTo = async (fixture, page, moment) => { await control(fixture, { today: moment }); await page.evaluate('window.NezukoApp.syncClock().then(()=>true)'); await delay(120); };
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done'&&!x.messages.some(row=>String(row.id).startsWith('local_')))(${snap})`, 'reply done', 30000);
};
const shot = async (page, name) => { await delay(250); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };
const configValue = async (fixture, key) => { const text = await readFile(path.join(fixture.dir, 'config.env'), 'utf8'); return [...text.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].at(-1)?.[1]?.trim() ?? null; };
const mouse = async (page, type, x, y, extra = {}) => page.s('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, ...extra });
const realClick = async (page, at, clickCount = 1) => { await mouse(page, 'mouseMoved', at.x, at.y); await delay(180); for (let n = 1; n <= clickCount; n++) { await mouse(page, 'mousePressed', at.x, at.y, { clickCount: n }); await mouse(page, 'mouseReleased', at.x, at.y, { clickCount: n }); } await delay(260); };
const tap = async (page, at) => { await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] }); await delay(40); await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await delay(300); };
const KEYS = { Tab: 9, Escape: 27 };
const key = async (page, name) => { for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: KEYS[name], nativeVirtualKeyCode: KEYS[name] }); await delay(200); };
const clicks = page => page.evaluate('window.__clicks.splice(0)');
// 每条消息：id、操作那一行（显示方式）、复制按钮的透明度和能不能点、模型名的透明度、位置；以及哪条展开着、哪条是最后一条回复。
const ROWS = `[...document.querySelectorAll('#messages > .message')].map(node=>{const actions=node.querySelector('.message-actions'),copy=actions?.querySelector('.message-copy'),model=actions?.querySelector('.message-model'),r=node.getBoundingClientRect(),s=copy?getComputedStyle(copy):null;
  return {id:node.dataset.messageId,role:node.classList.contains('user')?'user':'assistant',latest:node.classList.contains('latest-reply'),open:node.classList.contains('actions-open'),row:actions?getComputedStyle(actions).display:'',copy:s?{opacity:+(+s.opacity).toFixed(2),events:s.pointerEvents,display:s.display,label:copy.textContent.trim()}:null,
    model:model&&!model.hidden?{opacity:+(+getComputedStyle(model).opacity).toFixed(2),text:model.textContent}:null,top:Math.round(r.top*10)/10,height:Math.round(r.height*10)/10};})`;
const rows = page => page.evaluate(ROWS);
// 一条消息的文字上的一点（第一个字的中间），和它这一行里字右边（或左边）的空白处。
const wordsOf = (page, id) => page.evaluate(`(()=>{document.querySelector('#messages [data-message-id=${JSON.stringify(id)}]').scrollIntoView({block:'center'});const node=document.querySelector('#messages [data-message-id=${JSON.stringify(id)}] .message-body');const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);let text;while((text=walker.nextNode())&&!text.data.trim());if(!text)return null;
  const range=document.createRange();range.setStart(text,0);range.setEnd(text,1);const r=range.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
const emptyOf = (page, id) => page.evaluate(`(()=>{const node=document.querySelector('#messages [data-message-id=${JSON.stringify(id)}]');node.scrollIntoView({block:'center'});const list=document.querySelector('#messages').getBoundingClientRect(),body=node.querySelector('.message-body').getBoundingClientRect();
  const right=list.right-body.right,left=body.left-list.left;return right>=left?{x:(body.right+list.right)/2,y:body.top+body.height/2,space:right}:{x:(list.left+body.left)/2,y:body.top+body.height/2,space:left};})()`);
const centerOf = (page, selector) => page.evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node)return null;(node.closest('label')||node).scrollIntoView({block:'center'});const r=(node.closest('label')||node).getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null;})()`);
const suggestions = page => page.evaluate(`[...document.querySelectorAll('#quick-prompts .suggestion')].map(button=>{const r=button.getBoundingClientRect();return {id:button.dataset.suggestion,kind:button.dataset.kind,label:button.querySelector('span').textContent,shown:getComputedStyle(button).display!=='none',left:r.left,right:r.right,top:Math.round(r.top)};})`);
const welcome = async page => { await page.evaluate('window.NezukoApp.newConversation();true'); await page.waitFor(`!document.querySelector('#welcome').hidden`, 'the welcome page'); await delay(150); };

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ configExtra: `GOODNIGHT=on\nHER_LIFE=off\nYOUR_WEEK=off\n${CITY}` }); fixtures.push(fixture); await fixture.signIn(cdp);
  await control(fixture, { weather: 'clear' });
  const page = await ready(cdp, fixture.url, { width: 1280, height: 800 });
  await clockTo(fixture, page, '2026-09-16T15:00');
  check('a mouse that can hover', await page.evaluate(`matchMedia('(hover: hover) and (pointer: fine)').matches`) === true);
  for (const text of ['在吗', '今天下午有点困', '陪我聊一会儿吧']) await say(page, text);
  const id = await page.evaluate(`${snap}.sessionId`);
  await page.mouse(4, 4); await delay(300); await clicks(page);
  let list = await rows(page);
  const last = list.filter(row => row.role === 'assistant').at(-1), others = list.filter(row => row !== last);
  check('1280, at rest: the lines under the messages are not shown and cannot be clicked', others.every(row => row.copy && row.copy.opacity === 0 && row.copy.events === 'none'), others.map(row => [row.id, row.copy]));
  check('…except the last reply’s, fainter', last.latest && last.copy.opacity === 0.5 && last.copy.events === 'auto', last);
  check('the copy button is called 复制 on both sides', list.every(row => row.copy.label === '复制'), list.map(row => row.copy.label));
  check('a model name, where there is one, shows with its line only', list.every(row => !row.model || (row === last ? row.model.opacity < 0.5 : row.model.opacity === 0)), list.map(row => row.model));
  await shot(page, 'chat-1280.png');
  // 鼠标移到第一条回复上：那一行淡入，别的消息一点都不动。
  const first = list.find(row => row.role === 'assistant'), firstWords = await wordsOf(page, first.id);
  await page.mouse(4, 4); await delay(250); list = await rows(page);
  await page.mouse(firstWords.x, firstWords.y); await delay(320);
  let after = await rows(page);
  const hovered = after.find(row => row.id === first.id);
  check('hovering a reply shows its line', hovered.copy.opacity === 1 && hovered.copy.events === 'auto', hovered.copy);
  check('…and no message moves when it shows', after.every((row, index) => Math.abs(row.top - list[index].top) < 0.6 && Math.abs(row.height - list[index].height) < 0.6), after.map((row, index) => [row.id, row.top - list[index].top, row.height - list[index].height]));
  check('…while the other lines stay hidden', after.filter(row => row.id !== first.id && !row.latest).every(row => row.copy.opacity === 0), after.map(row => [row.id, row.copy.opacity]));
  await shot(page, 'chat-hover-1280.png');
  // 真的点一下那一行的“复制”：按钮有反应（复制好了，或者说请选中文字复制），她没被碰到。
  const copyAt = await page.evaluate(`(()=>{const r=document.querySelector('#messages [data-message-id=${JSON.stringify(first.id)}] .message-copy').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await realClick(page, copyAt);
  const label = await page.evaluate(`document.querySelector('#messages [data-message-id=${JSON.stringify(first.id)}] .message-copy span').textContent`);
  check('a real click on the shown 复制 works and does not touch her', ['已复制', '请选中文字复制'].includes(label) && (await clicks(page)).length === 0, label);
  // 拖着选字照旧（按在第一个字上，拖过这一行的几个字再松开）。
  const from = await wordsOf(page, first.id), to = { x: from.x + 60, y: from.y };
  await mouse(page, 'mouseMoved', from.x - 4, from.y); await delay(150); await mouse(page, 'mousePressed', from.x - 4, from.y);
  for (let k = 1; k <= 8; k++) { await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(from.x - 4 + (to.x - from.x + 4) * k / 8), y: from.y, button: 'left', buttons: 1 }); await delay(25); }
  await mouse(page, 'mouseReleased', to.x, to.y); await delay(260);
  const selected = await page.evaluate('String(getSelection())');
  check('dragging over her words still selects them, without touching her', selected.length >= 2 && (await clicks(page)).length === 0, selected);
  await page.evaluate('getSelection().removeAllRanges();true');
  // 点在消息这一行的空白处：照旧是点到她。
  const empty = await emptyOf(page, list[0].id);
  await realClick(page, empty);
  check('a click on a message’s empty space still reaches her', empty.space > 20 && (await clicks(page)).length === 1, empty);
  await delay(1800);
  // 键盘：焦点进到一条消息的那一行时显示。
  await page.mouse(4, 4); await delay(250);
  await page.evaluate(`document.querySelector('#messages').focus();true`); await key(page, 'Tab');
  const focused = await page.evaluate(`(()=>{const node=document.activeElement,message=node?.closest('.message');return {inLine:!!node?.closest('.message-actions'),id:message?.dataset.messageId||null,opacity:node?+getComputedStyle(node).opacity:null};})()`);
  await delay(250);
  const focusRow = (await rows(page)).find(row => row.id === focused.id);
  check('the keyboard focus going into a message’s line shows it', focused.inLine && focusRow && focusRow.copy.opacity === 1, { focused, row: focusRow?.copy });
  await page.evaluate('document.activeElement.blur();true');
  // 技术信息：状态是一个很淡的小点，上下文用量不到 70% 不显示。
  const status = () => page.evaluate(`(()=>{const node=document.querySelector('#api-status'),r=node.getBoundingClientRect(),usage=document.querySelector('#context-usage');return {quiet:node.classList.contains('quiet'),font:getComputedStyle(node).fontSize,width:Math.round(r.width),label:node.getAttribute('aria-label')||'',text:node.textContent,context:!usage.hidden,contextText:usage.textContent};})()`);
  let line = await status();
  check('under the input box: a faint dot that still tells its state to a screen reader', line.quiet && line.font === '0px' && line.width <= 24 && /配置就绪/.test(line.label), line);
  check('…and no context use below 70%', !line.context, line);
  // 设置 → 用量 → 那个开关：点一下就保存，模型名和那一行字一直显示。
  await page.evaluate(`document.querySelector('#open-settings').click();true`); await page.waitFor(`document.querySelector('#connection-settings').open`, 'settings');
  await page.evaluate(`document.querySelector('#settings-tab-usage').click();true`); await delay(300);
  const box = await centerOf(page, '#setting-CHAT_DETAILS');
  check('the switch is on the 用量 page, which takes effect at once', !!box && await page.evaluate(`document.querySelector('#settings-rule').textContent`) === '这一页点了就生效，不用保存。', box);
  await realClick(page, box);
  await page.waitFor(`${snap}.chatDetails.enabled===true&&!${snap}.chatDetails.saving`, 'saved');
  check('…a click saves CHAT_DETAILS=on in config.env by itself', await configValue(fixture, 'CHAT_DETAILS') === 'on');
  await key(page, 'Escape'); await page.waitFor(`!document.querySelector('#connection-settings').open`, 'closed');
  await page.mouse(4, 4); await delay(300);
  line = await status(); list = await rows(page);
  check('switched on: the status line is words again', !line.quiet && line.font !== '0px' && /配置就绪|已连接|mock/.test(line.text), line);
  check('…the context use shows', line.context, line);
  check('…and the model names show without hovering', list.every(row => !row.model || row.model.opacity >= 0.5), list.map(row => row.model));
  await page.evaluate('window.NezukoApp.setChatDetailsEnabled(false).then(()=>true)'); await delay(250);
  line = await status();
  check('switched off again: back to the dot', line.quiet && !line.context && await configValue(fixture, 'CHAT_DETAILS') === 'off', line);

  // ---- 欢迎页的建议 ----
  const labels = async () => (await suggestions(page)).map(item => item.label);
  await welcome(page);
  await clockTo(fixture, page, '2026-09-16T08:00');
  check('08:00: good morning and what to do today', (await labels()).includes('早安～') && (await labels()).includes('今天做什么呢'), await labels());
  await clockTo(fixture, page, '2026-09-16T12:30');
  check('12:30: had lunch', (await labels())[0] === '吃过午饭啦', await labels());
  await clockTo(fixture, page, '2026-09-16T23:30');
  check('23:30: a bedtime story and can’t sleep, good night first, and no focus', (await labels())[0] === '晚安' && (await labels()).includes('睡前故事') && !(await labels()).some(label => label.includes('专注')), await labels());
  const night = await suggestions(page);
  await realClick(page, await centerOf(page, '#quick-prompts .suggestion[data-suggestion=goodnight]'));
  check('…晚安 there opens the good-night view', await page.evaluate(`${snap}.goodnight.open`) === true, night);
  await page.evaluate('window.NezukoApp.closeGoodnight();true'); await delay(400);
  // 本地服务把天气留 45 分钟（按它的时钟）：换到第二天下午再查。
  await control(fixture, { weather: 'rain' }); await clockTo(fixture, page, '2026-09-17T15:00'); await page.evaluate('window.NezukoApp.loadWeather().then(()=>true)'); await delay(200);
  check('a rainy afternoon: “在下雨呢” first, four in all', (await labels())[0] === '在下雨呢' && (await labels()).length === 4, await labels());
  await control(fixture, { weather: 'clear' }); await clockTo(fixture, page, '2026-09-17T16:00'); await page.evaluate('window.NezukoApp.loadWeather().then(()=>true)'); await delay(200);
  check('cleared up: three, no rain', (await labels()).length === 3 && !(await labels()).includes('在下雨呢'), await labels());
  await clockTo(fixture, page, '2026-09-25T10:00');
  check('the Mid-Autumn Festival: “中秋节快乐” first', (await labels())[0] === '中秋节快乐', await labels());
  await clockTo(fixture, page, '2026-09-16T15:00');
  // 专注：点了直接开始 25 分钟，这一个就不见了。
  await realClick(page, await centerOf(page, '#quick-prompts .suggestion[data-suggestion=focus]'));
  const focusing = await page.evaluate(`(x=>({phase:x.focus.phase,minutes:x.focus.minutes,ids:x.suggestions.map(item=>item.id)}))(${snap})`);
  check('专注 25 分钟 starts 25 minutes at once and then is gone', focusing.phase === 'running' && focusing.minutes === 25 && !focusing.ids.includes('focus'), focusing);
  await page.evaluate('window.NezukoApp.endFocus();true'); await delay(300);
  // 鬼时期换说法。
  await page.evaluate(`window.NezukoApp.setPersona('demon').then(()=>true)`); await clockTo(fixture, page, '2026-09-16T08:00');
  check('the demon: her own way of being greeted', (await labels()).includes('早上好呀'), await labels());
  await page.evaluate(`window.NezukoApp.setPersona('human').then(()=>true)`); await delay(200);
  // 点一个发出去的：和自己打字发一样；下一次它不排第一。
  const before = await suggestions(page), chosen = before[0], upstream = fixture.stats().upstreamCount;
  await realClick(page, await centerOf(page, `#quick-prompts .suggestion[data-suggestion=${chosen.id}]`));
  await page.waitFor(`(x=>x.messages.length>=2&&!x.responding&&x.messages.at(-1).status==='done')(${snap})`, 'the reply', 30000);
  const sent = await page.evaluate(`${snap}.messages[0].content`);
  check('a chosen one goes out as your message', fixture.stats().upstreamCount === upstream + 1 && sent.length > 0, { chosen, sent });
  await welcome(page);
  check('…and next time it is not first', (await suggestions(page))[0].id !== chosen.id, { chosen: chosen.id, now: (await suggestions(page)).map(item => item.id) });
  // 有没做完的待办时多一个“我的待办”。
  await say(page, 'TODO_PROBE text=买猫粮 记一下要买猫粮'); await page.evaluate('window.NezukoApp.loadReminders().then(()=>true)'); await welcome(page);
  check('a todo left: “我的待办”', (await labels()).includes('我的待办'), await labels());
  await shot(page, 'welcome-1280.png');
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues);
  await page.close();

  // ---- 390，手指 ----
  const phone = await ready(cdp, fixture.url, { width: 390, height: 844, mobile: true, touch: true });
  await clockTo(fixture, phone, '2026-09-16T15:00');
  check('390 with a finger: no hover', await phone.evaluate(`matchMedia('(hover: hover) and (pointer: fine)').matches`) === false);
  await welcome(phone);
  const chips = await suggestions(phone), shown = chips.filter(item => item.shown);
  check('390: at most three suggestions, in one row, inside the screen', shown.length >= 2 && shown.length <= 3 && shown.every(item => item.left >= 0 && item.right <= 390 && item.top === shown[0].top) && await phone.evaluate('document.documentElement.scrollWidth<=innerWidth'), chips);
  await shot(phone, 'welcome-390.png');
  await phone.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(id)}).then(()=>true)`); await phone.waitFor(`${snap}.sessionId===${JSON.stringify(id)}&&!${snap}.viewLoading`, 'the conversation'); await delay(300); await clicks(phone);
  list = await rows(phone);
  const phoneLast = list.filter(row => row.role === 'assistant').at(-1);
  check('390: only the last reply shows its line; the others take no room', list.every(row => row === phoneLast ? row.row === 'flex' : row.row === 'none'), list.map(row => [row.id, row.row]));
  const userRows = list.filter(row => row.role === 'user'), replyRows = list.filter(row => row.role === 'assistant' && row !== phoneLast);
  const scrollTo = messageId => phone.evaluate(`document.querySelector('#messages [data-message-id=${JSON.stringify(messageId)}]').scrollIntoView({block:'center'});true`).then(() => delay(200));
  await scrollTo(userRows[0].id); await tap(phone, await wordsOf(phone, userRows[0].id));
  let open = await phone.evaluate(`${snap}.messageActions`); list = await rows(phone);
  check('a tap on a message’s words opens its line, without touching her', open.open === userRows[0].id && list.find(row => row.id === userRows[0].id).row === 'flex' && (await clicks(phone)).length === 0, open);
  await shot(phone, 'chat-390.png');
  await tap(phone, await wordsOf(phone, userRows[0].id));
  check('another tap on its words closes it', (await phone.evaluate(`${snap}.messageActions`)).open === null);
  await scrollTo(replyRows[0].id); await tap(phone, await wordsOf(phone, replyRows[0].id));
  check('a tap on a reply’s words opens its line', (await phone.evaluate(`${snap}.messageActions`)).open === replyRows[0].id, await phone.evaluate(`${snap}.messageActions`));
  await scrollTo(userRows[1].id); await tap(phone, await wordsOf(phone, userRows[1].id));
  list = await rows(phone);
  check('a tap on another message’s words moves the open line there: one at a time', (await phone.evaluate(`${snap}.messageActions`)).open === userRows[1].id && list.filter(row => row.open).length === 1, list.map(row => [row.id, row.open]));
  await tap(phone, await centerOf(phone, '#prompt'));
  check('a tap elsewhere (the input box) closes it', (await phone.evaluate(`${snap}.messageActions`)).open === null);
  await clicks(phone);
  const phoneEmpty = await emptyOf(phone, userRows[1].id); await tap(phone, phoneEmpty);
  check('a tap on a message’s empty space opens nothing and reaches her', (await phone.evaluate(`${snap}.messageActions`)).open === null && phoneEmpty.space > 20 && (await clicks(phone)).length === 1, phoneEmpty);
  list = await rows(phone);
  check('the last reply’s line is there all along', list.find(row => row.id === phoneLast.id).row === 'flex');
  check('390: no console errors or warnings', phone.issues.length === 0, phone.issues);
  await phone.close();
  check('acceptance run completed', true);
} catch (error) {
  check('acceptance run completed', false, error.stack || error.message);
} finally {
  for (const fixture of fixtures) await fixture.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2) + '\n');
  console.log(JSON.stringify({ checks: checks.length, failed: failures }));
  process.exitCode = failures ? 1 : 0;
}
