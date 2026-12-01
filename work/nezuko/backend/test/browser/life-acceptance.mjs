// Headless Chrome (CDP) acceptance: her own little days. With the human Nezuko at 1280 (greeting on, a city set so that the weather is known,
// the service's coins fixed to "yes"): the page opens a new conversation, the service writes her day once (asked with the season, the weather
// and her persona) and the opening greeting starts from it and shows on the page; the chat request carries the 你今天的小日子 line, marked as
// told; another message the same day asks for nothing new; the next day a new one is written and told the last; the switch in Settings (clicked)
// turns it off: no request, no line. At 390px the demon Nezuko greets from her own day and the switch fits the screen. No console errors or
// warnings. Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- life (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { LIFE_ITEMS } from '../life-mock.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const CITY = 'GREETING=on\nWEATHER_CITY=上海\nWEATHER_LATITUDE=31.2222\nWEATHER_LONGITUDE=121.4581';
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
const waitCount = async (fixture, count) => { for (let n = 0; n < 100 && fixture.stats().lifeCount < count; n++) await delay(100); await delay(300); return fixture.stats().lifeCount; };
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ configExtra: CITY }); fixtures.push(fixture);
  await control(fixture, { random: 0 }); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. The new conversation's greeting: her day is written first (once), and the greeting starts from it.
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting shown', 20000).catch(() => {});
  let stats = fixture.stats();
  const asked = stats.life[0] || {};
  check('her day is written once for the first greeting of the day', stats.lifeCount === 1, stats.lifeCount);
  check('it is asked with her persona, the season, the time of day and today\'s weather', asked.persona === 'human' && asked.season === '9月中旬，秋天' && Boolean(asked.part) && asked.weather === '中雨，15℃ 到 19℃' && asked.recent.length === 0, asked);
  const greetingAsked = fixture.greetingPrompts().at(-1)?.system || '';
  check('the greeting is asked to start from one of her things, with her day in its context', greetingAsked.includes(`这次打招呼可以从你今天的一件小事说起：${LIFE_ITEMS.human[0]}。`) && greetingAsked.includes(`你今天的小日子：${LIFE_ITEMS.human.join('；')}。`), greetingAsked.slice(greetingAsked.indexOf('你今天的小日子：'), greetingAsked.indexOf('你今天的小日子：') + 120));
  const shown = await page.evaluate(`(()=>{const node=document.querySelector('#messages .message.greeting');return {status:${snap}.greeting?.status,text:${snap}.greeting?.text||'',page:node?node.textContent:''};})()`);
  check('her greeting on the page tells of her day', shown.status === 'ready' && shown.text.includes(LIFE_ITEMS.human[0]) && shown.page.includes(LIFE_ITEMS.human[0]), shown);
  await shot(page, 'greeting-1280.png');
  check('the switch in Settings is on by default', await page.evaluate(`${snap}.herLifeSetting.enabled===true&&document.querySelector('#setting-HER_LIFE').checked`));
  // 2. The chat has the line, marked as told; another message the same day asks for nothing new.
  await say(page, '我回来啦');
  let upstream = fixture.stats().upstream.at(-1);
  check('the chat request carries her day, marked as already told today', upstream.life.startsWith(`你今天的小日子：${LIFE_ITEMS.human.join('；')}。`) && upstream.life.includes('今天已经和对方说过了'), upstream.life);
  await say(page, '今天好累');
  check('another message the same day: nothing new is written', fixture.stats().lifeCount === 1, fixture.stats().lifeCount);
  // 3. The next day: the first message starts a new one in the background, told what was written the day before; the next message has it.
  await control(fixture, { today: '2026-09-17T09:00' });
  await say(page, '早上好');
  const count = await waitCount(fixture, 2);
  stats = fixture.stats();
  check('the next day a new one is written', count === 2, count);
  check('it is told the day before\'s, not to repeat it', stats.life[1]?.recent?.[0]?.date === '9月16日 星期三' && stats.life[1].recent[0].items === LIFE_ITEMS.human.join('；') && stats.life[1].season === '9月中旬，秋天', stats.life[1]);
  await say(page, '我出门啦');
  upstream = fixture.stats().upstream.at(-1);
  check('the next message has the new day, not yet told', upstream.life.startsWith('你今天的小日子：') && upstream.life.includes('可以偶尔自然地提一句，不要每次都说，不要盖过对方的话题'), upstream.life);
  // 4. The switch in Settings: clicked off, the next day writes nothing and the chat has no line.
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading`, 'settings open', 8000).catch(() => {});
  await page.evaluate(`(()=>{const box=document.querySelector('#setting-HER_LIFE');box.scrollIntoView({block:'center'});box.click();return true;})()`);
  await page.waitFor(`${snap}.herLifeSetting.saving===false&&${snap}.herLifeSetting.enabled===false`, 'switched off', 8000).catch(() => {});
  check('clicked off, it says so', await page.evaluate(`document.querySelector('#her-life-result').textContent`) === '已关闭：她不再写自己的小日子，也不会为它发请求。');
  await shot(page, 'settings-1280.png');
  await page.evaluate(`document.querySelector('#connection-settings').close();true`);
  await control(fixture, { today: '2026-09-18T09:00' });
  await say(page, '又是新的一天');
  await delay(800);
  check('switched off: nothing is written the next day', fixture.stats().lifeCount === 2, fixture.stats().lifeCount);
  check('switched off: no line in the chat request', fixture.stats().upstream.at(-1).life === '', fixture.stats().upstream.at(-1).life);
  await page.evaluate(`window.NezukoApp.setHerLifeEnabled(true).then(()=>true)`); await delay(200);
  check('switched back on in Settings', await page.evaluate(`${snap}.herLifeSetting.enabled===true&&document.querySelector('#setting-HER_LIFE').checked`));
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 5. Phone, the demon Nezuko: her greeting starts from her own day; the switch in Settings fits the screen.
  const demon = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nPERSONA=demon' }); fixtures.push(demon);
  await control(demon, { random: 0 }); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'demon greeting shown', 20000).catch(() => {});
  const demonAsked = demon.stats().life[0] || {}, demonText = await page.evaluate(`${snap}.greeting?.text||''`);
  check('390px demon: her day is written in her persona, with no weather when no city is set', demon.stats().lifeCount === 1 && demonAsked.persona === 'demon' && demonAsked.weather === '', demonAsked);
  check('390px demon: the greeting tells of her own day', demonText.includes(LIFE_ITEMS.demon[0]), demonText);
  await shot(page, 'greeting-demon-390.png');
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open`, 'settings open', 8000).catch(() => {});
  const layout = await page.evaluate(`(()=>{const label=document.querySelector('#setting-HER_LIFE').closest('label');label.scrollIntoView({block:'center'});const s=label.getBoundingClientRect();return {left:Math.round(s.left),right:Math.round(s.right),width:Math.round(s.width),client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth};})()`);
  check('390px: the switch fits the screen, nothing scrolls sideways', layout.left >= 0 && layout.right <= layout.client && layout.scroll <= layout.client && layout.width > 0, layout);
  await shot(page, 'settings-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
