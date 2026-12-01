// 她的小本子的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型）。测试服务的“今天”设成明天，这样测试里现聊的对话就是“昨天”：
// 页面空闲 20 秒后自动补写昨天那篇；翻开小本子看到日记（日期、人设、正文）和按分类列出的记忆；换成鬼时期让她重写；删掉一篇后不再自动补；
// 日记关着时不发请求、说明原因，可以两步清空；纸张的样子；点外面合上；入口在顶栏品牌后面，不压到她头顶可摸的地方；两种人设；
// 390px 放得下；控制台没有报错。
// 用法：npm run acceptance -- notebook（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { DIARIES } from '../diary-mock.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
// 本地服务的接口（和页面一样带令牌），用来加记忆、换人设、看日记文件里有什么。
async function api(route, body) {
  const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const diaryNow = async () => (await fetch(fixture.url + '/api/diary', { headers: fixture.headers })).json();
// 等本地服务写完（没有排着的），且满足 want。
async function settled(want = () => true) {
  let view = null;
  for (let n = 0; n < 150; n++) { view = await diaryNow(); if (!view.pending.length && want(view)) return view; await delay(100); }
  return view;
}
const stats = () => fixture.stats();
const fills = () => stats().api['POST /api/diary/fill'] || 0;
const snap = 'window.NezukoApp.snapshot()';
const pad = value => String(value).padStart(2, '0');
const local = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
// 测试服务的今天是明天，所以真实的今天就是它的“昨天”。
const realToday = new Date(), yesterday = local(realToday), tomorrow = local(new Date(realToday.getTime() + 86400000));
const dayLabel = `${realToday.getMonth() + 1}月${realToday.getDate()}日 ${WEEK[realToday.getDay()]}`;
async function open(cdp, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const openNotebook = async page => { await page.evaluate(`document.querySelector('#open-notebook').click();true`); await page.waitFor(`${snap}.notebook.open&&${snap}.notebook.diary.loaded&&!${snap}.notebook.loading`, 'notebook open'); };
const rows = page => page.evaluate(`[...document.querySelectorAll('#diary-list .diary-entry')].map(r=>({date:r.dataset.date,className:r.className,head:r.querySelector('.diary-date').textContent,text:r.querySelector('.diary-text').textContent,busy:r.querySelector('.diary-busy')?.textContent||'',buttons:[...r.querySelectorAll('.diary-actions button')].map(b=>b.textContent)}))`);
const note = page => page.evaluate(`document.querySelector('#diary-note').textContent`);
const clickRow = (page, date, label) => page.evaluate(`[...document.querySelector('#diary-list .diary-entry[data-date="${date}"]').querySelectorAll('.diary-actions button')].find(b=>b.textContent===${JSON.stringify(label)}).click();true`);
const clickAt = async (page, x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
// 顶栏的按钮都在屏幕里、互不重叠，页面不横向滚动；小本子在品牌后面（不在右边的按钮组里）。crownFree：她头顶可摸那块露出来的部分，
// 正中间不是页面的按钮或链接（右边的按钮组往左伸时会压上去，reply-cues 的摸头就点在这里）；是她自己的触摸区也算露着（聊天时她站到右边、头顶露出顶栏）。
// 要在没打开对话框时量。
const topBar = `(()=>{const r=[...document.querySelectorAll('.topbar button')].filter(b=>b.offsetParent).map(b=>({id:b.id,...b.getBoundingClientRect().toJSON()}));const overlap=r.some((a,i)=>r.some((b,j)=>j>i&&a.left<b.right-0.5&&b.left<a.right-0.5&&a.top<b.bottom-0.5&&b.top<a.bottom-0.5));const z=document.querySelector('.character-hotspot[data-zone="crown"]').getBoundingClientRect(),x=Math.round(z.left+z.width/2),y=Math.round((Math.max(0,z.top)+Math.min(innerHeight,z.bottom))/2),hit=document.elementFromPoint(x,y);return {ids:r.map(b=>b.id),inBrand:!!document.querySelector('.header-brand > #open-notebook'),inside:r.every(b=>b.left>=0&&b.right<=innerWidth),overlap,scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth,crown:[x,y],crownHit:hit?.id||hit?.className||'',crownFree:!!hit&&(!!hit.closest('.character-hotspot')||!hit.closest('button,a'))};})()`;
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  await control({ today: `${tomorrow}T10:00` });
  check('she remembers two things about you', (await api('/api/memory/add', { content: '名字叫小葵', category: 'identity' })).status === 200 && (await api('/api/memory/add', { content: '喜欢樱花', category: 'preference' })).status === 200);
  // 1. 聊一句（对测试服务来说是“昨天”），页面连上服务 20 秒后、空闲时自动请它补写昨天那篇。
  let page = await open(cdp);
  const connectedAt = Date.now();
  const welcomeBar = await page.evaluate(topBar);
  check('1280 welcome page: the notebook sits after the name in the top bar, nothing overlaps, the top of her head stays free to pat', welcomeBar.inBrand && !welcomeBar.overlap && welcomeBar.inside && welcomeBar.scroll && welcomeBar.crownFree, welcomeBar);
  await page.evaluate(`window.NezukoApp.setDraft('今天面试过了，好开心');document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===2&&!x.responding&&x.messages.at(-1).status==='done')(${snap})`, 'a reply', 20000);
  const chatBar = await page.evaluate(topBar);
  check('1280 in a conversation: the same, with “新对话” in the top bar too', chatBar.inBrand && chatBar.ids.includes('reset-chat') && !chatBar.overlap && chatBar.inside && chatBar.scroll && chatBar.crownFree, chatBar);
  check('nothing is asked for right after the page opens', fills() === 0 && stats().diaryCount === 0, { fills: fills(), diary: stats().diaryCount });
  for (let n = 0; n < 150 && stats().diaryCount < 1; n++) await delay(200);
  const askedAfter = Date.now() - connectedAt;
  let view = await settled(state => state.entries.length === 1);
  const asked = fixture.diaryPrompts()[0];
  check('about 20 s after the page connected, while idle, she was asked to write yesterday', fills() === 1 && askedAfter >= 19000 && askedAfter < 30000 && asked?.date === yesterday && view.entries[0]?.date === yesterday, { fills: fills(), askedAfter, date: asked?.date });
  check('the request carries that day, what you said and what she remembers, in her human way', !!asked && /对方：今天面试过了，好开心/.test(asked.prompt) && /- 名字叫小葵/.test(asked.prompt) && asked.persona === 'human' && /人类时期的祢豆子，像平时那样好好写/.test(asked.system), asked && { persona: asked.persona, prompt: asked.prompt.slice(0, 200) });
  check('this browser asks only once a day', await page.evaluate(`localStorage.getItem('nezuko-diary-asked')`) === local(new Date()));
  // 2. 翻开小本子：昨天那篇已经在了，缺的日子没有了，不再多写；纸张的样子。
  await openNotebook(page);
  let list = await rows(page);
  check('the notebook opens on her diary with yesterday\'s entry: the date, who wrote it, what she wrote', list.length === 1 && list[0].date === yesterday && list[0].head === `${dayLabel}（人类时期写的）` && list[0].text === DIARIES.human && list[0].buttons.join('|') === '让她重写|删掉这一篇' && await note(page) === '', list);
  await delay(300);
  check('opening it asks for the missing days of the last week, and nothing is missing', fills() === 2 && stats().diaryCount === 1, { fills: fills(), diary: stats().diaryCount });
  const paper = await page.evaluate(`(()=>{const p=getComputedStyle(document.querySelector('.notebook-paper')),t=getComputedStyle(document.querySelector('.diary-text')),d=document.querySelector('#notebook').getBoundingClientRect();return {lines:p.backgroundImage.includes('repeating-linear-gradient'),margin:p.backgroundImage.includes('linear-gradient(90deg'),colour:p.backgroundColor,font:t.fontFamily,lineHeight:t.lineHeight,images:document.querySelectorAll('#notebook img').length,inside:d.left>=0&&d.right<=innerWidth&&d.top>=0&&d.bottom<=innerHeight,tab:document.querySelector('#notebook-tab-diary').getAttribute('aria-selected')};})()`);
  check('it looks like a notebook: ruled cream paper with a margin line and handwriting-like type, all CSS', paper.lines && paper.margin && paper.colour === 'rgb(251, 245, 234)' && /KaiTi|楷体/.test(paper.font) && paper.lineHeight === '30px' && paper.images === 0 && paper.inside && paper.tab === 'true', paper);
  await shot(page, 'diary-1280.png');
  // 3. 她记得的事：按分类；“去设置里管理记忆”。
  await page.evaluate(`document.querySelector('#notebook-tab-memory').click();true`); await delay(100);
  const memory = await page.evaluate(`[...document.querySelectorAll('#notebook-memory-list .notebook-memory-group')].map(g=>[g.querySelector('h3').textContent,[...g.querySelectorAll('li')].map(l=>l.textContent)])`);
  check('the other page lists what she remembers, by kind', JSON.stringify(memory) === JSON.stringify([['个人信息', ['名字叫小葵']], ['喜好习惯', ['喜欢樱花']]]) && await page.evaluate(`document.querySelector('#notebook-diary').hidden&&!document.querySelector('#notebook-memory').hidden`), memory);
  await shot(page, 'memory-1280.png');
  await page.evaluate(`document.querySelector('#notebook-manage-memory').click();true`);
  await page.waitFor(`!document.querySelector('#notebook').open&&document.querySelector('#connection-settings').open&&${snap}.memory.page==='memory'`, 'memory settings', 5000).catch(() => {});
  check('“去设置里管理记忆” closes the notebook and opens the memory page of Settings', await page.evaluate(`!document.querySelector('#notebook').open&&document.querySelector('#connection-settings').open&&${snap}.memory.page==='memory'`));
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);
  // 4. 换成鬼时期，让她重写：写好之前旧的那篇留着，写好后是鬼时期的口吻。
  check('switching to the demon Nezuko', (await api('/api/settings', { changes: { PERSONA: 'demon' } })).status === 200);
  await control({ diaryDelayMs: 1500 });
  await page.evaluate(`window.NezukoApp.setNotebookPage('diary');true`); await openNotebook(page);
  await clickRow(page, yesterday, '让她重写'); await delay(200);
  list = await rows(page);
  check('while she rewrites, the old entry stays with a note', list[0]?.className === 'diary-entry pending' && list[0].text === DIARIES.human && list[0].busy === '她正在重写这一篇…' && list[0].buttons.length === 0 && await note(page) === '她正在写日记…', list);
  await page.waitFor(`(x=>!x.notebook.diary.pending.length&&x.notebook.diary.entries[0]?.persona==='demon')(${snap})`, 'the rewritten entry', 10000).catch(() => {});
  list = await rows(page);
  const rewritten = fixture.diaryPrompts().at(-1);
  check('the page follows along and shows the rewritten entry, in her demon way', list.length === 1 && list[0].head === `${dayLabel}（鬼时期写的）` && list[0].text === DIARIES.demon && rewritten.persona === 'demon' && /鬼时期的祢豆子，写得像刚学会写字的小孩子/.test(rewritten.system) && await note(page) === '', list);
  await shot(page, 'diary-demon-1280.png');
  // 5. 删掉：这一篇不见了，再翻开也不会自己补回来。
  await clickRow(page, yesterday, '删掉这一篇'); await delay(250);
  check('an entry can be deleted', (await rows(page)).length === 0 && await note(page) === '还没有日记。聊过天的日子，第二天她会在这里写一篇；今天的要等今天过完。' && (await diaryNow()).entries.length === 0);
  const written = stats().diaryCount;
  // 点小本子外面变暗的地方合上。
  await clickAt(page, 12, 450); await delay(200);
  check('a click outside the notebook closes it', await page.evaluate(`!document.querySelector('#notebook').open`));
  await openNotebook(page); await delay(400);
  check('a deleted day is not written again by itself', stats().diaryCount === written && (await rows(page)).length === 0, { diary: stats().diaryCount, fills: fills() });
  await page.evaluate(`document.querySelector('#close-notebook').click();true`); await delay(100);
  // 6. 日记关着：说明原因，不发请求；已经写的可以两步清空。先让她把那天写回来（重写能撤销删除）。
  const restored = await api('/api/diary/rewrite', { date: yesterday });
  view = await settled(state => state.entries.length === 1);
  check('asking her to rewrite brings a deleted day back', restored.status === 200 && view.entries[0]?.date === yesterday && view.entries[0].persona === 'demon', view.entries);
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading&&!document.querySelector('#setting-DIARY').disabled`, 'settings');
  const toggle = await page.evaluate(`(()=>{const s=document.querySelector('#setting-DIARY'),l=s.closest('label'),r=l.getBoundingClientRect();return {text:l.textContent.replace(/\\s+/g,' ').trim(),checked:s.checked,shown:r.width>0&&r.height>0};})()`);
  await page.evaluate(`document.querySelector('#setting-DIARY').click();true`);
  await page.waitFor(`${snap}.diarySetting.enabled===false&&!${snap}.diarySetting.saving`, 'diary off');
  check('Settings has the diary switch, and one click turns it off', toggle.checked && toggle.shown && /小本子的日记/.test(toggle.text) && await page.evaluate(`document.querySelector('#diary-result').textContent`) === '已关闭小本子的日记：不再写新的日记，已经写的留在小本子里。' && (await (await fetch(fixture.url + '/api/connection', { headers: fixture.headers })).json()).diary === false, toggle);
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);
  const fillsOff = fills(), writtenOff = stats().diaryCount;
  await openNotebook(page); await delay(300);
  list = await rows(page);
  check('with the diary off the notebook says so, offers no rewriting and asks for nothing', fills() === fillsOff && stats().diaryCount === writtenOff && await note(page) === '日记关着：她不会再写新的日记，也不会为日记发任何请求；已经写的还留在这里。' && list.length === 1 && list[0].buttons.join('|') === '删掉这一篇' && await page.evaluate(`!document.querySelector('#diary-open-settings').hidden`), list);
  const refused = await api('/api/diary/rewrite', { date: yesterday });
  check('while it is off the service refuses to write', refused.status === 409 && /日记关着/.test(refused.body.error) && stats().diaryCount === writtenOff, refused);
  await page.evaluate(`document.querySelector('#diary-clear').click();true`); await delay(100);
  check('clearing asks first', await page.evaluate(`!document.querySelector('#diary-clear-confirm').hidden&&document.querySelector('#diary-clear-yes').disabled&&document.querySelector('#diary-clear-text').textContent==='清空全部 1 篇日记？清空后无法恢复，今天以前的日子也不会再补写。'`));
  await delay(600); await page.evaluate(`document.querySelector('#diary-clear-yes').click();true`); await delay(300);
  check('then clears every entry', (await rows(page)).length === 0 && (await diaryNow()).entries.length === 0);
  check('1280: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 7. 390px：小本子放得下，两页都能看。换回人类时期，打开日记，让她把那天再写一次。
  check('the diary back on, the human Nezuko again', (await api('/api/settings', { changes: { DIARY: 'on', PERSONA: 'human' } })).status === 200);
  await control({ diaryDelayMs: 400 });
  check('and she writes that day once more', (await api('/api/diary/rewrite', { date: yesterday })).status === 200 && (await settled(state => state.entries.length === 1)).entries[0]?.persona === 'human');
  page = await open(cdp, { width: 390, height: 844, mobile: true });
  // 新页面连上服务后稍等才恢复上次那段对话，等它出来再量顶栏。
  await page.waitFor(`(x=>!x.viewLoading&&x.messages.length===2)(${snap})&&document.body.classList.contains('in-conversation')`, 'the conversation restored', 10000);
  const bar = await page.evaluate(topBar);
  check('390px in the conversation: no room for the notebook in the top bar, so it is left out there; nothing overlaps or scrolls sideways', !bar.ids.includes('open-notebook') && bar.ids.includes('reset-chat') && bar.inside && !bar.overlap && bar.scroll, bar);
  await shot(page, 'top-390-chat.png');
  // 这时从“互动玩法”里打开，和猜拳一样。
  await page.evaluate(`document.querySelector('#interaction-help').click();true`); await delay(200);
  await page.evaluate(`document.querySelector('#notebook-from-guide').click();true`);
  await page.waitFor(`${snap}.notebook.open&&${snap}.notebook.diary.loaded&&!${snap}.notebook.loading`, 'the notebook from the guide');
  check('390px in the conversation: “互动玩法” → “翻开小本子” closes the guide and opens the notebook on her diary', await page.evaluate(`!document.querySelector('#interaction-guide').open&&document.querySelector('#notebook').open&&!document.querySelector('#notebook-diary').hidden&&document.querySelectorAll('#diary-list .diary-entry').length===1`));
  await page.evaluate(`document.querySelector('#close-notebook').click();true`); await delay(150);
  await page.evaluate(`window.NezukoApp.newConversation();true`); await page.waitFor(`!document.body.classList.contains('in-conversation')`, 'the welcome page');
  const welcomePhone = await page.evaluate(topBar);
  check('390px on the welcome page: the same', welcomePhone.inBrand && welcomePhone.inside && !welcomePhone.overlap && welcomePhone.scroll, welcomePhone);
  await shot(page, 'top-390.png');
  await openNotebook(page);
  const phone = await page.evaluate(`(()=>{const d=document.querySelector('#notebook').getBoundingClientRect(),row=document.querySelector('#diary-list .diary-entry'),t=[...document.querySelectorAll('.notebook-tab')].map(e=>e.getBoundingClientRect());return {dialog:{left:Math.round(d.left),right:Math.round(d.right),top:Math.round(d.top),bottom:Math.round(d.bottom)},width:innerWidth,height:innerHeight,tabs:t.every(r=>r.left>=d.left&&r.right<=d.right),row:row?row.scrollWidth<=row.clientWidth+1:false,scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth};})()`);
  check('390px: the notebook fits the screen and its entry fits the page', phone.dialog.left >= 0 && phone.dialog.right <= phone.width && phone.dialog.top >= 0 && phone.dialog.bottom <= phone.height && phone.tabs && phone.row && phone.scroll, phone);
  check('390px: the entry reads as written in her human days', (await rows(page))[0]?.head === `${dayLabel}（人类时期写的）`);
  await shot(page, 'diary-390.png');
  await page.evaluate(`document.querySelector('#notebook-tab-memory').click();true`); await delay(150);
  check('390px: the memory page shows too', (await page.evaluate(`document.querySelectorAll('#notebook-memory-list li').length`)) === 2);
  await shot(page, 'memory-390.png');
  check('390px: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
