// Headless Chrome (CDP) acceptance for F6: the settings dialog and model switching, against the mock fixture (its own temporary config.env).
// Since 2026-10-10 the model, the provider and the limits are on the page 模型和服务 (settings-tab-general); each opening switches to it first.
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
  const key_ = async name => { for (const type of ['keyDown', 'keyUp']) await s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }); };
  const field = key => evaluate(`(n=>n?{value:n.value,placeholder:n.placeholder||'',type:n.type}:null)(document.querySelector('#setting-${key}'))`);
  const notice = () => evaluate(`(n=>({text:n.textContent,state:n.dataset.state||''}))(document.querySelector('#settings-result'))`);
  const chipsNow = () => evaluate(`[...document.querySelectorAll('#model-chips .model-chip')].map(c=>({model:c.textContent,pressed:c.getAttribute('aria-pressed'),disabled:c.disabled}))`);
  const setField = (key, value) => evaluate(`(()=>{const n=document.querySelector('#setting-${key}');n.value=${JSON.stringify(value)};n.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  const submit = async () => { const before = await evaluate(`${snap}.settings.saving`); await evaluate(`document.querySelector('#save-settings').click();true`); await waitFor(`!${snap}.settings.saving&&document.querySelector('#settings-result').textContent!=='正在保存…'`, 'save finished', 15000); return before; };
  const models = () => fixture.stats().upstream.filter(record => record.kind !== 'SUMMARY').map(record => record.model);

  // 1. The top bar opens the settings.
  const gear = await evaluate(`(()=>{const b=document.querySelector('#open-settings');const r=b.getBoundingClientRect();return {visible:r.width>0,label:b.getAttribute('aria-label'),inTop:!!b.closest('.top-actions')};})()`);
  check('the top bar has a settings button', gear.visible && gear.inTop && gear.label === '连接与设置', gear);
  await evaluate(`document.querySelector('#open-settings').click();document.querySelector('#settings-tab-general').click();true`);
  await waitFor(`document.querySelector('#connection-settings').open&&document.querySelector('#setting-API_MODEL').value!==''`, 'settings loaded');
  check('the dialog shows the current model, address and limits', (await field('API_MODEL')).value === 'gpt-6-astra' && /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test((await field('API_BASE_URL')).value) && (await field('MAX_OUTPUT_TOKENS')).value === '8192' && (await field('MODEL_CONTEXT_WINDOW')).value === '131072');
  const keyField = await field('API_KEY');
  check('the API key box is an empty password field that says a key is set', keyField.type === 'password' && keyField.value === '' && /已设置/.test(keyField.placeholder), keyField);
  check('the key is nowhere in the page', await evaluate(`!document.documentElement.outerHTML.includes('mock-local-key')&&!JSON.stringify(${snap}).includes('mock-local-key')`));
  check('port and protocol are shown read-only', await evaluate(`document.querySelector('#setting-PORT').tagName==='DD'&&document.querySelector('#setting-API_PROTOCOL').textContent==='OpenAI Responses'`));

  // 2. Switch to another model by typing it; the next message uses it.
  await setField('API_MODEL', 'relay-model-b'); await submit();
  check('saving a new model reports that the next message uses it', /已切换到 relay-model-b，下一条消息生效/.test((await notice()).text) && (await notice()).state === 'ready', await notice());
  await waitFor(`/relay-model-b/.test(document.querySelector('#api-status').textContent)`, 'status shows the new model');
  check('both models are remembered as quick-switch chips', JSON.stringify(await chipsNow()) === JSON.stringify([{ model: 'gpt-6-astra', pressed: 'false', disabled: false }, { model: 'relay-model-b', pressed: 'true', disabled: true }]), await chipsNow());
  await evaluate(`document.querySelector('#close-connection').click();true`);
  await say('换了模型之后的问题', 2);
  check('the next message went to the new model', models().at(-1) === 'relay-model-b', models());

  // 3. One click on a chip switches back.
  await evaluate(`document.querySelector('#open-settings').click();document.querySelector('#settings-tab-general').click();true`); await waitFor(`document.querySelectorAll('#model-chips .model-chip').length===2&&!${snap}.settings.loading`, 'chips');
  await evaluate(`[...document.querySelectorAll('#model-chips .model-chip')].find(c=>c.textContent==='gpt-6-astra').click();true`);
  await waitFor(`/已切换到 gpt-6-astra/.test(document.querySelector('#settings-result').textContent)`, 'switched back');
  check('a chip switches the model with one click', (await field('API_MODEL')).value === 'gpt-6-astra' && (await chipsNow())[0].pressed === 'true');
  await say('切回来之后的问题', 4).catch(async error => { await evaluate(`document.querySelector('#close-connection').click();true`); await say('切回来之后的问题', 4); });
  check('the conversation continues on the first model', models().at(-1) === 'gpt-6-astra' && (await rows()).length === 4, models());

  // 4. Refusals.
  await evaluate(`document.querySelector('#open-settings').click();document.querySelector('#settings-tab-general').click();true`); await waitFor(`!${snap}.settings.loading&&document.querySelector('#setting-API_MODEL').value==='gpt-6-astra'`, 'reloaded');
  await evaluate(`document.querySelector('.settings-more').open=true;true`);
  await setField('MAX_OUTPUT_TOKENS', '5'); await submit();
  check('an out-of-range value is refused with the allowed range', (await notice()).state === 'error' && /64 到 32768/.test((await notice()).text), await notice());
  await setField('MAX_OUTPUT_TOKENS', '8192'); await setField('API_BASE_URL', 'https://other-relay.example/v1'); await submit();
  check('moving to another relay without a new key is refused', (await notice()).state === 'error' && /需要同时填写这个中转站的 API Key/.test((await notice()).text), await notice());
  const status = await (await fetch(fixture.url + '/api/connection', { headers: fixture.headers })).json();
  check('the refused saves changed nothing', status.model === 'gpt-6-astra' && /127\.0\.0\.1/.test(status.baseUrl), status);
  await evaluate(`window.NezukoApp.loadSettings();true`); await waitFor(`!${snap}.settings.loading`, 'reload settings');
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-settings-1280.png'), Buffer.from(shot1.data, 'base64'));
  await key_('Escape'); await delay(200);
  check('Escape closes the dialog', await evaluate(`!document.querySelector('#connection-settings').open`));

  // 4b. Like the interaction guide, a real click on the dim space outside the dialog closes it. A click on the dialog's own
  // padding, a press outside let go inside, or a drag that starts in a field and ends outside (selecting its text) does
  // not. The character behind the dim space is not touched.
  const isOpen = () => evaluate(`document.querySelector('#connection-settings').open`);
  const mouse = (type, x, y, buttons) => s('Input.dispatchMouseEvent', { type, x, y, button: buttons || type === 'mouseReleased' ? 'left' : 'none', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
  const drag = async (from, to) => { await mouse('mouseMoved', from.x, from.y, 0); await delay(60); await mouse('mousePressed', from.x, from.y, 1); for (let k = 1; k <= 5; k++) await mouse('mouseMoved', Math.round(from.x + (to.x - from.x) * k / 5), Math.round(from.y + (to.y - from.y) * k / 5), 1); await mouse('mouseReleased', to.x, to.y, 0); await delay(200); };
  await evaluate(`document.querySelector('#open-settings').click();document.querySelector('#settings-tab-general').click();true`); await waitFor(`!${snap}.settings.loading&&document.querySelector('#setting-API_MODEL').value!==''`, 'settings reopened');
  const box = await evaluate(`(()=>{document.querySelector('#setting-API_MODEL').scrollIntoView({block:'center'});const r=document.querySelector('#connection-settings').getBoundingClientRect(),f=document.querySelector('#setting-API_MODEL').getBoundingClientRect();return {left:Math.round(r.left),top:Math.round(r.top),right:Math.round(r.right),bottom:Math.round(r.bottom),field:{x:Math.round(f.left+40),y:Math.round(f.top+f.height/2)}};})()`);
  const outside = { x: Math.round(box.left / 2), y: Math.round((box.top + box.bottom) / 2) }, padding = { x: box.left + 6, y: box.top + 6 };
  await drag(padding, padding);
  check('a click on the dialog\'s own padding keeps it open', await isOpen(), { box, padding });
  await drag(outside, { x: box.field.x, y: box.field.y });
  check('a press outside let go inside keeps it open', await isOpen());
  await evaluate(`document.querySelector('#setting-API_MODEL').focus();true`);
  await drag(box.field, { x: outside.x, y: box.field.y });
  const selected = await evaluate(`(n=>n.selectionEnd-n.selectionStart)(document.querySelector('#setting-API_MODEL'))`);
  check('selecting a field\'s text with a drag that ends outside keeps it open', await isOpen() && selected > 0, { selected });
  const flowers = () => evaluate(`document.querySelectorAll('#interaction-effects .touch-flower').length`), flowersBefore = await flowers();
  await drag(outside, outside); await delay(200);
  check('a click on the dim space outside closes the dialog', !(await isOpen()), { outside });
  check('that click does not reach the character behind it', await flowers() === flowersBefore && await evaluate(`document.activeElement===document.querySelector('#api-status')`), { flowersBefore, flowersAfter: await flowers() });

  // 5. Reload keeps the saved settings; phone layout.
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after reload');
  await waitFor(`/配置就绪|已连接/.test(document.querySelector('#api-status').textContent)`, 'status line after reload');
  check('after a reload the status line shows the saved model', /gpt-6-astra/.test(await evaluate(`document.querySelector('#api-status').textContent`)), await evaluate(`document.querySelector('#api-status').textContent`));
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  const gearPhone = await evaluate(`(()=>{const r=document.querySelector('#open-settings').getBoundingClientRect();return {left:r.left,right:r.right,width:r.width};})()`);
  check('390px: the settings button is visible in the top bar', gearPhone.width > 0 && gearPhone.right <= 390 && gearPhone.left >= 0, gearPhone);
  await evaluate(`document.querySelector('#open-settings').click();document.querySelector('#settings-tab-general').click();true`); await waitFor(`!${snap}.settings.loading&&document.querySelector('#setting-API_MODEL').value!==''`, 'phone settings');
  const phone = await evaluate(`(()=>{const d=document.querySelector('#connection-settings').getBoundingClientRect(),inputs=[...document.querySelectorAll('#connection-settings input:not([type=hidden]),#connection-settings select')].filter(n=>n.getClientRects().length).map(n=>n.getBoundingClientRect());return {left:d.left,right:d.right,fieldsInside:inputs.every(r=>r.left>=d.left&&r.right<=d.right),font:parseFloat(getComputedStyle(document.querySelector('#setting-API_MODEL')).fontSize),scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the dialog and its fields fit the screen, inputs use 16px text, no sideways scrolling', phone.left >= 0 && phone.right <= 390 && phone.fieldsInside && phone.font >= 16 && phone.scroll <= phone.client, phone);
  await delay(200); const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-settings-390.png'), Buffer.from(shot2.data, 'base64'));
  // On the phone a finger tap on the dim space above the dialog closes it.
  const phoneTop = await evaluate(`Math.round(document.querySelector('#connection-settings').getBoundingClientRect().top)`), tap = { x: 195, y: Math.max(4, Math.round(phoneTop / 2)) };
  await s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tap] }); await delay(40); await s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await delay(300);
  check('390px: a tap on the dim space above the dialog closes it', phoneTop > 8 && !(await isOpen()), { phoneTop, tap });
  if (await isOpen()) await evaluate(`document.querySelector('#close-connection').click();true`);
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);

  const unexpected = issues.filter(issue => !(issue.includes('status of 400') && issue.includes('/api/settings')));
  check('no console errors, exceptions or failed resources besides the refused saves', unexpected.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  await writeFile(path.join(out, 'browser-result.json'), JSON.stringify({ realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks }, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
