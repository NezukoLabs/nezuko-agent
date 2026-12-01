// Headless Chrome (CDP) acceptance: little touches. Quick replies: once her reply is done, two or three one-tap replies above the input,
// by local rules and her persona; a tap sends one; typing hides them; when she asks for a pat (CUE_PROBE ends with 摸摸头嘛) 摸摸头 pats
// her head instead of sending anything; the switch in Settings turns them off. A failed reply is told in her voice with the technical
// words under 详细信息, and 重试这条消息 still works. Left alone for a minute she does a little something (a stretch or a look around,
// late at night a yawn). At 1280 with the human Nezuko and at 390px with the demon one and the motion reduced (摸摸头 is then sent as
// words); no console errors or warnings. Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- polish (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
async function ready(cdp, url, { width = 1280, height = 900, mobile = false, reduced = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  if (reduced) await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const settled = `(x=>!x.responding&&!x.remoteBusy&&['done','error'].includes(x.messages.at(-1)?.status))(${snap})`;
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`${snap}.messages.length>=${before + 2}&&${settled}`, 'reply settled', 30000);
};
const chips = page => page.evaluate(`(()=>{const box=document.querySelector('#quick-replies'),r=box.getBoundingClientRect(),c=document.querySelector('#chat-form').getBoundingClientRect();return {hidden:box.hidden,labels:[...box.querySelectorAll('.quick-reply')].map(b=>b.textContent),left:Math.round(r.left),right:Math.round(r.right),bottom:Math.round(r.bottom),composerTop:Math.round(c.top),client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth};})()`);
const tap = (page, label) => page.evaluate(`[...document.querySelectorAll('#quick-replies .quick-reply')].find(b=>b.textContent===${JSON.stringify(label)}).click();true`);
const waitChips = (page, label) => page.waitFor(`!document.querySelector('#quick-replies').hidden&&${snap}.quickReplies.items.length>0`, label, 15000).catch(() => {});
const failedNote = page => page.evaluate(`(()=>{const note=[...document.querySelectorAll('#messages .response-error')].at(-1);if(!note)return null;const d=note.querySelector('.error-details');return {kind:note.dataset.kind,voice:note.querySelector('.error-voice')?.textContent||'',summary:d?.querySelector('summary')?.textContent||'',open:!!d?.open,detail:d?.querySelector('.error-detail')?.textContent||'',retry:note.querySelector('.retry-message')?.textContent||''};})()`);
const shot = async (page, name) => { await delay(300); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };
const hour = new Date().getHours(), lateNight = hour >= 22 || hour < 5;

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture(); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. After a plain reply: the default quick replies, above the input.
  await say(page, '你好'); await waitChips(page, 'quick replies');
  let row = await chips(page);
  check('after her reply, quick replies show above the input', !row.hidden && JSON.stringify(row.labels) === JSON.stringify(['嗯嗯', '然后呢？', '哈哈']) && row.bottom <= row.composerTop && row.left >= 0 && row.right <= row.client, row);
  await shot(page, 'quick-1280.png');
  // 2. Typing hides them; an empty draft brings them back.
  await page.evaluate(`window.NezukoApp.setDraft('我想');true`); await delay(150);
  check('typing hides them', (await chips(page)).hidden);
  await page.evaluate(`window.NezukoApp.setDraft('');true`); await delay(150);
  check('an empty draft brings them back', !(await chips(page)).hidden);
  // 3. A tap sends it.
  const before = await page.evaluate(`${snap}.messages.length`);
  await tap(page, '嗯嗯');
  await page.waitFor(`${snap}.messages.length>=${before + 2}&&${settled}`, 'the tapped reply answered', 30000);
  check('a tap sends it as your message', await page.evaluate(`${snap}.messages.at(-2).role==='user'&&${snap}.messages.at(-2).content==='嗯嗯'`));
  // 4. She asks for a pat: 摸摸头 pats her head, and nothing is sent.
  await say(page, 'CUE_PROBE 今天也辛苦了'); await waitChips(page, 'pat chips');
  row = await chips(page);
  check('asked for a pat, the first quick reply is 摸摸头', row.labels[0] === '摸摸头' && row.labels.length === 3, row);
  const count = await page.evaluate(`${snap}.messages.length`);
  await tap(page, '摸摸头');
  await page.waitFor(`document.querySelector('#character-canvas').dataset.state==='pet'`, 'patted', 4000).catch(() => {});
  check('摸摸头 pats her head', await page.evaluate(`document.querySelector('#character-canvas').dataset.state==='pet'`), await page.evaluate(`document.querySelector('#character-canvas').dataset.state`));
  await delay(400);
  check('and sends nothing', await page.evaluate(`${snap}.messages.length`) === count && (await chips(page)).hidden);
  // 5. A failed reply is told in her voice; the technical words are under 详细信息; 重试这条消息 still works.
  await control(fixture, { failNext: 1 });
  await say(page, '你在吗');
  const failed = await failedNote(page);
  check('a failed reply is told in her voice', failed?.kind === 'auth' && failed.voice === '中转站说钥匙不对，不让我进门……去设置的“模型和服务”里看看 API Key 吧。', failed);
  check('the technical words are under 详细信息, closed', failed?.summary === '详细信息' && !failed.open && /API Key/.test(failed.detail) && failed.retry === '重试这条消息', failed);
  check('no quick replies under a failed reply', (await chips(page)).hidden);
  const statusLine = await page.evaluate(`document.querySelector('#api-status').textContent`);
  check('the status line does not carry the technical words', statusLine === '这条回复没有成功，原因在回复下面的“详细信息”里' && !/API Key/.test(statusLine), statusLine);
  await page.evaluate(`document.querySelector('#messages .response-error .error-details summary').click();true`); await delay(150);
  await page.evaluate(`[...document.querySelectorAll('#messages .response-error')].at(-1).scrollIntoView({block:'center'});true`);
  await shot(page, 'error-1280.png');
  await page.evaluate(`[...document.querySelectorAll('#messages .retry-message')].at(-1).click();true`);
  await page.waitFor(`${snap}.messages.at(-1).status==='done'&&${settled}`, 'retried', 30000).catch(() => {});
  check('重试这条消息 still works', await page.evaluate(`${snap}.messages.at(-1).status==='done'&&${snap}.messages.at(-1).role==='assistant'`));
  // 6. The switch in Settings turns them off, and on again.
  await page.evaluate(`window.NezukoApp.setQuickRepliesEnabled(false).then(()=>true)`); await delay(200);
  check('switched off, they go', (await chips(page)).hidden && await page.evaluate(`document.querySelector('#quick-replies-result').textContent`) === '已关闭：不再显示快捷回复。');
  await page.evaluate(`window.NezukoApp.setQuickRepliesEnabled(true).then(()=>true)`); await delay(200);
  check('switched on, they come back', !(await chips(page)).hidden);
  // 7. Left alone for a minute: a little something with her own moves (late at night a yawn).
  await page.evaluate(`window.NezukoApp.setDraft('');document.activeElement?.blur?.();true`);
  const ambient = () => page.evaluate(`window.NezukoCharacter.getStats().ambient`);
  check('nothing yet while you are about', (await ambient()).count === 0, await ambient());
  await page.waitFor(`window.NezukoCharacter.getStats().ambient.count>0`, 'an idle little thing', 75000).catch(() => {});
  const idle = await ambient(), line = await page.evaluate(`document.querySelector('#follow-note').textContent`);
  check('left alone for a minute, she does a little something', idle.count >= 1 && (lateNight ? idle.name === 'yawn' : ['stretch', 'look'].includes(idle.name)), { ...idle, hour, line });
  check('with her line under the portrait', ['（伸了个懒腰）嗯——', '（东张西望）你还在吗？', '哈啊……有点困了'].includes(line), line);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 8. Phone, the demon Nezuko, the motion reduced: her quick replies fit the screen; 摸摸头 is sent as words; her voice when it fails.
  const demon = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true, reduced: true });
  await say(page, '你好'); await waitChips(page, 'demon quick replies');
  row = await chips(page);
  check('390px demon: her own quick replies, inside the screen', JSON.stringify(row.labels) === JSON.stringify(['嗯嗯！', '摸摸头', '然后呢？']) && row.bottom <= row.composerTop && row.left >= 0 && row.right <= row.client && row.scroll <= row.client, row);
  await shot(page, 'quick-demon-390.png');
  await tap(page, '摸摸头');
  await page.waitFor(`${snap}.messages.at(-2)?.content==='摸摸头'&&${settled}`, 'sent as words', 30000).catch(() => {});
  check('390px, motion reduced: 摸摸头 is sent as words', await page.evaluate(`${snap}.messages.at(-2).role==='user'&&${snap}.messages.at(-2).content==='摸摸头'`));
  await control(demon, { failNext: 1 });
  await say(page, '在吗');
  const demonFailed = await failedNote(page);
  check('390px demon: a failed reply in her voice', demonFailed?.voice === '钥匙…不对。（摇摇头）去设置…看看。' && demonFailed.summary === '详细信息', demonFailed);
  const width = await page.evaluate(`({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth})`);
  check('390px: nothing scrolls sideways', width.scroll <= width.client, width);
  await page.evaluate(`[...document.querySelectorAll('#messages .response-error')].at(-1).scrollIntoView({block:'center'});true`);
  await shot(page, 'error-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
