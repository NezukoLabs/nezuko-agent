// Headless Chrome (CDP) acceptance for the stop button and stop-then-send flow, against the mock fixture.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, suiteDir, delay } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const out = await suiteDir(import.meta.url);

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
await control({ delayMs: 120 }); // LONG replies take ~11 s, leaving time to type while streaming.
const browser = await launch({ extraArgs: ['--disable-gpu'] });
await fixture.signIn(browser.cdp);
const { cdp } = browser; const issues = [];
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
  const cancels = () => fixture.stats().api['POST /api/cancel'] || 0;
  const streaming = () => waitFor(`(x=>x.responding===true&&x.messages.length>0&&String(x.messages.at(-1).content||'').length>0)(${snap})`, 'streaming reply');
  const idle = () => waitFor(`(x=>!x.responding&&!x.remoteBusy)(${snap})`, 'idle', 30000);
  const focusPrompt = () => evaluate(`document.querySelector('#prompt').focus();true`);
  const pressEnter = async () => { await s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }); await s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }); };
  const sendText = async text => { await evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`); };
  // 输入框底下那一行（2026-10-12 起停止键是圆形 ■）：输入框多高、工具区有没有挤成两行（某个按钮的顶边低于第一个的底边）、发送键和停止键在哪。
  const composer = `(()=>{const form=document.querySelector('#chat-form').getBoundingClientRect(),send=document.querySelector('#send'),stop=document.querySelector('#stop-run');
    const tools=[...document.querySelectorAll('.web-tools>*')].filter(n=>getComputedStyle(n).display!=='none'&&!n.hidden),first=tools[0].getBoundingClientRect();
    const box=n=>{const b=n.getBoundingClientRect();return {left:Math.round(b.left),right:Math.round(b.right),width:Math.round(b.width),height:Math.round(b.height)};};
    return {height:Math.round(form.height),wrapped:tools.some(n=>n.getBoundingClientRect().top>=first.bottom-2),send:getComputedStyle(send).display==='none'?null:box(send),stop:stop.hidden?null:box(stop),stopLabel:stop.textContent,stopTitle:stop.title};})()`;
  const steadyWhileBusy = (calm, busy) => !calm.stop && calm.send && !busy.send && busy.stop && busy.stop.width === calm.send.width && Math.abs(busy.stop.right - calm.send.right) <= 1 && busy.height === calm.height && !calm.wrapped && !busy.wrapped;

  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1;
  await waitFor(`${snap}.connection.ready===true`, 'connection ready');

  // 1. Long reply: labelled stop button, arrow send button disabled, no hint.
  await sendText('LONG 请慢慢讲一个故事'); await streaming();
  check('stop button appears while streaming', await evaluate(`!document.querySelector('#stop-run').hidden&&document.querySelector('#stop-run').textContent==='停止生成'`));
  check('send button stays an arrow and is disabled with an empty draft', await evaluate(`(b=>b.disabled&&b.getAttribute('aria-label')==='发送消息'&&b.querySelector('use').getAttribute('href')==='#i-arrow')(document.querySelector('#send'))`));
  check('no interrupt hint without a draft', await evaluate(`document.querySelector('#interrupt-hint').hidden`));
  await focusPrompt(); await pressEnter(); await delay(400);
  check('Enter with an empty draft during streaming does nothing', cancels() === 0 && await evaluate(`${snap}.responding===true`));

  // 2. Type during streaming, press Enter: old reply stops, new message goes out.
  await focusPrompt(); await s('Input.insertText', { text: '第二个问题' });
  await waitFor(`!document.querySelector('#send').disabled`, 'send enabled after typing');
  check('typing during streaming enables send and shows the guiding hint', await evaluate(`!document.querySelector('#interrupt-hint').hidden&&document.querySelector('#interrupt-hint').textContent.includes('打断当前回复')`));
  const drafted = await evaluate(composer);
  check('with a draft both show side by side: the round stop button, then the send button for the guiding message', drafted.stop && drafted.send && drafted.stop.right <= drafted.send.left && drafted.stopLabel === '停止生成' && drafted.stopTitle === '停止生成', drafted);
  const partialBefore = await evaluate(`String(${snap}.messages[1].content).length`);
  const firstRun = await evaluate(`${snap}.runId`);
  await pressEnter();
  await waitFor(`(x=>x.messages.length===4&&!x.responding&&x.messages[3].status==='done')(${snap})`, 'new reply after stop-then-send', 40000);
  const after = await evaluate(`(x=>({s1:x.messages[1].status,len1:String(x.messages[1].content).length,partial1:String(x.messages[1].content),note:document.querySelectorAll('.message')[1].querySelector('.response-note')?.textContent||'',u2:x.messages[2].content,steer:(x.messages[2].structuredContent||[]).find(b=>b.type==='steer')||null,a3:x.messages[3].content,stopHidden:document.querySelector('#stop-run').hidden,hintHidden:document.querySelector('#interrupt-hint').hidden,labelText:document.querySelectorAll('.message')[2].querySelector('.message-label').textContent,labelShown:getComputedStyle(document.querySelectorAll('.message')[2].querySelector('.message-label')).display!=='none',plainLabelHidden:getComputedStyle(document.querySelectorAll('.message')[0].querySelector('.message-label')).display==='none',steeredClass:document.querySelectorAll('.message')[2].classList.contains('steered')}))(${snap})`);
  check('old reply is marked stopped with its partial text kept', after.s1 === 'stopped' && after.len1 >= partialBefore && after.len1 > 0 && after.note.includes('已停止生成'), { len1: after.len1, note: after.note });
  check('new message and reply arrived', after.u2 === '第二个问题' && after.a3.length > 0, { reply: after.a3 });
  check('guiding message carries the server steer block quoting the stopped partial', !!after.steer && after.steer.runId === firstRun && after.steer.partial === after.partial1 && after.partial1.length > 0, { runId: after.steer?.runId, partialChars: after.steer?.partial?.length });
  check('guiding message shows the 打断引导 label while plain user messages show none', after.steeredClass && after.labelText === '你 · 打断引导' && after.labelShown && after.plainLabelHidden, { label: after.labelText });
  check('stop button and hint disappear when idle', after.stopHidden && after.hintHidden);
  let stats = fixture.stats();
  check('exactly one /api/cancel and the long upstream was cut off', cancels() === 1 && stats.upstream[0].kind === 'LONG' && stats.upstream[0].completed === false && stats.upstream[1].completed === true, { cancels: cancels(), upstream: stats.upstream.map(r => [r.kind, r.completed, r.closed]) });
  check('the model request after the interruption starts with the 【打断】 framing', stats.upstream[0].steered === false && stats.upstream[1].steered === true, stats.upstream.map(r => r.steered));

  // 3. Stop button alone.
  const calm1280 = await evaluate(composer);
  await sendText('LONG 再来一次'); await streaming();
  const busy1280 = await evaluate(composer);
  const sidebar = await evaluate(`!document.body.classList.contains('sidebar-collapsed')`);
  check(`1280 (sidebar ${sidebar ? 'open' : 'collapsed'}): while she writes and the input box is empty, the round stop button takes the send button's place; the input box keeps its height and the tools stay in one row`, steadyWhileBusy(calm1280, busy1280), { calm1280, busy1280 });
  await evaluate(`document.querySelector('#stop-run').click();true`); await idle();
  const stopped = await evaluate(`(x=>({status:x.messages[5].status,count:x.messages.length,stopHidden:document.querySelector('#stop-run').hidden,sendDisabled:document.querySelector('#send').disabled}))(${snap})`);
  check('stop button stops the current reply only', stopped.status === 'stopped' && stopped.count === 6 && stopped.stopHidden && stopped.sendDisabled && cancels() === 2, stopped);

  // 4. Switching conversations: the stop button reflects only the current one.
  await sendText('LONG 后台继续'); await streaming();
  const a = await evaluate(`${snap}.sessionId`);
  await evaluate(`window.NezukoApp.newConversation();true`); await delay(300);
  check('a new conversation hides the stop button while the old run continues', await evaluate(`document.querySelector('#stop-run').hidden&&document.querySelector('#send').disabled&&document.querySelector('#interrupt-hint').hidden`) && cancels() === 2);
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(a)});true`);
  await waitFor(`(x=>x.sessionId===${JSON.stringify(a)}&&x.responding===true&&!x.viewLoading)(${snap})`, 'back to the running conversation');
  check('returning shows the stop button for the running reply', await evaluate(`!document.querySelector('#stop-run').hidden`));
  await evaluate(`document.querySelector('#stop-run').click();true`); await idle();
  check('stopping after returning targets that run', cancels() === 3 && await evaluate(`${snap}.messages[7].status==='stopped'`));

  // 5. Narrow viewport with a draft typed during streaming.
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(300);
  const calm390 = await evaluate(composer);
  await sendText('LONG 窄屏'); await streaming();
  const busy390 = await evaluate(composer);
  check('390: while she writes and the input box is empty, the stop button takes the send button\'s place and the input box keeps its height', steadyWhileBusy(calm390, busy390), { calm390, busy390 });
  await focusPrompt(); await s('Input.insertText', { text: '窄屏测试' }); await delay(300);
  const narrow = await evaluate(`(()=>{const w=document.documentElement.clientWidth,form=document.querySelector('#chat-form');const rects=[...document.querySelectorAll('#stop-run,#send,#interrupt-hint,.web-tools')].map(e=>e.getBoundingClientRect().right);return {width:w,docScroll:document.documentElement.scrollWidth,formScroll:form.scrollWidth,formClient:form.clientWidth,maxRight:Math.max(...rects),stopVisible:!document.querySelector('#stop-run').hidden,hintVisible:!document.querySelector('#interrupt-hint').hidden};})()`);
  check('390px: stop button and hint fit without overflow', narrow.docScroll <= narrow.width && narrow.formScroll <= narrow.formClient && narrow.maxRight <= narrow.width + 1 && narrow.stopVisible && narrow.hintVisible, narrow);
  const shot = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-stop-390.png'), Buffer.from(shot.data, 'base64'));
  await evaluate(`document.querySelector('#stop-run').click();true`); await idle();
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);
  const shotWide = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-stop-1280.png'), Buffer.from(shotWide.data, 'base64'));

  // 6. Refresh keeps the stopped markers and the history shows the runs.
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after reload');
  await waitFor(`${snap}.messages.length===10`, 'history restored');
  check('after a reload the stopped replies keep their status', await evaluate(`(x=>x.messages[1].status==='stopped'&&x.messages[9].status==='stopped'&&document.querySelector('#stop-run').hidden)(${snap})`));
  check('after a reload the guiding message keeps its 打断引导 label and typed text', await evaluate(`(x=>x.messages[2].content==='第二个问题'&&(x.messages[2].structuredContent||[]).some(b=>b.type==='steer')&&document.querySelectorAll('.message')[2].querySelector('.message-label').textContent==='你 · 打断引导'&&getComputedStyle(document.querySelectorAll('.message')[2].querySelector('.message-label')).display!=='none')(${snap})`));
  const shotSteer = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-steer-1280.png'), Buffer.from(shotSteer.data, 'base64'));
  stats = fixture.stats();
  check('no console errors, exceptions or failed resources', issues.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} finally {
  await browser.close();
  await fixture.close();
}
const report = { tool: 'headless Chrome via CDP + test/ui-acceptance-fixture.mjs (mock model, LONG replies at 120 ms per chunk)', realApiRequests: 0, checks: checks.length, failed: failures, consoleErrors: issues.length, issues, results: checks };
await writeFile(path.join(out, 'browser-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures, consoleErrors: issues.length }));
process.exit(failures ? 1 : 0);
