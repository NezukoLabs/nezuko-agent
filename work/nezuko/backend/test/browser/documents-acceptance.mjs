// Headless Chrome (CDP) acceptance for F3: document upload, parsing refusals, document links and budget marks, against the mock fixture.
// Run `node work/package.cjs` first. No real API request is made.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, suiteDir, backendDir, delay } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { createRequire } from 'node:module';

const out = await suiteDir(import.meta.url);

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture({ configExtra: ['DOCUMENT_MAX_CHARS=1000', ''].join('\n') });
const backendRequire = createRequire(path.join(backendDir, 'package.json'));
const { zipSync, strToU8 } = backendRequire('fflate');
const { textPdf, scannedPdf } = await import('../pdf-fixtures.mjs');
const browser = await launch({ extraArgs: ['--disable-gpu'] });
await fixture.signIn(browser.cdp);
const { cdp, userDir } = browser; const issues = []; let fatal = null;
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
  const state = () => evaluate(`(x=>({attachments:x.attachments,uploading:x.uploading,status:x.statusText}))(${snap})`);
  const chips = () => evaluate(`[...document.querySelectorAll('#attachment-strip .attachment-chip:not(.uploading)')].map(chip=>({icon:chip.querySelector('.attachment-icon')?.textContent||'',name:chip.querySelector('.attachment-name')?.textContent||'',meta:chip.querySelector('.attachment-meta')?.textContent||''}))`);
  const addFile = (base64, name, type = '') => evaluate(`(async()=>{const bytes=Uint8Array.from(atob(${JSON.stringify(base64)}),c=>c.charCodeAt(0));try{await window.NezukoApp.addFiles([new File([bytes],${JSON.stringify(name)},{type:${JSON.stringify(type)}})]);return 'ok';}catch(error){return error.message;}})()`);
  const docLinks = selector => evaluate(`[...document.querySelectorAll('${selector} .message-document')].map(link=>({kind:link.querySelector('.message-file-kind').textContent,name:link.querySelector('.message-file-name').textContent,meta:link.querySelector('.message-file-meta').textContent,download:link.getAttribute('download'),target:link.getAttribute('target'),truncated:link.classList.contains('truncated'),title:link.title,href:link.getAttribute('href')}))`);
  const docxBytes = text => Buffer.from(zipSync({ '[Content_Types].xml': strToU8('<Types/>'), '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'), 'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`) })).toString('base64');

  // 1. The composer offers documents.
  const button = await evaluate(`(()=>{const b=document.querySelector('#upload-button');return {label:b.textContent.trim(),title:b.title,accept:document.querySelector('#file-input').getAttribute('accept')};})()`);
  check('the upload button says 上传文件 and the picker accepts documents', button.label === '上传文件' && /\.pdf/.test(button.accept) && /\.docx/.test(button.accept) && /\.md/.test(button.accept) && /PDF、Word/.test(button.title), button);

  // 2. A PDF through the real file picker.
  const pdfPath = path.join(userDir, '季度报告.pdf'); await writeFile(pdfPath, textPdf([['第一页：季度报告', '收入 300 万'], ['第二页：结论']]));
  const { root: domRoot } = await s('DOM.getDocument', { depth: -1 }); const { nodeId } = await s('DOM.querySelector', { nodeId: domRoot.nodeId, selector: '#file-input' });
  await s('DOM.setFileInputFiles', { nodeId, files: [pdfPath] });
  await waitFor(`${snap}.attachments.length===1&&${snap}.uploading===0`, 'pdf uploaded', 30000);
  const afterPdf = await chips();
  check('the PDF chip shows the type, the name and pages and characters', afterPdf.length === 1 && afterPdf[0].icon === 'PDF' && afterPdf[0].name === '季度报告.pdf' && /^2 页 · \d+ 字$/.test(afterPdf[0].meta), afterPdf);

  // 3. A Word document and refused files.
  check('a Word document is added', await addFile(docxBytes('会议纪要：周五交稿'), '纪要.docx') === 'ok' && (await chips()).some(chip => chip.icon === 'Word' && chip.name === '纪要.docx'));
  const scanned = await addFile(scannedPdf(1).toString('base64'), '扫描件.pdf');
  check('a scanned PDF is refused with the reason', /扫描件/.test(scanned) && (await chips()).length === 2, scanned);
  const legacy = await addFile(Buffer.from('d0cf11e0a1b11ae1' + '00'.repeat(64), 'hex').toString('base64'), '旧表格.xls');
  check('a legacy Office file is refused with the reason', /旧版 Office/.test(legacy) && (await chips()).length === 2, legacy);
  const exe = await addFile(Buffer.from('MZ').toString('base64'), '程序.exe', 'application/x-msdownload');
  check('an unsupported type is refused on the page', /只支持/.test(exe), exe);
  // 真实的选择框上传失败时，原因显示在输入框下方的状态行。
  const scanPath = path.join(userDir, '扫描件.pdf'); await writeFile(scanPath, scannedPdf(1));
  await s('DOM.setFileInputFiles', { nodeId, files: [scanPath] });
  await waitFor(`/扫描件/.test(${snap}.statusText)`, 'refusal in the status line', 30000);
  check('a refusal through the file picker is shown in the status line', /扫描件/.test((await state()).status), (await state()).status);
  check('the refused file leaves the pending documents unchanged', (await chips()).length === 2);

  // 4. Send: the bubble keeps the typed text, the documents are links with a summary.
  const upstreamBefore = fixture.stats().upstreamCount;
  await say('帮我总结这两份文件', 2);
  const rows1 = await rows();
  check('the user bubble shows only the typed text', rows1[0].content === '帮我总结这两份文件', rows1[0].content.slice(0, 60));
  check('the model was asked once', fixture.stats().upstreamCount === upstreamBefore + 1);
  const links1 = await docLinks('#messages .message.user');
  check('the message lists both documents with type and summary, as downloads', links1.length === 2 && links1[0].kind === 'PDF' && /^2 页 · \d+ 字$/.test(links1[0].meta) && links1[1].kind === 'Word' && links1.every(link => link.download && link.target === null && !link.truncated && /全文已交给模型/.test(link.title)), links1);
  check('the composer is cleared after sending', (await chips()).length === 0);
  const served = await evaluate(`fetch(${JSON.stringify(links1[0]?.href || '')}).then(r=>({status:r.status,disposition:r.headers.get('content-disposition'),csp:r.headers.get('content-security-policy')}))`);
  check('a document is served as a download with a sandbox policy', served.status === 200 && /^attachment/.test(served.disposition) && /sandbox/.test(served.csp), served);

  // 5. A long text file is cut for the model and the message says so.
  const long = Array.from({ length: 300 }, (_, i) => `第 ${i + 1} 行：这是一段很长的说明文字。`).join('\n');
  check('a long Markdown file is added', await addFile(Buffer.from(long).toString('base64'), '长笔记.md') === 'ok');
  await say('', 4);
  const links2 = await docLinks('#messages .message.user:last-of-type');
  const lastUserLinks = (await docLinks('#messages .message.user')).filter(link => link.name === '长笔记.md');
  check('the cut document is marked in the message with how much was sent', lastUserLinks.length === 1 && lastUserLinks[0].truncated && /已截断$/.test(lastUserLinks[0].meta) && /只把前 [\d,]+ 字交给了模型（原文约/.test(lastUserLinks[0].title), lastUserLinks);
  check('an attachment-only message uses the default text', (await rows())[2].content === '请查看附件。');

  // 6. Reload keeps everything.
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after reload'); await settled(4);
  const reloaded = await docLinks('#messages .message.user');
  check('after a reload the documents and the cut mark are still there', reloaded.length === 3 && reloaded.filter(link => link.truncated).length === 1, reloaded.map(link => link.name));
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-documents-1280.png'), Buffer.from(shot1.data, 'base64'));

  // 7. Narrow screen with a pending document chip.
  check('another document can be added for the narrow-screen check', await addFile(docxBytes('窄屏测试'), '一个名字特别特别长的会议纪要文件.docx') === 'ok');
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  const narrow = await evaluate(`(()=>{const chip=document.querySelector('#attachment-strip .attachment-chip').getBoundingClientRect(),link=document.querySelector('#messages .message-document');link.scrollIntoView({block:'center'});const l=link.getBoundingClientRect();return {chipLeft:chip.left,chipRight:chip.right,linkLeft:l.left,linkRight:l.right,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the chip and the document links stay on screen without sideways scrolling', narrow.chipLeft >= 0 && narrow.chipRight <= 390 && narrow.linkLeft >= 0 && narrow.linkRight <= 390 && narrow.scroll <= narrow.client, narrow);
  await delay(300); const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-documents-390.png'), Buffer.from(shot2.data, 'base64'));
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);

  const unexpected = issues.filter(issue => !(/status of (415|422)/.test(issue) && issue.includes('/api/uploads')));
  check('no console errors, exceptions or failed resources besides the refused uploads', unexpected.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  await writeFile(path.join(out, 'browser-result.json'), JSON.stringify({ realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks }, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
