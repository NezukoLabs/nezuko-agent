// Headless Chrome (CDP) acceptance: she remembers the last two days. With the human Nezuko at 1280: a chat today, then the test clock
// moved to tomorrow and yesterday's diary asked for, so that her own diary flow writes it (the mock diary writer is told what to write);
// the next new conversation's opening greeting is asked with a 最近两天 section that holds it, and shows; so is the chat. Moving the clock
// one more day makes it the day before's; the switch in Settings turns it off. At 390px the demon Nezuko greets with her diary for the
// two days before the clock's default "today" (written straight into data/diary.json) and the switch fits the screen. No console errors
// or warnings. Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- recent (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const YESTERDAY = '你下班路上淋了雨，换好衣服煮了泡面。', BEFORE = '我们一起修好了一个报错。';
// The real calendar: today's chat becomes "yesterday" once the clock is moved to tomorrow (messages carry the real time).
const pad = value => String(value).padStart(2, '0');
const local = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const realToday = new Date(), today = local(realToday), tomorrow = local(new Date(realToday.getTime() + 86400000)), later = local(new Date(realToday.getTime() + 2 * 86400000));
const dayLabel = `${realToday.getMonth() + 1}月${realToday.getDate()}日 ${WEEK[realToday.getDay()]}`;
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const api = async (fixture, route, body) => { const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) }); return { status: response.status, data: await response.json() }; };
const diaryNow = async fixture => (await fetch(fixture.url + '/api/diary', { headers: fixture.headers })).json();
// The demon's diary for the two days before the test clock's default "today" (2026-09-16).
const writeDiary = fixture => mkdir(path.join(fixture.dir, 'data'), { recursive: true }).then(() => writeFile(path.join(fixture.dir, 'data', 'diary.json'), JSON.stringify({ version: 1, entries: [{ date: '2026-09-15', persona: 'demon', text: YESTERDAY, createdAt: 1 }, { date: '2026-09-14', persona: 'demon', text: BEFORE, createdAt: 1 }, { date: '2026-09-10', persona: 'demon', text: '更早的一天。', createdAt: 1 }], deleted: [], clearedBefore: '' })));
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture(); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. Today: a chat. Tomorrow (the test clock moved on), she is asked for yesterday's diary and writes it through her own diary flow.
  await say(page, '今天下班路上淋雨了，回来煮了泡面');
  await control(fixture, { today: `${tomorrow}T09:00`, diaryText: YESTERDAY });
  const filled = await api(fixture, '/api/diary/fill', { scope: 'yesterday' });
  let diary = null;
  for (let n = 0; n < 100; n++) { diary = await diaryNow(fixture); if (!diary.pending?.length && diary.entries?.some(entry => entry.date === today)) break; await delay(100); }
  check('moved to tomorrow, yesterday\'s diary is written by her diary flow', filled.status === 200 && diary.entries.length === 1 && diary.entries[0].date === today && diary.entries[0].text === YESTERDAY && fixture.diaryPrompts().at(-1)?.date === today, { status: filled.status, entries: diary.entries });
  // 2. A new conversation: the opening greeting is asked with yesterday's diary in 最近两天, and shows.
  await page.evaluate(`window.NezukoApp.setGreetingEnabled(true).then(()=>true)`); await delay(200);
  await page.evaluate(`window.NezukoApp.newConversation();true`);
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting shown', 15000).catch(() => {});
  const asked = fixture.greetingPrompts().at(-1)?.system || '';
  check('the new conversation opens with her greeting on the page', await page.evaluate(`${snap}.greeting?.status==='ready'&&document.querySelector('#messages .message.greeting')!==null`));
  check('the greeting is asked with 最近两天 holding yesterday\'s diary, to bring up naturally and not every time', /最近两天（[^\n]*可以在合适的时候自然地提起一句[^\n]*不要每次都说/.test(asked) && asked.includes(`- 昨天（${dayLabel}）的日记：${YESTERDAY}`), asked.slice(asked.indexOf('最近两天'), asked.indexOf('最近两天') + 300));
  await shot(page, 'greeting-1280.png');
  // 3. The chat has it too; with a diary no summary of the earlier conversation is asked for.
  await say(page, '我回来啦');
  let upstream = fixture.stats().upstream.at(-1);
  check('the chat request carries the same section', upstream.recentDays.includes(`- 昨天（${dayLabel}）的日记：${YESTERDAY}`), upstream.recentDays);
  check('with a diary no summary is asked for', fixture.stats().recentCount === 0, fixture.stats().recentCount);
  // 4. One more day on, it is the day before's.
  await control(fixture, { today: `${later}T09:00` });
  await say(page, '早上好');
  upstream = fixture.stats().upstream.at(-1);
  check('a day later it is the day before\'s', upstream.recentDays.includes(`- 前天（${dayLabel}）的日记：${YESTERDAY}`) && !upstream.recentDays.includes('- 昨天'), upstream.recentDays);
  // 5. The switch in Settings turns it off.
  check('the switch in Settings is on by default', await page.evaluate(`${snap}.recentDaysSetting.enabled===true&&document.querySelector('#setting-RECENT_DAYS').checked`));
  await page.evaluate(`window.NezukoApp.setRecentDaysEnabled(false).then(()=>true)`); await delay(200);
  check('switched off it says so', await page.evaluate(`document.querySelector('#recent-days-result').textContent`) === '已关闭：她只按长期记忆聊，不再带上最近两天。');
  await say(page, '还在吗');
  check('switched off: no 最近两天 in the next chat request', fixture.stats().upstream.at(-1).recentDays === '', fixture.stats().upstream.at(-1).recentDays);
  await page.evaluate(`window.NezukoApp.setRecentDaysEnabled(true).then(()=>true)`); await delay(200);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 6. Phone, the demon Nezuko: the greeting with the last two days, the switch in Settings fits the screen.
  const demon = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nPERSONA=demon' }); fixtures.push(demon); await writeDiary(demon); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'demon greeting shown', 15000).catch(() => {});
  const demonAsked = demon.greetingPrompts().at(-1)?.system || '';
  check('390px demon: the greeting is asked in her persona with the last two days (an older entry stays out)', /变成鬼之后的祢豆子/.test(demonAsked) && demonAsked.includes(`- 昨天（9月15日 星期二）的日记：${YESTERDAY}`) && demonAsked.includes(`- 前天（9月14日 星期一）的日记：${BEFORE}`) && !demonAsked.includes('更早的一天'), demonAsked.slice(demonAsked.indexOf('最近两天'), demonAsked.indexOf('最近两天') + 200));
  await shot(page, 'greeting-demon-390.png');
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open`, 'settings open', 8000).catch(() => {});
  const layout = await page.evaluate(`(()=>{const label=document.querySelector('#setting-RECENT_DAYS').closest('label'),r=label.getBoundingClientRect();label.scrollIntoView({block:'center'});const s=label.getBoundingClientRect();return {left:Math.round(s.left),right:Math.round(s.right),width:Math.round(r.width),client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth};})()`);
  check('390px: the switch fits the screen, nothing scrolls sideways', layout.left >= 0 && layout.right <= layout.client && layout.scroll <= layout.client, layout);
  await shot(page, 'settings-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
