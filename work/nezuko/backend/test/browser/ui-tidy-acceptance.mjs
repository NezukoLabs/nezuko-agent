// 界面整理的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型），在 1280×800、1920×1040、390×844 下用元素的实际尺寸（getBoundingClientRect）检查：
// 右侧的晚安、陪我专注、猜拳三个按钮：欢迎页、对话页和夜里（晚安出现时）三个一样宽、一样高（误差不超过 1px），图标和字对齐、间距一样，
// 互相不重叠，也不和输入框、快捷回复、消息和消息下面的操作按钮重叠，不压到她可以摸的地方，点得到；晚安出现或消失时另外两个不动；
// 同一种布局里三个要么都带字、要么都只有图标；专注中按钮的大小不变，输入框下面的小倒计时和那一行的其他小字对齐。
// 猜拳和陪我专注的面板：一样宽、贴着按钮弹出（桌面在按钮列左边、底边和按钮列对齐；一行图标时在这一行上方），位置规则一样，不压住输入框和发送键，
// 桌面欢迎页上不挡欢迎语。另外量一个 1024×768 的对话页：右边放不下按钮列，变成输入框上方的一行图标。
// 小本子：五个分页都没有记录、以及日记有好几篇的时候，来回切换分页，位置和宽高都不变、始终居中，五个分页按钮在一行里完整显示；日记多时只在纸上滚动，标题和分页按钮不动；
// 没有记录时提示语在纸上靠上；清空日记的确认条在这个大小里完整显示。设置窗口：她、模型和服务、记忆、用量、账号五页来回切换时位置和宽高不变，内容在分页里滚动，
// 五个分页按钮在一行里完整显示（390 宽的手机上也是）；
// 用量页的余额和两张表都在窗口里，不横着滚。
// 页面没有横向滚动，控制台没有报错。
// 用法：npm run acceptance -- ui-tidy（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture({ configExtra: 'GOODNIGHT=on' });
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const snap = 'window.NezukoApp.snapshot()';
const DAY = '2026-09-16T14:00:00', NIGHT = '2026-09-16T23:00:00';
// 把测试服务的时钟挪到那一刻，再让页面对一次时钟（晚安按钮按这个时钟出现或消失）。
const clockTo = async (page, moment) => { await control({ today: moment }); if (page) await page.evaluate('window.NezukoApp.syncClock().then(()=>true)'); await delay(250); };
// 小本子的日记：直接写测试目录里的 data/diary.json（本地服务每次都从这个文件读）。
const diaryFile = path.join(fixture.dir, 'data', 'diary.json');
const DIARY_TEXT = '今天你说起最近在学做饭，第一次就把蛋炒饭做成功了，我听着也替你高兴。晚上风有点凉，要记得加衣服。明天也要好好吃饭哦。';
async function setDiaries(count) {
  await mkdir(path.dirname(diaryFile), { recursive: true });
  const entries = Array.from({ length: count }, (_, i) => ({ date: `2026-09-${String(i + 1).padStart(2, '0')}`, persona: 'human', text: DIARY_TEXT, createdAt: Date.UTC(2026, 8, i + 2) }));
  await writeFile(diaryFile, JSON.stringify({ version: 1, entries, deleted: [], clearedBefore: '' }));
}

// 页面里量一遍：三个按钮（看得见的那几个，带图标和字的位置、显示出来的字、正中间有没有被盖住）、按钮所在的容器、输入框、发送键、快捷回复、
// 消息区和消息下面的操作按钮（只算消息区里看得见的部分）、她可以摸的地方、输入框下面那一行小字、两个面板、欢迎语那一行字。
const LAYOUT = `(() => {
  const rect = r => r && r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
  const box = el => !el || el.hidden ? null : rect(el.getBoundingClientRect());
  const clip = (r, by) => { if (!r || !by) return null; const left = Math.max(r.left, by.left), top = Math.max(r.top, by.top), right = Math.min(r.right, by.right), bottom = Math.min(r.bottom, by.bottom); return right - left > 0 && bottom - top > 0 ? { left, top, right, bottom, width: right - left, height: bottom - top } : null; };
  const shown = el => [...el.childNodes].map(n => n.nodeType === 3 ? n.data : getComputedStyle(n).display === 'none' ? '' : n.textContent).join('').trim();
  const free = el => { const r = el.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && el.contains(hit); };
  const buttons = ['#goodnight-toggle', '#focus-toggle', '#rps-toggle'].map(id => document.querySelector(id)).filter(el => el && !el.hidden).map(el => {
    const text = el.querySelector('.side-text');
    return { id: el.id, ...box(el), text: shown(el), free: free(el), icon: box(el.querySelector('.side-icon')), label: text && getComputedStyle(text).display !== 'none' ? box(text) : null };
  });
  const messages = document.body.classList.contains('in-conversation') ? box(document.querySelector('#messages')) : null;
  const all = selector => [...document.querySelectorAll(selector)].map(box).filter(Boolean);
  const heading = (() => { const h1 = document.querySelector('#welcome h1'); if (!h1 || document.body.classList.contains('in-conversation') || !h1.getClientRects().length) return null; const range = document.createRange(); range.selectNodeContents(h1); return rect(range.getBoundingClientRect()); })();
  const centre = r => r ? r.top + r.height / 2 : null;
  return {
    view: { width: innerWidth, height: innerHeight, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
    conversation: document.body.classList.contains('in-conversation'),
    buttons, side: box(document.querySelector('#side-actions')),
    form: box(document.querySelector('#chat-form')), prompt: box(document.querySelector('#prompt')), send: box(document.querySelector('#send')),
    quick: all('#quick-replies .quick-reply'), suggestions: all('#quick-prompts .suggestion'), messages,
    actions: messages ? [...document.querySelectorAll('#messages .message-actions')].map(el => clip(box(el), messages)).filter(Boolean) : [],
    zones: all('.character-hotspot'),
    hint: box(document.querySelector('.input-hint')), mini: box(document.querySelector('#focus-mini')), api: box(document.querySelector('#api-status')), usage: box(document.querySelector('#context-usage')),
    miniFree: (() => { const mini = document.querySelector('#focus-mini'); return !mini.hidden && free(mini); })(),
    rpsPanel: box(document.querySelector('#rps-panel')), focusPanel: box(document.querySelector('#focus-panel')),
    heading, centres: { mini: centre(box(document.querySelector('#focus-mini'))), api: centre(box(document.querySelector('#api-status'))) },
  };
})()`;
const overlap = (a, b, slack = 0.5) => !!a && !!b && Math.min(a.right, b.right) - Math.max(a.left, b.left) > slack && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > slack;
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
const inside = (r, view) => !!r && r.left >= -0.5 && r.top >= -0.5 && r.right <= view.width + 0.5 && r.bottom <= view.height + 0.5;
const round = r => r && Object.fromEntries(Object.entries(r).map(([key, value]) => [key, typeof value === 'number' ? Math.round(value * 10) / 10 : value]));
const brief = layout => ({ buttons: layout.buttons.map(b => ({ id: b.id, left: Math.round(b.left), top: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height), text: b.text, free: b.free })), side: round(layout.side), form: round(layout.form) });

async function open(cdp, { width, height }) {
  const issues = [], page = await openPage(cdp, { width, height, mobile: width < 500, issues });
  page.issues = issues; page.label = `${width}×${height}`;
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready', 20000);
  // 这台浏览器记着上一个页面打开的对话；每个页面从欢迎页开始。
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(700);
  return page;
}
const click = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const layout = page => page.evaluate(LAYOUT);
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const say = async (page, words) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(words)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'the reply', 30000);
  await page.waitFor(`!document.querySelector('#quick-replies').hidden&&${snap}.quickReplies.items.length>0`, 'quick replies', 15000).catch(() => {});
  await delay(700);
};

// 三个按钮：一样宽、一样高；竖排（桌面）时右边缘对齐、上下间距一样，带字时图标和字的左边各自对齐；一行（手机，或对话页右边放不下时）时顶边对齐、
// 左右间距一样、只有图标；只有图标时图标在正中间。同一种布局里要么都带字，要么都只有图标。互相不重叠，点得到，不出窗口，不压到她可以摸的地方。
function checkButtons(label, at, { mode, words, count }) {
  const b = at.buttons, widths = b.map(x => x.width), heights = b.map(x => x.height);
  check(`${label}: ${count} buttons, all the same width and height (within 1px)`, b.length === count && Math.max(...widths) - Math.min(...widths) <= 1 && Math.max(...heights) - Math.min(...heights) <= 1, brief(at));
  const pairs = b.flatMap((x, i) => b.slice(i + 1).map(y => [x, y]));
  check(`${label}: the buttons do not overlap one another, are free to press and inside the window`, pairs.every(([x, y]) => !overlap(x, y)) && b.every(x => x.free && inside(x, at.view)), brief(at));
  const labelled = b.filter(x => x.label).length;
  check(`${label}: ${words ? 'every button shows its icon and its words' : 'every button shows only its icon'}`,words ? labelled === b.length && b.every(x => x.text.length > 2) : labelled === 0 && b.every(x => x.text.length <= 2), b.map(x => x.text));
  if (mode === 'column') {
    const gaps = b.slice(1).map((x, i) => x.top - b[i].bottom);
    check(`${label}: one column at the right, right edges aligned, the same gap between them`, b.every(x => near(x.right, b[0].right)) && gaps.every(gap => gap > 2 && near(gap, gaps[0])) && b.every(x => at.view.width - x.right < 40), { gaps, rights: b.map(x => Math.round(x.right)) });
  } else {
    const gaps = b.slice(1).map((x, i) => x.left - b[i].right);
    check(`${label}: one row above the input box, at its right, tops aligned, the same gap between them`, b.every(x => near(x.top, b[0].top)) && gaps.every(gap => gap > 2 && near(gap, gaps[0])) && at.side.bottom <= at.form.top + 0.5 && at.form.top - at.side.bottom < 16 && near(b.at(-1).right, at.form.right, 6), { gaps, side: round(at.side), form: round(at.form) });
  }
  if (words) check(`${label}: the icons line up, and so do the words`, b.every(x => near(x.icon.left, b[0].icon.left) && near(x.label.left, b[0].label.left)), b.map(x => ({ icon: Math.round(x.icon.left), words: Math.round(x.label.left) })));
  else check(`${label}: each icon sits in the middle of its button`, b.every(x => near(x.icon.left + x.icon.width / 2, x.left + x.width / 2, 1.5) && near(x.icon.top + x.icon.height / 2, x.top + x.height / 2, 1.5)), b.map(x => round(x.icon)));
  const blocked = b.filter(x => [at.form, at.prompt, at.send, at.messages, ...at.quick, ...at.actions, ...at.suggestions].some(other => overlap(x, other)));
  check(`${label}: no button overlaps the input box, the send button, the quick replies, the chat or the buttons under a message`, blocked.length === 0, { blocked: blocked.map(x => x.id), quick: at.quick.length, actions: at.actions.length });
  check(`${label}: no button covers a place where she can be touched`, b.every(x => at.zones.every(zone => !overlap(x, zone))), { zones: at.zones.length });
  check(`${label}: nothing scrolls sideways`, at.view.scroll <= at.view.client, at.view);
}

// 两个面板：一样宽、位置规则一样（右边缘和底边都一样），贴着按钮弹出，不压住输入框和发送键，在窗口里；桌面欢迎页上不挡欢迎语。
function checkPanels(label, rps, focus, { mode, heading }) {
  const p = rps.rpsPanel, q = focus.focusPanel, side = rps.side;
  check(`${label}: both panels open, inside the window, the same width`, !!p && !!q && inside(p, rps.view) && inside(q, focus.view) && near(p.width, q.width), { rps: round(p), focus: round(q) });
  if (!p || !q) return;
  check(`${label}: both panels follow the same rule: the same right edge and the same bottom edge`, near(p.right, q.right) && near(p.bottom, q.bottom), { rps: round(p), focus: round(q) });
  if (mode === 'column') check(`${label}: each panel pops out right beside the column of buttons, its bottom flush with the column's`, [p, q].every(panel => panel.right <= side.left && side.left - panel.right <= 16 && near(panel.bottom, side.bottom)), { side: round(side), rps: round(p) });
  else check(`${label}: each panel pops up right above the row of buttons, over its right end`, [p, q].every(panel => panel.bottom <= side.top && side.top - panel.bottom <= 16 && near(panel.right, side.right)), { side: round(side), rps: round(p) });
  check(`${label}: neither panel covers the input box or the send button`, [p, q].every(panel => !overlap(panel, rps.form) && !overlap(panel, rps.prompt) && !overlap(panel, rps.send)), { form: round(rps.form), rps: round(p), focus: round(q) });
  if (heading) check(`${label}: neither panel covers the greeting 你好，我是祢豆子`, !!rps.heading && [p, q].every(panel => !overlap(panel, rps.heading)), { heading: round(rps.heading), rps: round(p), focus: round(q) });
}

// 小本子和设置窗口：每次切换分页后量一次窗口；几次的位置和大小都一样（误差不超过 1px）。
const DIALOG = selector => `(() => { const d = document.querySelector(${JSON.stringify(selector)}), r = d.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, scrollTop: d.scrollTop, view: { width: innerWidth, height: innerHeight } }; })()`;
const same = rows => rows.every(row => ['left', 'top', 'width', 'height'].every(key => near(row[key], rows[0][key])));
async function tabRounds(page, dialog, tabs, wait) {
  const rows = [];
  for (const tab of [...tabs, ...tabs]) { await click(page, tab); await wait(); rows.push({ tab, ...(await page.evaluate(DIALOG(dialog))) }); }
  return rows;
}
// 设置的五个分页按钮：几个、排成几行、每个的字是不是完整显示、左右边和窗口、这一行会不会横着滚。
const SETTINGS_TABS = `(() => { const bar = document.querySelector('.settings-tabs'), d = document.querySelector('#connection-settings').getBoundingClientRect(), list = [...bar.querySelectorAll('.settings-tab')].map(n => ({ r: n.getBoundingClientRect(), whole: n.scrollWidth <= n.clientWidth + 1 }));
  return { count: list.length, rows: new Set(list.map(x => Math.round(x.r.top))).size, heights: [...new Set(list.map(x => Math.round(x.r.height)))], whole: list.every(x => x.whole), left: Math.round(Math.min(...list.map(x => x.r.left))), right: Math.round(Math.max(...list.map(x => x.r.right))), dialogLeft: Math.round(d.left), dialogRight: Math.round(d.right), scroll: bar.scrollWidth, client: bar.clientWidth }; })()`;
const PAPER = `(() => { const paper = document.querySelector('.notebook-paper'), r = paper.getBoundingClientRect(), page = [...paper.querySelectorAll('.notebook-page')].find(p => !p.hidden), note = page && [...page.querySelectorAll('.notebook-note')].find(n => n.textContent && n.getClientRects().length), t = document.querySelector('.notebook-tabs').getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, height: r.height, scrollHeight: paper.scrollHeight, clientHeight: paper.clientHeight, noteTop: note ? note.getBoundingClientRect().top - r.top : null, note: note ? note.textContent : '', tabsTop: t.top }; })()`;

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  await clockTo(null, DAY);
  for (const [width, height] of [[1280, 800], [1920, 1040], [390, 844]]) {
    const phone = width < 500, desk = !phone, size = `${width}×${height}`;
    const page = await open(cdp, { width, height });

    // ---- 1. 白天的欢迎页：两个按钮（陪我专注、猜拳） ----
    const welcome = await layout(page);
    checkButtons(`${size} welcome`, welcome, { mode: desk ? 'column' : 'row', words: desk, count: 2 });
    if (desk) check(`${size} welcome: the buttons say 陪我专注 and 猜拳, as wide as the longer one`, welcome.buttons.map(b => b.text).join('|') === '⏳陪我专注|✊猜拳', welcome.buttons.map(b => b.text));
    await shot(page, `welcome-${width}.png`);

    // ---- 2. 两个面板，和专注中 ----
    await click(page, '#rps-toggle'); await delay(250);
    const rpsOpen = await layout(page);
    await click(page, '#rps-close'); await click(page, '#focus-toggle'); await delay(250);
    const focusOpen = await layout(page);
    checkPanels(`${size} welcome`, rpsOpen, focusOpen, { mode: desk ? 'column' : 'row', heading: desk });
    await shot(page, `focus-panel-${width}.png`);
    await click(page, '#focus-25');
    await page.waitFor(`${snap}.focus.phase==='running'`, 'the round started', 5000).catch(() => {});
    await delay(300);
    const running = await layout(page);
    const runningButton = running.buttons.find(b => b.id === 'focus-toggle'), idleButton = welcome.buttons.find(b => b.id === 'focus-toggle');
    check(`${size}: while she keeps you company the button says so and keeps its size and place`, !!runningButton && runningButton.text === (desk ? '⏳专注中' : '⏳') && near(runningButton.width, idleButton.width) && near(runningButton.height, idleButton.height) && near(runningButton.left, idleButton.left) && near(runningButton.top, idleButton.top), { running: runningButton, idle: idleButton });
    checkPanels(`${size} welcome, running`, rpsOpen, running, { mode: desk ? 'column' : 'row', heading: desk });
    await click(page, '#focus-close'); await delay(200);
    const mini = await layout(page);
    check(`${size}: folded away, the small countdown sits in the line under the input box, level with the rest of it and free to press`, !!mini.mini && mini.miniFree && inside(mini.mini, mini.view) && near(mini.centres.mini, mini.centres.api) && !overlap(mini.mini, mini.api) && !overlap(mini.mini, mini.usage) && mini.mini.left >= mini.hint.left - 0.5 && mini.mini.right <= mini.hint.right + 0.5 && mini.mini.top >= mini.form.bottom, { mini: round(mini.mini), api: round(mini.api), hint: round(mini.hint) });
    await shot(page, `running-${width}.png`);
    await click(page, '#focus-toggle'); await click(page, '#focus-end'); await click(page, '#focus-close'); await delay(200);
    check(`${size}: the round ended (not recorded, under five minutes)`, await page.evaluate(`${snap}.focus.phase==='idle'&&!${snap}.focus.open`));

    // ---- 3. 夜里的欢迎页：晚安出现，另外两个不动 ----
    await clockTo(page, NIGHT);
    const night = await layout(page);
    checkButtons(`${size} welcome at night`, night, { mode: desk ? 'column' : 'row', words: desk, count: 3 });
    const kept = (from, to) => ['focus-toggle', 'rps-toggle'].every(id => { const a = from.buttons.find(b => b.id === id), b = to.buttons.find(x => x.id === id); return a && b && near(a.left, b.left) && near(a.top, b.top) && near(a.width, b.width); });
    check(`${size} welcome: when 晚安 appears, the other two stay where they were`, night.buttons[0]?.id === 'goodnight-toggle' && kept(welcome, night), brief(night));
    await shot(page, `night-${width}.png`);
    await clockTo(page, DAY);
    const morning = await layout(page);
    check(`${size} welcome: when 晚安 goes away again, the other two still do not move`, morning.buttons.length === 2 && kept(welcome, morning), brief(morning));

    // ---- 4. 对话页：白天、夜里，面板 ----
    await say(page, 'NORMAL 你好呀');
    const chat = await layout(page);
    checkButtons(`${size} conversation`, chat, { mode: desk ? 'column' : 'row', words: width >= 1350, count: 2 });
    await shot(page, `chat-${width}.png`);
    await click(page, '#rps-toggle'); await delay(250);
    const chatRps = await layout(page);
    await click(page, '#rps-close'); await click(page, '#focus-toggle'); await delay(250);
    const chatFocus = await layout(page);
    checkPanels(`${size} conversation`, chatRps, chatFocus, { mode: desk ? 'column' : 'row', heading: false });
    await shot(page, `chat-panel-${width}.png`);
    await click(page, '#focus-close'); await delay(150);
    await clockTo(page, NIGHT);
    const chatNight = await layout(page);
    checkButtons(`${size} conversation at night`, chatNight, { mode: desk ? 'column' : 'row', words: width >= 1350, count: 3 });
    check(`${size} conversation: when 晚安 appears, the other two stay where they were`, chatNight.buttons[0]?.id === 'goodnight-toggle' && kept(chat, chatNight), brief(chatNight));
    await shot(page, `chat-night-${width}.png`);
    await clockTo(page, DAY);

    // ---- 5. 小本子：回到欢迎页，三个分页都没有记录，再放上好几篇日记 ----
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(600);
    await setDiaries(0);
    const waitNotebook = () => page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading&&!${snap}.notebook.drawings.loading`, 'notebook', 10000).then(() => delay(200));
    await click(page, '#open-notebook'); await waitNotebook();
    const notebookTabs = ['#notebook-tab-diary', '#notebook-tab-memory', '#notebook-tab-reminders', '#notebook-tab-moments', '#notebook-tab-drawings'];
    const empty = await tabRounds(page, '#notebook', notebookTabs, waitNotebook);
    const emptyNotes = [];
    for (const tab of notebookTabs) { await click(page, tab); await waitNotebook(); emptyNotes.push(await page.evaluate(PAPER)); }
    check(`${size} notebook, nothing in it yet: switching between its five pages keeps it in the same place at the same size`, same(empty), empty.map(round));
    const tabsFit = await page.evaluate(`(()=>{const bar=document.querySelector('.notebook-tabs'),d=document.querySelector('#notebook').getBoundingClientRect(),list=[...bar.querySelectorAll('.notebook-tab')].map(n=>n.getBoundingClientRect());return {count:list.length,rows:new Set(list.map(r=>Math.round(r.top))).size,heights:[...new Set(list.map(r=>Math.round(r.height)))],left:Math.round(Math.min(...list.map(r=>r.left))),right:Math.round(Math.max(...list.map(r=>r.right))),dialogLeft:Math.round(d.left),dialogRight:Math.round(d.right),scroll:bar.scrollWidth,client:bar.clientWidth};})()`);
    check(`${size} notebook: the five tabs show whole in one row inside it, one line each, and the row does not scroll sideways`, tabsFit.count === 5 && tabsFit.rows === 1 && tabsFit.heights.length === 1 && tabsFit.left >= tabsFit.dialogLeft && tabsFit.right <= tabsFit.dialogRight && tabsFit.scroll <= tabsFit.client, tabsFit);
    check(`${size} notebook, nothing in it yet: each page says so at the top of the same paper`, emptyNotes.every(row => row.note && row.noteTop !== null && row.noteTop < 40 && near(row.height, emptyNotes[0].height)), emptyNotes.map(row => ({ note: row.note.slice(0, 12), noteTop: Math.round(row.noteTop), height: Math.round(row.height) })));
    const box0 = empty[0];
    if (desk) check(`${size} notebook: in the middle of the window, as tall as min(760px, 88svh)`, near(box0.left + box0.width / 2, width / 2) && near(box0.top + box0.height / 2, height / 2) && near(box0.height, Math.min(760, height * 0.88)), round(box0));
    else check(`${size} notebook: it nearly fills the phone's screen, inside it`, box0.width >= width * 0.9 && box0.height >= height * 0.9 && box0.left >= 0 && box0.top >= 0 && box0.left + box0.width <= width && box0.top + box0.height <= height, round(box0));
    await shot(page, `notebook-empty-${width}.png`);
    await click(page, '#close-notebook'); await delay(200);
    await setDiaries(12);
    await click(page, '#open-notebook'); await waitNotebook();
    check(`${size} notebook: twelve entries in her diary`, await page.evaluate(`document.querySelectorAll('#diary-list .diary-entry').length`) === 12);
    const full = await tabRounds(page, '#notebook', notebookTabs, waitNotebook);
    check(`${size} notebook, a long diary: switching pages keeps the same place and size, the same as with nothing in it`, same([...full, ...empty]), full.map(round));
    await click(page, '#notebook-tab-diary'); await waitNotebook();
    const before = await page.evaluate(PAPER);
    await page.evaluate(`(()=>{const p=document.querySelector('.notebook-paper');p.scrollTop=p.scrollHeight;return true;})()`); await delay(200);
    const scrolled = await page.evaluate(PAPER), dialogScrolled = await page.evaluate(DIALOG('#notebook'));
    check(`${size} notebook, a long diary: only the paper scrolls; the title, the tabs and the notebook stay put`, before.scrollHeight > before.clientHeight + 100 && near(scrolled.tabsTop, before.tabsTop) && near(scrolled.top, before.top) && dialogScrolled.scrollTop === 0 && same([dialogScrolled, empty[0]]), { scrollHeight: before.scrollHeight, clientHeight: before.clientHeight, tabs: [before.tabsTop, scrolled.tabsTop] });
    await click(page, '#diary-clear'); await delay(300);
    const confirm = await page.evaluate(`(()=>{const c=document.querySelector('#diary-clear-confirm').getBoundingClientRect(),p=document.querySelector('.notebook-paper').getBoundingClientRect();return {hidden:document.querySelector('#diary-clear-confirm').hidden,top:c.top,bottom:c.bottom,height:c.height,paperTop:p.top,paperBottom:p.bottom,text:document.querySelector('#diary-clear-text').textContent};})()`);
    check(`${size} notebook: the confirmation to clear the diary shows whole inside the paper, at the same notebook size`, !confirm.hidden && confirm.height > 20 && confirm.top >= confirm.paperTop - 0.5 && confirm.bottom <= confirm.paperBottom + 0.5 && confirm.text.startsWith('清空全部 12 篇日记？') && same([await page.evaluate(DIALOG('#notebook')), empty[0]]), round(confirm));
    await shot(page, `notebook-confirm-${width}.png`);
    await click(page, '#diary-clear-no'); await delay(150);
    check(`${size} notebook: 取消 keeps the diary`, await page.evaluate(`document.querySelector('#diary-clear-confirm').hidden&&document.querySelectorAll('#diary-list .diary-entry').length===12`));
    await click(page, '#close-notebook'); await delay(200);
    await setDiaries(0);

    // ---- 6. 设置窗口：切换分页 ----
    await click(page, '#open-settings');
    const waitSettings = () => page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading&&!${snap}.memory.loading&&!${snap}.usage.loading`, 'settings', 10000).then(() => delay(250));
    await waitSettings();
    const settings = await tabRounds(page, '#connection-settings', ['#settings-tab-her', '#settings-tab-general', '#settings-tab-memory', '#settings-tab-usage', '#settings-tab-account'], waitSettings);
    check(`${size} settings: switching between 她, 模型和服务, 记忆, 用量 and 账号 keeps the window in the same place at the same size`, same(settings), settings.map(round));
    const settingsTabs = await page.evaluate(SETTINGS_TABS);
    check(`${size} settings: the five tabs show whole in one row inside the window, one line each, and the row does not scroll sideways`, settingsTabs.count === 5 && settingsTabs.rows === 1 && settingsTabs.heights.length === 1 && settingsTabs.whole && settingsTabs.left >= settingsTabs.dialogLeft && settingsTabs.right <= settingsTabs.dialogRight && settingsTabs.scroll <= settingsTabs.client, settingsTabs);
    await click(page, '#settings-tab-usage'); await waitSettings();
    const usage = await page.evaluate(`(()=>{const p=document.querySelector('#usage-page'),d=document.querySelector('#connection-settings').getBoundingClientRect(),parts=[...p.querySelectorAll('.usage-balance,.usage-table,.usage-notes,.usage-empty')].filter(n=>n.getClientRects().length).map(n=>n.getBoundingClientRect());return {shown:!p.hidden,loaded:${snap}.usage.loaded,width:p.scrollWidth,client:p.clientWidth,parts:parts.length,inside:parts.every(r=>r.left>=d.left-0.5&&r.right<=d.right+0.5),balance:document.querySelector('#usage-balance-detail').textContent,rows:document.querySelectorAll('#usage-cost-rows tr').length};})()`);
    check(`${size} settings: the 用量 page shows the balance and the tables inside the window, without scrolling sideways`, usage.shown && usage.loaded && usage.parts >= 2 && usage.inside && usage.width <= usage.client && /查不了余额/.test(usage.balance), usage);
    await shot(page, `settings-usage-${width}.png`);
    await click(page, '#settings-tab-general'); await waitSettings();
    const general = await page.evaluate(`(()=>{const p=document.querySelector('#settings-page-general'),t=document.querySelector('.settings-tabs').getBoundingClientRect().top;p.scrollTop=p.scrollHeight;const after=document.querySelector('.settings-tabs').getBoundingClientRect().top;return {scrollHeight:p.scrollHeight,clientHeight:p.clientHeight,scrolled:p.scrollTop,tabs:[t,after],dialog:document.querySelector('#connection-settings').scrollTop};})()`);
    check(`${size} settings: the content scrolls inside the page; the title and the tabs stay put`, general.scrollHeight > general.clientHeight && general.scrolled > 0 && near(general.tabs[0], general.tabs[1]) && general.dialog === 0 && same([await page.evaluate(DIALOG('#connection-settings')), settings[0]]), general);
    if (desk) check(`${size} settings: in the middle of the window`, near(settings[0].left + settings[0].width / 2, width / 2) && near(settings[0].top + settings[0].height / 2, height / 2), round(settings[0]));
    await shot(page, `settings-${width}.png`);
    await click(page, '#close-connection'); await delay(200);
    check(`${size}: no console errors or warnings`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }

  // ---- 最后，1024×768 的对话页：右边放不下按钮列，变成输入框上方靠右的一行图标，面板从这一行上方弹出 ----
  {
    const page = await open(cdp, { width: 1024, height: 768 });
    await clockTo(page, NIGHT);
    await say(page, 'NORMAL 窄一点的窗口');
    const chat = await layout(page);
    checkButtons('1024×768 conversation at night', chat, { mode: 'row', words: false, count: 3 });
    await click(page, '#rps-toggle'); await delay(250);
    const rps = await layout(page);
    await click(page, '#rps-close'); await click(page, '#focus-toggle'); await delay(250);
    checkPanels('1024×768 conversation', rps, await layout(page), { mode: 'row', heading: false });
    await shot(page, 'chat-panel-1024.png');
    await click(page, '#focus-close'); await clockTo(page, DAY);
    check('1024×768: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
