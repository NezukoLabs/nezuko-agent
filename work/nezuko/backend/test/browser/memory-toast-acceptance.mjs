// Headless Chrome (CDP) acceptance: her memory gets better with use. After a turn whose memory update adds a memory, a small note above
// the input says what she remembered (她记住了：你喜欢草莓蛋糕); 不对，忘掉 deletes it from data/memory.json, 撤销 puts it back, a change can be
// forgotten back to how it was, and 改一下 opens it in Settings for editing. The memory page says what the daily tidy did and restores a
// backup after a two-step confirmation; the notebook lists what was archived. Checked at 1280 with the human Nezuko and at 390px with the
// demon one; no console errors or warnings. Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- memory-toast (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
const toast = page => page.evaluate(`(()=>{const box=document.querySelector('#memory-toast'),r=box.getBoundingClientRect(),c=document.querySelector('#chat-form').getBoundingClientRect(),shown=id=>!document.querySelector(id).hidden;return {hidden:box.hidden,text:document.querySelector('#memory-toast-text').textContent,forget:shown('#memory-toast-forget'),edit:shown('#memory-toast-edit'),undo:shown('#memory-toast-undo'),left:Math.round(r.left),right:Math.round(r.right),bottom:Math.round(r.bottom),composerTop:Math.round(c.top),client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,state:${snap}.memory.toast};})()`);
const click = (page, id) => page.evaluate(`document.querySelector('${id}').click();true`);
const stored = async fixture => (await fixture.memoryStore().list()).map(item => ({ id: item.id, content: item.content }));
// 截图前等小提示淡入（0.25 秒）结束。
const shot = async (page, name) => { await delay(400); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };
const DAY = 86400000;

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const fixture = await createUiAcceptanceFixture(); fixtures.push(fixture); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. A turn that adds a memory: the note above the input says what she remembered.
  await say(page, '记住：喜欢草莓蛋糕');
  await page.waitFor(`${snap}.memory.toast?.stage==='new'&&!document.querySelector('#memory-toast').hidden`, 'the note shows', 15000).catch(() => {});
  let note = await toast(page);
  check('after the turn a note says what she remembered', note.text === '她记住了：你喜欢草莓蛋糕' && note.forget && note.edit && !note.undo, note);
  check('it sits above the input, inside the window', !note.hidden && note.bottom <= note.composerTop && note.left >= 0 && note.right <= note.client, note);
  await shot(page, 'toast-1280.png');
  const cake = (await stored(fixture)).find(item => item.content === '喜欢草莓蛋糕');
  // 2. 不对，忘掉: the memory is deleted; 撤销 puts it back with the same id.
  await click(page, '#memory-toast-forget');
  await page.waitFor(`${snap}.memory.toast?.stage==='forgot'`, 'forgotten', 8000).catch(() => {});
  note = await toast(page);
  check('不对，忘掉 deletes the memory', !(await stored(fixture)).some(item => item.content === '喜欢草莓蛋糕'), await stored(fixture));
  check('the note says so and offers 撤销', note.text === '好，忘掉了：你喜欢草莓蛋糕' && note.undo && !note.forget && !note.edit, note);
  await click(page, '#memory-toast-undo');
  await page.waitFor(`${snap}.memory.toast?.stage==='restored'`, 'restored', 8000).catch(() => {});
  check('撤销 puts it back, the same memory', (await stored(fixture)).some(item => item.id === cake?.id && item.content === '喜欢草莓蛋糕') && (await toast(page)).text === '放回去了：你喜欢草莓蛋糕', await stored(fixture));
  await click(page, '#memory-toast-close');
  // 3. A change: 不对，忘掉 takes it back to how it was.
  await say(page, 'MEMORY_UPDATE:喜欢芒果蛋糕');
  await page.waitFor(`${snap}.memory.toast?.op==='update'&&${snap}.memory.toast?.stage==='new'`, 'the change shows', 15000).catch(() => {});
  check('a change shows too', (await toast(page)).text === '她记住了：你喜欢芒果蛋糕', await toast(page));
  await click(page, '#memory-toast-forget');
  await page.waitFor(`${snap}.memory.toast?.stage==='forgot'`, 'reverted', 8000).catch(() => {});
  check('forgetting a change puts back how it was', JSON.stringify((await stored(fixture)).map(item => item.content)) === JSON.stringify(['喜欢草莓蛋糕']) && (await toast(page)).text === '好，改回原来的了：你喜欢草莓蛋糕', await stored(fixture));
  await click(page, '#memory-toast-close');
  // 4. 改一下: Settings opens on the memory page, editing it.
  await say(page, '记住：周末想去爬山');
  await page.waitFor(`${snap}.memory.toast?.stage==='new'&&${snap}.memory.toast?.text.includes('爬山')`, 'the third note', 15000).catch(() => {});
  await click(page, '#memory-toast-edit');
  await page.waitFor(`document.querySelector('#connection-settings').open&&${snap}.memory.editing!==null`, 'editing it', 8000).catch(() => {});
  const editing = await page.evaluate(`({open:document.querySelector('#connection-settings').open,page:${snap}.memory.page,value:document.querySelector('.memory-edit-input')?.value||'',toast:document.querySelector('#memory-toast').hidden})`);
  check('改一下 opens it in Settings for editing', editing.open && editing.page === 'memory' && editing.value === '周末想去爬山' && editing.toast, editing);
  await shot(page, 'edit-1280.png');
  await page.evaluate(`window.NezukoApp.cancelMemoryEdit();document.querySelector('#connection-settings').close();true`);
  // 5. The daily tidy: what it did, its backups (restore one after confirming), and the archive in the notebook.
  const data = path.join(fixture.dir, 'data'), now = Date.now(), stamp = new Date(now - DAY), pad = value => String(value).padStart(2, '0');
  const name = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
  await mkdir(path.join(data, 'memory-backups'), { recursive: true });
  await writeFile(path.join(data, 'memory-backups', `memory-${name}.json`), JSON.stringify({ version: 1, items: [{ id: 'm00000501', content: '住在杭州', category: 'identity', origin: 'auto', source: null, createdAt: now - 30 * DAY, updatedAt: now - 30 * DAY }, { id: 'm00000502', content: '喜欢樱花', category: 'preference', origin: 'auto', source: null, createdAt: now - 20 * DAY, updatedAt: now - 20 * DAY }, { id: 'm00000503', content: '10月9日（星期五）有面试', category: 'event', when: '2026-10-09', followUpOn: '2026-10-10', origin: 'auto', source: null, createdAt: now - 10 * DAY, updatedAt: now - 10 * DAY }] }));
  await writeFile(path.join(data, 'memory-tidy.json'), JSON.stringify({ version: 1, lastDate: '', lastAt: now - DAY, result: { merged: 2, updated: 1, archived: 1, before: 6, backup: name } }));
  await writeFile(path.join(data, 'memory-archive.json'), JSON.stringify({ version: 1, items: [{ id: 'm00000503', content: '10月9日（星期五）有面试', category: 'event', when: '2026-10-09', archivedAt: now - DAY, reason: '已经问过了' }] }));
  // 小本子“她记得的事”的最后：归档的“已经过去的事”。
  await page.evaluate(`window.NezukoApp.openNotebook('memory');true`);
  await page.waitFor(`${snap}.notebook.open&&${snap}.notebook.memory.loaded&&!document.querySelector('#notebook-archive').hidden`, 'the archive shows', 8000).catch(() => {});
  const archived = await page.evaluate(`[...document.querySelectorAll('#notebook-archive-list li')].map(li=>li.textContent)`);
  check('the notebook lists what was archived, with its day', archived.length === 1 && archived[0].startsWith('10月9日（星期五）有面试') && archived[0].includes('10月9日 星期五'), archived);
  await page.evaluate(`document.querySelector('#notebook-archive').scrollIntoView({block:'center'});true`);
  await shot(page, 'archive-1280.png');
  await page.evaluate(`window.NezukoApp.closeNotebook();window.NezukoApp.openMemory();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&${snap}.memory.loaded&&!${snap}.memory.loading&&!document.querySelector('#memory-tidy').hidden`, 'the tidy shows', 8000).catch(() => {});
  const tidy = await page.evaluate(`({text:document.querySelector('#memory-tidy-text').textContent,rows:[...document.querySelectorAll('#memory-backups .memory-backup')].map(r=>r.textContent)})`);
  check('the memory page says what the daily tidy did and lists the backup', /合并了 2 条重复的，更新了 1 条，把 1 件过去的事收进了小本子的“已经过去的事”/.test(tidy.text) && tidy.rows.length === 1 && /整理前 · 3 条恢复到这一份$/.test(tidy.rows[0]), tidy);
  await page.evaluate(`document.querySelector('#memory-tidy').scrollIntoView({block:'center'});true`);
  await shot(page, 'tidy-1280.png');
  await click(page, '.memory-backup-restore');
  await page.waitFor(`${snap}.memory.restoreArmed===true`, 'armed', 4000).catch(() => {});
  await click(page, '.memory-backup-yes');
  await page.waitFor(`!${snap}.memory.busy&&${snap}.memory.restoring===null&&${snap}.memory.items.length===3`, 'restored', 8000).catch(() => {});
  check('restoring the backup brings back its memories, the archived one too', JSON.stringify((await stored(fixture)).map(item => item.content).sort()) === JSON.stringify(['喜欢樱花', '住在杭州', '10月9日（星期五）有面试'].sort()) && /已经恢复到 .* 整理前的样子/.test(await page.evaluate(`document.querySelector('#memory-status').textContent`)), await stored(fixture));
  await page.evaluate(`document.querySelector('#connection-settings').close();window.NezukoApp.openNotebook('memory');true`);
  await page.waitFor(`${snap}.notebook.open&&${snap}.notebook.memory.loaded&&!${snap}.notebook.loading`, 'the notebook again', 8000).catch(() => {});
  check('after restoring, the archive is as it was before that tidy (empty)', await page.evaluate(`document.querySelector('#notebook-archive').hidden&&${snap}.notebook.memory.archive.length===0`));
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 6. Phone, the demon Nezuko: the note fits the screen above the input.
  const demon = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await say(page, '记住：喜欢樱花');
  await page.waitFor(`${snap}.memory.toast?.stage==='new'&&!document.querySelector('#memory-toast').hidden`, 'the demon note shows', 15000).catch(() => {});
  note = await toast(page);
  check('390px demon: the note shows above the input and fits the screen', note.text === '她记住了：你喜欢樱花' && note.bottom <= note.composerTop && note.left >= 0 && note.right <= note.client && note.scroll <= note.client, note);
  const rows = await page.evaluate(`(()=>{const top=id=>Math.round(document.querySelector(id).getBoundingClientRect().top);return {text:top('#memory-toast-text'),close:top('#memory-toast-close'),forget:top('#memory-toast-forget')};})()`);
  check('390px: the words and × on the first line, the buttons under them', Math.abs(rows.close - rows.text) <= 6 && rows.forget > rows.text + 10, rows);
  await shot(page, 'toast-demon-390.png');
  await click(page, '#memory-toast-forget');
  await page.waitFor(`${snap}.memory.toast?.stage==='forgot'`, 'forgotten', 8000).catch(() => {});
  check('390px demon: 不对，忘掉 deletes it', (await stored(demon)).length === 0, await stored(demon));
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
