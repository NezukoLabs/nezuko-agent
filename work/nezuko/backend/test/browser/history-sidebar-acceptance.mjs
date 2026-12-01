// Headless Chrome (CDP) acceptance for F1: delete, rename and search in the history sidebar, against the mock fixture.
// Default target: the repository fixture and outputs/祢豆子Agent.html (run `node work/package.cjs` first).
// F1_INDEX may name another packaged page to test instead.
// The report is written even when a step times out.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, suiteDir, delay } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const out = await suiteDir(import.meta.url);

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture(process.env.F1_INDEX ? { indexPath: process.env.F1_INDEX } : {});
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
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
  const api = key => fixture.stats().api[key] || 0;
  const key = async (name, code) => { for (const type of ['keyDown', 'keyUp']) await s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code }); };
  const type = text => s('Input.insertText', { text });
  const row = id => `document.querySelector('.history-row[data-session-id="${id}"]')`;
  const rowIds = () => evaluate(`[...document.querySelectorAll('.history-row')].map(node=>node.dataset.sessionId)`);
  const idle = () => waitFor(`(x=>!x.responding&&!x.remoteBusy&&!x.viewLoading)(${snap})`, 'idle', 30000);
  const say = async (text, count) => { await evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`); await waitFor(`(x=>x.messages.length===${count}&&!x.responding&&x.messages.at(-1).status==='done')(${snap})`, 'reply to ' + text, 30000); return evaluate(`${snap}.sessionId`); };
  const fresh = () => evaluate(`window.NezukoApp.newConversation();true`);
  const clickIn = async (id, selector) => { if (selector === '.history-confirm-delete') await waitFor(`${row(id)}?.querySelector('.history-confirm-delete')?.disabled===false`, 'delete button armed'); return evaluate(`(${row(id)}.querySelector('${selector}').click(),true)`); };
  const rowError = id => evaluate(`(()=>{const node=${row(id)}?.querySelector('.history-row-error');return node&&!node.hidden?node.textContent:'';})()`);

  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1;
  await waitFor(`${snap}.connection.ready===true`, 'connection ready');

  // 1. Three conversations, each a row with open, rename and delete.
  const id1 = await say('第一段：聊聊樱花', 2); await fresh(); const id2 = await say('第二段：旅行计划和车票', 2); await fresh(); const id3 = await say('第三段：随便聊聊', 2);
  await waitFor(`document.querySelectorAll('.history-row').length===3`, 'three rows');
  check('every conversation is a row with an open button, a rename button and a delete button', await evaluate(`[...document.querySelectorAll('.history-row')].every(node=>node.querySelector('button.history-entry')&&node.querySelector('button.history-rename')&&node.querySelector('button.history-delete'))`) && JSON.stringify(await rowIds()) === JSON.stringify([id3, id2, id1]), await rowIds());
  check('the open conversation is marked in the list', await evaluate(`${row(id3)}.dataset.current==='true'&&${row(id3)}.querySelector('.history-entry').getAttribute('aria-current')==='page'`));

  // 2. Inline rename of the open conversation.
  await clickIn(id3, '.history-rename'); await delay(150);
  check('rename turns the row into an input that holds the title, focused with the text selected', await evaluate(`(()=>{const input=${row(id3)}.querySelector('.history-rename-input');return document.activeElement===input&&input.value==='第三段：随便聊聊'&&input.selectionStart===0&&input.selectionEnd===input.value.length;})()`));
  await type('改过的标题'); await key('Enter', 13);
  await waitFor(`${row(id3)}&&!${row(id3)}.classList.contains('editing')&&${row(id3)}.querySelector('.history-entry-title').textContent==='改过的标题'`, 'renamed row');
  check('Enter saves: the list and the top bar show the new title and the order is unchanged', await evaluate(`document.querySelector('#session-title').textContent==='改过的标题'&&${snap}.title==='改过的标题'`) && JSON.stringify(await rowIds()) === JSON.stringify([id3, id2, id1]) && api('POST /api/sessions/rename') === 1, { order: await rowIds(), renames: api('POST /api/sessions/rename') });
  await say('再问一句', 4); await delay(400);
  check('the new title survives another run in that conversation', await evaluate(`${snap}.title==='改过的标题'&&${row(id3)}.querySelector('.history-entry-title').textContent==='改过的标题'`));

  // 3. The row being edited is not destroyed by the periodic rebuild (a long reply runs, so the list refreshes every 2 s).
  await control({ delayMs: 120 }); await fresh();
  await evaluate(`window.NezukoApp.setDraft('LONG 讲一个长故事');document.querySelector('#send').click();true`);
  await waitFor(`(x=>x.responding===true&&x.messages.length===2&&String(x.messages[1].content||'').length>0)(${snap})`, 'long reply streaming');
  const id4 = await evaluate(`${snap}.sessionId`); await waitFor(`!!${row(id4)}`, 'row of the running conversation');
  await clickIn(id1, '.history-rename'); await delay(150); await type('半截标题');
  await evaluate(`(window.__editRow=${row(id1)},window.__otherRow=${row(id2)},true)`);
  const listsBefore = api('GET /api/sessions'); await delay(4600); const listsAfter = api('GET /api/sessions');
  const kept = await evaluate(`(()=>{const input=window.__editRow.querySelector('.history-rename-input');return {sameRow:${row(id1)}===window.__editRow,otherRebuilt:!document.contains(window.__otherRow),focused:document.activeElement===input,value:input.value,caret:input.selectionStart};})()`);
  check('the list was rebuilt at least twice while the rename was open', listsAfter - listsBefore >= 2 && kept.otherRebuilt, { refreshes: listsAfter - listsBefore, otherRebuilt: kept.otherRebuilt });
  check('the edited row keeps its element, focus, text and caret through the rebuilds', kept.sameRow && kept.focused && kept.value === '半截标题' && kept.caret === 4, kept);
  await key('Escape', 27); await delay(150);
  check('Escape cancels the rename and nothing is sent', await evaluate(`!${row(id1)}.classList.contains('editing')&&${row(id1)}.querySelector('.history-entry-title').textContent==='第一段：聊聊樱花'`) && api('POST /api/sessions/rename') === 1);

  // 4. Delete is refused while the reply is running; the reason is shown inside the sidebar row.
  await clickIn(id4, '.history-delete'); await delay(150);
  check('the first click only asks for confirmation', await evaluate(`${row(id4)}.dataset.mode==='confirm'&&${row(id4)}.querySelector('.history-confirm-text').textContent.includes('删除后无法恢复')&&document.activeElement===${row(id4)}.querySelector('.history-confirm-cancel')`) && api('POST /api/sessions/delete') === 0);
  await clickIn(id4, '.history-confirm-delete'); await waitFor(`(${row(id4)}?.querySelector('.history-row-error')?.textContent||'').length>0`, 'refusal shown');
  const statusLine = await evaluate(`document.querySelector('#api-status').textContent`);
  check('a running conversation cannot be deleted; the row explains why and the status line is not used', (await rowError(id4)).includes('正在回复') && !statusLine.includes('请先停止') && fixture.stats().conversations.some(item => item.id === id4) && await evaluate(`${snap}.responding===true`), { error: await rowError(id4), statusLine });
  await clickIn(id4, '.history-confirm-cancel'); await evaluate(`document.querySelector('#stop-run').click();true`); await idle();

  // 5. Two-step delete of a conversation that is not open.
  await clickIn(id2, '.history-delete'); await delay(100); await clickIn(id2, '.history-confirm-cancel'); await delay(100);
  check('cancel leaves the conversation alone', await evaluate(`!!${row(id2)}&&!${row(id2)}.classList.contains('editing')`) && fixture.stats().conversations.some(item => item.id === id2));
  await clickIn(id2, '.history-delete'); await delay(100); await clickIn(id2, '.history-confirm-delete'); await waitFor(`${row(id2)}===null`, 'row removed');
  let stats = fixture.stats();
  check('a confirmed delete removes the row and every stored record of that conversation', !stats.conversations.some(item => item.id === id2) && !stats.messages.some(item => item.conversationId === id2) && !stats.runs.some(item => item.conversationId === id2) && await evaluate(`${snap}.sessionId===${JSON.stringify(id4)}&&${snap}.messages.length===2`), { conversations: stats.totals.conversations });

  // 6. Deleting the open conversation returns to a new conversation and leaves no trace in localStorage.
  await evaluate(`window.NezukoApp.setDraft('还没发出的草稿');true`);
  await clickIn(id4, '.history-delete'); await delay(100); await clickIn(id4, '.history-confirm-delete'); await waitFor(`${row(id4)}===null`, 'open conversation removed');
  const gone = await evaluate(`(()=>{const x=${snap};return {session:x.sessionId,messages:x.messages.length,draft:x.draft,welcome:!document.querySelector('#welcome').hidden,title:document.querySelector('#session-title').hidden,storage:Object.keys(localStorage).filter(k=>String(localStorage.getItem(k)).includes(${JSON.stringify(id4)}))};})()`);
  check('deleting the open conversation shows a new, empty conversation', gone.session !== id4 && gone.messages === 0 && gone.draft === '' && gone.welcome && gone.title, gone);
  check('nothing about the deleted conversation is left in localStorage', gone.storage.length === 0, gone.storage);

  // 7. Search by typing.
  await evaluate(`(document.querySelector('#history-search').focus(),true)`); await type('樱花');
  await waitFor(`document.querySelector('#history-heading').textContent==='搜索结果'&&document.querySelectorAll('.history-row').length===1&&${snap}.historySearch.loading===false`, 'search results');
  const found = await evaluate(`(()=>{const node=document.querySelector('.history-row'),preview=node.querySelector('.history-entry-preview'),hit=preview.querySelector('.history-hit'),a=preview.getBoundingClientRect(),b=hit?.getBoundingClientRect();return {id:node.dataset.sessionId,title:node.querySelector('.history-entry-title').textContent,titleHit:node.querySelector('.history-entry-title .history-hit')?.textContent,preview:preview.textContent,hit:hit?.textContent,hitVisible:!!b&&b.bottom<=a.bottom+1&&b.right<=a.right+1,more:document.querySelector('#history-more').hidden,focused:document.activeElement===document.querySelector('#history-search')};})()`);
  check('typing searches titles and messages and shows the snippet with the hit marked', found.id === id1 && found.titleHit === '樱花' && found.preview.startsWith('你：') && found.hit === '樱花' && found.hitVisible && found.more && found.focused && api('GET /api/sessions') > 0, found);
  await evaluate(`(document.querySelector('#history-search').select(),true)`); await type('回复');
  await waitFor(`document.querySelectorAll('.history-row').length===2&&${snap}.historySearch.query==='回复'&&${snap}.historySearch.loading===false`, 'message text results');
  check('text that only appears in replies is found, newest conversation first', JSON.stringify(await rowIds()) === JSON.stringify([id3, id1]) && await evaluate(`[...document.querySelectorAll('.history-entry-preview')].every(node=>node.textContent.startsWith('祢豆子：'))`), await rowIds());
  await evaluate(`(document.querySelector('#history-search').select(),true)`); await type('没有这个词');
  await waitFor(`document.querySelectorAll('.history-row').length===0&&!document.querySelector('#history-empty').hidden&&document.querySelector('#history-empty').textContent.includes('没有找到包含「没有这个词」的对话')`, 'empty result');
  check('no match shows a plain message', true);
  await key('Escape', 27); await waitFor(`document.querySelector('#history-heading').textContent==='最近对话'&&document.querySelectorAll('.history-row').length===2&&document.querySelector('#history-search').value===''`, 'list restored');
  check('Escape clears the search and the list comes back', JSON.stringify(await rowIds()) === JSON.stringify([id3, id1]));

  // 8. Restart and reload: deleted conversations stay deleted, the renamed title stays.
  await fetch(fixture.url + '/__test/restart', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: '{}' });
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true`, 'ready after restart');
  await waitFor(`document.querySelectorAll('.history-row').length===2`, 'rows after restart');
  stats = fixture.stats();
  check('after a server restart the deleted conversations are still gone', JSON.stringify(await rowIds()) === JSON.stringify([id3, id1]) && stats.totals.conversations === 2 && stats.restarts === 1, { rows: await rowIds(), conversations: stats.conversations.map(item => item.id) });
  check('after a server restart the renamed title is still there', await evaluate(`${row(id3)}.querySelector('.history-entry-title').textContent==='改过的标题'`));
  await evaluate(`window.NezukoApp.openConversation(${JSON.stringify(id3)});true`); await waitFor(`(x=>x.sessionId===${JSON.stringify(id3)}&&!x.viewLoading&&x.messages.length===4)(${snap})`, 'renamed conversation opened');
  check('the reopened conversation shows the renamed title in the top bar', await evaluate(`${snap}.title==='改过的标题'`));

  // 9. 390 px: everything happens inside the drawer.
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(400);
  await evaluate(`(document.querySelector('#history-toggle').click(),true)`); await waitFor(`document.body.classList.contains('history-open')`, 'drawer open'); await delay(300);
  const narrow = await evaluate(`(()=>{const rail=document.querySelector('.rail').getBoundingClientRect(),section=document.querySelector('.history-section');const rows=[...document.querySelectorAll('.history-row')].map(node=>({right:node.getBoundingClientRect().right,acts:[...node.querySelectorAll('.history-action')].map(b=>{const r=b.getBoundingClientRect();return {w:r.width,h:r.height,right:r.right};})}));const search=document.querySelector('#history-search').getBoundingClientRect();return {inner:innerWidth,docScroll:document.documentElement.scrollWidth,railRight:rail.right,sectionScroll:section.scrollWidth,sectionClient:section.clientWidth,searchRight:search.right,rows};})()`);
  check('390px: the drawer has no horizontal overflow and the rows, buttons and search box stay inside it', narrow.docScroll <= narrow.inner && narrow.sectionScroll <= narrow.sectionClient && narrow.searchRight <= narrow.railRight && narrow.rows.every(item => item.right <= narrow.railRight + .5 && item.acts.every(act => act.right <= narrow.railRight + .5)), narrow);
  check('390px: rename and delete buttons are at least 32 px for touch', narrow.rows.every(item => item.acts.length === 2 && item.acts.every(act => act.w >= 32 && act.h >= 32)), narrow.rows[0]);
  await clickIn(id1, '.history-rename'); await delay(150); await evaluate(`(${row(id1)}.querySelector('.history-rename-input').select(),true)`); await type(' '); await clickIn(id1, '.history-rename-save'); await delay(200);
  const narrowError = await evaluate(`(()=>{const node=${row(id1)},error=node.querySelector('.history-row-error'),r=error.getBoundingClientRect(),rail=document.querySelector('.rail').getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2),buttons=[...node.querySelectorAll('.history-text-button')].map(b=>b.getBoundingClientRect().right);return {text:error.textContent,onTop:top===error,inside:r.left>=rail.left&&r.right<=rail.right,rowRight:node.getBoundingClientRect().right,buttonRight:Math.max(...buttons),railRight:rail.right,drawer:document.body.classList.contains('history-open')};})()`);
  check('390px: an empty title is refused in the row, readable inside the open drawer, and nothing is sent', narrowError.text.includes('标题不能为空') && narrowError.onTop && narrowError.inside && narrowError.rowRight <= narrowError.railRight + .5 && narrowError.buttonRight <= narrowError.railRight && narrowError.drawer && api('POST /api/sessions/rename') === 1, narrowError);
  const shot = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-history-390.png'), Buffer.from(shot.data, 'base64'));
  await key('Escape', 27); await delay(150);
  check('390px: Escape leaves the rename first and keeps the drawer open', await evaluate(`!${row(id1)}.classList.contains('editing')&&document.body.classList.contains('history-open')`));
  await key('Escape', 27); await delay(250);
  check('390px: the next Escape closes the drawer', await evaluate(`!document.body.classList.contains('history-open')`));
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);
  const stage = await evaluate(`(()=>{const r=document.querySelector('.character-stage').getBoundingClientRect(),top=document.elementFromPoint(r.left+r.width*.6,r.top+r.height*.4);return {inRail:!!top?.closest('.rail'),pointerEvents:getComputedStyle(document.querySelector('#character-hotspots')).pointerEvents};})()`);
  check('the sidebar additions do not cover the character stage', stage.inRail === false, stage);
  const shotWide = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-history-1280.png'), Buffer.from(shotWide.data, 'base64'));

  // The only tolerated log entries are the browser's own notes about the refused delete (HTTP 409), which this script causes on purpose.
  const unexpected = issues.filter(issue => !(issue.includes('status of 409') && issue.includes('/api/sessions/delete')));
  check('no console errors, exceptions or failed resources besides the refused delete', unexpected.length === 0, issues);
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  const report = { tool: 'headless Chrome via CDP + test/ui-acceptance-fixture.mjs (mock model)', fixture: 'test/ui-acceptance-fixture.mjs', index: process.env.F1_INDEX || 'outputs/祢豆子Agent.html', realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks };
  await writeFile(path.join(out, 'browser-report.json'), JSON.stringify(report, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
