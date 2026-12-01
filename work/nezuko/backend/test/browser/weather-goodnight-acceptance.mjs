// 天气和晚安的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型和测试服务里假的天气服务）。设置里搜城市（回车是搜索）、从候选里选一个：
// 名字和经纬度一起写进 config.env，欢迎页上出现一小行天气，聊天的系统提示里带着天气，查天气只发经纬度；长期记忆里写着的城市只是问一句，点了才搜。
// 时钟挪到 23:00：立绘旁边出现“🌙 晚安”，点了以后页面慢慢变暗（她脸那里还亮着）、她说晚安、过一会儿睡着（状态小字“晚安……”）、能讲睡前故事、
// 点周围、“我还不睡”或 Esc 就退出，聊天记录里什么都没多，只记下几点道的晚安；第二天早上第一次问候带着昨晚道过晚安和今天的天气。时钟挪到 14:00：
// 没有晚安入口。天气服务出错时只是没有那一行。两种人设；系统要求减少动画时也正常；390px 放得下，对话里从“互动玩法”打开；控制台没有报错。
// 用法：npm run acceptance -- goodnight（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { GOODNIGHTS, STORIES } from '../goodnight-mock.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture({ configExtra: 'GOODNIGHT=on' });
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
async function api(route, body) {
  const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const stats = () => fixture.stats();
const forecasts = () => stats().weather.filter(request => request.path === '/v1/forecast');
const searches = () => stats().weather.filter(request => request.path === '/v1/search');
const configText = () => readFile(path.join(fixture.dir, 'config.env'), 'utf8');
const nights = () => readFile(path.join(fixture.dir, 'data', 'goodnight.json'), 'utf8').then(text => JSON.parse(text).nights).catch(() => null);
const snap = 'window.NezukoApp.snapshot()', night = `${snap}.goodnight`;
const STAY = { human: '诶？还不睡呀…那我再陪你一会儿', demon: '唔？（揉揉眼睛）嗯…' };
const RAIN_LINE = '上海 · 小雨 18℃ · 15–19℃ · 降水 85%';
// 状态小字的每一次变化，从页面一开始就记下。
const recorder = `window.__notes=[];document.addEventListener('DOMContentLoaded',()=>{const n=document.querySelector('#follow-note');new MutationObserver(()=>{const t=n.textContent;if(window.__notes.at(-1)!==t)window.__notes.push(t);}).observe(n,{childList:true,characterData:true,subtree:true});});`;
async function open(cdp, { width = 1280, height = 900, mobile = false, reduced = false, fresh = true } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; page.mobile = mobile;
  if (reduced) await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: recorder });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  if (fresh) { await page.evaluate('window.NezukoApp.newConversation();true'); await delay(600); }
  return page;
}
const click = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const text = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
// 一个元素在屏幕上的位置、看不看得见、正中间有没有被别的东西盖住，以及它显示出来的字（不算 display:none 的子元素）。
const box = (page, selector) => page.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);const text=[...e.childNodes].map(n=>n.nodeType===3?n.data:getComputedStyle(n).display==='none'?'':n.textContent).join('').trim();return {left:Math.round(r.left),top:Math.round(r.top),right:Math.round(r.right),bottom:Math.round(r.bottom),shown:!e.hidden&&r.width>0&&r.height>0,free:!!hit&&e.contains(hit),text};})()`);
const inside = (rect, view) => rect.shown && rect.left >= 0 && rect.top >= 0 && rect.right <= view.width && rect.bottom <= view.height;
const viewport = page => page.evaluate('({width:innerWidth,height:innerHeight,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth})');
const state = page => page.evaluate(`({state:document.querySelector('#character-canvas').dataset.state,night:document.querySelector('#character-canvas').dataset.night||'',pose:JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}'),note:document.querySelector('#follow-note').textContent,notes:window.__notes.slice()})`);
const shade = page => page.evaluate(`(()=>{const e=document.querySelector('#goodnight');return {hidden:e.hidden,opacity:+getComputedStyle(e).opacity,phase:e.dataset.phase||''};})()`);
const centre = (page, selector) => page.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`);
const contains = (rect, point) => point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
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
const tapBox = (page, rect) => tap(page, { x: Math.round((rect.left + rect.right) / 2), y: Math.round((rect.top + rect.bottom) / 2) });
const key = async (page, name, code = name) => { await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: name === 'Enter' ? 13 : 27, ...(name === 'Enter' ? { text: '\r' } : {}) }); await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: name === 'Enter' ? 13 : 27 }); };
const say = async (page, words, count) => {
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(words)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply ' + count, 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
// 把测试服务的时钟挪到那一刻，再让页面对一次时钟。
const clockTo = async (page, moment) => { await control({ today: moment }); if (page) await page.evaluate('window.NezukoApp.syncClock().then(()=>true)'); await delay(150); };
// 截图里一块区域的平均亮度（0–255）。decodePng 给的是每个像素 RGB 三个字节。
function brightness(image, rect) {
  let sum = 0, count = 0;
  for (let y = Math.max(0, rect.top); y < Math.min(image.height, rect.bottom); y++) for (let x = Math.max(0, rect.left); x < Math.min(image.width, rect.right); x++) {
    const at = (y * image.width + x) * 3; sum += image.data[at] * 0.299 + image.data[at + 1] * 0.587 + image.data[at + 2] * 0.114; count++;
  }
  return count ? sum / count : 0;
}
const around = ({ x, y }, size = 18) => ({ left: x - size, top: y - size, right: x + size, bottom: y + size });

// 说一次晚安：点入口，变暗，她说，睡着；可以讲故事。返回她说的话和看到的状态。
async function sayGoodnight(page, persona, { story = true, label = '' } = {}) {
  const before = (await state(page)).notes.length, chats = stats().upstreamCount, messages = stats().totals.messages, requests = stats().goodnightCount;
  await page.evaluate(`document.querySelector('#goodnight-toggle').click();true`);
  await page.waitFor(`document.querySelector('#goodnight-words').textContent===${JSON.stringify(GOODNIGHTS[persona])}`, 'her good night ' + label, 8000).catch(() => {});
  const words = await text(page, '#goodnight-words'), source = await page.evaluate(`${night}.source`);
  const asleep = await page.waitFor(`document.querySelector('#character-canvas').dataset.night==='asleep'&&document.querySelector('#character-canvas').dataset.state==='sleep'&&document.querySelector('#follow-note').textContent==='晚安……'`, 'asleep ' + label, 12000).then(() => true, () => false);
  const sleeping = await state(page);
  let told = '';
  if (story) {
    await click(page, '#goodnight-story-button');
    await page.waitFor(`document.querySelector('#goodnight-story').textContent===${JSON.stringify(STORIES[persona])}`, 'her story ' + label, 8000).catch(() => {});
    told = await text(page, '#goodnight-story');
  }
  return { words, source, asleep, sleeping, told, fresh: sleeping.notes.slice(before), chats: stats().upstreamCount - chats, messages: stats().totals.messages - messages, requests: stats().goodnightCount - requests };
}

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;

  // ---- 1. 1280，人类时期，白天：设置里搜城市、选一个；欢迎页和聊天里的天气 ----
  await clockTo(null, '2026-09-16T14:00:00');
  let page = await open(cdp), view = await viewport(page);
  check('no city yet: no weather line, no weather request; in the daytime no good-night button', await page.evaluate(`document.querySelector('#weather-line').hidden&&document.querySelector('#goodnight-toggle').hidden&&!${night}.available`) && stats().weather.length === 0, stats().weather);
  await click(page, '#open-settings');
  await page.waitFor(`document.querySelector('#connection-settings').open&&${snap}.weather.loaded`, 'settings open');
  check('Settings has 天气: the switch on, no city yet, no suggestion', await page.evaluate(`document.querySelector('#setting-WEATHER').checked&&document.querySelector('#weather-city-name').textContent==='还没有设置'&&document.querySelector('#weather-suggestion').hidden&&document.querySelector('#weather-places').hidden`));
  await page.evaluate(`(()=>{const input=document.querySelector('#weather-city-input');input.focus();input.value='上海';return true;})()`);
  await key(page, 'Enter');
  await page.waitFor(`(${snap}.weather.places||[]).length===2&&!${snap}.weather.busy`, 'places', 6000).catch(() => {});
  let places = await page.evaluate(`[...document.querySelectorAll('#weather-places .weather-place')].map(button=>button.textContent)`);
  const queried = searches().map(request => JSON.stringify(request.query)).sort();
  check('Enter in the search box searches and does not submit the form: two places; only the name (and the name with 市) went to the place search', queried.join('|') === [{ name: '上海', language: 'zh', count: '10' }, { name: '上海市', language: 'zh', count: '10' }].map(query => JSON.stringify(query)).join('|') && places.join('|') === '上海中国|上海村福建省 · 漳州市 · 中国' && await text(page, '#settings-result') === '' && await text(page, '#weather-result') === '找到 2 个地方，点一个设为所在城市。没有你要的，可以换个写法，或者写附近的大城市。', { searches: searches(), places, form: await text(page, '#settings-result') });
  await shot(page, 'places-1280.png');
  await page.evaluate(`document.querySelector('#weather-places .weather-place').click();true`);
  await page.waitFor(`${snap}.weather.city==='上海'&&!${snap}.weather.busy&&${snap}.weather.text!==''`, 'city saved', 8000).catch(() => {});
  let config = await configText();
  check('picking 上海 saves its name and coordinates together in config.env', /^WEATHER_CITY=上海$/m.test(config) && /^WEATHER_LATITUDE=31\.2222$/m.test(config) && /^WEATHER_LONGITUDE=121\.4581$/m.test(config), config.split(/\r?\n/).filter(line => line.startsWith('WEATHER')));
  let asked = forecasts().at(-1);
  check('the weather is asked with the coordinates and fixed parameters only', !!asked && Object.keys(asked.query).join(',') === 'latitude,longitude,current,daily,timezone,past_days,forecast_days' && asked.query.latitude === '31.2222' && asked.query.longitude === '121.4581', asked);
  check('Settings says it is set, with the weather', await text(page, '#weather-result') === `所在城市设为上海。${RAIN_LINE}。` && await text(page, '#weather-city-name') === '上海' && await page.evaluate(`document.querySelector('#weather-places').hidden&&!document.querySelector('#weather-city-clear').hidden`));
  await shot(page, 'settings-weather-1280.png');
  await click(page, '#close-connection'); await delay(200);
  let line = await box(page, '#weather-line'); const special = await box(page, '#special-day');
  check('the welcome page shows a small weather line where the date and festivals go', line.shown && line.free && inside(line, view) && line.text === '☂ ' + RAIN_LINE && !special.shown, line);
  await shot(page, 'welcome-weather-1280.png');
  await say(page, '今天天气怎么样', 2);
  check('the chat request carries the weather under the time line', stats().upstream.at(-1).weather === `用户所在的城市是上海。那里现在 18℃，小雨；今天最高 19℃、最低 15℃，降水概率 85%。用户问起天气时照这些答；没问时不必提起。`, stats().upstream.at(-1));
  check('one forecast request served the page, Settings and the chat', forecasts().length === 1, forecasts().length);
  // 长期记忆里写着住在杭州：清掉城市以后只问一句，点了才搜。
  check('a memory about where you live', (await api('/api/memory/add', { content: '住在杭州，在西湖区上班', category: 'identity' })).status === 200);
  await click(page, '#open-settings'); await page.waitFor(`document.querySelector('#connection-settings').open&&${snap}.weather.loaded`, 'settings again');
  await click(page, '#weather-city-clear');
  await page.waitFor(`${snap}.weather.city===''&&!${snap}.weather.busy&&${snap}.weather.suggestion==='杭州'`, 'cleared', 6000).catch(() => {});
  config = await configText();
  check('clearing the city clears its coordinates; the city in the memory is only offered', /^WEATHER_CITY=$/m.test(config) && /^WEATHER_LATITUDE=$/m.test(config) && await text(page, '#weather-result') === '已清除所在城市，不再查天气。' && await text(page, '#weather-suggestion-text') === '记忆里写着你在杭州，要不要用它？' && searches().length === 2, { config: config.split(/\r?\n/).filter(l => l.startsWith('WEATHER')), searches: searches().length });
  await shot(page, 'suggestion-1280.png');
  await click(page, '#weather-suggestion-use');
  await page.waitFor(`(${snap}.weather.places||[]).length===1&&!${snap}.weather.busy`, 'suggested search', 6000).catch(() => {});
  check('用它搜索 searches for 杭州; nothing is saved until you pick it', searches().slice(2).map(request => request.query.name).sort().join('|') === '杭州|杭州市' && !/^WEATHER_CITY=杭州/m.test(await configText()), searches().slice(2));
  await page.evaluate(`document.querySelector('#weather-places .weather-place').click();true`);
  await page.waitFor(`${snap}.weather.city==='杭州'&&!${snap}.weather.busy`, 'hangzhou saved', 8000).catch(() => {});
  check('picked: 杭州 and its coordinates, and the weather there', /^WEATHER_CITY=杭州$/m.test(await configText()) && forecasts().at(-1)?.query.latitude === '30.2936' && (await text(page, '#weather-result')).startsWith('所在城市设为杭州。杭州 · 小雨'), forecasts().at(-1));
  // 换回上海，后面的晚安和问候都在上海。
  await page.evaluate(`window.NezukoApp.searchCity('上海').then(places=>window.NezukoApp.chooseCity(places[0])).then(()=>true)`);
  check('back to 上海', /^WEATHER_CITY=上海$/m.test(await configText()) && await page.evaluate(`${snap}.weather.city`) === '上海');
  await click(page, '#close-connection');
  check('1280 settings and welcome: no page errors', page.issues.length === 0, page.issues.join(' | '));

  // ---- 2. 23:00：说晚安、睡着、讲故事、退出 ----
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(400);
  await clockTo(page, '2026-09-16T23:00:00');
  view = await viewport(page);
  let toggle = await box(page, '#goodnight-toggle'); const focusToggle = await box(page, '#focus-toggle');
  check('at 23:00 the 🌙 晚安 button appears beside her, right above ⏳ 陪我专注, free to press', toggle.text === '🌙晚安' && toggle.free && inside(toggle, view) && toggle.bottom <= focusToggle.top && focusToggle.top - toggle.bottom < 24 && Math.abs(toggle.right - focusToggle.right) <= 1, { toggle, focusToggle });
  await shot(page, 'night-button-1280.png');
  const nose = await centre(page, '.character-hotspot[data-zone="nose"]'), mark = await page.evaluate(`(()=>{const r=document.querySelector('.wordmark b').getBoundingClientRect();return {left:Math.round(r.left),top:Math.round(r.top),right:Math.round(r.right),bottom:Math.round(r.bottom)};})()`);
  const light = await page.screenshot();
  const beforeChats = stats().upstreamCount, beforeMessages = stats().totals.messages, beforeRequests = stats().goodnightCount;
  await control({ goodnightDelayMs: 1500 });
  await tapBox(page, toggle); await delay(150);
  const early = await shade(page);
  const waiting = await page.evaluate(`({wait:!document.querySelector('#goodnight-wait').hidden,text:document.querySelector('#goodnight-wait-text').textContent,night:document.querySelector('#character-canvas').dataset.night||''})`);
  await delay(1700);
  const full = await shade(page);
  check('the page dims slowly: the shade fades in over more than a second', !early.hidden && early.opacity < 0.6 && full.opacity > 0.98, { early, full });
  check('while she thinks, the panel says so and she looks at you quietly', waiting.wait && waiting.text === '她在想怎么跟你说晚安…' && waiting.night === 'awake', waiting);
  await page.waitFor(`document.querySelector('#goodnight-words').textContent===${JSON.stringify(GOODNIGHTS.human)}`, 'her good night', 8000).catch(() => {});
  const dim = await page.screenshot(), panel = await box(page, '#goodnight-panel');
  const faceBefore = brightness(light, around(nose)), faceAfter = brightness(dim, around(nose)), markBefore = brightness(light, mark), markAfter = brightness(dim, mark);
  check('she can still be seen: her face keeps most of its light while the rest of the page goes dark', faceAfter > faceBefore * 0.55 && markAfter < markBefore * 0.6, { faceBefore, faceAfter, markBefore, markAfter });
  check('the panel sits to one side, inside the window, and does not cover her face', inside(panel, view) && !contains(panel, nose) && panel.text.includes(GOODNIGHTS.human), { panel, nose });
  let now = await state(page);
  check('she says it in the panel and under the portrait', await text(page, '#goodnight-words') === GOODNIGHTS.human && now.notes.includes(GOODNIGHTS.human) && await page.evaluate(`${night}.source`) === 'model', now.notes.slice(-3));
  await shot(page, 'goodnight-1280.png');
  const prompt = fixture.goodnightPrompts().at(-1), request = stats().goodnight.at(-1);
  check('her good night is one short request with the time, the weather (tomorrow\'s too) and the memory; thinking off', stats().goodnightCount === beforeRequests + 1 && request.kind === 'goodnight' && request.persona === 'human' && prompt.maxOutputTokens === 500 && prompt.reasoning === undefined && prompt.system.includes('当前本机时间：2026年9月16日 星期三 23:0') && prompt.system.includes('用户所在的城市是上海。那里现在 18℃，小雨') && prompt.system.includes('明天阴，15℃ 到 22℃，降水概率 20%。') && prompt.system.includes('住在杭州，在西湖区上班'), { request, system: prompt?.system.slice(-600) });
  await page.waitFor(`document.querySelector('#character-canvas').dataset.night==='asleep'&&document.querySelector('#character-canvas').dataset.state==='sleep'&&document.querySelector('#follow-note').textContent==='晚安……'`, 'asleep', 14000).catch(() => {});
  await page.waitFor(`JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}').closed>0.9`, 'eyes closed', 4000).catch(() => {});
  now = await state(page);
  check('a few seconds later she falls asleep: eyes closed, the status line says 晚安……', now.night === 'asleep' && now.state === 'sleep' && now.note === '晚安……' && now.pose.closed > 0.9 && await page.evaluate(`${night}.phase`) === 'asleep', { night: now.night, state: now.state, note: now.note, closed: now.pose.closed });
  await shot(page, 'asleep-1280.png');
  await control({ goodnightDelayMs: 300 });
  await click(page, '#goodnight-story-button');
  await page.waitFor(`document.querySelector('#character-canvas').dataset.night==='awake'`, 'awake for the story', 3000).catch(() => {});
  const awakeForStory = (await state(page)).night;
  await page.waitFor(`document.querySelector('#goodnight-story').textContent===${JSON.stringify(STORIES.human)}`, 'the story', 8000).catch(() => {});
  const storyBox = await box(page, '#goodnight-story');
  check('讲个睡前故事: she wakes to tell a short story, shown under her good night; one story a night', awakeForStory === 'awake' && storyBox.shown && inside(storyBox, view) && await text(page, '#goodnight-story') === STORIES.human && await text(page, '#goodnight-words') === GOODNIGHTS.human && await page.evaluate(`document.querySelector('#goodnight-story-button').hidden`) && stats().goodnight.at(-1).kind === 'story' && fixture.goodnightPrompts().at(-1).maxOutputTokens === 1500, { awakeForStory, storyBox });
  await shot(page, 'story-1280.png');
  await page.waitFor(`document.querySelector('#character-canvas').dataset.night==='asleep'`, 'asleep after the story', 12000).catch(() => {});
  check('after the story she falls asleep again', (await state(page)).night === 'asleep');
  check('nothing went into the chat', stats().upstreamCount === beforeChats && stats().totals.messages === beforeMessages, { chats: stats().upstreamCount - beforeChats, messages: stats().totals.messages - beforeMessages });
  let saved = await nights();
  check('only the time of the good night is kept, with the story', Array.isArray(saved) && saved.length === 1 && new Date(saved[0].at).getHours() === 23 && saved[0].story === true, saved);
  // 点一下周围：遮罩慢慢退掉，她醒过来说一句。
  await tap(page, { x: 40, y: 140 }); await delay(150);
  const leaving = await shade(page);
  await delay(1600);
  now = await state(page);
  check('a click on the shade around the panel lets you stay up: it fades away and she wakes with a word', leaving.opacity < 0.95 && (await shade(page)).hidden && now.night === '' && now.state !== 'sleep' && now.notes.includes(STAY.human) && now.pose.closed < 0.3 && !(await page.evaluate(`${night}.open`)), { leaving, night: now.night, notes: now.notes.slice(-2) });
  // 再说一次，按 Esc 退出；还是同一晚，只记最后那一次。
  await click(page, '#goodnight-toggle');
  await page.waitFor(`${night}.phase==='said'||${night}.phase==='asleep'`, 'again', 8000).catch(() => {});
  check('saying good night again offers a story again', await page.evaluate(`!document.querySelector('#goodnight-story-button').hidden&&document.querySelector('#goodnight-story').hidden`));
  await key(page, 'Escape'); await delay(1700);
  check('Esc lets you stay up too', (await shade(page)).hidden && !(await page.evaluate(`${night}.open`)));
  saved = await nights();
  check('still one night in the record', Array.isArray(saved) && saved.length === 1, saved);
  check('1280 good night: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 3. 第二天早上：第一次问候带着昨晚道过晚安和今天的天气；白天没有晚安入口 ----
  check('greetings on for the morning', (await api('/api/settings', { changes: { GREETING: 'on' } })).status === 200);
  await clockTo(null, '2026-09-17T08:30:00');
  page = await open(cdp, { fresh: false });
  await page.waitFor(`${snap}.greeting&&${snap}.greeting.status==='ready'`, 'the morning greeting', 15000).catch(() => {});
  const greetingPrompt = fixture.greetingPrompts().at(-1);
  check('the first greeting the next morning knows you said good night last night, and the weather worth a word', !!greetingPrompt && /\n昨晚 23:0\d，用户跟你道了晚安去睡了，你还给用户讲了一个睡前故事。\n/.test(greetingPrompt.system) && greetingPrompt.system.includes('可以顺口问一句昨晚睡得好不好') && greetingPrompt.system.includes('用户所在的城市是上海。') && greetingPrompt.system.includes('今天的天气有一件值得提醒的事：今天有中雨，降水概率 85%，出门要带伞；今天比昨天冷了不少'), greetingPrompt && greetingPrompt.system.slice(-900));
  check('in the morning there is no good-night button', await page.evaluate(`document.querySelector('#goodnight-toggle').hidden`));
  check('greetings off again', (await api('/api/settings', { changes: { GREETING: 'off' } })).status === 200);
  await clockTo(page, '2026-09-17T14:00:00');
  check('at 14:00 there is no good-night button, and none in the interaction guide', await page.evaluate(`document.querySelector('#goodnight-toggle').hidden&&document.querySelector('#goodnight-from-guide').hidden&&!${night}.available`));
  check('morning and afternoon: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 4. 鬼时期，1280：她的晚安和小纸条上的故事 ----
  check('switching to the demon Nezuko', (await api('/api/settings', { changes: { PERSONA: 'demon' } })).status === 200);
  await clockTo(null, '2026-09-17T23:30:00');
  page = await open(cdp);
  let said = await sayGoodnight(page, 'demon', { label: 'demon' });
  check('demon: her good night in her way, then asleep with 晚安……', said.words === GOODNIGHTS.demon && said.asleep && said.sleeping.note === '晚安……' && said.fresh.includes(GOODNIGHTS.demon) && said.requests >= 1, said);
  check('demon: the story is on a little note, line by line', said.told === STORIES.demon && await page.evaluate(`getComputedStyle(document.querySelector('#goodnight-story')).whiteSpace`) === 'pre-wrap' && fixture.goodnightPrompts().at(-1).persona === 'demon' && fixture.goodnightPrompts().at(-1).system.includes('把故事写在小纸条上'), { told: said.told });
  check('demon: nothing went into the chat', said.chats === 0 && said.messages === 0, said);
  await shot(page, 'story-demon-1280.png');
  await click(page, '#goodnight-stay'); await delay(1700);
  now = await state(page);
  check('demon: 我还不睡 wakes her with her own word', (await shade(page)).hidden && now.notes.includes(STAY.demon) && now.night === '', now.notes.slice(-2));
  check('1280 demon: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 5. 系统要求减少动画（人物互动默认关着）：遮罩直接出现，她照样说晚安、闭上眼睛 ----
  check('switching back to the human Nezuko', (await api('/api/settings', { changes: { PERSONA: 'human' } })).status === 200);
  page = await open(cdp, { reduced: true });
  await click(page, '#goodnight-toggle'); await delay(120);
  const instant = await shade(page);
  await page.waitFor(`document.querySelector('#goodnight-words').textContent===${JSON.stringify(GOODNIGHTS.human)}`, 'less motion words', 8000).catch(() => {});
  await page.waitFor(`document.querySelector('#character-canvas').dataset.night==='asleep'&&document.querySelector('#follow-note').textContent==='晚安……'`, 'less motion asleep', 14000).catch(() => {});
  now = await state(page);
  check('less motion: the shade is there at once, she says it, and asleep her eyes are shut and the line says 晚安……', !instant.hidden && instant.opacity > 0.98 && await text(page, '#goodnight-words') === GOODNIGHTS.human && now.state === 'sleep' && now.pose.closed === 1 && now.note === '晚安……', { instant, state: now.state, closed: now.pose.closed, note: now.note });
  await shot(page, 'asleep-less-motion-1280.png');
  await click(page, '#goodnight-stay'); await delay(150);
  now = await state(page);
  check('less motion: staying up closes it at once and she opens her eyes', (await shade(page)).hidden && now.pose.closed === 0 && now.state === 'paused', { state: now.state, closed: now.pose.closed });
  check('less motion: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // ---- 6. 390px，两种人设：按钮和面板放得下；对话里从“互动玩法”打开 ----
  for (const persona of ['demon', 'human']) {
    check(`390px ${persona}: persona set`, (await api('/api/settings', { changes: { PERSONA: persona } })).status === 200);
    page = await open(cdp, { width: 390, height: 844, mobile: true }); view = await viewport(page);
    toggle = await box(page, '#goodnight-toggle'); const focusButton = await box(page, '#focus-toggle');
    check(`390px ${persona}: the 🌙 button sits beside the ⏳ button, free to press`, toggle.text === '🌙' && toggle.free && focusButton.free && inside(toggle, view) && toggle.right < focusButton.left && focusButton.left - toggle.right < 16 && Math.abs(toggle.top - focusButton.top) <= 2, { toggle, focusButton });
    line = await box(page, '#weather-line');
    check(`390px ${persona}: the weather line fits on the welcome page`, line.shown && inside(line, view) && line.text === '☂ ' + RAIN_LINE, line);
    said = await sayGoodnight(page, persona, { label: '390 ' + persona });
    const panel390 = await box(page, '#goodnight-panel'), story390 = await box(page, '#goodnight-story'), face = await centre(page, '.character-hotspot[data-zone="nose"]');
    view = await viewport(page);
    check(`390px ${persona}: she says it, falls asleep and tells a story; the panel fits at the bottom, nothing scrolls sideways`, said.words === GOODNIGHTS[persona] && said.asleep && said.told === STORIES[persona] && inside(panel390, view) && inside(story390, view) && !contains(panel390, face) && view.scroll <= view.client, { panel390, story390, face, view });
    await shot(page, `story-390-${persona}.png`);
    await click(page, '#goodnight-stay'); await delay(1700);
    // 对话布局：聊天盖住了她旁边的按钮，从“互动玩法”打开。
    await say(page, '你好', 2);
    await click(page, '#interaction-help'); await delay(200);
    const guideLink = await box(page, '#goodnight-from-guide');
    await click(page, '#goodnight-from-guide');
    await page.waitFor(`${night}.open&&document.querySelector('#goodnight-words').textContent!==''`, 'from the guide', 8000).catch(() => {});
    check(`390px ${persona} in a conversation: “互动玩法” → “现在说晚安” closes the guide and says good night`, guideLink.shown && await page.evaluate(`!document.querySelector('#interaction-guide').open&&${night}.open`) && await text(page, '#goodnight-words') === GOODNIGHTS[persona] && (await viewport(page)).scroll <= view.client, guideLink);
    await shot(page, `chat-390-${persona}.png`);
    await click(page, '#goodnight-stay'); await delay(1700);
    check(`390px ${persona}: no page errors`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }

  // ---- 7. 天气服务出错：只是没有那一行，聊天照常；关掉天气以后不再去查 ----
  await control({ weather: 'fail' });
  check('the city saved again (the weather is asked anew)', (await api('/api/settings', { changes: { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.2222, WEATHER_LONGITUDE: 121.4581 } })).status === 200);
  await clockTo(null, '2026-09-18T10:00:00');
  page = await open(cdp);
  check('when the weather service is down there is no weather line, and the page says nothing about it', await page.evaluate(`document.querySelector('#weather-line').hidden&&${snap}.weather.failed===true`));
  await say(page, '你好呀', 2);
  check('the chat goes on without a weather line', stats().upstream.at(-1).weather === '' && stats().upstream.at(-1).completed === true, stats().upstream.at(-1));
  await control({ weather: 'rain' });
  await click(page, '#open-settings'); await page.waitFor(`document.querySelector('#connection-settings').open`, 'settings');
  const askedBefore = forecasts().length;
  await page.evaluate(`(()=>{const s=document.querySelector('#setting-WEATHER');s.checked=false;s.dispatchEvent(new Event('change'));return true;})()`);
  await page.waitFor(`${snap}.weather.enabled===false&&!${snap}.weather.busy`, 'weather off', 6000).catch(() => {});
  await click(page, '#close-connection');
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(500);
  await say(page, '还在吗', 2);
  check('switched off: WEATHER=off in config.env, no line, nothing asked, nothing in the chat', /^WEATHER=off$/m.test(await configText()) && forecasts().length === askedBefore && stats().upstream.at(-1).weather === '' && await page.evaluate(`document.querySelector('#weather-line').hidden`), { asked: forecasts().length - askedBefore });
  check('weather failures and the switch: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
