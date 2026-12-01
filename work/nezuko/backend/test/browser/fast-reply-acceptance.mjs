// Headless Chrome (CDP) acceptance: replies come faster. With AUTO_SWITCH_MODEL=on a chat message goes to the fast model (with its
// reasoning effort) and a serious one to the main model; each reply shows in small text which model answered it. While she waits for
// her first words the character thinks it over (canvas.dataset.state 'think', her line under the portrait and under the pending reply),
// and after 8 s says the relay is slow ('slow'); her words end it. Run `node work/package.cjs` first (npm run acceptance does).
// No real API request is made: the mock model answers both models, and WAIT_PROBE holds the first words back for 9.5 s.
// Checked at 1280 with the human Nezuko and at 390px with the demon one; the settings show the fast model and the switch; no console
// errors or warnings.
// Usage: npm run acceptance -- fast-reply (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { FAST_EFFORT } from '../../routing.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const FAST = 'fast-ui-model', MAIN = 'gpt-6-astra';
const LINES = { human: { think: '嗯……让我想想', slow: '中转站有点慢，我还在想', pending: '中转站有点慢，我还在想…' }, demon: { think: '嗯…（歪头想）', slow: '嗯…中转站…慢。还在想…', pending: '嗯…中转站…慢。还在想…' } };
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const send = (page, text) => page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
const done = (page, count) => page.waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 40000);
// The last reply's model label, the character's state and status line, and the note under the pending reply.
const STATE = `(()=>{const n=[...document.querySelectorAll('#messages .message.assistant')].at(-1),label=n?.querySelector('.message-model'),r=label?.getBoundingClientRect(),s=label?getComputedStyle(label):null,note=n?.querySelector('.response-note');
  return {state:document.querySelector('#character-canvas').dataset.state,note:document.querySelector('#follow-note').textContent,pending:note?note.textContent:'',
    label:label&&!label.hidden?{text:label.textContent,title:label.title,size:s.fontSize,opacity:Number(s.opacity),left:Math.round(r.left),right:Math.round(r.right),width:Math.round(r.width)}:null,
    waiting:window.NezukoApp.snapshot().waiting,client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth};})()`;
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ configExtra: `AUTO_SWITCH_MODEL=on\nFAST_MODEL=${FAST}` }); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. A chat message: the fast model with its effort; the reply says so in small text.
  await send(page, '今天下班路上下雨了'); await done(page, 2);
  let upstream = fixture.stats().upstream.at(-1), state = await page.evaluate(STATE);
  check('a chat message is asked of the fast model with its reasoning effort', upstream.model === FAST && upstream.effort === FAST_EFFORT && !upstream.reasoning, upstream);
  check('the reply shows in small, faint text which model answered it', state.label?.text === FAST && state.label.title === `这条回复由 ${FAST} 回答` && parseFloat(state.label.size) <= 12 && state.label.opacity < 1, state.label);
  check('the saved reply records the fast model', await page.evaluate(`${snap}.messages.at(-1).model`) === FAST);
  // 2. A serious question: the main model without an effort.
  await send(page, '帮我写一个 Python 函数，判断一个字符串是不是回文'); await done(page, 4);
  upstream = fixture.stats().upstream.at(-1); state = await page.evaluate(STATE);
  check('a serious question is asked of the main model without an effort', upstream.model === MAIN && upstream.effort === null, upstream);
  check('that reply shows the main model, the earlier one still the fast model', state.label?.text === MAIN && await page.evaluate(`[...document.querySelectorAll('#messages .message.assistant')][0].querySelector('.message-model').textContent`) === FAST, state.label);
  await shot(page, 'models-1280.png');
  // 3. Waiting for her first words: she thinks it over at once, then says the relay is slow, until the words come.
  await send(page, 'WAIT_PROBE 在吗');
  await page.waitFor(`document.querySelector('#character-canvas').dataset.state==='think'`, 'thinking', 3000).catch(() => {});
  state = await page.evaluate(STATE);
  check('right after sending she thinks it over: the pose and her line under the portrait', state.state === 'think' && state.note === LINES.human.think, state);
  check('the pending reply says the same in its note', state.pending === LINES.human.think && state.waiting?.slow === false, state);
  await shot(page, 'thinking-1280.png');
  await page.waitFor(`document.querySelector('#character-canvas').dataset.state==='slow'`, 'slow', 10000).catch(() => {});
  state = await page.evaluate(STATE);
  check('after 8 s without words she says the relay is a little slow, in the portrait line and under the reply', state.state === 'slow' && state.note === LINES.human.slow && state.pending === LINES.human.pending && state.waiting?.slow === true, state);
  await shot(page, 'slow-1280.png');
  await done(page, 6); await delay(400);
  state = await page.evaluate(STATE);
  check('her words end the wait: no thinking pose, no waiting line', !['think', 'slow'].includes(state.state) && state.waiting === null && state.pending === '' && state.label?.text === FAST, state);
  // 4. The settings show the fast model and the switch.
  // 模型在设置的“模型和服务”这一页。
  await page.evaluate(`document.querySelector('#open-settings').click();document.querySelector('#settings-tab-general').click();true`);
  await page.waitFor(`!${snap}.settings.loading&&document.querySelector('#setting-FAST_MODEL').value!==''&&!document.querySelector('#settings-page-general').hidden`, 'settings filled', 8000).catch(() => {});
  const fields = await page.evaluate(`({fast:document.querySelector('#setting-FAST_MODEL').value,auto:document.querySelector('#setting-AUTO_SWITCH_MODEL').value})`);
  check('Settings show the fast model and the automatic switch', fields.fast === FAST && fields.auto === 'on', fields);
  await page.evaluate(`document.querySelector('#connection-settings').close();true`);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 5. Phone, the demon Nezuko: her own lines, the label inside the screen, nothing scrolls sideways.
  const demon = await createUiAcceptanceFixture({ configExtra: `PERSONA=demon\nAUTO_SWITCH_MODEL=on\nFAST_MODEL=${FAST}` }); fixtures.push(demon); await demon.signIn(cdp);
  await control(demon, { waitMs: 9000 });
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await send(page, 'WAIT_PROBE 嗯');
  await page.waitFor(`document.querySelector('#character-canvas').dataset.state==='think'`, 'demon thinking', 3000).catch(() => {});
  state = await page.evaluate(STATE);
  check('390px demon: she thinks it over in her own words', state.state === 'think' && state.note === LINES.demon.think && state.pending === LINES.demon.think, state);
  await page.waitFor(`document.querySelector('#character-canvas').dataset.state==='slow'`, 'demon slow', 10000).catch(() => {});
  state = await page.evaluate(STATE);
  check('390px demon: after 8 s she says the relay is slow in her own words', state.state === 'slow' && state.note === LINES.demon.slow && state.pending === LINES.demon.pending, state);
  await shot(page, 'slow-demon-390.png');
  await done(page, 2); await delay(400);
  state = await page.evaluate(STATE);
  check('390px demon: the reply shows the fast model inside the screen; nothing scrolls sideways', state.label?.text === FAST && state.label.left >= 0 && state.label.right <= state.client && state.scroll <= state.client && !['think', 'slow'].includes(state.state), state);
  await shot(page, 'model-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  const asked = fixtures.flatMap(item => item.stats().upstream);
  check('only the mock model was asked, by its two names', asked.length > 0 && asked.every(record => [FAST, MAIN].includes(record.model)), [...new Set(asked.map(record => record.model))]);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
