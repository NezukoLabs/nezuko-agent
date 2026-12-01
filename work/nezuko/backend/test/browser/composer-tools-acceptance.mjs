// Headless Chrome (CDP) acceptance for F7: the deep-thinking switch replaces the 陪伴模式 label in the composer tools (since 2026-10-09
// the 说话 button sits between 上传文件 and 联网搜索, and since 2026-10-10 打电话 after it; the mock model is a relay, so both are there but
// greyed. On a phone 打电话 is the 📞 in the row above the input box, not in the tools).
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
  const tools = () => evaluate(`[...document.querySelectorAll('#chat-form .web-tools > *')].filter(node=>node.getClientRects().length).map(node=>{const r=node.getBoundingClientRect(),style=getComputedStyle(node);return {id:node.id,tag:node.tagName,text:node.textContent.trim(),top:Math.round(r.top),left:r.left,right:r.right,height:Math.round(r.height),radius:style.borderRadius,border:style.borderTopWidth};})`);

  // 1. Welcome page composer.
  const home = await tools();
  check('the composer tools are exactly 深度思考, 上传文件, 说话, 打电话 and 联网搜索, in that order', JSON.stringify(home.map(item => item.text)) === JSON.stringify(['深度思考', '上传文件', '说话', '打电话', '联网搜索']) && home[0].id === 'thinking-toggle', home.map(item => item.text));
  check('no 陪伴模式 label is left anywhere on the page', await evaluate(`!document.body.textContent.includes('陪伴模式')&&!document.querySelector('.companion-label')`));
  check('the switch is styled as a pill like its neighbours', home.every(item => item.tag === 'BUTTON' && parseFloat(item.radius) >= 12 && item.border !== '0px') && Math.abs(home[0].height - home[2].height) <= 2, home.map(item => [item.radius, item.height]));
  check('the pills sit on one line', new Set(home.map(item => item.top)).size === 1, home.map(item => item.top));

  // 2. It works as the switch and keyboard users can reach it.
  await evaluate(`document.querySelector('#prompt').focus();true`);
  const order = await evaluate(`[...document.querySelectorAll('#chat-form button:not([hidden]), #chat-form textarea')].filter(n=>n.tabIndex>=0&&n.getClientRects().length).map(n=>n.id||n.className)`);
  check('keyboard order goes from the input to 深度思考 first', order.indexOf('thinking-toggle') === order.indexOf('prompt') + 1, order);
  await evaluate(`document.querySelector('#thinking-toggle').click();true`);
  check('pressing it turns deep thinking on', await evaluate(`${snap}.thinkingEnabled===true&&document.querySelector('#thinking-toggle').getAttribute('aria-pressed')==='true'`));
  await say('开着深度思考的问题', 2);
  check('the reply thinks', await evaluate(`!!document.querySelector('#messages .message.assistant .message-thinking:not([hidden])')`));

  // 3. In a conversation and on a phone.
  const chat = await tools();
  check('in a conversation the same five pills are shown, on one line (the narrow chat beside her keeps only the icons of 说话 and 打电话)', JSON.stringify(chat.map(item => item.text)) === JSON.stringify(['深度思考', '上传文件', '说话', '打电话', '联网搜索']) && new Set(chat.map(item => item.top)).size === 1, chat.map(item => [item.text, item.top]));
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  const phone = await tools(), sendBox = await evaluate(`(()=>{const r=document.querySelector('#send').getBoundingClientRect();return {left:r.left,right:r.right,top:Math.round(r.top)};})()`);
  check('390px: the four pills (打电话 is in the row above on a phone) fit on one line next to the send button', JSON.stringify(phone.map(item => item.text)) === JSON.stringify(['深度思考', '上传文件', '说话', '联网搜索']) && new Set(phone.map(item => item.top)).size === 1 && Math.max(...phone.map(item => item.right)) < sendBox.left && sendBox.right <= 390, { phone: phone.map(item => [item.text, item.top, Math.round(item.right)]), sendBox });
  check('390px: no sideways scrolling', await evaluate(`document.documentElement.scrollWidth<=document.documentElement.clientWidth`));
  const shot = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-composer-390.png'), Buffer.from(shot.data, 'base64'));
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);
  // 4. The character still receives the pointer next to the composer.
  const stage = await evaluate(`(()=>{const r=document.querySelector('.character-stage')?.getBoundingClientRect();if(!r)return {missing:true};const top=document.elementFromPoint(r.left+r.width*.6,r.top+r.height*.4);return {inComposer:!!top?.closest('#chat-form'),pointerEvents:getComputedStyle(document.querySelector('#character-hotspots')).pointerEvents};})()`);
  check('the character layer is not covered by the composer change', stage.missing || stage.inComposer === false, stage);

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
