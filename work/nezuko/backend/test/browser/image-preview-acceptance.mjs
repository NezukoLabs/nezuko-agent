// Headless Chrome (CDP) acceptance for the in-page image preview, against the isolated mock fixture.
// Run `node work/package.cjs` first: the fixture serves outputs/祢豆子Agent.html. No real API request is made.
// Usage: npm run acceptance -- <name> (in work/nezuko/backend), or node <this file>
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
// Large tiles compress to a few KB (the mock model accepts at most 2 MB per request, and every turn resends the images),
// while the pixel size is big enough to show whether the preview scales to the window.
const tiles = (a, b) => (x, y) => ((Math.floor(x / 150) + Math.floor(y / 150)) % 2 ? a : b);
const images = [
  { name: '预览-宽图.png', width: 1800, height: 1000, paint: tiles([233, 165, 188], [120, 70, 110]) },
  { name: '预览-竖图.png', width: 600, height: 1500, paint: tiles([120, 190, 200], [40, 80, 120]) },
  { name: '预览-小图.png', width: 120, height: 90, paint: (x, y) => (x < 6 || y < 6 || x > 113 || y > 83 ? [60, 40, 60] : [240, 210, 120]) },
];
for (const image of images) { image.path = path.join(out, image.name); await writeFile(image.path, png(image.width, image.height, image.paint)); }
const extraPath = path.join(out, '预览-待删.png'); await writeFile(extraPath, png(80, 80, () => [200, 120, 160]));

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
const browser = await launch({ extraArgs: ['--disable-gpu'] });
await fixture.signIn(browser.cdp);
const { cdp } = browser; const issues = []; let fatal = null;
try {
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => cdp.send(method, params, sessionId);
  cdp.on(m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') issues.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') issues.push('console.error: ' + m.params.args.map(a => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') issues.push('log: ' + m.params.entry.source + ' ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
  });
  await s('Page.enable'); await s('Runtime.enable'); await s('Log.enable'); await s('DOM.enable'); await s('Accessibility.enable');
  const evaluate = async expression => { const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
  const waitFor = async (expression, label, timeout = 15000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await evaluate(expression)) return true; await delay(80); } throw new Error('timeout waiting for ' + label); };
  const loaded = () => new Promise(resolve => cdp.on(m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') resolve(); }));
  const setFiles = async files => { const { root } = await s('DOM.getDocument', { depth: 1 }); const { nodeId } = await s('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-input' }); await s('DOM.setFileInputFiles', { files, nodeId }); };
  const pages = async () => (await cdp.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
  const snap = 'window.NezukoApp.snapshot()';
  const settled = (count, timeout = 30000) => waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&!x.viewLoading&&['done','error'].includes(x.messages.at(-1).status))(${snap})`, count + ' settled messages', timeout);
  const key = async (name, code, modifiers = 0) => { for (const type of ['keyDown', 'keyUp']) await s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers }); await delay(60); };
  const mouse = async (x, y, { button = 'left', modifiers = 0 } = {}) => {
    const buttons = { left: 1, middle: 4, right: 2 }[button];
    await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
    await s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount: 1, modifiers });
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1, modifiers });
    await delay(60);
  };
  const center = expr => evaluate(`(e=>{e.scrollIntoView({block:'center',inline:'nearest'});const r=e.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),w:r.width,h:r.height};})(${expr})`);
  // Thumbnails load lazily: after a conversation is re-rendered they have no size until scrolled into view and loaded.
  // A programmatic scroll does not stop "follow the latest reply" (only a user's wheel does), so a pending follow can
  // move the list after scrollIntoView; the click is only sent once the point really hits the target.
  const clickOn = async (expr, options) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await center(expr);
      await waitFor(`(e=>{const i=e.tagName==='IMG'?e:e.querySelector('img');const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&(!i||i.complete&&i.naturalWidth>0);})(${expr})`, 'visible target', 8000);
      await delay(120);
      const p = await center(expr);
      if (await evaluate(`(t=>!!t&&(${expr}).contains(t))(document.elementFromPoint(${p.x},${p.y}))`)) return mouse(p.x, p.y, options);
    }
    throw new Error('could not reach ' + expr);
  };
  // Scroll the conversation up the way a reader does (wheel), which stops following the latest reply.
  const readerScrollUp = async () => { const r = await evaluate(`(r=>({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}))(document.querySelector('#messages').getBoundingClientRect())`); await s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x, y: r.y, deltaX: 0, deltaY: -800 }); await delay(250); };
  const thumb = i => `document.querySelectorAll('.message.user')[0].querySelectorAll('a.message-image-link')[${i}]`;
  const stripButton = i => `document.querySelectorAll('#attachment-strip .attachment-preview')[${i}]`;
  const dialogOpen = `document.querySelector('#image-preview').open`;
  const previewImg = `document.querySelector('#image-preview .image-preview-image')`;
  const insideDialog = `document.querySelector('#image-preview').contains(document.activeElement)`;
  const caption = () => evaluate(`[document.querySelector('#image-preview-count').hidden?'':document.querySelector('#image-preview-count').textContent,document.querySelector('#image-preview-name').textContent]`);
  const imgReady = name => waitFor(`(i=>i.complete&&i.naturalWidth>0&&i.alt===${JSON.stringify(name)})(${previewImg})`, 'preview image ' + name);
  const focusBack = async expr => { await waitFor(`document.activeElement===${expr}`, 'focus back', 3000).catch(() => {}); return evaluate(`document.activeElement===${expr}`); };
  const where = () => evaluate(`({href:location.href,length:history.length})`);
  const geometry = () => evaluate(`(()=>{const q=s=>document.querySelector(s).getBoundingClientRect(),r=q('#image-preview .image-preview-image'),st=q('#image-preview-stage'),i=document.querySelector('#image-preview .image-preview-image');return {vw:document.documentElement.clientWidth,vh:innerHeight,img:{l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height},stage:{l:st.left,t:st.top,r:st.right,b:st.bottom,w:st.width,h:st.height},natural:{w:i.naturalWidth,h:i.naturalHeight}};})()`);
  const fits = g => g.img.l >= g.stage.l - 0.5 && g.img.r <= g.stage.r + 0.5 && g.img.t >= g.stage.t - 0.5 && g.img.b <= g.stage.b + 0.5 && g.img.l >= 0 && g.img.t >= 0 && g.img.r <= g.vw && g.img.b <= g.vh && Math.abs(g.img.w / g.img.h - g.natural.w / g.natural.h) < 0.01;
  const ax = async selector => { const { root } = await s('DOM.getDocument', { depth: 0 }); const { nodeId } = await s('DOM.querySelector', { nodeId: root.nodeId, selector }); const { nodes } = await s('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false }); const node = nodes.find(n => !n.ignored) || nodes[0]; return { role: node?.role?.value, name: node?.name?.value }; };

  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1;
  await waitFor(`${snap}.connection.ready===true`, 'connection ready');
  const start = await where();
  // Record, at the moment the dialog loses its open attribute, whether the page state was already cleared.
  await evaluate(`window.__closeStates=[];new MutationObserver(()=>{if(!document.querySelector('#image-preview').open)window.__closeStates.push(window.NezukoApp.snapshot().imagePreview===null);}).observe(document.querySelector('#image-preview'),{attributes:true,attributeFilter:['open']});true`);

  // 1. Pending strip: the thumbnails open the same preview, among the pending images only.
  await setFiles(images.map(image => image.path));
  await waitFor(`(x=>x.attachments.length===3&&x.uploading===0)(${snap})`, 'three uploads');
  await waitFor(`(l=>l.length===3&&[...l].every(i=>i.complete&&i.naturalWidth>0))(document.querySelectorAll('#attachment-strip img.attachment-thumb'))`, 'strip thumbnails');
  check('pending image thumbnails are buttons named for the preview', await evaluate(`[...document.querySelectorAll('#attachment-strip .attachment-preview')].map(b=>b.tagName+'|'+b.getAttribute('aria-label')).join(',')`) === 'BUTTON|查看大图：预览-宽图.png,BUTTON|查看大图：预览-竖图.png,BUTTON|查看大图：预览-小图.png');
  await clickOn(stripButton(1)); await waitFor(dialogOpen, 'preview from the strip');
  check('clicking a pending thumbnail opens the preview on that image', JSON.stringify(await caption()) === JSON.stringify(['2 / 3', '预览-竖图.png']) && await evaluate(`${snap}.imagePreview.source`) === 'pending');
  await key('ArrowRight', 39);
  check('arrows switch among the pending images', (await caption())[0] === '3 / 3');
  await clickOn(`document.querySelector('#image-preview-close')`); await waitFor(`!${dialogOpen}`, 'strip preview closed');
  check('closing returns focus to the pending thumbnail', await focusBack(stripButton(1)));

  // 2. Send the three images. The thumbnails stay links to the original, for modifier clicks.
  await evaluate(`window.NezukoApp.setDraft('请看这三张图');document.querySelector('#send').click();true`); await settled(2);
  await waitFor(`(l=>l.length===3&&[...l].every(i=>i.complete&&i.naturalWidth>0))(document.querySelectorAll('.message.user a.message-image-link img'))`, 'message thumbnails');
  check('message thumbnails are links to the original (opened with the login cookie, no token in the address) with a dialog hint and a zoom cursor', await evaluate(`[...document.querySelectorAll('.message.user a.message-image-link')].every(a=>a.target==='_blank'&&a.href.includes('/api/uploads/')&&!a.href.includes('?t=')&&a.getAttribute('aria-haspopup')==='dialog'&&getComputedStyle(a).cursor==='zoom-in')`));

  // 3. A plain mouse click opens the preview in this page: same address, same history, no new tab.
  const pagesBefore = await pages(), before = await where();
  await clickOn(thumb(0)); await waitFor(dialogOpen, 'preview open'); await imgReady('预览-宽图.png');
  await delay(800);
  const after = await where(), pagesAfter = await pages();
  check('a plain click opens the preview as a modal dialog with "1 / 3" and the file name', await evaluate(`document.querySelector('#image-preview').matches(':modal')`) && JSON.stringify(await caption()) === JSON.stringify(['1 / 3', '预览-宽图.png']));
  check('the page address and history stay the same', after.href === before.href && after.href === start.href && after.length === before.length, { before, after });
  check('no new tab or window is opened', pagesAfter.length === pagesBefore.length && !pagesAfter.some(t => t.url.includes('/api/uploads/')), pagesAfter.map(t => t.url));
  check('focus moves into the dialog', await evaluate(insideDialog));
  const axDialog = await ax('#image-preview'), axButtons = [];
  for (const selector of ['#image-preview-close', '#image-preview-prev', '#image-preview-next']) axButtons.push(await ax(selector));
  check('the dialog is announced as "图片预览" and every button has a Chinese name', axDialog.role === 'dialog' && axDialog.name === '图片预览' && JSON.stringify(axButtons.map(b => [b.role, b.name])) === JSON.stringify([['button', '关闭图片预览'], ['button', '上一张'], ['button', '下一张']]), { axDialog, axButtons });

  // 4. Large images fit the window whole; small ones keep their size. Arrows and buttons switch.
  const wide = await geometry();
  check('a large landscape image is scaled down to fit the window, whole and undistorted', fits(wide) && wide.natural.w === 1800 && wide.img.w < 1800 && (Math.abs(wide.img.w - wide.stage.w) <= 1 || Math.abs(wide.img.h - wide.stage.h) <= 1), wide);
  await key('ArrowRight', 39); await imgReady('预览-竖图.png');
  check('ArrowRight shows the next image with "2 / 3" and its name', JSON.stringify(await caption()) === JSON.stringify(['2 / 3', '预览-竖图.png']));
  const tall = await geometry();
  check('a tall image is scaled to the window height', fits(tall) && tall.img.h < 1500 && Math.abs(tall.img.h - tall.stage.h) <= 1, tall);
  await key('ArrowRight', 39); await imgReady('预览-小图.png');
  const small = await geometry();
  check('a small image is shown at its own size', fits(small) && small.img.w === 120 && small.img.h === 90, small);
  await key('ArrowRight', 39); check('after the last image comes the first', (await caption())[0] === '1 / 3');
  await key('ArrowLeft', 37); check('ArrowLeft goes back to the last', (await caption())[0] === '3 / 3');
  await clickOn(`document.querySelector('#image-preview-next')`); const next = (await caption())[0];
  await clickOn(`document.querySelector('#image-preview-prev')`); const previous = (await caption())[0];
  check('the next and previous buttons switch images', next === '1 / 3' && previous === '3 / 3', [next, previous]);
  check('focus stays inside the dialog while switching', await evaluate(insideDialog));
  await key('ArrowLeft', 37); await key('ArrowLeft', 37); await imgReady('预览-宽图.png');
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-preview-1280.png'), Buffer.from(shot1.data, 'base64'));

  // 5. Esc closes; focus returns to the thumbnail that opened the preview.
  await key('ArrowRight', 39); await key('Escape', 27); await waitFor(`!${dialogOpen}`, 'Esc closes');
  check('Esc closes the preview and focus returns to the thumbnail that opened it', await focusBack(thumb(0)) && await evaluate(`${snap}.imagePreview===null`));
  check('Esc clears the page state in the same moment the dialog closes', await evaluate(`window.__closeStates.at(-1)===true`), await evaluate(`window.__closeStates`));

  // 6. The close button.
  await clickOn(thumb(1)); await waitFor(dialogOpen, 'preview open again');
  check('the second thumbnail opens at "2 / 3"', (await caption())[0] === '2 / 3');
  await clickOn(`document.querySelector('#image-preview-close')`); await waitFor(`!${dialogOpen}`, 'close button');
  check('the close button closes it and focus returns to that thumbnail', await focusBack(thumb(1)));

  // 7. Enter on a focused thumbnail; clicks on the image; a click on the blank area. The character layer still hears the mouse.
  await evaluate(`${thumb(2)}.focus();true`); await key('Enter', 13); await waitFor(dialogOpen, 'Enter opens'); await imgReady('预览-小图.png');
  check('Enter on a focused thumbnail opens the preview too', (await caption())[0] === '3 / 3');
  await evaluate(`window.__moves=0;window.addEventListener('pointermove',()=>window.__moves++);window.__flowers=0;new MutationObserver(list=>{for(const m of list)for(const n of m.addedNodes)if(n.classList?.contains('touch-flower'))window.__flowers++;}).observe(document.querySelector('#interaction-effects'),{childList:true});true`);
  await clickOn(previewImg); await delay(300);
  check('clicking the image itself keeps the preview open', await evaluate(dialogOpen));
  const blank = await evaluate(`(()=>{const st=document.querySelector('#image-preview-stage').getBoundingClientRect(),x=Math.round(st.left+12),y=Math.round(st.top+12);return {x,y,hit:document.elementFromPoint(x,y)?.id||''};})()`);
  await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: blank.x + 40, y: blank.y + 30 }); await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: blank.x, y: blank.y }); await delay(60);
  check('pointer events over the preview still reach the page (character layer)', await evaluate('window.__moves') >= 2);
  await mouse(blank.x, blank.y); await waitFor(`!${dialogOpen}`, 'blank click closes');
  check('a click on the blank area closes it and focus returns to the thumbnail', blank.hit === 'image-preview-stage' && await focusBack(thumb(2)), blank);
  await delay(500);
  check('the closing click does not make a flower behind the preview', await evaluate('window.__flowers') === 0);
  const background = await evaluate(`(e=>e?(e.id||e.className||e.tagName):'')(document.elementFromPoint(1255,400))`);
  await mouse(1255, 400); await delay(600);
  check('control: a background click with the preview closed still makes a flower', await evaluate('window.__flowers') >= 1, background);

  // 8. Ctrl, Shift and middle clicks stay with the browser: the original opens in a new tab or window.
  for (const [label, options] of [['Ctrl', { modifiers: 2 }], ['Shift', { modifiers: 8 }], ['middle-button', { button: 'middle' }]]) {
    const known = new Set((await pages()).map(t => t.targetId));
    await clickOn(thumb(0), options);
    let opened = null; for (let i = 0; i < 60 && !opened; i++) { await delay(100); opened = (await pages()).find(t => !known.has(t.targetId) && t.url.includes('/api/uploads/')) || null; }
    const state = await evaluate(`({open:${dialogOpen},preview:${snap}.imagePreview,href:location.href})`);
    check(`${label} click opens the original in a new tab or window, not the preview`, !!opened && !state.open && state.preview === null && state.href === start.href, { opened: opened?.url?.replace(/t=[^&]+/, 't=…'), state });
    for (const t of (await pages()).filter(t => !known.has(t.targetId))) await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  }

  // 9. While a reply streams (new snapshots, re-rendered messages) and the list refreshes, the preview stays put.
  await evaluate(`window.NezukoApp.setDraft('LONG_SLOW 预览期间继续生成');document.querySelector('#send').click();true`);
  await waitFor(`(x=>x.messages.length===4&&x.responding&&x.messages[3].content.length>0)(${snap})`, 'long reply streaming', 20000);
  const list = await evaluate(`(r=>({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}))(document.querySelector('#messages').getBoundingClientRect())`);
  await s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: list.x, y: list.y, deltaX: 0, deltaY: -800 }); await delay(300);
  await clickOn(thumb(1)); await waitFor(dialogOpen, 'preview during streaming');
  const during0 = await evaluate(`({text:${snap}.messages[3].content.length,src:${previewImg}.src,index:${snap}.imagePreview.index})`);
  const lists0 = fixture.stats().api['GET /api/sessions'] || 0;
  await delay(4500);
  const during1 = await evaluate(`({text:${snap}.messages[3].content.length,src:${previewImg}.src,index:${snap}.imagePreview.index,open:${dialogOpen},inside:${insideDialog},responding:${snap}.responding,caption:document.querySelector('#image-preview-count').textContent})`);
  const lists1 = fixture.stats().api['GET /api/sessions'] || 0;
  check('while the reply streams and the list refreshes, the preview stays open on the same image with focus inside', during1.open && during1.inside && during1.responding && during1.index === during0.index && during1.src === during0.src && during1.caption === '2 / 3' && during1.text > during0.text && lists1 > lists0, { during0: { ...during0, src: undefined }, during1: { ...during1, src: undefined }, lists0, lists1 });
  await settled(4, 40000);
  check('the preview is still open after the reply finishes', await evaluate(`${dialogOpen}&&${snap}.imagePreview.index===1`));
  await key('Escape', 27); await waitFor(`!${dialogOpen}`, 'closed after streaming');
  check('after the reply, Esc still returns focus to the thumbnail', await focusBack(thumb(1)));

  // 10. Starting or switching conversations closes the preview.
  const firstId = await evaluate(`${snap}.sessionId`);
  await clickOn(thumb(0)); await waitFor(dialogOpen, 'open before a new conversation');
  await evaluate(`window.NezukoApp.newConversation();true`); await delay(300);
  check('starting a new conversation closes the preview', !(await evaluate(dialogOpen)) && await evaluate(`${snap}.imagePreview===null&&${snap}.messages.length===0`));
  await evaluate(`window.NezukoApp.setDraft('第二段对话');document.querySelector('#send').click();true`); await settled(2);
  const secondId = await evaluate(`${snap}.sessionId`);
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(firstId)})`);
  await waitFor(`(x=>x.sessionId===${JSON.stringify(firstId)}&&x.messages.length===4&&!x.viewLoading)(${snap})&&!!(${thumb(0)})`, 'back to the first conversation');
  await readerScrollUp(); await clickOn(thumb(0)); await waitFor(dialogOpen, 'open before switching away');
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(secondId)})`); await waitFor(`(x=>x.sessionId===${JSON.stringify(secondId)}&&!x.viewLoading)(${snap})`, 'switched');
  check('switching to another conversation closes the preview', !(await evaluate(dialogOpen)) && await evaluate(`${snap}.imagePreview===null`));

  // 11. The × on a pending image only removes it.
  await setFiles([extraPath]); await waitFor(`(x=>x.attachments.length===1&&x.uploading===0)(${snap})`, 'extra upload');
  await waitFor(`!!document.querySelector('#attachment-strip .attachment-preview')`, 'extra thumbnail');
  await clickOn(`document.querySelector('#attachment-strip .attachment-remove')`); await waitFor(`${snap}.attachments.length===0`, 'removed');
  check('the × on a pending image removes it without opening the preview', !(await evaluate(dialogOpen)) && await evaluate(`${snap}.imagePreview===null&&document.querySelector('#attachment-strip').hidden`));

  // 12. Reduced motion: no fade. Otherwise a short fade.
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(firstId)})`);
  await waitFor(`(x=>x.sessionId===${JSON.stringify(firstId)}&&!x.viewLoading)(${snap})&&!!(${thumb(0)})`, 'first conversation again');
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await readerScrollUp(); await clickOn(thumb(0)); await waitFor(dialogOpen, 'open with reduced motion');
  const reduced = await evaluate(`[getComputedStyle(document.querySelector('#image-preview')).animationName,getComputedStyle(document.querySelector('#image-preview'),'::backdrop').animationName]`);
  await key('Escape', 27); await waitFor(`!${dialogOpen}`, 'closed');
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await clickOn(thumb(0)); await waitFor(dialogOpen, 'open with motion');
  const moving = await evaluate(`[getComputedStyle(document.querySelector('#image-preview')).animationName,getComputedStyle(document.querySelector('#image-preview'),'::backdrop').animationName]`);
  check('with "reduce motion" the preview appears without animation; otherwise with a short fade', reduced.join() === 'none,none' && moving.join() === 'image-preview-in,image-preview-in', { reduced, moving });
  await key('Escape', 27); await waitFor(`!${dialogOpen}`, 'closed');

  // 13. 390 px phone width.
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  await clickOn(thumb(0)); await waitFor(dialogOpen, 'open on a phone'); await imgReady('预览-宽图.png');
  const phone = await evaluate(`(()=>{const q=s=>document.querySelector(s).getBoundingClientRect(),d=q('#image-preview'),i=q('#image-preview .image-preview-image'),st=q('#image-preview-stage'),bar=q('#image-preview-bar'),dialog=document.querySelector('#image-preview');return {vw:document.documentElement.clientWidth,vh:innerHeight,dialog:[d.left,d.top,d.width,d.height],img:[i.left,i.top,i.right,i.bottom],stage:[st.left,st.top,st.right,st.bottom],bar:bar.right,buttons:['#image-preview-close','#image-preview-prev','#image-preview-next'].map(q).map(r=>[Math.round(r.width),Math.round(r.height),Math.round(r.top)]),docScroll:document.documentElement.scrollWidth,bodyScroll:document.body.scrollWidth,dialogScroll:dialog.scrollWidth,dialogClient:dialog.clientWidth};})()`);
  const inside = phone.img[0] >= 0 && phone.img[2] <= phone.vw && phone.img[1] >= 0 && phone.img[3] <= phone.vh && phone.img[0] >= phone.stage[0] - 0.5 && phone.img[2] <= phone.stage[2] + 0.5 && phone.img[1] >= phone.stage[1] - 0.5 && phone.img[3] <= phone.stage[3] + 0.5;
  check('390px: the preview fills the screen and the image stays inside it', phone.vw === 390 && phone.dialog[0] === 0 && phone.dialog[2] === 390 && inside && phone.bar <= 390, phone);
  check('390px: every button is at least 32px and the switch buttons sit below the image', phone.buttons.every(([w, h]) => w >= 32 && h >= 32) && phone.buttons[1][2] >= phone.stage[3] && phone.buttons[2][2] >= phone.stage[3], phone.buttons);
  check('390px: no horizontal scrolling', phone.docScroll <= phone.vw && phone.bodyScroll <= phone.vw && phone.dialogScroll <= phone.dialogClient, phone);
  await delay(200); const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-preview-390.png'), Buffer.from(shot2.data, 'base64'));
  await key('ArrowRight', 39); await imgReady('预览-竖图.png');
  const phoneTall = await geometry(); check('390px: a tall image also fits', fits(phoneTall), phoneTall);
  await clickOn(`document.querySelector('#image-preview-close')`); await waitFor(`!${dialogOpen}`, 'phone close');
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);

  // 14. Deleting the conversation while previewing closes it.
  await clickOn(thumb(0)); await waitFor(dialogOpen, 'open before delete');
  await evaluate(`window.NezukoApp.deleteConversation(${JSON.stringify(firstId)}).then(()=>true)`); await delay(300);
  check('deleting the conversation closes the preview', !(await evaluate(dialogOpen)) && await evaluate(`${snap}.imagePreview===null&&${snap}.sessionId!==${JSON.stringify(firstId)}`));
  const finalPages = await pages();
  check('no stray tabs are left and the page never navigated', !finalPages.some(t => t.url.includes('/api/uploads/')) && (await where()).href === start.href, finalPages.map(t => t.url));

  const closeStates = await evaluate(`window.__closeStates`);
  check('every close (Esc, button, blank click, switching, deleting) cleared the page state as the dialog closed', closeStates.length === 11 && closeStates.every(Boolean), closeStates);
  check('no console errors, exceptions or failed resources', issues.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  await writeFile(path.join(out, 'browser-result.json'), JSON.stringify({ tool: 'headless Chrome via CDP + test/ui-acceptance-fixture.mjs (mock model)', realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks }, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
