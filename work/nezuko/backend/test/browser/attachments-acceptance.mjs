// Headless Chrome (CDP) acceptance for the attachment frontend, against the
// isolated mock fixture. No real API key, no real model request.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { launch, suiteDir, delay } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const out = await suiteDir(import.meta.url);

function png(width, height, paint) {
  const stride = width * 3 + 1, raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) { raw[y * stride] = 0; for (let x = 0; x < width; x++) { const [r, g, b] = paint(x, y); const o = y * stride + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; } }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const pngBytes = png(96, 96, (x, y) => [233, Math.round(165 + x * 0.6), Math.round(188 + y * 0.5)]);
const pngPath = path.join(out, 'acceptance-参考图.png'); await writeFile(pngPath, pngBytes);
const pngBase64 = pngBytes.toString('base64');
const glbBase64 = Buffer.concat([Buffer.from('glTF', 'latin1'), Buffer.from([2, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]).toString('base64');


const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
const browser = await launch({ extraArgs: ['--disable-gpu'] });
await fixture.signIn(browser.cdp);
const { cdp } = browser;
const issues = [];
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
  const waitFor = async (expression, label, timeout = 15000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await evaluate(expression)) return true; await delay(100); } throw new Error('timeout waiting for ' + label); };
  const loaded = () => new Promise(resolve => cdp.on(m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') resolve(); }));
  const setFiles = async files => { const { root } = await s('DOM.getDocument', { depth: 1 }); const { nodeId } = await s('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-input' }); await s('DOM.setFileInputFiles', { files, nodeId }); };
  const snap = 'window.NezukoApp.snapshot()';
  const ready = async () => waitFor(`${snap}.connection.ready===true`, 'connection ready');
  const settled = async (count) => waitFor(`(s=>s.messages.length===${count}&&!s.responding&&!s.remoteBusy&&['done','error'].includes(s.messages.at(-1).status))(${snap})`, `run settled with ${count} messages`, 20000);
  const imageLoaded = selector => waitFor(`(i=>!!i&&i.complete&&i.naturalWidth>0)(document.querySelector(${JSON.stringify(selector)}))`, 'image loaded ' + selector);
  const status = () => evaluate(`document.querySelector('#api-status').textContent`);

  // 1. Open the page, select a file: strip shows a thumbnail, sending is enabled without text.
  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1; await ready();
  check('page opens with an empty conversation', await evaluate(`${snap}.messages.length===0`));
  await setFiles([pngPath]);
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'upload finished');
  check('selected file is uploaded and pending', await evaluate(`${snap}.attachments[0].name`) === 'acceptance-参考图.png');
  check('strip is visible with a thumbnail', await evaluate(`!document.querySelector('#attachment-strip').hidden&&!!document.querySelector('#attachment-strip img.attachment-thumb')`));
  await imageLoaded('#attachment-strip img.attachment-thumb'); check('strip thumbnail loads through /api/uploads', true);
  check('send is enabled with an attachment and no text', await evaluate(`!document.querySelector('#send').disabled&&document.querySelector('#prompt').value===''`));

  // 2. Attachment-only send: user message shows the image, text is the default, strip clears.
  await evaluate(`document.querySelector('#send').click();true`);
  await settled(2);
  check('attachment-only run completes', await evaluate(`${snap}.messages[1].status`) === 'done');
  check('user message text is the default', await evaluate(`document.querySelector('.message.user .message-body').textContent`) === '请查看附件。');
  await imageLoaded('.message.user .message-attachments img.message-image'); check('user message shows the image thumbnail', true);
  // 2026-09-28 起：普通点击在页内预览（不跳转、不开新标签页）；链接仍指向原图，Ctrl/Shift/中键点击交给浏览器。
  check('a plain click on the image opens the in-page preview; the link still points to the original', await evaluate(`(()=>{const a=document.querySelector('.message.user a.message-image-link'),href=location.href;const link=a.target==='_blank'&&a.href.includes('/api/uploads/')&&a.getAttribute('aria-haspopup')==='dialog';a.click();const dialog=document.querySelector('#image-preview');const shown=dialog.open&&dialog.matches(':modal')&&location.href===href&&window.NezukoApp.snapshot().imagePreview?.source==='message';window.NezukoApp.closeImagePreview();return link&&shown&&!dialog.open;})()`));
  check('original image is served as image/png', await evaluate(`fetch(document.querySelector('.message.user a.message-image-link').href).then(r=>r.ok&&r.headers.get('content-type'))`) === 'image/png');
  check('strip is cleared after sending', await evaluate(`${snap}.attachments.length===0&&document.querySelector('#attachment-strip').hidden`));
  let stats = fixture.stats();
  check('upstream request carried input_image', stats.upstream.at(-1)?.hasImage === true, { upstream: stats.upstream.length });
  const conversationId = await evaluate(`${snap}.sessionId`);
  const token = await evaluate(`fetch('/api/auth/me').then(r=>r.json()).then(d=>d.csrfToken)`);
  const view = await evaluate(`fetch('/api/sessions/${conversationId}',{headers:{'X-Nezuko-Token':${JSON.stringify(token)}}}).then(r=>r.text())`);
  check('session data keeps an upload reference, not base64', view.includes('"ref":"upload:') && !view.includes(pngBase64.slice(0, 64)));
  check('localStorage keeps references only', await evaluate(`!Object.keys(localStorage).some(k=>localStorage.getItem(k).includes(${JSON.stringify(pngBase64.slice(0, 64))}))`));

  // 3. Reload: history restores with the image.
  const load2 = loaded(); await s('Page.reload'); await load2; await ready();
  await waitFor(`${snap}.messages.length===2`, 'history restored after reload');
  await imageLoaded('.message.user .message-attachments img.message-image'); check('image still shows after a refresh', true);

  // 4. Text plus image in the next turn.
  await setFiles([pngPath]); await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'second upload');
  await evaluate(`window.NezukoApp.setDraft('第二轮，这次带文字和图片');true`);
  await evaluate(`document.querySelector('#send').click();true`); await settled(4);
  check('text plus image turn keeps the text', await evaluate(`document.querySelectorAll('.message.user .message-body')[1].textContent`) === '第二轮，这次带文字和图片');
  check('text plus image turn shows the image', await evaluate(`document.querySelectorAll('.message.user .message-attachments img.message-image').length===2`));
  stats = fixture.stats(); check('second upstream request carried input_image', stats.upstream.length === 2 && stats.upstream[1].hasImage === true);

  // 5. Paste and drop entries, GLB chip, rejected type, removal.
  await evaluate(`(()=>{const bytes=Uint8Array.from(atob(${JSON.stringify(pngBase64)}),c=>c.charCodeAt(0));const file=new File([bytes],'粘贴.png',{type:'image/png'});const dt=new DataTransfer();dt.items.add(file);document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));return true;})()`);
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'pasted image uploaded');
  check('pasting an image adds a pending attachment', await evaluate(`${snap}.attachments[0].name`) === '粘贴.png');
  await evaluate(`(()=>{const bytes=Uint8Array.from(atob(${JSON.stringify(glbBase64)}),c=>c.charCodeAt(0));const file=new File([bytes],'model.glb',{type:''});const dt=new DataTransfer();dt.items.add(file);document.body.dispatchEvent(new DragEvent('dragenter',{dataTransfer:dt,bubbles:true,cancelable:true}));window.__dragClass=document.querySelector('#chat-form').classList.contains('drag-over');document.body.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true;})()`);
  await waitFor(`(s=>s.attachments.length===2&&s.uploading===0)(${snap})`, 'dropped GLB uploaded');
  check('dragging files over the page highlights the composer', await evaluate(`window.__dragClass===true&&!document.querySelector('#chat-form').classList.contains('drag-over')`));
  check('dropped GLB shows as a file chip', await evaluate(`(c=>c&&c.textContent==='GLB')(document.querySelector('#attachment-strip .attachment-icon'))`));
  await evaluate(`(()=>{const file=new File(['MZ'],'program.exe',{type:'application/x-msdownload'});const dt=new DataTransfer();dt.items.add(file);document.body.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true;})()`);
  await waitFor(`document.querySelector('#api-status').textContent.includes('只支持')`, 'rejection status text');
  check('unsupported type is rejected with status text, no dialog', (await status()).includes('只支持') && await evaluate(`${snap}.attachments.length===2`));
  await evaluate(`document.querySelectorAll('#attachment-strip .attachment-remove').forEach(b=>b.click());true`);
  await waitFor(`${snap}.attachments.length===0&&document.querySelector('#attachment-strip').hidden`, 'chips removed');
  check('remove buttons clear the strip', true);

  // 6. A failed run retried as a new turn carries the same attachments.
  await setFiles([pngPath]); await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'retry upload');
  await evaluate(`window.NezukoApp.setDraft('FAIL_ONCE 带图重试');document.querySelector('#send').click();true`);
  await settled(6);
  check('first attempt fails as instructed by the mock', await evaluate(`${snap}.messages.at(-1).status`) === 'error');
  await waitFor(`!!document.querySelector('.retry-message')`, 'retry button');
  await evaluate(`document.querySelector('.retry-message').click();true`);
  await settled(8);
  check('retried turn completes', await evaluate(`${snap}.messages.at(-1).status`) === 'done');
  stats = fixture.stats();
  check('retry resent the image to the model', stats.upstream.length === 4 && stats.upstream[2].hasImage === true && stats.upstream[3].hasImage === true && stats.upstream[3].completed === true, stats.upstream.map(r => [r.kind, r.hasImage, r.completed]));
  check('retried user message shows the image', await evaluate(`document.querySelectorAll('.message.user .message-attachments img.message-image').length===4`));

  // 7. Pending attachment survives a reload and its thumbnail renders once the token is known.
  await setFiles([pngPath]); await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'pending before reload');
  const load3 = loaded(); await s('Page.reload'); await load3; await ready();
  await waitFor(`${snap}.attachments.length===1`, 'pending restored');
  await imageLoaded('#attachment-strip img.attachment-thumb'); check('pending attachment survives a reload with a working thumbnail', true);

  // 8. Narrow viewport: nothing overflows.
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await delay(400);
  const narrow = await evaluate(`(()=>{const w=document.documentElement.clientWidth;const form=document.querySelector('#chat-form');const rects=[...document.querySelectorAll('.message-image,.attachment-strip,.attachment-chip,#chat-form')].map(e=>e.getBoundingClientRect().right);return {width:w,docScroll:document.documentElement.scrollWidth,formScroll:form.scrollWidth,formClient:form.clientWidth,maxRight:Math.max(...rects),images:document.querySelectorAll('.message-image').length};})()`);
  check('390px: no horizontal page overflow', narrow.docScroll <= narrow.width && narrow.maxRight <= narrow.width + 1 && narrow.formScroll <= narrow.formClient, narrow);
  const shot390 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-390.png'), Buffer.from(shot390.data, 'base64'));
  await evaluate(`document.querySelectorAll('#attachment-strip .attachment-remove').forEach(b=>b.click());true`);
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);
  const shot1280 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-1280.png'), Buffer.from(shot1280.data, 'base64'));

  check('no console errors, exceptions or failed resources', issues.length === 0, issues);
  await s('Runtime.evaluate', { expression: 'true' });
  await cdp.send('Target.closeTarget', { targetId });
} finally {
  await browser.close();
  await fixture.close();
}
const report = { tool: 'headless Chrome via CDP + test/ui-acceptance-fixture.mjs (mock model)', realApiRequests: 0, checks: checks.length, failed: failures, consoleErrors: issues.length, issues, results: checks, upstream: fixture.stats ? undefined : undefined };
await writeFile(path.join(out, 'browser-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures, consoleErrors: issues.length }));
process.exit(failures ? 1 : 0);
