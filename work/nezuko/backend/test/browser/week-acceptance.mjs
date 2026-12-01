// Headless Chrome (CDP) acceptance: she notices how your week has been. With the human Nezuko at 1280 (greeting on, the service's coins fixed
// to "yes", a week of late nights already in the app's database): the page opens a new conversation, the service sums up the week once (asked
// with the facts of the last 7 days, the late nights counted by the local clock) and the opening greeting brings it up gently and shows on the
// page; answering 没有啦 asks her not to follow up; later messages carry the line marked as told; the switch in Settings (clicked) turns it off:
// the next day nothing is asked and there is no line. At 390px the demon Nezuko's switch fits the screen. No console errors or warnings.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- week (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { WEEK_TEXT } from '../week-mock.mjs';
import { WEEK_DECLINED_LINE } from '../../week.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
// 三个晚上聊到凌晨（9月12日、13日、14日夜里），9月15日晚上九点聊完；测试的“今天”是 2026-09-16 晚上。
const at = (date, time) => new Date(`${date}T${time}:00`).getTime();
const LATE = [at('2026-09-12', '22:00'), at('2026-09-13', '01:20'), at('2026-09-13', '22:30'), at('2026-09-14', '00:40'), at('2026-09-14', '23:00'), at('2026-09-15', '01:50'), at('2026-09-15', '21:00')];

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nHER_LIFE=off\nRECENT_DAYS=off', chatTimes: LATE }); fixtures.push(fixture);
  await control(fixture, { random: 0 }); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. The new conversation's greeting: the week is summed up first (once), and the greeting brings it up gently.
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting shown', 20000).catch(() => {});
  let stats = fixture.stats();
  const asked = stats.week[0] || {};
  check('the week is summed up once for the first greeting of the day', stats.weekCount === 1, stats.weekCount);
  check('it is asked with the facts of the last 7 days, the late nights by the local clock', /有 4 天来聊过天/.test(asked.facts?.[0] || '') && /3 个晚上聊到了凌晨（9月12日（周六）夜里 01:20、9月13日（周日）夜里 00:40、9月14日（周一）夜里 01:50）/.test(asked.facts?.[1] || ''), asked.facts);
  const greetingAsked = fixture.greetingPrompts().at(-1)?.system || '';
  check('the greeting is asked to bring it up gently, with the summary in its context', greetingAsked.includes('这次打招呼可以温柔地带一句你察觉到的：') && greetingAsked.includes(`最近一周的你：${WEEK_TEXT}`), greetingAsked.slice(greetingAsked.indexOf('最近一周的你：'), greetingAsked.indexOf('最近一周的你：') + 120));
  const shown = await page.evaluate(`(()=>{const node=document.querySelector('#messages .message.greeting');return {status:${snap}.greeting?.status,text:${snap}.greeting?.text||'',page:node?node.textContent:''};})()`);
  check('her greeting shows on the page', shown.status === 'ready' && shown.text.length > 0 && shown.page.includes(shown.text.slice(0, 6)), shown);
  await shot(page, 'greeting-1280.png');
  check('the switch in Settings is on by default', await page.evaluate(`${snap}.yourWeekSetting.enabled===true&&document.querySelector('#setting-YOUR_WEEK').checked`));
  // 2. Answering 没有啦: this turn asks her not to follow up; the next one carries the line marked as told.
  await say(page, '没有啦');
  let upstream = fixture.stats().upstream.at(-1);
  check('after 没有啦 the chat request asks her not to follow up', upstream.week === WEEK_DECLINED_LINE, upstream.week);
  await say(page, '今天吃了面');
  upstream = fixture.stats().upstream.at(-1);
  check('later the same day: the line stays, marked as told', upstream.week.startsWith(`最近一周的你：${WEEK_TEXT}`) && upstream.week.includes('今天已经关心过一次了'), upstream.week);
  check('another message the same day: nothing new is asked', fixture.stats().weekCount === 1, fixture.stats().weekCount);
  // 3. The switch in Settings: clicked off, the next day asks nothing and the chat has no line.
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading`, 'settings open', 8000).catch(() => {});
  await page.evaluate(`(()=>{const box=document.querySelector('#setting-YOUR_WEEK');box.scrollIntoView({block:'center'});box.click();return true;})()`);
  await page.waitFor(`${snap}.yourWeekSetting.saving===false&&${snap}.yourWeekSetting.enabled===false`, 'switched off', 8000).catch(() => {});
  check('clicked off, it says so', await page.evaluate(`document.querySelector('#your-week-result').textContent`) === '已关闭：她不再整理你最近一周的状态，也不会为它发请求。');
  await shot(page, 'settings-1280.png');
  await page.evaluate(`document.querySelector('#connection-settings').close();true`);
  await control(fixture, { today: '2026-09-17T20:30' });
  await say(page, '又是新的一天');
  await delay(800);
  check('switched off: nothing is asked the next day', fixture.stats().weekCount === 1, fixture.stats().weekCount);
  check('switched off: no line in the chat request', fixture.stats().upstream.at(-1).week === '', fixture.stats().upstream.at(-1).week);
  await page.evaluate(`window.NezukoApp.setYourWeekEnabled(true).then(()=>true)`); await delay(200);
  check('switched back on in Settings', await page.evaluate(`${snap}.yourWeekSetting.enabled===true&&document.querySelector('#setting-YOUR_WEEK').checked`));
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 4. Phone, the demon Nezuko: the switch in Settings fits the screen.
  const demon = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); fixtures.push(demon);
  await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open`, 'settings open', 8000).catch(() => {});
  const layout = await page.evaluate(`(()=>{const label=document.querySelector('#setting-YOUR_WEEK').closest('label');label.scrollIntoView({block:'center'});const s=label.getBoundingClientRect();return {left:Math.round(s.left),right:Math.round(s.right),width:Math.round(s.width),client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth};})()`);
  check('390px: the switch fits the screen, nothing scrolls sideways', layout.left >= 0 && layout.right <= layout.client && layout.scroll <= layout.client && layout.width > 0, layout);
  await shot(page, 'settings-demon-390.png');
  check('390px demon: no week summary without a week of chats', demon.stats().weekCount === 0, demon.stats().weekCount);
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
