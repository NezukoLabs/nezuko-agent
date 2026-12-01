// Headless Chrome (CDP) acceptance: “她画的画”, the fifth page of her notebook. The fixture's history holds drawings made before
// (test/drawing-seed.mjs: two in one reply, a tall one, thirty more over ten days, plus one that failed and one whose file is gone).
// At 1280 the page lists them newest first, grouped by day, three to a row, the failed and missing ones left out, 30 at first with
// “再往前翻翻” for the rest; switching between the five pages keeps the notebook's size; a thumbnail opens the in-page preview and the
// arrow keys go through the whole album (the pages not read yet are read in); Esc closes it back onto the notebook; “下载” saves the
// file; “去看看” closes the notebook and opens that conversation with that reply in view, lit up. No model request is made for any of
// it. At 390px the same with two to a row, the five tabs fit, the buttons move through the album. With nothing drawn yet the page
// says so in each persona's words, at the same notebook size. No console errors or warnings.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- drawings (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const pad = value => String(value).padStart(2, '0');
const at = (date, time) => new Date(`${date}T${time}:00`).getTime();
// 9 月 1 日到 10 日每天三张（第 1 到 30 张），11 日那张的文件丢了，12 日那张没画成，14 日一张竖的，15 日一条回复里画了两张。
const DRAWINGS = [
  ...Array.from({ length: 30 }, (_, n) => ({ title: `第 ${n + 1} 张画`, at: at(`2026-09-${pad(1 + Math.floor(n / 3))}`, `${pad(9 + n % 3 * 4)}:${pad(n)}`), prompt: `第 ${n + 1} 张：月光下的小木屋，水彩`, hue: n })),
  { title: '文件丢了', at: at('2026-09-11', '20:00'), prompt: '文件丢了的那张', missing: true, hue: 31 },
  { title: '没画成', at: at('2026-09-12', '20:00'), prompt: '没画成的那张', status: 'error' },
  { title: '画一棵樱花树', at: at('2026-09-14', '21:00'), prompt: '一棵很高的樱花树，竖着的', shape: 'portrait', hue: 40 },
  { title: '两张画', at: at('2026-09-15', '20:30'), prompt: '海边的灯塔，夜里', group: 'pair', hue: 41 },
  { title: '两张画', at: at('2026-09-15', '20:30'), prompt: '灯塔旁边的小猫', group: 'pair', hue: 42 },
];
// 日记和开场问候关掉：翻开小本子时不补写日记、新对话不打招呼，这样能数清楚这一页一个模型请求都没有。
const QUIET = 'DIARY=off\nGREETING=off';
const MODEL_COUNTS = ['upstreamCount', 'memoryCount', 'greetingCount', 'diaryCount', 'goodnightCount', 'reminderCount', 'onboardingCount', 'recentCount', 'lifeCount', 'weekCount', 'speechCount', 'listenCount'];
const modelCalls = fixture => { const stats = fixture.stats(); return MODEL_COUNTS.reduce((sum, key) => sum + (stats[key] || 0), 0); };
const reads = fixture => fixture.stats().api['GET /api/drawings'] || 0;
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const click = (page, selector) => page.evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node)return false;node.click();return true;})()`);
const KEYS = { ArrowLeft: 37, ArrowRight: 39, Escape: 27 };
const key = async (page, name) => { for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: KEYS[name], nativeVirtualKeyCode: KEYS[name] }); await delay(120); };
const box = page => page.evaluate(`(()=>{const r=document.querySelector('#notebook').getBoundingClientRect();return [Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)].join(',');})()`);
const waitDrawings = page => page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading&&${snap}.notebook.drawings.loaded&&!${snap}.notebook.drawings.loading`, 'drawings loaded', 15000).then(() => delay(150));
// 这一页现在的样子：分组、每张的描述、几列、都在纸里、纸不横着滚、小图是方的、懒加载。
const PAGE = `(()=>{const d=${snap}.notebook.drawings,paper=document.querySelector('.notebook-paper'),p=paper.getBoundingClientRect();
  const cards=[...document.querySelectorAll('#drawings-list .drawing-card')],rects=cards.map(n=>n.getBoundingClientRect()),thumbs=[...document.querySelectorAll('#drawings-list .drawing-thumb')].map(n=>n.getBoundingClientRect());
  const columns=Math.max(0,...rects.map(r=>rects.filter(q=>Math.abs(q.top-r.top)<8).length));
  return {count:d.count,total:d.total,more:d.more,note:document.querySelector('#drawings-note').textContent,moreShown:!document.querySelector('#drawings-more').hidden,listShown:!document.querySelector('#drawings-list').hidden,
    days:[...document.querySelectorAll('#drawings-list .drawings-day')].map(day=>[day.querySelector('.drawings-date').textContent,day.querySelectorAll('.drawing-card').length]),
    words:[...document.querySelectorAll('#drawings-list .drawing-words')].map(n=>n.textContent),columns,
    inside:rects.every(r=>r.left>=p.left-1&&r.right<=p.right+1),sideways:paper.scrollWidth>paper.clientWidth,
    square:thumbs.every(r=>Math.abs(r.width-r.height)<=2),lazy:[...document.querySelectorAll('#drawings-list .drawing-thumb img')].every(img=>img.loading==='lazy'),
    actions:cards.slice(0,1).map(card=>[...card.querySelectorAll('.drawing-actions > *')].map(n=>n.textContent))[0]||[]};})()`;
const PREVIEW = `(()=>{const p=${snap}.imagePreview,img=document.querySelector('#image-preview-stage img');return p?{source:p.source,index:p.index,count:p.count,id:p.id,name:document.querySelector('#image-preview-name').textContent,counter:document.querySelector('#image-preview-count').textContent,src:img?.getAttribute('src')||'',open:document.querySelector('#image-preview').open,notebook:document.querySelector('#notebook').open}:null;})()`;
const loadedImage = page => page.waitFor(`(()=>{const img=document.querySelector('#image-preview-stage img');return !!img&&img.complete&&img.naturalWidth>0;})()`, 'preview image loaded', 8000).then(() => true, () => false);

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture({ configExtra: QUIET, drawings: DRAWINGS }); fixtures.push(fixture); await fixture.signIn(cdp);
  const made = fixture.drawn, byPrompt = prompt => made.find(item => item.prompt === prompt);
  check('the fixture holds the drawings made before (one failed, one whose file is gone)', made.length === DRAWINGS.length && made.filter(item => item.id).length === DRAWINGS.length - 1, made.length);
  let page = await ready(cdp, fixture.url);
  await delay(500);
  const calls0 = modelCalls(fixture), reads0 = reads(fixture);

  // 1. Open the notebook on the diary, then turn to 她画的画.
  await page.evaluate(`window.NezukoApp.openNotebook('diary').then(()=>true)`);
  await page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading`, 'notebook open', 15000);
  const diaryBox = await box(page);
  check('opening the notebook on another page does not read the drawings yet', reads(fixture) === reads0);
  await click(page, '#notebook-tab-drawings'); await waitDrawings(page);
  await page.waitFor(`(()=>{const img=document.querySelector('#drawings-list .drawing-thumb img');return !!img&&img.complete&&img.naturalWidth>0;})()`, 'first thumbnail', 8000).catch(() => {});
  let view = await page.evaluate(PAGE);
  check('1280: the page lists 30 of the 33 drawings first, with 再往前翻翻 for the rest', view.count === 30 && view.total === 33 && view.more && view.moreShown && view.listShown && view.note === '', view);
  check('1280: newest first: the two from one reply (the later one first), the tall one, then the days before', JSON.stringify(view.words.slice(0, 4)) === JSON.stringify(['灯塔旁边的小猫', '海边的灯塔，夜里', '一棵很高的樱花树，竖着的', '第 30 张：月光下的小木屋，水彩']), view.words.slice(0, 4));
  check('1280: grouped by day, each with its date', view.days.length === 11 && JSON.stringify(view.days.slice(0, 3)) === JSON.stringify([['9月15日 星期二', 2], ['9月14日 星期一', 1], ['9月10日 星期四', 3]]) && view.days.at(-1)[0] === '9月2日 星期三', view.days);
  check('1280: the one that failed and the one whose file is gone are not there', !view.words.some(text => /没画成|文件丢了/.test(text)));
  check('1280: three to a row, all inside the paper, square thumbnails loaded lazily; the paper does not scroll sideways', view.columns === 3 && view.inside && !view.sideways && view.square && view.lazy, view);
  check('1280: each drawing has 去看看 and 下载', JSON.stringify(view.actions) === JSON.stringify(['去看看', '下载']), view.actions);
  check('1280: the first thumbnail has loaded', await page.evaluate(`(()=>{const img=document.querySelector('#drawings-list .drawing-thumb img');return img.complete&&img.naturalWidth>0;})()`));
  await shot(page, 'drawings-1280.png');
  // 2. The five pages keep the notebook's size, full of drawings or not; turning back does not read again.
  const sizes = [diaryBox];
  for (const name of ['memory', 'reminders', 'moments', 'drawings', 'diary', 'drawings']) { await click(page, `#notebook-tab-${name}`); await delay(200); sizes.push(await box(page)); }
  check('1280: switching between the five pages keeps the notebook in the same place at the same size', new Set(sizes).size === 1, sizes);
  check('1280: turning back to the page in the same opening does not read it again', reads(fixture) === reads0 + 1, reads(fixture) - reads0);
  // 3. 再往前翻翻 reads the next page in.
  await click(page, '#drawings-more');
  await page.waitFor(`${snap}.notebook.drawings.count===33&&!${snap}.notebook.drawings.loading`, 'the rest read', 10000).catch(() => {});
  view = await page.evaluate(PAGE);
  check('1280: 再往前翻翻 reads in the rest (9月1日 at the end) and goes away', view.count === 33 && !view.more && !view.moreShown && JSON.stringify(view.days.at(-1)) === JSON.stringify(['9月1日 星期二', 3]), { count: view.count, last: view.days.at(-1), more: view.moreShown });
  // 4. The album preview: from the second drawing, through the whole album with the arrow keys; Esc goes back to the notebook.
  // 关掉再翻开：又只读了第一页，大图要自己把后面的接着读进来。
  await click(page, '#close-notebook'); await delay(200);
  await page.evaluate(`window.NezukoApp.openNotebook('drawings').then(()=>true)`); await waitDrawings(page);
  check('1280: opened again, the page is read again from the first 30', (await page.evaluate(`${snap}.notebook.drawings.count`)) === 30 && reads(fixture) === reads0 + 3, reads(fixture) - reads0);
  await page.evaluate(`document.querySelectorAll('#drawings-list .drawing-thumb')[1].click();true`);
  await page.waitFor(`document.querySelector('#image-preview').open&&${snap}.imagePreview?.source==='album'&&${snap}.imagePreview.count===33`, 'the whole album in the preview', 15000).catch(() => {});
  let preview = await page.evaluate(PREVIEW);
  const lighthouse = byPrompt('海边的灯塔，夜里'), oldest = byPrompt('第 1 张：月光下的小木屋，水彩'), kitten = byPrompt('灯塔旁边的小猫');
  check('1280: a thumbnail opens the in-page preview on that drawing, over the notebook, with the whole album in it', !!preview && preview.open && preview.notebook && preview.index === 1 && preview.count === 33 && preview.id === lighthouse.id && preview.src === '/api/uploads/' + lighthouse.id && preview.name === '9月15日 星期二 · 海边的灯塔，夜里' && preview.counter === '2 / 33', preview);
  check('1280: the picture shows', await loadedImage(page));
  await delay(400); await shot(page, 'album-preview-1280.png');
  await key(page, 'ArrowLeft'); preview = await page.evaluate(PREVIEW);
  check('1280: ← goes to the newer one', preview.index === 0 && preview.id === kitten.id, preview);
  await key(page, 'ArrowLeft'); preview = await page.evaluate(PREVIEW);
  check('1280: ← from the first goes round to the oldest drawing, read in from the next page', preview.index === 32 && preview.id === oldest.id && preview.counter === '33 / 33' && preview.name.startsWith('9月1日 星期二 · 第 1 张'), preview);
  check('1280: the oldest picture shows', await loadedImage(page));
  await key(page, 'ArrowRight'); preview = await page.evaluate(PREVIEW);
  check('1280: → from the last goes round to the first', preview.index === 0 && preview.id === kitten.id, preview);
  await key(page, 'Escape');
  await page.waitFor(`!document.querySelector('#image-preview').open`, 'preview closed', 5000).catch(() => {});
  const back = await page.evaluate(`({notebook:document.querySelector('#notebook').open,preview:${snap}.imagePreview,focus:document.activeElement?.className||'',id:document.activeElement?.dataset?.id||'',count:${snap}.notebook.drawings.count})`);
  check('1280: Esc closes the preview back onto the notebook, on the thumbnail it was opened from', back.notebook && back.preview === null && back.focus === 'drawing-thumb' && back.id === lighthouse.id && back.count === 33, back);
  // 5. 下载 saves the picture under her name for it.
  const downloads = path.join(outDir, 'downloads'); await mkdir(downloads, { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  const link = await page.evaluate(`(()=>{const a=[...document.querySelectorAll('#drawings-list .drawing-download')][0];return {href:a.getAttribute('href'),name:a.getAttribute('download')};})()`);
  check('1280: 下载 points at the picture, named for her drawing and its day', link.href === '/api/uploads/' + kitten.id && link.name === '祢豆子的画-2026-09-15.png', link);
  await page.evaluate(`document.querySelector('#drawings-list .drawing-download').click();true`);
  let saved = [];
  for (let n = 0; n < 50 && !saved.includes(link.name); n++) { await delay(100); saved = await readdir(downloads); }
  const bytes = saved.includes(link.name) ? await readFile(path.join(downloads, link.name)) : Buffer.alloc(0);
  check('1280: clicking 下载 saves that PNG', bytes.length > 100 && bytes.subarray(1, 4).toString('latin1') === 'PNG', { saved, bytes: bytes.length });
  // 6. 去看看: the notebook closes and that conversation opens with the reply in view, lit up, the drawing in it.
  const tallOne = byPrompt('一棵很高的樱花树，竖着的');
  await page.evaluate(`[...document.querySelectorAll('#drawings-list .drawing-card')].find(card=>card.dataset.id===${JSON.stringify(tallOne.id)}).querySelector('.drawing-open').click();true`);
  await page.waitFor(`!document.querySelector('#notebook').open&&${snap}.sessionId===${JSON.stringify(tallOne.conversationId)}&&!${snap}.viewLoading&&!!document.querySelector('[data-message-id=${JSON.stringify(tallOne.messageId)}]')`, 'the conversation opened', 10000).catch(() => {});
  const reveal = await page.evaluate(`(()=>{const node=document.querySelector('[data-message-id=${JSON.stringify(tallOne.messageId)}]');if(!node)return null;const r=node.getBoundingClientRect(),list=document.querySelector('#messages').getBoundingClientRect();return {revealed:node.classList.contains('revealed'),top:r.top,bottom:r.bottom,height:innerHeight,listTop:list.top,listBottom:list.bottom,drawing:!!node.querySelector('.drawing-link[data-id=${JSON.stringify(tallOne.id)}]'),title:${snap}.messages.length};})()`);
  check('1280: 去看看 closes the notebook and opens that conversation', !!reveal, reveal);
  check('1280: that reply is in view and lit up, with the drawing in it', !!reveal && reveal.revealed && reveal.drawing && reveal.bottom > Math.max(0, reveal.listTop) && reveal.top < Math.min(reveal.height, reveal.listBottom), reveal);
  await delay(400); await shot(page, 'revealed-1280.png');
  await delay(2700);
  check('1280: the light goes out again after a moment', await page.evaluate(`!document.querySelector('[data-message-id=${JSON.stringify(tallOne.messageId)}]').classList.contains('revealed')`));
  check('1280: no model request for any of it', modelCalls(fixture) === calls0, { before: calls0, after: modelCalls(fixture) });
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 7. Phone, 390px: two to a row, the five tabs fit, the notebook keeps its size, the buttons move through the album, 去看看 works.
  page = await ready(cdp, fixture.url, { width: 390, height: 844, mobile: true });
  await page.evaluate(`window.NezukoApp.openNotebook('diary').then(()=>true)`);
  await page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading`, 'phone notebook open', 15000);
  const phoneBox = await box(page);
  await click(page, '#notebook-tab-drawings'); await waitDrawings(page);
  view = await page.evaluate(PAGE);
  check('390px: two to a row, all inside the paper, which does not scroll sideways', view.count === 30 && view.columns === 2 && view.inside && !view.sideways && view.square, view);
  const tabs = await page.evaluate(`(()=>{const bar=document.querySelector('.notebook-tabs'),d=document.querySelector('#notebook').getBoundingClientRect(),list=[...bar.querySelectorAll('.notebook-tab')].map(n=>n.getBoundingClientRect());return {count:list.length,rows:new Set(list.map(r=>Math.round(r.top))).size,left:Math.round(Math.min(...list.map(r=>r.left))),right:Math.round(Math.max(...list.map(r=>r.right))),dialogLeft:Math.round(d.left),dialogRight:Math.round(d.right),scroll:bar.scrollWidth,client:bar.clientWidth,page:document.documentElement.scrollWidth<=document.documentElement.clientWidth};})()`);
  check('390px: the five tabs fit in one row inside the notebook, nothing scrolls sideways', tabs.count === 5 && tabs.rows === 1 && tabs.left >= tabs.dialogLeft && tabs.right <= tabs.dialogRight && tabs.scroll <= tabs.client && tabs.page, tabs);
  const phoneSizes = [phoneBox];
  for (const name of ['memory', 'reminders', 'moments', 'drawings']) { await click(page, `#notebook-tab-${name}`); await delay(200); phoneSizes.push(await box(page)); }
  check('390px: switching between the five pages keeps the notebook in the same place at the same size', new Set(phoneSizes).size === 1, phoneSizes);
  await shot(page, 'drawings-390.png');
  await page.evaluate(`document.querySelector('#drawings-list .drawing-thumb').click();true`);
  await page.waitFor(`document.querySelector('#image-preview').open&&${snap}.imagePreview?.count===33`, 'phone album', 15000).catch(() => {});
  await click(page, '#image-preview-next'); await delay(150);
  preview = await page.evaluate(PREVIEW);
  check('390px: the preview’s buttons move through the album', !!preview && preview.index === 1 && preview.id === lighthouse.id && preview.counter === '2 / 33', preview);
  await click(page, '#image-preview-prev'); await click(page, '#image-preview-prev'); await delay(150);
  preview = await page.evaluate(PREVIEW);
  check('390px: ‹ from the first goes round to the oldest', !!preview && preview.index === 32 && preview.id === oldest.id, preview);
  check('390px: the picture shows', await loadedImage(page));
  await delay(400); await shot(page, 'album-preview-390.png');
  await click(page, '#image-preview-close'); await delay(200);
  await page.evaluate(`document.querySelector('#drawings-list .drawing-open').click();true`);
  await page.waitFor(`!document.querySelector('#notebook').open&&${snap}.sessionId===${JSON.stringify(kitten.conversationId)}&&!!document.querySelector('[data-message-id=${JSON.stringify(kitten.messageId)}].revealed')`, 'phone 去看看', 10000).then(() => true, () => false)
    .then(ok => check('390px: 去看看 opens that conversation with the reply lit up', ok));
  check('390px: no model request for any of it', modelCalls(fixture) === calls0, { before: calls0, after: modelCalls(fixture) });
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 8. Nothing drawn yet: the page says so in her words, the human at 1280 and the demon at 390, at the notebook's usual size.
  const empty = await createUiAcceptanceFixture({ configExtra: QUIET }); fixtures.push(empty); await empty.signIn(cdp);
  page = await ready(cdp, empty.url);
  await page.evaluate(`window.NezukoApp.openNotebook('diary').then(()=>true)`); await page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading`, 'empty notebook', 15000);
  const emptyBox = await box(page);
  await click(page, '#notebook-tab-drawings'); await waitDrawings(page);
  view = await page.evaluate(PAGE);
  check('1280, nothing drawn: the human Nezuko says so', view.note === '还没给你画过画呢……想看什么，跟我说呀。' && !view.listShown && !view.moreShown && view.count === 0, view);
  check('1280, nothing drawn: the notebook keeps its size', await box(page) === emptyBox && emptyBox === diaryBox, { emptyBox, diaryBox });
  await shot(page, 'drawings-empty-human-1280.png');
  check('1280, nothing drawn: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.evaluate(`window.NezukoApp.setPersona('demon').then(()=>true)`); await delay(300);
  await page.close();
  page = await ready(cdp, empty.url, { width: 390, height: 844, mobile: true });
  await page.evaluate(`window.NezukoApp.openNotebook('drawings').then(()=>true)`); await waitDrawings(page);
  view = await page.evaluate(PAGE);
  check('390px, nothing drawn: the demon Nezuko says so in her words', view.note === '还…没画过。（拿起小树枝，在地上画了个圈）想看…什么？' && !view.listShown, view);
  check('390px, nothing drawn: the notebook keeps its size', await box(page) === phoneBox, { phoneBox, now: await box(page) });
  await shot(page, 'drawings-empty-demon-390.png');
  check('390px, nothing drawn: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
