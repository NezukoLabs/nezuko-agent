// Headless Chrome (CDP) acceptance for F2: regenerate the last reply and edit a sent message, against the mock fixture.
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

  // 1. Three turns; which actions are offered.
  await say('第一问：樱花什么时候开', 2); await say('第二问：去哪里看', 4); await say('第三问：要带什么', 6);
  const id = await evaluate(`${snap}.sessionId`), before = await rows();
  check('every user message offers edit, and only the last reply offers regenerate', JSON.stringify(await evaluate(visible('.message-edit-start'))) === JSON.stringify([before[0].id, before[2].id, before[4].id]) && JSON.stringify(await evaluate(visible('.message-regenerate'))) === JSON.stringify([before[5].id]), { edit: await evaluate(visible('.message-edit-start')), regenerate: await evaluate(visible('.message-regenerate')) });
  check('the buttons carry an icon, a label and an accessible name', await evaluate(`(()=>{const a=${node(before[5].id)}.querySelector('.message-regenerate'),b=${node(before[0].id)}.querySelector('.message-edit-start');return a.textContent.trim()==='重新生成'&&b.textContent.trim()==='编辑'&&!!a.getAttribute('aria-label')&&!!b.getAttribute('aria-label')&&a.querySelector('svg').getBoundingClientRect().width>0;})()`));

  // 2. Regenerate the last reply.
  const calls2 = upstream();
  await evaluate(`(${node(before[5].id)}.querySelector('.message-regenerate').click(),true)`);
  await waitFor(`${snap}.responding===true`, 'regeneration started');
  check('while regenerating no turn action is offered and the stop button is shown', (await evaluate(visible('.message-edit-start'))).length === 0 && (await evaluate(visible('.message-regenerate'))).length === 0 && await evaluate(`!document.querySelector('#stop-run').hidden`));
  await settled(6); const regenerated = await rows();
  check('regenerate keeps the question, replaces the turn with new rows and asks the model once', regenerated[4].content === before[4].content && regenerated[4].id !== before[4].id && regenerated[5].id !== before[5].id && JSON.stringify(regenerated.slice(0, 4)) === JSON.stringify(before.slice(0, 4)) && upstream() === calls2 + 1, { upstream: upstream() - calls2 });
  check('the stored conversation holds exactly the six visible rows', JSON.stringify(stored(id)) === JSON.stringify(regenerated.map(row => row.id)), stored(id));
  check('no duplicate bubbles are left on the page', await evaluate(`document.querySelectorAll('#messages .message').length`) === 6);

  // 3. Edit the second question: inline box, warning, keyboard.
  await evaluate(`(${node(regenerated[2].id)}.querySelector('.message-edit-start').click(),true)`); await delay(200);
  check('edit opens a text box inside the bubble with the old text, focused', await evaluate(`(()=>{const box=${node(regenerated[2].id)}.querySelector('.message-edit'),input=box?.querySelector('textarea');return !!box&&input.value==='第二问：去哪里看'&&document.activeElement===input&&getComputedStyle(${node(regenerated[2].id)}.querySelector('.message-body')).display==='none';})()`));
  check('the box warns that later turns will be replaced', /之后的 1 轮对话会被新的回复取代/.test(await evaluate(`${node(regenerated[2].id)}.querySelector('.message-edit-hint').textContent`)));
  check('the edit box fits inside the message column', await evaluate(`(()=>{const box=${node(regenerated[2].id)}.querySelector('.message-edit').getBoundingClientRect(),list=document.querySelector('#messages').getBoundingClientRect();return box.width>=280&&box.left>=list.left-1&&box.right<=list.right+1;})()`), await evaluate(`(()=>{const box=${node(regenerated[2].id)}.querySelector('.message-edit').getBoundingClientRect(),list=document.querySelector('#messages').getBoundingClientRect();return {box:[box.left,box.right,box.width],list:[list.left,list.right]};})()`));
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-edit-1280.png'), Buffer.from(shot1.data, 'base64'));
  await key('Escape', 27); await delay(150);
  check('Escape closes the box and changes nothing', await evaluate(`!${node(regenerated[2].id)}.querySelector('.message-edit')&&${snap}.messageEdit===null&&${snap}.messages.length===6`) && upstream() === calls2 + 1);
  await evaluate(`(${node(regenerated[2].id)}.querySelector('.message-edit-start').click(),true)`); await delay(200);
  await evaluate(`(${node(regenerated[2].id)}.querySelector('textarea').select(),true)`); await type('第二问改：上野公园怎么去');
  await key('Enter', 13, 8); await delay(150);
  check('Shift+Enter does not send', upstream() === calls2 + 1 && await evaluate(`${snap}.messageEdit!==null`));
  await evaluate(`(()=>{const input=${node(regenerated[2].id)}.querySelector('textarea');input.value='第二问改：上野公园怎么去';input.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  await key('Enter', 13); await settled(4); const edited = await rows();
  check('sending the edit discards the later turn and answers the new text', edited.length === 4 && edited[2].content === '第二问改：上野公园怎么去' && edited[3].role === 'assistant' && edited[3].content.length > 0 && JSON.stringify(edited.slice(0, 2)) === JSON.stringify(before.slice(0, 2)) && upstream() === calls2 + 2, edited.map(row => row.content.slice(0, 12)));
  check('the stored conversation matches after the edit', JSON.stringify(stored(id)) === JSON.stringify(edited.map(row => row.id)), stored(id));
  check('the composer draft stays empty and usable', await evaluate(`${snap}.draft===''&&!document.querySelector('#prompt').disabled`));

  // 4. A reload and a service restart keep the replaced conversation.
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after reload'); await settled(4);
  check('a page reload shows the edited conversation', JSON.stringify(await rows()) === JSON.stringify(edited));
  await fetch(fixture.url + '/__test/restart', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: '{}' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(fixture.url + '/api/status')).ok) break; } catch {} await delay(100); }
  const load3 = loaded(); await s('Page.reload'); await load3; await waitFor(`${snap}.connection.ready===true`, 'ready after restart'); await settled(4);
  check('a service restart does not bring the discarded turns back', JSON.stringify(await rows()) === JSON.stringify(edited) && JSON.stringify(stored(id)) === JSON.stringify(edited.map(row => row.id)), stored(id));
  await say('第三问新：还要带伞吗', 6);
  check('the conversation continues normally after a replace', (await rows()).length === 6);

  // 5. A refused replace restores the page.
  const current = await rows();
  const refused = await evaluate(`window.NezukoApp.editMessage('m_not_there','x').then(()=>'sent',error=>error.message)`);
  check('an unknown message is refused before any request', /找不到这条消息/.test(refused), refused);
  const direct = await evaluate(`fetch('/api/runs',{method:'POST',headers:{'Content-Type':'application/json','X-Nezuko-Token':'wrong'},body:'{}'}).then(r=>r.status)`).catch(() => 0);
  check('the run interface still refuses requests without the local token', direct === 403, direct);
  check('the page is unchanged after the refusals', JSON.stringify(await rows()) === JSON.stringify(current));

  // 6. Narrow screen.
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(400);
  await evaluate(`(${node(current[4].id)}.querySelector('.message-edit-start').click(),true)`); await delay(250);
  const narrow = await evaluate(`(()=>{const box=${node(current[4].id)}.querySelector('.message-edit').getBoundingClientRect(),send=${node(current[4].id)}.querySelector('.message-edit-confirm').getBoundingClientRect(),input=${node(current[4].id)}.querySelector('textarea');return {left:box.left,right:box.right,width:box.width,buttonHeight:send.height,font:parseFloat(getComputedStyle(input).fontSize),scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the edit box stays inside the screen, the text is 16px and the page does not scroll sideways', narrow.left >= 0 && narrow.right <= 390 && narrow.width >= 250 && narrow.font >= 16 && narrow.scroll <= narrow.client, narrow);
  check('390px: the buttons are large enough to tap', narrow.buttonHeight >= 32, narrow.buttonHeight);
  const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-edit-390.png'), Buffer.from(shot2.data, 'base64'));
  await evaluate(`(${node(current[4].id)}.querySelector('.message-edit-cancel').click(),true)`); await delay(150);
  check('390px: cancel closes the box', await evaluate(`${snap}.messageEdit===null`));
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);

  const unexpected = issues.filter(issue => !(issue.includes('status of 403') && issue.includes('/api/runs')));
  check('no console errors, exceptions or failed resources besides the refused request', unexpected.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  await writeFile(path.join(out, 'browser-result.json'), JSON.stringify({ realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks }, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
