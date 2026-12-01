// Headless Chrome (CDP) acceptance: while chatting, her reply shows as a few short bubbles, like a messaging app.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made: the mock model's SPLIT_PROBE reply
// streams three short paragraphs slowly, SPLIT_FAST_PROBE the same reply at once, and SPLIT_CODE_PROBE a reply with a code block.
// Checked: the slow reply appears bubble by bubble with her typing dots in between; the fast one is held back a little between
// bubbles (0.4 to 1.2 s each, about 3 s at most in all); the code reply stays one message; opening the conversation from the
// history shows all bubbles at once; copying, searching and regenerating still treat the reply as one message; the switch in
// Settings turns it off and on; the 390px layout with the demon persona; no console errors or warnings.
// Usage: npm run acceptance -- split (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture, SPLIT_REPLY, SPLIT_CODE } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const PARTS = SPLIT_REPLY.split('\n\n');
// In the page, every 30 ms: what the last reply on screen shows (its bubbles, her typing dots), its message id and its status.
// A frame is kept only when something changed; t is milliseconds since the recorder started.
const RECORD = `(()=>{window.__frames=[];clearInterval(window.__recorder);const t0=performance.now();
  window.__recorder=setInterval(()=>{const n=[...document.querySelectorAll('#messages .message.assistant')].at(-1);if(!n)return;const b=n.querySelector('.message-body'),id=n.dataset.messageId;
    const row={id,split:b.classList.contains('reply-split'),bubbles:[...b.querySelectorAll('.reply-bubble:not(.reply-typing)')].map(e=>e.textContent),typing:!!b.querySelector('.reply-typing'),dots:b.querySelectorAll('.reply-typing .typing i').length,status:window.NezukoApp.snapshot().messages.find(m=>m.id===id)?.status||''};
    const last=window.__frames.at(-1),key=JSON.stringify(row);if(!last||last.key!==key)window.__frames.push({...row,key,t:Math.round(performance.now()-t0)});},30);return true;})()`;
// The frames of the newest reply only (first shown under its page-made id, then under the one the service gave it).
const frames = async page => {
  const { id, runId } = await page.evaluate(`(x=>({id:x.messages.at(-1).id,runId:x.messages.at(-1).runId}))(${snap})`);
  return (await page.evaluate('window.__frames.map(({key,...row})=>row)')).filter(row => row.id === id || row.id === 'local_assistant_' + runId);
};
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
// The last reply's body and bubbles on screen.
const LAST = `(()=>{const n=[...document.querySelectorAll('#messages .message.assistant')].at(-1),b=n.querySelector('.message-body'),list=[...b.querySelectorAll('.reply-bubble')];
  return {split:b.classList.contains('reply-split'),bodies:n.querySelectorAll('.message-body').length,typing:!!b.querySelector('.reply-typing'),code:!!b.querySelector('.markdown-code-block'),text:b.textContent,
    bubbles:list.map(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return {text:e.textContent,left:Math.round(r.left),right:Math.round(r.right),top:Math.round(r.top),bottom:Math.round(r.bottom),background:s.backgroundColor};}),
    client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,composer:Math.round(document.querySelector('#chat-form').getBoundingClientRect().top)};})()`;
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
// The first frame at which n bubbles showed.
const firstWith = (rows, n) => rows.find(row => row.bubbles.length >= n);

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture(); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  check('the switch in Settings is on by default', await page.evaluate(`${snap}.chatSplitSetting.enabled===true&&document.querySelector('#setting-CHAT_SPLIT').checked`));
  // 1. A slow chatty reply: bubble by bubble, her typing dots before the next one.
  await page.evaluate(RECORD);
  await say(page, 'SPLIT_PROBE 陪我聊聊天');
  await page.waitFor(`document.querySelectorAll('#messages .message.assistant:last-child .reply-bubble:not(.reply-typing)').length===3`, 'three bubbles', 5000).catch(() => {});
  await delay(100);
  let rows = await frames(page);
  const counts = rows.map(row => row.bubbles.length).filter(count => count > 0);
  check('the slow reply appears bubble by bubble: one, two, three, never fewer again', JSON.stringify([...new Set(counts)]) === '[1,2,3]' && counts.every((count, index) => !index || count >= counts[index - 1]), rows.map(row => [row.t, row.bubbles.length, row.typing, row.status]));
  const dotsAfter = n => rows.some(row => row.bubbles.length === n && row.typing && row.dots === 3 && row.bubbles[n - 1] === PARTS[n - 1]);
  check('before the second and the third bubble she is shown typing (three dots after the finished bubble)', dotsAfter(1) && dotsAfter(2), rows.map(row => [row.t, row.bubbles.length, row.typing]));
  let last = await page.evaluate(LAST);
  check('then three bubbles with the three paragraphs, no dots left', last.split && JSON.stringify(last.bubbles.map(b => b.text)) === JSON.stringify(PARTS) && !last.typing && last.bodies === 1, last);
  check('each bubble is its own bubble: its own background, one under another with a gap, left aligned', last.bubbles.every(b => b.background !== 'rgba(0, 0, 0, 0)') && last.bubbles.every((b, i) => !i || b.top >= last.bubbles[i - 1].bottom + 6) && new Set(last.bubbles.map(b => b.left)).size === 1, last.bubbles);
  const saved = await page.evaluate(`(x=>({count:x.messages.length,content:x.messages.at(-1).content,role:x.messages.at(-1).role}))(${snap})`);
  check('it is still one message with the whole text', saved.count === 2 && saved.role === 'assistant' && saved.content === SPLIT_REPLY, saved);
  await shot(page, 'split-1280.png');
  const conversationId = await page.evaluate(`${snap}.sessionId`);
  // 2. The same reply written at once: held back between bubbles, 0.4 to 1.2 s each and about 3 s at most.
  await page.evaluate(RECORD);
  await say(page, 'SPLIT_FAST_PROBE 再说一遍');
  await page.waitFor(`document.querySelectorAll('#messages .message.assistant:last-child .reply-bubble:not(.reply-typing)').length===3`, 'three fast bubbles', 6000).catch(() => {});
  await delay(100);
  rows = await frames(page);
  const one = firstWith(rows, 1), two = firstWith(rows, 2), three = firstWith(rows, 3), done = rows.find(row => row.status === 'done');
  const gaps = one && two && three ? [two.t - one.t, three.t - two.t] : [];
  check('a reply written faster than she types is held back: the last bubble comes after the reply was complete', !!(done && three && three.t > done.t), { done: done?.t, three: three?.t });
  check('each next bubble waits about 0.66 s (0.4 to 1.2 s by its length), with her typing dots meanwhile', gaps.length === 2 && gaps.every(gap => gap >= 520 && gap <= 1250) && rows.some(row => row.bubbles.length === 1 && row.typing) && rows.some(row => row.bubbles.length === 2 && row.typing), { gaps, rows: rows.map(row => [row.t, row.bubbles.length, row.typing, row.status]) });
  check('the whole reply is held back about 3 s at most', !!(three && one && three.t - one.t <= 3300), { held: three && one ? three.t - one.t : null });
  // 3. Real help with a code block stays one message, also while it streams.
  await page.evaluate(RECORD);
  await say(page, 'SPLIT_CODE_PROBE 写一段代码');
  await delay(300);
  rows = await frames(page); last = await page.evaluate(LAST);
  check('the code reply is one message with its code block, never more than one bubble', !last.split && last.code && last.bodies === 1 && last.bubbles.length === 0 && rows.every(row => row.bubbles.length <= 1), { last: { split: last.split, code: last.code, text: last.text }, rows: rows.map(row => [row.t, row.bubbles.length, row.split]) });
  check('its text is the whole reply', await page.evaluate(`${snap}.messages.at(-1).content`) === SPLIT_CODE);
  await shot(page, 'code-1280.png');
  // 4. From the history: all bubbles at once.
  await page.evaluate('window.NezukoApp.newConversation();true'); await delay(300);
  await page.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(conversationId)}).then(()=>true)`);
  await page.waitFor(`(x=>x.sessionId===${JSON.stringify(conversationId)}&&!x.viewLoading&&x.messages.length===6)(${snap})`, 'history opened');
  const reopened = await page.evaluate(`(()=>[...document.querySelectorAll('#messages .message.assistant')].map(n=>({split:n.querySelector('.message-body').classList.contains('reply-split'),bubbles:n.querySelectorAll('.reply-bubble:not(.reply-typing)').length,typing:!!n.querySelector('.reply-typing')})))()`);
  check('opening it from the history shows all the bubbles at once, without dots', JSON.stringify(reopened) === JSON.stringify([{ split: true, bubbles: 3, typing: false }, { split: true, bubbles: 3, typing: false }, { split: false, bubbles: 0, typing: false }]), reopened);
  // 5. Copying, searching and regenerating treat the reply as one message.
  await page.evaluate(`(()=>{window.__copied=null;try{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:text=>{window.__copied=text;return Promise.resolve();}}});}catch{}document.querySelectorAll('#messages .message.assistant')[0].querySelector('.message-copy').click();return true;})()`);
  await page.waitFor('window.__copied!==null', 'copied', 3000).catch(() => {});
  check('copying a split reply copies the whole reply', await page.evaluate('window.__copied') === SPLIT_REPLY, await page.evaluate('window.__copied'));
  const found = await page.evaluate(`window.NezukoApp.searchHistory('早点休息').then(list=>list.map(item=>({id:item.id,snippet:item.snippet})))`);
  check('searching finds words of any bubble', found.some(item => item.id === conversationId && item.snippet.includes('早点休息')), found);
  await page.evaluate(`window.NezukoApp.searchHistory('');true`);
  const upstreamBefore = fixture.stats().upstreamCount;
  await page.evaluate(`window.NezukoApp.regenerate(${snap}.messages[3].id).then(()=>true)`);
  await page.waitFor(`(x=>x.messages.length===4&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'regenerated', 30000);
  await page.waitFor(`document.querySelectorAll('#messages .message.assistant:last-child .reply-bubble:not(.reply-typing)').length===3`, 'regenerated bubbles', 6000).catch(() => {});
  last = await page.evaluate(LAST);
  check('regenerating a split reply replaces that turn with a new reply, again in bubbles', fixture.stats().upstreamCount === upstreamBefore + 1 && JSON.stringify(last.bubbles.map(b => b.text)) === JSON.stringify(PARTS) && await page.evaluate(`${snap}.messages.at(-1).content`) === SPLIT_REPLY, last.bubbles.map(b => b.text));
  // 6. The switch in Settings: off redraws the conversation as whole messages at once, on brings the bubbles back.
  await page.evaluate(`window.NezukoApp.setChatSplitEnabled(false).then(()=>true)`); await delay(200);
  let whole = await page.evaluate(`(()=>[...document.querySelectorAll('#messages .message.assistant')].map(n=>({split:n.querySelector('.message-body').classList.contains('reply-split'),bubbles:n.querySelectorAll('.reply-bubble').length,text:n.querySelector('.message-body').textContent})))()`);
  check('switched off in Settings: every reply is one message at once, with all its words', whole.every(row => !row.split && row.bubbles === 0) && PARTS.every(part => whole[0].text.includes(part)) && await page.evaluate(`document.querySelector('#chat-split-result').textContent`) === '已关闭分条回复：她的回复都是一整条。', whole);
  await page.evaluate(`window.NezukoApp.setChatSplitEnabled(true).then(()=>true)`); await delay(200);
  whole = await page.evaluate(`(()=>[...document.querySelectorAll('#messages .message.assistant')].map(n=>n.querySelectorAll('.reply-bubble:not(.reply-typing)').length))()`);
  check('switched on again: the bubbles are back', JSON.stringify(whole) === '[3,3]', whole);
  check('the config file says CHAT_SPLIT=on again', (await (await fetch(fixture.url + '/api/settings', { headers: fixture.headers })).json()).settings.CHAT_SPLIT === 'on');
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 7. Phone, the demon Nezuko: the bubbles fit the screen and nothing scrolls sideways.
  const demon = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  check('390px: the demon persona is on', await page.evaluate(`${snap}.persona`) === 'demon');
  await say(page, 'SPLIT_FAST_PROBE 手机上');
  await page.waitFor(`document.querySelectorAll('#messages .message.assistant:last-child .reply-bubble:not(.reply-typing)').length===3`, 'phone bubbles', 6000).catch(() => {});
  await delay(300);
  last = await page.evaluate(LAST);
  check('390px: three bubbles inside the screen, above the composer, nothing scrolls sideways', last.bubbles.length === 3 && last.bubbles.every(b => b.left >= 0 && b.right <= last.client) && last.scroll <= last.client && last.bubbles.at(-1).bottom <= last.composer, last);
  await shot(page, 'split-demon-390.png');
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
