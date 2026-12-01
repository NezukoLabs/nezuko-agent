// Headless Chrome (CDP) acceptance: our moments, the fourth page of her notebook. With the human Nezuko at 1280 and the test clock on the
// real tomorrow at night (so today's chat is in the past): a chat, a round of focus and a good night are made; opening the notebook on
// “我们的回忆” shows them as a timeline, oldest first (第一次见面, 第一次陪你专注, 第一次道晚安); switching between the five pages keeps the notebook's
// size; one moment is hidden (it moves under the hidden ones and comes back), one is deleted (and does not come back when the notebook is
// opened again); “记下这一刻” adds one by hand. Eight days later the chat is told one of them to bring up. At 390px the demon Nezuko's empty
// notebook keeps its size and says so in her words, the five tabs fit, and a moment written by hand shows. No console errors or warnings.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- moments (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const pad = value => String(value).padStart(2, '0');
const local = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const tomorrow = local(new Date(Date.now() + 86400000)), later = local(new Date(Date.now() + 9 * 86400000));
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const api = async (fixture, route, body) => { const response = await fetch(fixture.url + route, body === undefined ? { headers: fixture.headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) }); return { status: response.status, data: await response.json() }; };
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const titles = page => page.evaluate(`[...document.querySelectorAll('#moments-list .moment-entry .moment-title')].map(node=>node.textContent)`);
const box = page => page.evaluate(`(()=>{const r=document.querySelector('#notebook').getBoundingClientRect();return [Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)].join(',');})()`);

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ configExtra: 'GOODNIGHT=on' }); fixtures.push(fixture);
  await control(fixture, { today: `${tomorrow}T22:40` }); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. A chat, a round of focus, a good night.
  await say(page, '你好呀，第一次见面');
  const clock = (await api(fixture, '/api/today')).data.now;
  const focus = await api(fixture, '/api/focus/record', { id: 'f_acceptance-moment-1', startedAt: clock - 30 * 60000, minutes: 25, focusedSeconds: 1500, completed: true });
  const night = await api(fixture, '/api/goodnight', {});
  check('a chat, a round of focus and a good night are made', focus.status === 200 && focus.data.recorded === true && night.status === 200, { focus: focus.status, night: night.status });
  // 2. The notebook on 我们的回忆: a timeline, oldest first.
  await page.evaluate(`window.NezukoApp.openNotebook('moments').then(()=>true)`);
  await page.waitFor(`${snap}.notebook.moments.loaded===true`, 'moments loaded', 10000).catch(() => {});
  let shown = await titles(page);
  check('the fourth page shows them as a timeline, oldest first', JSON.stringify(shown) === JSON.stringify(['第一次见面', '第一次陪你专注', '第一次道晚安']), shown);
  const first = await page.evaluate(`(()=>{const row=document.querySelector('#moments-list .moment-entry');return {date:row.querySelector('.moment-date').textContent,detail:row.querySelector('.moment-detail').textContent,actions:[...row.querySelectorAll('button')].map(node=>node.textContent)};})()`);
  check('each moment has its date, kind, a line of detail and its actions', /月\d+日/.test(first.date) && first.date.includes('第一次见面') && first.detail.includes('你好呀，第一次见面') && first.actions.join('|') === '藏起来|删掉', first);
  await shot(page, 'moments-1280.png');
  // 3. Switching between the five pages keeps the notebook's size and place.
  const sizes = [];
  for (const name of ['diary', 'memory', 'reminders', 'drawings', 'moments']) { await page.evaluate(`document.querySelector('#notebook-tab-${name}').click();true`); await delay(150); sizes.push(await box(page)); }
  check('switching between the five pages keeps its size and place', new Set(sizes).size === 1, sizes);
  check('the moments tab is selected and its page shown', await page.evaluate(`document.querySelector('#notebook-tab-moments').getAttribute('aria-selected')==='true'&&!document.querySelector('#notebook-moments').hidden&&document.querySelector('#notebook-diary').hidden`));
  // 4. Hide one: it moves under the hidden ones and comes back.
  await page.evaluate(`[...document.querySelectorAll('#moments-list .moment-entry')].find(row=>row.querySelector('.moment-title').textContent==='第一次陪你专注').querySelector('.moment-hide').click();true`);
  await page.waitFor(`${snap}.notebook.moments.hidden===1`, 'hidden', 8000).catch(() => {});
  check('hidden: off the timeline, under the hidden ones', JSON.stringify(await titles(page)) === JSON.stringify(['第一次见面', '第一次道晚安']) && await page.evaluate(`!document.querySelector('#moments-hidden-toggle').hidden&&document.querySelector('#moments-hidden-toggle').textContent.includes('1')`));
  await page.evaluate(`document.querySelector('#moments-hidden-toggle').click();true`); await delay(150);
  await page.evaluate(`document.querySelector('#moments-hidden-list .moment-unhide').click();true`);
  await page.waitFor(`${snap}.notebook.moments.hidden===0`, 'unhidden', 8000).catch(() => {});
  check('put back: on the timeline again', (await titles(page)).length === 3);
  // 5. Delete one: gone, and it does not come back when the notebook is opened again.
  await page.evaluate(`[...document.querySelectorAll('#moments-list .moment-entry')].find(row=>row.querySelector('.moment-title').textContent==='第一次道晚安').querySelector('.moment-delete').click();true`);
  await page.waitFor(`${snap}.notebook.moments.count===2`, 'deleted', 8000).catch(() => {});
  check('deleted: off the timeline', JSON.stringify(await titles(page)) === JSON.stringify(['第一次见面', '第一次陪你专注']));
  await page.evaluate(`document.querySelector('#close-notebook').click();true`); await delay(200);
  await page.evaluate(`window.NezukoApp.openNotebook('moments').then(()=>true)`); await delay(300);
  check('opened again: the deleted one does not come back', JSON.stringify(await titles(page)) === JSON.stringify(['第一次见面', '第一次陪你专注']), await titles(page));
  // 6. 记下这一刻, by hand.
  await page.evaluate(`document.querySelector('#moments-add').click();true`);
  await page.waitFor(`!document.querySelector('#moments-form').hidden`, 'form open', 5000).catch(() => {});
  await page.evaluate(`(()=>{const title=document.querySelector('#moment-title'),detail=document.querySelector('#moment-detail');title.value='一起看了流星雨';title.dispatchEvent(new Event('input'));detail.value='许了一个愿，没告诉对方';detail.dispatchEvent(new Event('input'));document.querySelector('#moment-save').click();return true;})()`);
  await page.waitFor(`${snap}.notebook.moments.count===3`, 'added', 8000).catch(() => {});
  shown = await titles(page);
  check('记下这一刻 adds one to the timeline and closes the form', shown.at(-1) === '一起看了流星雨' && await page.evaluate(`document.querySelector('#moments-form').hidden`), shown);
  await shot(page, 'moments-added-1280.png');
  await page.evaluate(`document.querySelector('#close-notebook').click();true`); await delay(200);
  // 7. Eight days later: the chat is told one of them to bring up, naturally and not every time.
  await control(fixture, { today: `${later}T20:00` });
  await say(page, '晚上好');
  const recall = fixture.stats().upstream.at(-1).recall;
  check('days later the chat is told a moment to bring up, naturally and not every time', /^可以提起的回忆：[^\n]*第一次见面[^\n]*合适的时候自然地提一句就好[^\n]*不要每次都说/.test(recall), recall);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 8. Phone, the demon Nezuko: an empty notebook keeps its size, says so in her words; the five tabs fit; one written by hand shows.
  const demon = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await page.evaluate(`window.NezukoApp.openNotebook('diary').then(()=>true)`); await delay(300);
  const diaryBox = await box(page);
  await page.evaluate(`document.querySelector('#notebook-tab-moments').click();true`);
  await page.waitFor(`${snap}.notebook.moments.loaded===true`, 'demon moments loaded', 10000).catch(() => {});
  const empty = await page.evaluate(`({note:document.querySelector('#moments-note').textContent,list:document.querySelector('#moments-list').children.length})`);
  check('390px demon: an empty page says so in her words', empty.list === 0 && /空/.test(empty.note) && /一起/.test(empty.note), empty);
  check('390px: the empty page keeps the notebook\'s size', await box(page) === diaryBox, { diaryBox, moments: await box(page) });
  const tabs = await page.evaluate(`(()=>{const list=[...document.querySelectorAll('.notebook-tab')].map(node=>node.getBoundingClientRect());const dialog=document.querySelector('#notebook').getBoundingClientRect();return {count:list.length,left:Math.round(Math.min(...list.map(r=>r.left))),right:Math.round(Math.max(...list.map(r=>r.right))),dialogLeft:Math.round(dialog.left),dialogRight:Math.round(dialog.right),rows:new Set(list.map(r=>Math.round(r.top))).size,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the five tabs fit in one row inside the notebook, nothing scrolls sideways', tabs.count === 5 && tabs.rows === 1 && tabs.left >= tabs.dialogLeft && tabs.right <= tabs.dialogRight && tabs.scroll <= tabs.client, tabs);
  await shot(page, 'moments-empty-demon-390.png');
  await page.evaluate(`window.NezukoApp.addMoment({title:'第一次摸摸头',detail:'她开心得眯起眼睛'}).then(()=>true)`);
  await page.waitFor(`${snap}.notebook.moments.count===1`, 'demon added', 8000).catch(() => {});
  check('390px: one written by hand shows', JSON.stringify(await titles(page)) === JSON.stringify(['第一次摸摸头']));
  await shot(page, 'moments-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
