// Headless Chrome (CDP) acceptance: reminders and todos, set by chatting, and her words when one is due.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made: the mock model's REMIND_PROBE,
// TODO_PROBE and DONE_PROBE call the reminder tools (see ui-acceptance-fixture.mjs), and the service's clock is the fixture's,
// moved past a reminder with control {today}. Checked: a reminder set in the chat shows as one small line above her answer; the
// notebook's third page lists the coming reminders and the todos, and cancels one; she finishes a todo when told it is done; when
// the reminder is due, her line comes into that conversation with a toast at the top, a notification (a stand-in Notification,
// as if allowed) and a nod; a reminder that came while the page was closed is announced when it opens again; the demon persona
// at 390px, where the toast and the notebook fit the screen; with the switch off she has no reminder tools; no console errors.
// Usage: npm run acceptance -- reminders (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture, REMINDER_LINES } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading&&${snap}.reminders.loaded`, 'connection ready');
  return page;
}
// A stand-in for the browser's notifications (as if allowed) and a record of the cues the character gets.
const WATCH = `(()=>{window.__notes=[];window.__cues=[];window.Notification=class{static permission='granted';static requestPermission(){return Promise.resolve('granted');}constructor(title,options){window.__notes.push({title,body:options&&options.body,tag:options&&options.tag});}close(){}};window.addEventListener('nezuko:cue',event=>window.__cues.push(event.detail.cue));return true;})()`;
// Send a message and wait until her answer is saved (a turn with a tool has two replies: the tool's, then the answer).
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>!x.responding&&!x.remoteBusy&&x.messages.length>=${before + 2}&&x.messages.at(-1).role==='assistant'&&x.messages.at(-1).status==='done'&&!!x.messages.at(-1).content)(${snap})`, 'reply done', 30000);
  return page.evaluate(`${snap}.messages.slice(${before}).map(row=>({id:row.id,role:row.role,content:row.content,tools:(row.tools||[]).map(tool=>tool.name+':'+tool.status)}))`);
};
// The assistant messages of the conversation on screen: label, its small reminder lines, any tool panel, the text.
const SHOWN = `[...document.querySelectorAll('#messages .message.assistant')].map(node=>{const label=node.querySelector('.message-label');return {id:node.dataset.messageId,label:label.textContent,labelShown:getComputedStyle(label).display!=='none',reminder:node.classList.contains('reminder'),lines:[...node.querySelectorAll('.tool-reminder')].map(line=>line.textContent),panels:node.querySelectorAll('.tool-panel').length,text:node.querySelector('.message-body').textContent};})`;
const TOAST = `(()=>{const toast=document.querySelector('#reminder-toast'),box=toast.getBoundingClientRect();return {hidden:toast.hidden,text:document.querySelector('#reminder-toast-text').textContent,open:!document.querySelector('#reminder-toast-open').hidden,left:Math.round(box.left),right:Math.round(box.right),top:Math.round(box.top),bottom:Math.round(box.bottom),width:innerWidth,bar:Math.round(document.querySelector('#nezuko-view .topbar').getBoundingClientRect().bottom),scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth};})()`;
const ROWS = list => `[...document.querySelectorAll('${list} .reminder-item')].map(row=>({id:row.dataset.id,text:row.querySelector('.reminder-text').textContent,meta:row.querySelector('.reminder-meta').textContent,buttons:[...row.querySelectorAll('button')].map(button=>button.textContent)}))`;
const openReminders = async page => {
  await page.evaluate(`window.NezukoApp.openNotebook().then(()=>{document.querySelector('#notebook-tab-reminders').click();return true;})`);
  await page.waitFor(`document.querySelector('#notebook').open&&!document.querySelector('#notebook-reminders').hidden&&!${snap}.reminders.busy`, 'reminders page');
  await delay(200);
};
const shot = async (page, name) => (await delay(400), writeFile(path.join(outDir, name), encodePng(await page.screenshot())));
const pad = value => String(value).padStart(2, '0');
const local = at => { const date = new Date(at); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`; };
const waitUntil = async (test, label, timeout = 15000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await test()) return true; await delay(100); } throw new Error('timeout waiting for ' + label); };

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  // 1. The human Nezuko at 1280px; the service's clock is Wednesday 2026-10-07 15:04.
  const fixture = await createUiAcceptanceFixture(); fixtures.push(fixture); await fixture.signIn(cdp);
  await control(fixture, { today: '2026-10-07T15:04' });
  let page = await ready(cdp, fixture.url);
  check('the switch in Settings is on by default', await page.evaluate(`${snap}.remindersSetting.enabled===true&&document.querySelector('#setting-REMINDERS').checked`));
  await page.evaluate(WATCH);
  let turn = await say(page, 'REMIND_PROBE in=30 text=带伞 半小时后提醒我带伞');
  const conversationId = await page.evaluate(`${snap}.sessionId`);
  let shown = await page.evaluate(SHOWN);
  check('setting a reminder in the chat: a tool step, then her answer', JSON.stringify(turn.map(row => row.role)) === '["user","assistant","assistant"]' && turn[1].tools.join() === 'set_reminder:done' && turn[2].content === '收到：设好了提醒：10月7日 星期三（今天） 15:34，带伞，不重复。', turn);
  check('it shows as one small line above her answer, not a tool panel', JSON.stringify(shown.flatMap(row => row.lines)) === JSON.stringify(['⏰ 设好了提醒：10月7日 星期三（今天） 15:34，带伞，不重复。']) && shown.every(row => !row.panels), shown);
  check('her answer goes on under the same name (no second “✿ 祢豆子”)', shown.length === 2 && shown[0].labelShown && !shown[1].labelShown, shown.map(row => [row.label, row.labelShown]));
  let saved = await fixture.reminders();
  check('the reminder is saved for 15:34 local time with its conversation', saved.length === 1 && saved[0].kind === 'reminder' && saved[0].text === '带伞' && local(saved[0].at) === '2026-10-07 15:34' && saved[0].status === 'pending' && saved[0].conversationId === conversationId, saved);
  const asked = fixture.stats().upstream.filter(record => record.kind.startsWith('REMINDER_'));
  check('the model was offered the four reminder tools and called set_reminder once', asked.length === 2 && asked[0].kind === 'REMINDER_TOOL' && asked[0].tool === 'set_reminder' && ['set_reminder', 'add_todo', 'list_reminders', 'cancel_or_done'].every(name => asked[0].tools.includes(name)) && asked[1].kind === 'REMINDER_ANSWER', asked.map(({ kind, tool, tools }) => ({ kind, tool, tools })));
  await shot(page, 'set-1280.png');
  // 2. One more reminder (every day) and a todo; the notebook lists them, and one is cancelled there.
  await say(page, 'REMIND_PROBE in=120 text=交报告 repeat=daily 每天这个点提醒我交报告');
  turn = await say(page, 'TODO_PROBE text=买猫粮 记一下要买猫粮');
  check('a todo set in the chat', turn[1].tools.join() === 'add_todo:done' && turn[2].content==='收到：记进了待办：买猫粮。', turn.map(row => row.content));
  await openReminders(page);
  let upcoming = await page.evaluate(ROWS('#reminders-upcoming')), todos = await page.evaluate(ROWS('#reminders-todos'));
  check('the notebook\'s third page lists the coming reminders with time and repeat', JSON.stringify(upcoming.map(row => [row.text, row.meta, row.buttons])) === JSON.stringify([['带伞', '10月7日 星期三（今天） 15:34', ['取消这个提醒']], ['交报告', '10月7日 星期三（今天） 17:04 · 每天', ['取消这个提醒']]]), upcoming);
  check('and the todos', JSON.stringify(todos.map(row => [row.text, row.meta, row.buttons])) === JSON.stringify([['买猫粮', '待办', ['做完了', '不用做了']]]), todos);
  await shot(page, 'notebook-1280.png');
  await page.evaluate(`[...document.querySelectorAll('#reminders-upcoming .reminder-item')].find(row=>row.querySelector('.reminder-text').textContent==='交报告').querySelector('.reminder-cancel').click();true`);
  await page.waitFor(`document.querySelectorAll('#reminders-upcoming .reminder-item').length===1&&!${snap}.reminders.busy`, 'cancelled');
  const history = await page.evaluate(ROWS('#reminders-history'));
  saved = await fixture.reminders();
  check('cancelling one in the notebook moves it to what happened, and the service has it cancelled', history.length === 1 && history[0].text === '交报告' && history[0].meta === '10月7日 星期三（今天） 17:04 · 每天 · 已取消' && saved.find(item => item.text === '交报告')?.status === 'cancelled', { history, saved: saved.map(item => [item.text, item.status]) });
  await page.evaluate(`window.NezukoApp.closeNotebook();true`);
  // 3. Told the cat food is bought, she marks the todo done.
  turn = await say(page, 'DONE_PROBE text=猫粮 猫粮买好了');
  saved = await fixture.reminders();
  check('“猫粮买好了”: she marks the todo done with the tool', turn[1].tools.join() === 'cancel_or_done:done' && saved.find(item => item.text === '买猫粮')?.status === 'done', { turn: turn.map(row => row.content), saved: saved.map(item => [item.text, item.status]) });
  // 4. 15:35: her line comes into this conversation; the page finds it by itself (it asks every 15 s).
  await control(fixture, { today: '2026-10-07T15:35' });
  await waitUntil(async () => (await fixture.reminders()).find(item => item.text === '带伞')?.status === 'fired', 'the reminder fired', 5000);
  const prompts = fixture.reminderPrompts();
  check('when it is due the service asks her for one line, in her human voice, about 带伞', prompts.length === 1 && prompts[0].persona === 'human' && prompts[0].prompt.includes('带伞') && !prompts[0].late, prompts.map(({ persona, late, prompt }) => ({ persona, late, prompt })));
  await page.waitFor(`${snap}.reminders.toast?.text==='到点啦：带伞'`, 'toast by itself', 20000);
  let toast = await page.evaluate(TOAST);
  check('the page shows a toast just under the top bar: “到点啦：带伞”, centred, with a way to the conversation', !toast.hidden && toast.text === '到点啦：带伞' && toast.open && toast.top >= toast.bar && toast.top <= toast.bar + 20 && Math.abs(toast.left + toast.right - toast.width) <= 2 && toast.right <= toast.width, toast);
  await page.waitFor(`${snap}.messages.at(-1)?.reminder?.id`, 'her line on screen', 5000);
  shown = await page.evaluate(SHOWN);
  check('her line is the last message of this conversation, marked as a reminder', shown.at(-1).text === REMINDER_LINES.human && shown.at(-1).label === '✿ 祢豆子 · 提醒' && shown.at(-1).reminder && shown.at(-1).labelShown, shown.at(-1));
  const notes = await page.evaluate('window.__notes'), cues = await page.evaluate('window.__cues');
  check('a notification goes out (notifications allowed) and she nods', notes.length === 1 && notes[0].title === '祢豆子：到点啦' && notes[0].body === '带伞' && /^nezuko-reminder-r[0-9a-f]{6}$/.test(notes[0].tag) && cues.includes('nod'), { notes, cues });
  await shot(page, 'due-1280.png');
  await page.evaluate(`document.querySelector('#reminder-toast-close').click();true`);
  check('the × closes the toast', (await page.evaluate(TOAST)).hidden);
  // Her line is part of the conversation: the next turn's request carries it.
  const before = fixture.stats().upstreamCount;
  await say(page, '谢谢，带了');
  check('the next message is answered as usual after her line', fixture.stats().upstreamCount === before + 1);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  // 5. A reminder that comes while the page is closed: announced when the page opens again.
  await say(page, 'REMIND_PROBE in=10 text=看锅 十分钟后提醒我看锅');
  await page.close();
  await control(fixture, { today: '2026-10-07T15:50' });
  await waitUntil(async () => (await fixture.reminders()).find(item => item.text === '看锅')?.status === 'fired', 'fired while closed', 5000);
  page = await ready(cdp, fixture.url);
  await page.waitFor(`${snap}.reminders.toast?.text`, 'toast on opening', 5000);
  toast = await page.evaluate(TOAST);
  check('opening the page again: “你有 1 条提醒：看锅”', !toast.hidden && toast.text === '你有 1 条提醒：看锅', toast);
  await page.evaluate(`document.querySelector('#reminder-toast-open').click();true`);
  await page.waitFor(`(x=>x.sessionId===${JSON.stringify(conversationId)}&&!x.viewLoading&&x.messages.at(-1)?.reminder)(${snap})`, 'conversation opened', 8000);
  shown = await page.evaluate(SHOWN);
  check('“去看看” opens the conversation, where her line is the last message', shown.at(-1).text === REMINDER_LINES.human && shown.filter(row => row.reminder).length === 2 && (await page.evaluate(TOAST)).hidden, shown.map(row => [row.label, row.text]));
  await page.close();
  page = await ready(cdp, fixture.url);
  check('opening once more: nothing to announce', (await page.evaluate(TOAST)).hidden && (await page.evaluate(`${snap}.reminders.toast`)) === null);
  check('reopened: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 6. The demon Nezuko on a phone.
  const demon = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  await control(demon, { today: '2026-10-07T15:04' });
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  check('390px: the demon persona is on', await page.evaluate(`${snap}.persona`) === 'demon');
  turn = await say(page, 'REMIND_PROBE in=5 text=带伞 五分钟后提醒我带伞');
  check('390px: the reminder is set from the chat', turn[1]?.tools.join() === 'set_reminder:done', turn);
  await control(demon, { today: '2026-10-07T15:10' });
  await waitUntil(async () => (await demon.reminders()).find(item => item.text === '带伞')?.status === 'fired', 'demon reminder fired', 5000);
  await page.evaluate(`window.NezukoApp.loadReminders().then(()=>true)`);
  await page.waitFor(`${snap}.messages.at(-1)?.reminder?.id`, 'her line', 5000);
  shown = await page.evaluate(SHOWN); toast = await page.evaluate(TOAST);
  check('390px: her line is in her demon voice', shown.at(-1).text === REMINDER_LINES.demon && demon.reminderPrompts()[0]?.persona === 'demon', shown.at(-1));
  check('390px: the toast fits the screen under the top bar and nothing scrolls sideways', !toast.hidden && toast.text === '到点啦：带伞' && toast.left >= 0 && toast.right <= toast.width && toast.top >= toast.bar && toast.scroll, toast);
  await shot(page, 'due-demon-390.png');
  await page.evaluate(`document.querySelector('#reminder-toast-close').click();true`);
  await openReminders(page);
  const phone = await page.evaluate(`(()=>{const d=document.querySelector('#notebook').getBoundingClientRect(),tabs=[...document.querySelectorAll('.notebook-tab')].map(e=>e.getBoundingClientRect()),rows=[...document.querySelectorAll('#notebook-reminders .reminder-item')].map(e=>e.getBoundingClientRect());return {dialog:{left:Math.round(d.left),right:Math.round(d.right)},width:innerWidth,tabs:tabs.length===5&&tabs.every(r=>r.left>=d.left&&r.right<=d.right&&Math.abs(r.top-tabs[0].top)<2),rows:rows.length>0&&rows.every(r=>r.left>=d.left&&r.right<=d.right),scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth};})()`);
  check('390px: the notebook\'s five tabs sit in one row and the reminders page fits the screen', phone.dialog.left >= 0 && phone.dialog.right <= phone.width && phone.tabs && phone.rows && phone.scroll, phone);
  await shot(page, 'notebook-demon-390.png');
  await page.evaluate(`window.NezukoApp.closeNotebook();true`);
  // 7. With the switch off she has no reminder tools; on again, she has.
  await page.evaluate(`window.NezukoApp.setRemindersEnabled(false).then(()=>true)`);
  check('the switch off saves REMINDERS=off', (await (await fetch(demon.url + '/api/settings', { headers: demon.headers })).json()).settings.REMINDERS === 'off' && await page.evaluate(`document.querySelector('#reminders-result').textContent`) === '已关闭提醒和待办：她不再帮你设提醒、记待办，到点也不会叫你。');
  const count = (await demon.reminders()).length;
  await say(page, 'REMIND_PROBE in=30 text=喝水 半小时后提醒我喝水');
  const offRecord = demon.stats().upstream.at(-1);
  check('switched off: the model is offered no reminder tools and nothing is set', offRecord.tools.length === 0 && offRecord.kind === 'NORMAL' && (await demon.reminders()).length === count, offRecord);
  await page.evaluate(`window.NezukoApp.setRemindersEnabled(true).then(()=>true)`);
  check('on again: REMINDERS=on', (await (await fetch(demon.url + '/api/settings', { headers: demon.headers })).json()).settings.REMINDERS === 'on');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  const upstream = fixtures.flatMap(item => item.stats().upstream);
  check('only the mock model was asked', upstream.length > 0 && upstream.every(record => record.model === 'gpt-6-astra'), upstream.length);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
