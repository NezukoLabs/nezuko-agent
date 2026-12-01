// Headless Chrome (CDP) acceptance: she asks about what you told her, once its day has come.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made: the fixture's clock is moved to
// Saturday 2026-10-10 09:30 and an event of the day before (an interview on Friday, to ask about on Saturday) is put into the
// memory, with greetings on. Checked: the opening greeting asks about it (the mock greets with followUpGreeting when asked to);
// the memory then says it was asked; her notebook writes the day beside each event and marks the one she can still ask about
// 待跟进 and the asked one 问过了; in chat a second due event is not asked right after the greeting, but three hours later the
// system prompt carries its 待跟进 line once; the demon persona at 390px, where the notebook's lines fit; no console errors.
// Usage: npm run acceptance -- follow (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { followUpGreeting } from '../greeting-mock.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const memory = async fixture => (await (await fetch(fixture.url + '/api/memory', { headers: fixture.headers })).json()).items;
const event = (content, when, followUpOn) => ({ op: 'add', category: 'event', content, when, followUpOn });
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>!x.responding&&!x.remoteBusy&&x.messages.length>=${before + 2}&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
// The notebook's 她记得的事: each group, and each line's text, day and mark, with where it sits.
const NOTEBOOK = `(()=>{const d=document.querySelector('#notebook').getBoundingClientRect();return {dialog:{left:Math.round(d.left),right:Math.round(d.right)},scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth,groups:[...document.querySelectorAll('#notebook-memory-list .notebook-memory-group')].map(g=>({title:g.querySelector('h3').textContent,lines:[...g.querySelectorAll('li')].map(li=>{const r=li.getBoundingClientRect(),day=li.querySelector('.memory-day'),mark=li.querySelector('.memory-follow');return {text:li.firstChild?.textContent||'',day:day?.textContent||'',mark:mark?.textContent||'',due:li.classList.contains('follow-due'),right:Math.round(r.right),inside:[li,day,mark].filter(Boolean).every(e=>{const b=e.getBoundingClientRect();return b.left>=d.left&&b.right<=d.right;})};})}))};})()`;
const openMemoryPage = async page => {
  await page.evaluate(`window.NezukoApp.openNotebook().then(()=>{window.NezukoApp.setNotebookPage('memory');return true;})`);
  await page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading&&!document.querySelector('#notebook-memory').hidden&&document.querySelectorAll('#notebook-memory-list li').length>0`, 'memory page');
  await delay(200);
};
const shot = async (page, name) => { await delay(300); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  // 1. Saturday morning; the interview was yesterday. Greetings on.
  const fixture = await createUiAcceptanceFixture({ configExtra: 'GREETING=on' }); fixtures.push(fixture); await fixture.signIn(cdp);
  await control(fixture, { today: '2026-10-10T09:30' });
  await fixture.memoryStore().apply([event('10月9日（星期五）有面试', '2026-10-09', '2026-10-10'), event('10月12日（星期一）搬家', '2026-10-12', '2026-10-13')]);
  let items = await memory(fixture);
  check('before the greeting the interview is due and the move is later', items.find(item => item.content.includes('面试'))?.followUp === 'due' && items.find(item => item.content.includes('搬家'))?.followUp === 'later', items.map(item => [item.content, item.followUp]));
  let page = await ready(cdp, fixture.url);
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting ready', 10000);
  const greeting = await page.evaluate(`(()=>({text:${snap}.greeting.text,shown:document.querySelector('#messages .message.greeting .message-body')?.textContent||''}))()`);
  const asked = fixture.stats().greeting.at(-1);
  check('the opening greeting asks about yesterday\'s interview', asked.followUp === '10月9日（星期五）有面试' && greeting.text === followUpGreeting('human', '10月9日（星期五）有面试') && greeting.shown === greeting.text, { followUp: asked.followUp, greeting });
  items = await memory(fixture);
  check('then the memory says it was asked', items.find(item => item.content.includes('面试'))?.followUp === 'asked' && Number.isInteger(items.find(item => item.content.includes('面试'))?.askedAt));
  await shot(page, 'greeting-1280.png');
  // 2. Another event comes due: the notebook shows days and marks.
  await fixture.memoryStore().apply([event('10月8日（星期四）去看牙医', '2026-10-08', '2026-10-09')]);
  await openMemoryPage(page);
  let notebook = await page.evaluate(NOTEBOOK);
  const events = notebook.groups.find(group => group.title === '近况安排')?.lines || [];
  const line = word => events.find(entry => entry.text.includes(word)) || {};
  check('the notebook writes the day beside each event', line('面试').day === '10月9日 星期五' && line('搬家').day === '10月12日 星期一' && line('牙医').day === '10月8日 星期四', events);
  check('the one she can still ask about is marked 待跟进, the asked one 问过了, the later one nothing', line('牙医').mark === '待跟进' && line('牙医').due && line('面试').mark === '问过了' && !line('面试').due && line('搬家').mark === '', events);
  check('1280: every line of the page sits inside the notebook', events.every(entry => entry.inside) && notebook.scroll, events);
  await shot(page, 'notebook-1280.png');
  await page.evaluate(`window.NezukoApp.closeNotebook();true`);
  // 3. Chat: right after the greeting she does not ask another; three hours later the 待跟进 line comes, once.
  await say(page, '面试过啦，感觉还不错');
  let record = fixture.stats().upstream.at(-1);
  check('replying to the greeting: no second follow-up right after it', record.followUp === '', { followUp: record.followUp });
  await control(fixture, { today: '2026-10-10T13:00' });
  await say(page, '下午好');
  record = fixture.stats().upstream.at(-1);
  check('three hours later the system prompt says 待跟进 for the dentist', record.followUp.startsWith('待跟进：10月8日（星期四）去看牙医（今天可以自然地问一句）'), record.followUp);
  await say(page, '嗯嗯');
  check('and only once', fixture.stats().upstream.at(-1).followUp === '');
  await openMemoryPage(page);
  notebook = await page.evaluate(NOTEBOOK);
  check('the notebook now says 问过了 for the dentist too', (notebook.groups.find(group => group.title === '近况安排')?.lines || []).find(entry => entry.text.includes('牙医'))?.mark === '问过了', notebook.groups);
  await page.evaluate(`window.NezukoApp.closeNotebook();true`);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 4. The demon Nezuko on a phone.
  const demon = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nPERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  await control(demon, { today: '2026-10-10T09:30' });
  await demon.memoryStore().apply([event('10月9日（星期五）考了驾照的科目二', '2026-10-09', '2026-10-10'), event('10月12日（星期一）要去外地出差三天', '2026-10-12', '2026-10-15'), event('10月8日（星期四）去医院复查', '2026-10-08', '2026-10-09')]);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'demon greeting', 10000);
  const demonGreeting = await page.evaluate(`${snap}.greeting.text`);
  check('390px: the demon Nezuko asks in her way about the oldest due one', demonGreeting === followUpGreeting('demon', '10月8日（星期四）去医院复查') && demon.stats().greeting.at(-1).persona === 'demon', demonGreeting);
  await shot(page, 'greeting-demon-390.png');
  await openMemoryPage(page);
  notebook = await page.evaluate(NOTEBOOK);
  const phone = notebook.groups.find(group => group.title === '近况安排')?.lines || [];
  check('390px: days and marks fit inside the notebook and nothing scrolls sideways', phone.length === 3 && phone.every(entry => entry.inside && entry.day) && notebook.scroll && phone.some(entry => entry.mark === '待跟进') && phone.some(entry => entry.mark === '问过了'), phone);
  await shot(page, 'notebook-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  const upstream = fixtures.flatMap(item => item.stats().upstream);
  check('only the mock model was asked', upstream.length > 0 && upstream.every(entry => entry.model === 'gpt-6-astra'), upstream.length);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
