// Headless Chrome (CDP) acceptance for F4: the deep-thinking switch and the thinking panel, against the mock fixture.
// Run `node work/package.cjs` first. No real API request is made.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, suiteDir, delay } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const out = await suiteDir(import.meta.url);

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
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
  const toggle = () => evaluate(`(()=>{const b=document.querySelector('#thinking-toggle');const r=b.getBoundingClientRect();return {pressed:b.getAttribute('aria-pressed'),label:b.textContent.trim(),inTools:!!b.closest('.web-tools'),visible:r.width>0&&r.height>0,disabled:b.disabled};})()`);
  const panelOf = index => evaluate(`(()=>{const m=document.querySelectorAll('#messages .message')[${index}];const p=m?.querySelector('.message-thinking');if(!p||p.hidden)return null;const body=p.querySelector('.thinking-text');return {label:p.querySelector('.thinking-label').textContent,live:p.classList.contains('live'),expanded:p.querySelector('.thinking-summary').getAttribute('aria-expanded'),bodyVisible:!!body&&!body.hidden&&body.getClientRects().length>0,text:body?.textContent||''};})()`);
  const modelCalls = () => fixture.stats().upstream.filter(record => record.kind !== 'SUMMARY');

  // 1. The switch sits in the composer tools and is remembered for this conversation.
  const initial = await toggle();
  check('the deep-thinking switch is in the composer tools, off by default', initial.inTools && initial.visible && initial.label === '深度思考' && initial.pressed === 'false', initial);
  await evaluate(`document.querySelector('#thinking-toggle').click();true`);
  check('clicking turns it on', (await toggle()).pressed === 'true' && await evaluate(`${snap}.thinkingEnabled===true`));
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after reload');
  check('the switch survives a reload of the new conversation', (await toggle()).pressed === 'true');

  // 2. Thinking is shown while it happens.
  await evaluate(`window.NezukoApp.setDraft('DEEP_PAUSE 请深入想想');document.querySelector('#send').click();true`);
  await waitFor(`(()=>{const p=document.querySelector('#messages .message.assistant .message-thinking');return p&&!p.hidden&&/正在深度思考/.test(p.textContent);})()`, 'live thinking label', 20000);
  check('while thinking the reply shows 正在深度思考…', /正在深度思考/.test((await panelOf(1))?.label || ''), await panelOf(1));
  await waitFor(`(()=>{const b=document.querySelector('#messages .message.assistant .thinking-text');return b&&!b.hidden&&/先想一想/.test(b.textContent);})()`, 'thinking text visible', 20000);
  const during = await panelOf(1);
  check('the thinking text is shown open before the answer starts', during.bodyVisible && during.expanded === 'true' && during.text.startsWith('先想一想'), during);
  await settled(2);
  const after = await panelOf(1);
  check('when the answer is there the panel folds and shows the time taken', /^已深度思考（用时 \d+ 秒）$/.test(after.label) && !after.bodyVisible && after.expanded === 'false' && !after.live, after);
  check('the answer itself does not contain the thinking', !/先想一想/.test((await rows())[1].content) && /本地验收测试回复/.test((await rows())[1].content));
  check('the relay was asked to think', modelCalls().at(-1).reasoning === true);
  await evaluate(`document.querySelectorAll('#messages .message')[1].querySelector('.thinking-summary').click();true`); await delay(150);
  const opened = await panelOf(1);
  check('clicking the fold shows the whole thinking', opened.bodyVisible && opened.text === '先想一想：这是本地验收的思考过程。', opened);
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-thinking-1280.png'), Buffer.from(shot1.data, 'base64'));

  // 3. Switched off, the next reply does not think.
  await evaluate(`document.querySelector('#thinking-toggle').click();true`);
  await say('不用思考的问题', 4);
  check('with the switch off the next reply has no thinking panel and the relay is not asked to think', (await panelOf(3)) === null && modelCalls().at(-1).reasoning !== true, { panel: await panelOf(3) });

  // 4. Reload and conversation switching.
  const id = await evaluate(`${snap}.sessionId`);
  const load3 = loaded(); await s('Page.reload'); await load3; await waitFor(`${snap}.connection.ready===true`, 'ready after reload 2'); await settled(4);
  const kept = await panelOf(1);
  check('after a reload the earlier thinking is still there, folded', kept && /^已深度思考（用时 \d+ 秒）$/.test(kept.label) && !kept.bodyVisible, kept);
  await evaluate(`window.NezukoApp.newConversation();true`); await delay(200);
  check('a new conversation starts with the switch off', (await toggle()).pressed === 'false');
  await evaluate(`document.querySelector('#thinking-toggle').click();true`);
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(id)});true`); await settled(4);
  check('each conversation keeps its own switch', (await toggle()).pressed === 'false');

  // 5. Narrow screen.
  await evaluate(`document.querySelector('#thinking-toggle').click();true`);
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  await evaluate(`(()=>{const p=document.querySelectorAll('#messages .message')[1].querySelector('.message-thinking');p.scrollIntoView({block:'center'});const b=p.querySelector('.thinking-summary');if(b.getAttribute('aria-expanded')!=='true')b.click();return true;})()`); await delay(300);
  const narrow = await evaluate(`(()=>{const t=document.querySelector('#thinking-toggle').getBoundingClientRect(),p=document.querySelectorAll('#messages .message')[1].querySelector('.message-thinking').getBoundingClientRect(),tools=[...document.querySelectorAll('.web-tools > *')].filter(n=>n.getClientRects().length).map(n=>n.getBoundingClientRect());return {toggleRight:t.right,toggleVisible:t.width>0,panelLeft:p.left,panelRight:p.right,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,toolsRight:Math.max(...tools.map(r=>r.right))};})()`);
  check('390px: the switch and the open thinking panel fit without sideways scrolling', narrow.toggleVisible && narrow.toggleRight <= 390 && narrow.toolsRight <= 390 && narrow.panelLeft >= 0 && narrow.panelRight <= 390 && narrow.scroll <= narrow.client, narrow);
  await delay(200); const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-thinking-390.png'), Buffer.from(shot2.data, 'base64'));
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
