// 给模型看的小图（app.js 的 smallImageOf）的浏览器验收：无头 Chrome + ui-acceptance-fixture（模拟模型），不调用真实接口，不碰桌面数据。
// 在页面里画一张 4000×3000 的“照片”（JPEG）、一张 3000×3000 带透明的 PNG、一张 2560×1600 的“截图”（PNG）和一张 96×96 的小图，贴进输入框上传，核对：
// 大图另传了一份小图（长边不超过 2048；照片不超过约 200 万像素、截图和画放宽到约 320 万；比例不变；照片存成 JPEG，带透明的存成 PNG），小图片不另传；
// 消息里显示的还是原图；交给模型的是小图，
// 比原图小得多；重新生成也交小图；第五条消息起，第一条里的图换成“这里发过一张图片《名字》……”；删掉对话时原图和小图都删掉。
// 用法：npm run acceptance -- image-downscale。最后一行输出 {"checks":N,"failed":0}。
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
    // 删掉对话以后去取那两个文件，回 404 是这里故意的，不算页面出错。
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !(/\b404\b/.test(m.params.entry.text) && /\/api\/uploads\//.test(m.params.entry.url || ''))) issues.push('log: ' + m.params.entry.source + ' ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
  });
  await s('Page.enable'); await s('Runtime.enable'); await s('Log.enable');
  const evaluate = async expression => { const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
  const waitFor = async (expression, label, timeout = 20000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await evaluate(expression)) return true; await delay(100); } throw new Error('timeout waiting for ' + label); };
  const loaded = () => new Promise(resolve => cdp.on(m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') resolve(); }));
  const snap = 'window.NezukoApp.snapshot()';
  const settled = count => waitFor(`(s=>s.messages.length===${count}&&!s.responding&&!s.remoteBusy&&['done','error'].includes(s.messages.at(-1).status))(${snap})`, `run settled with ${count} messages`, 30000);
  const upstream = () => fixture.stats().upstream.filter(record => record.kind !== 'SUMMARY');
  // 在页面里画一张图（canvas），贴进输入框（和粘贴截图一样走 addFiles）。
  const paste = (name, { width, height, type, alpha = false }) => evaluate(`(async()=>{
    const c=document.createElement('canvas');c.width=${width};c.height=${height};const x=c.getContext('2d');
    if(!${alpha}){x.fillStyle='#7aa6d8';x.fillRect(0,0,c.width,c.height);}
    const g=x.createLinearGradient(0,0,c.width,c.height);g.addColorStop(0,'rgba(240,180,200,${alpha ? 0.5 : 1})');g.addColorStop(1,'rgba(60,90,40,${alpha ? 0.2 : 1})');x.fillStyle=g;x.fillRect(0,0,c.width,c.height);
    for(let i=0;i<500;i++){x.fillStyle='hsla('+(i*37%360)+',70%,60%,0.6)';x.beginPath();x.arc((i*7919)%c.width,(i*104729)%c.height,20+(i%60),0,7);x.fill();}
    x.fillStyle='#fff';x.font='48px sans-serif';x.fillText('月下小屋 · 门牌 128 号',c.width*0.3,c.height*0.5);
    const blob=await new Promise(r=>c.toBlob(r,${JSON.stringify(type)},0.92));const file=new File([blob],${JSON.stringify(name)},{type:${JSON.stringify(type)}});
    const dt=new DataTransfer();dt.items.add(file);document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));return blob.size;})()`);
  // 上传文件的大小和尺寸（经页面的登录 cookie 取，不用浏览器缓存：上传文件带着一天的缓存）；不在了是 null。
  const measure = id => evaluate(`(async()=>{const r=await fetch('/api/uploads/'+${JSON.stringify(id)},{cache:'no-store'});if(!r.ok)return null;const blob=await r.blob();const bitmap=await createImageBitmap(blob);const size={bytes:blob.size,type:blob.type,width:bitmap.width,height:bitmap.height};bitmap.close();return size;})()`);
  const base64Length = bytes => Math.ceil(bytes / 3) * 4;

  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1;
  await waitFor(`${snap}.connection.ready===true`, 'connection ready');

  // 1. 一张 4000×3000 的照片：另传一份小图。
  const photoBytes = await paste('手机照片.jpg', { width: 4000, height: 3000, type: 'image/jpeg' });
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'photo uploaded');
  const photo = (await evaluate(`${snap}.attachments`))[0];
  check('a big photo gets a small copy for the model, remembered on the attachment', /^[a-f0-9]{64}\.jpg$/.test(photo.id) && /^[a-f0-9]{64}\.jpg$/.test(photo.modelId || '') && photo.modelId !== photo.id, photo);
  const [big, small] = [await measure(photo.id), await measure(photo.modelId)];
  check('the original is kept as it is', big?.width === 4000 && big?.height === 3000 && big.bytes === photoBytes, big);
  check('the small copy is a JPEG within 2048 px and about 2 megapixels, same shape', small?.type === 'image/jpeg' && Math.max(small.width, small.height) <= 2048 && small.width * small.height <= 2000000 && Math.abs(small.width / small.height - 4 / 3) < 0.01, small);
  check('the small copy is much lighter', small.bytes < big.bytes / 2, { small: small.bytes, big: big.bytes });

  // 2. 带透明的大 PNG：小图也是 PNG；本来就小的图不另传。
  await evaluate(`document.querySelectorAll('#attachment-strip .attachment-remove').forEach(b=>b.click());true`);
  await paste('透明贴纸.png', { width: 3000, height: 3000, type: 'image/png', alpha: true });
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'transparent png uploaded');
  const sticker = (await evaluate(`${snap}.attachments`))[0], stickerSmall = sticker.modelId ? await measure(sticker.modelId) : null;
  check('a big transparent PNG gets a small PNG within 2048 px and about 3.2 megapixels', /\.png$/.test(sticker.modelId || '') && stickerSmall?.type === 'image/png' && stickerSmall.width <= 2048 && stickerSmall.width * stickerSmall.height <= 3200000 && stickerSmall.width === stickerSmall.height, { sticker, stickerSmall });
  await evaluate(`document.querySelectorAll('#attachment-strip .attachment-remove').forEach(b=>b.click());true`);
  await paste('截图.png', { width: 2560, height: 1600, type: 'image/png' });
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'screenshot uploaded');
  const screen = (await evaluate(`${snap}.attachments`))[0], screenSmall = screen.modelId ? await measure(screen.modelId) : null;
  check('a 2560×1600 screenshot only shrinks to 2048 wide, so small text stays readable', screenSmall?.width === 2048 && screenSmall?.height === 1280, { screen, screenSmall });
  await evaluate(`document.querySelectorAll('#attachment-strip .attachment-remove').forEach(b=>b.click());true`);
  await paste('小图标.png', { width: 96, height: 96, type: 'image/png' });
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'small png uploaded');
  check('a small picture is not copied', !(await evaluate(`${snap}.attachments`))[0].modelId);
  await evaluate(`document.querySelectorAll('#attachment-strip .attachment-remove').forEach(b=>b.click());true`);

  // 3. 发出去：消息里显示原图，交给模型的是小图。
  await paste('手机照片.jpg', { width: 4000, height: 3000, type: 'image/jpeg' });
  await waitFor(`(s=>s.attachments.length===1&&s.uploading===0)(${snap})`, 'photo uploaded again');
  check('the same photo uploaded again is the same two files', (await evaluate(`${snap}.attachments`))[0].modelId === photo.modelId);
  await evaluate(`window.NezukoApp.setDraft('看看这张照片');window.NezukoApp.send();true`); await settled(2);
  let sent = upstream().at(-1);
  check('the model gets the small copy, not the original', sent.images.length === 1 && sent.images[0] === base64Length(small.bytes) && sent.images[0] < base64Length(big.bytes) / 2, { sent: sent.images, small: base64Length(small.bytes), big: base64Length(big.bytes) });
  const shown = await evaluate(`[...document.querySelectorAll('.message.user img')].map(img=>img.getAttribute('src'))`);
  check('the message shows the original', shown.length === 1 && shown[0].includes(photo.id) && !shown[0].includes(photo.modelId), shown);
  const stored = await evaluate(`${snap}.messages[0].structuredContent.find(b=>b.type==='attachment')`);
  check('the message remembers which small copy belongs to it', stored?.ref === 'upload:' + photo.id && stored?.modelRef === 'upload:' + photo.modelId, stored);

  // 4. 重新生成：还是交小图。
  const assistantId = await evaluate(`${snap}.messages[1].id`);
  await evaluate(`window.NezukoApp.regenerate(${JSON.stringify(assistantId)});true`); await delay(300); await settled(2);
  sent = upstream().at(-1);
  check('regenerating sends the small copy again', sent.images.length === 1 && sent.images[0] === base64Length(small.bytes), sent.images);

  // 5. 第五条消息起，第一条里的图换成一句话（默认最近 4 条）。
  for (const [index, text] of ['第二条', '第三条', '第四条'].entries()) { await evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});window.NezukoApp.send();true`); await settled(4 + index * 2); }
  check('up to the fourth message the photo is still sent', upstream().at(-1).images.length === 1, upstream().at(-1).images);
  await evaluate(`window.NezukoApp.setDraft('第五条');window.NezukoApp.send();true`); await settled(10);
  sent = upstream().at(-1);
  check('from the fifth message the photo becomes one sentence with its name', sent.images.length === 0 && sent.gone.length === 1 && sent.gone[0] === '《手机照片.jpg》', { images: sent.images, gone: sent.gone });

  // 6. 删掉对话：原图和小图都删掉。
  const conversation = await evaluate(`${snap}.sessionId`);
  await evaluate(`window.NezukoApp.deleteConversation(${JSON.stringify(conversation)}).then(()=>true,()=>false)`);
  await waitFor(`fetch('/api/uploads/'+${JSON.stringify(photo.modelId)},{cache:'no-store'}).then(r=>r.status===404)`, 'small copy removed');
  check('deleting the conversation removes both files', !(await measure(photo.id)) && !(await measure(photo.modelId)));

  const shot = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-1280.png'), Buffer.from(shot.data, 'base64'));
  check('no console errors or exceptions', issues.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} finally {
  await browser.close();
  await fixture.close();
}
await writeFile(path.join(out, 'browser-report.json'), JSON.stringify({ tool: 'headless Chrome via CDP + test/ui-acceptance-fixture.mjs (mock model)', realApiRequests: 0, checks: checks.length, failed: failures, issues, results: checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures, consoleErrors: issues.length }));
process.exit(failures ? 1 : 0);
