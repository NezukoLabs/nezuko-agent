// Headless Chrome (CDP) acceptance for F5: context usage and compaction notes, against the mock fixture with an 8000-token window.
// Run `node work/package.cjs` first. No real API request is made.
// The indicator is shown at any use here (CHAT_DETAILS=on, 设置 → 用量 → “聊天里显示模型名和上下文用量”); with it off it shows only from 70%
// (quiet-chat checks that).
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, suiteDir, delay } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const out = await suiteDir(import.meta.url);

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture({ configExtra: ['MODEL_CONTEXT_WINDOW=8000', 'COMPACTION_RESERVE_TOKENS=1024', 'CHAT_DETAILS=on', ''].join('\n') });
const browser = await launch({ extraArgs: ['--disable-gpu'] });
await fixture.signIn(browser.cdp);
const { cdp } = browser; const issues = []; let fatal = null;
try {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => cdp.send(method, params, sessionId);
  cdp.on(m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') issues.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') issues.push('console.error: ' + m.params.args.map(a => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') issues.push('log: ' + m.params.entry.source + ' ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
  });
  await s('Page.enable'); await s('Runtime.enable'); await s('Log.enable');
  const evaluate = async expression => { const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
  const waitFor = async (expression, label, timeout = 20000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await evaluate(expression)) return true; await delay(100); } throw new Error('timeout waiting for ' + label); };
  const loaded = () => new Promise(resolve => cdp.on(m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') resolve(); }));
  const snap = 'window.NezukoApp.snapshot()';
  const key = async (name, code, modifiers = 0) => { for (const type of ['keyDown', 'keyUp']) await s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers }); };
  const type = text => s('Input.insertText', { text });
  const settled = count => waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&!x.viewLoading&&x.messages.at(-1).status==='done')(${snap})`, count + ' settled messages', 30000);
  const say = async (text, count) => { await evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`); await settled(count); };
  const rows = () => evaluate(`${snap}.messages.map(row=>({id:row.id,role:row.role,content:row.content}))`);
  const node = id => `document.querySelector('#messages .message[data-message-id="${id}"]')`;
  const visible = selector => `[...document.querySelectorAll('#messages ${selector}')].filter(button=>!button.hidden&&button.getClientRects().length).map(button=>button.closest('.message').dataset.messageId)`;
  const upstream = () => fixture.stats().upstreamCount;
  const stored = id => fixture.stats().messages.filter(row => row.conversationId === id).map(row => row.id);

  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1;
  await waitFor(`${snap}.connection.ready===true`, 'connection ready');
  const usage = () => evaluate(`(()=>{const node=document.querySelector('#context-usage');return {hidden:node.hidden||!node.getClientRects().length,text:node.textContent,level:node.dataset.level||'',title:node.title||''};})()`);
  const notes = () => evaluate(`[...document.querySelectorAll('#messages .message-compaction')].filter(node=>!node.hidden&&node.getClientRects().length).map(node=>({id:node.closest('.message').dataset.messageId,text:node.textContent}))`);
  const summaries = () => fixture.stats().upstream.filter(record => record.kind === 'SUMMARY').length;
  const filler = mark => mark + ' ' + '长'.repeat(20) + 'x'.repeat(11000);

  // 1. Before any conversation there is no usage indicator.
  check('the welcome page shows no context usage', (await usage()).hidden);

  // 2. Two long turns: usage appears, no compaction yet.
  await say(filler('MARK_ONE'), 2); await say(filler('MARK_TWO'), 4);
  const early = await usage();
  check('after two turns the usage indicator shows a percentage next to the status line', !early.hidden && /^上下文 \d+%$/.test(early.text) && /8,000 tokens/.test(early.title), early);
  check('the indicator sits in the same line as the connection status', await evaluate(`(()=>{const a=document.querySelector('#context-usage').getBoundingClientRect(),b=document.querySelector('#api-status').getBoundingClientRect();return Math.abs((a.top+a.bottom)/2-(b.top+b.bottom)/2)<8;})()`));
  check('no compaction note and no summary request yet', (await notes()).length === 0 && summaries() === 0);

  // 3. The third reply reports a usage above 8000 - 1024: Pi compacts at the end of that turn.
  await say(filler('MARK_THREE USAGE=7500'), 6);
  const rows3 = await rows(), after = await usage(), notes3 = await notes();
  check('one summary request was sent to the model', summaries() === 1, summaries());
  check('the compaction note is shown on the third reply only', notes3.length === 1 && notes3[0].id === rows3[5].id && /已把较早的对话整理成摘要/.test(notes3[0].text), notes3);
  check('the reply text is intact and the page keeps all six messages', rows3.length === 6 && /本地验收测试回复/.test(rows3[5].content) && rows3[0].content.startsWith('MARK_ONE'));
  check('the indicator counts the compaction', /已压缩 1 次/.test(after.title), after);

  // 4. The next turn: the model sees the summary; the page still has everything.
  await say('第四个问题', 8);
  const rows4 = await rows(), late = await usage();
  check('the next turn completes and the indicator drops below the warning level', rows4.length === 8 && rows4[7].content.length > 0 && late.level === 'normal', late);
  check('the next turn does not summarise again and gets no note', summaries() === 1 && (await notes()).length === 1 && /已压缩 1 次/.test(late.title), { summaries: summaries(), late });
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-context-1280.png'), Buffer.from(shot1.data, 'base64'));

  // 5. Reload and restart keep the note and the indicator.
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after reload'); await settled(8);
  check('after a reload the note and the indicator are still there', (await notes()).length >= 1 && !(await usage()).hidden);
  await fetch(fixture.url + '/__test/restart', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: '{}' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(fixture.url + '/api/status')).ok) break; } catch {} await delay(100); }
  const load3 = loaded(); await s('Page.reload'); await load3; await waitFor(`${snap}.connection.ready===true`, 'ready after restart'); await settled(8);
  const restored = await notes();
  check('after a service restart the note is on the same reply', restored.length === 1 && restored[0].id === rows3[5].id, restored);

  // 6. A new conversation hides the indicator.
  await evaluate(`window.NezukoApp.newConversation();true`); await delay(200);
  check('a new conversation hides the indicator', (await usage()).hidden);
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(await evaluate(`${snap}.historyItems[0].id`))});true`); await settled(8);

  // 7. Narrow screen.
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  const narrow = await evaluate(`(()=>{const u=document.querySelector('#context-usage').getBoundingClientRect(),n=document.querySelector('#messages .message-compaction:not([hidden])');n?.scrollIntoView({block:'center'});const r=n?.getBoundingClientRect();return {usageVisible:u.width>0,usageRight:u.right,noteLeft:r?.left,noteRight:r?.right,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the indicator and the note stay on screen without sideways scrolling', narrow.usageVisible && narrow.usageRight <= 390 && narrow.noteLeft >= 0 && narrow.noteRight <= 390 && narrow.scroll <= narrow.client, narrow);
  await delay(300); const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-context-390.png'), Buffer.from(shot2.data, 'base64'));
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);

  const unexpected = issues;
  check('no console errors, exceptions or failed resources', unexpected.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  await writeFile(path.join(out, 'browser-result.json'), JSON.stringify({ realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks }, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
