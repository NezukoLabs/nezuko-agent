// Headless Chrome (CDP) acceptance for the long-term memory: the note under a reply, the memory page in the settings
// dialog (list, sources, add, edit, delete, two-step clear, switch), waiting for a slow update, and the phone layout.
// Runs against ui-acceptance-fixture.mjs (its own temporary config.env and databases; the memory updates are answered
// by memory-mock.mjs). Run `node work/package.cjs` first. No real API request is made.
import { writeFile, readFile } from 'node:fs/promises';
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
  const memory = () => evaluate(`${snap}.memory`);
  const rows = () => evaluate(`[...document.querySelectorAll('#memory-list .memory-item')].map(row=>({id:row.dataset.id,content:row.querySelector('.memory-content')?.textContent||'',category:row.querySelector('.memory-category')?.textContent||'',source:row.querySelector('.memory-source')?.textContent||'',highlight:row.classList.contains('highlight'),editing:row.classList.contains('editing')}))`);
  const notes = () => evaluate(`[...document.querySelectorAll('#messages .message.assistant')].map(node=>{const n=node.querySelector('.message-memory');return n&&!n.hidden&&n.getClientRects().length?n.textContent:'';})`);
  const status = () => evaluate(`(n=>({text:n.textContent,state:n.dataset.state||''}))(document.querySelector('#memory-status'))`);
  const dialogOpen = `document.querySelector('#connection-settings').open`;
  const memoryIdle = `(m=>m.loaded&&!m.loading&&!m.busy)(${snap}.memory)`;
  const configText = () => readFile(path.join(fixture.dir, 'config.env'), 'utf8');
  const memoryFile = path.join(fixture.dir, 'data', 'memory.json');
  // 页面不许用 alert、confirm、prompt：换成只记录调用的函数，最后核对一次都没有。
  const trapDialogs = () => evaluate(`window.__dialogs=[];for(const name of ['alert','confirm','prompt'])window[name]=()=>{window.__dialogs.push(name);return false;};true`);
  const stats = () => fixture.stats();

  const load1 = loaded(); await s('Page.navigate', { url: fixture.url }); await load1;
  await waitFor(`${snap}.connection.ready===true`, 'connection ready'); await trapDialogs();
  check('the status reports the memory switch as on by default', await evaluate(`fetch('/api/auth/me').then(r=>r.json()).then(me=>fetch('/api/connection',{headers:{'X-Nezuko-Token':me.csrfToken}})).then(r=>r.json()).then(d=>d.memory===true)`));

  // 1. A reply that remembers something gets a note under it.
  await say('记住：我下周三有期末考试', 2);
  await waitFor(`!!document.querySelector('#messages .message.assistant .message-memory:not([hidden])')`, 'memory note under the reply', 15000);
  check('the reply shows “记下了” with the remembered text', JSON.stringify(await notes()) === JSON.stringify(['记下了：我下周三有期末考试']), await notes());
  const noteBox = await evaluate(`(()=>{const node=document.querySelector('#messages .message.assistant'),note=node.querySelector('.message-memory'),body=node.querySelector('.message-body').getBoundingClientRect(),actions=node.querySelector('.message-actions').getBoundingClientRect(),r=note.getBoundingClientRect();return {tag:note.tagName,below:r.top>=body.bottom-1&&r.bottom<=actions.top+1,font:parseFloat(getComputedStyle(note).fontSize),label:note.getAttribute('aria-label')||''};})()`);
  check('the note is a small button between the reply text and its actions', noteBox.tag === 'BUTTON' && noteBox.below && noteBox.font <= 12.5 && /打开记忆页/.test(noteBox.label), noteBox);
  check('the update was one separate background request, not a chat request', stats().memoryCount === 1 && stats().upstreamCount === 1, { memory: stats().memoryCount, upstream: stats().upstreamCount });
  const conversation = await evaluate(`${snap}.sessionId`);
  const shot0 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-note-1280.png'), Buffer.from(shot0.data, 'base64'));

  // 2. The note opens the memory page with that memory marked and its source.
  await evaluate(`document.querySelector('#messages .message.assistant .message-memory').click();true`);
  await waitFor(`${dialogOpen}&&${memoryIdle}&&document.querySelectorAll('#memory-list .memory-item').length===1`, 'memory page from the note');
  const tabs = await evaluate(`({memory:document.querySelector('#settings-tab-memory').getAttribute('aria-selected'),general:document.querySelector('#settings-tab-general').getAttribute('aria-selected'),page:!document.querySelector('#memory-page').hidden,form:document.querySelector('#settings-page-general').hidden,title:document.querySelector('#connection-title').textContent})`);
  check('the note opens the settings dialog on the memory tab', tabs.memory === 'true' && tabs.general === 'false' && tabs.page && tabs.form && tabs.title === '设置', tabs);
  let list = await rows();
  check('the memory is listed, marked, with its category and the conversation it came from', list.length === 1 && list[0].content === '我下周三有期末考试' && list[0].highlight && list[0].category === '其他' && /^来自 《记住：我下周三有期末考试》 · \d{4}年\d{1,2}月\d{1,2}日$/.test(list[0].source), list);
  check('the switch shows on and the count is one', await evaluate(`document.querySelector('#memory-toggle').getAttribute('aria-checked')==='true'&&document.querySelector('#memory-toggle-text').textContent==='已开启'&&document.querySelector('#memory-count').textContent==='共 1 条'`));

  // 3. Manual add with Enter; a sensitive text is refused.
  await evaluate(`(()=>{const n=document.querySelector('#memory-add-input');n.focus();n.value='';return true;})()`); await type('喜欢樱花，不太能吃辣');
  await evaluate(`document.querySelector('#memory-add-category').value='preference';true`);
  await evaluate(`document.querySelector('#memory-add-input').focus();true`); await key('Enter', 13);
  await waitFor(`${memoryIdle}&&document.querySelectorAll('#memory-list .memory-item').length===2`, 'manual add');
  list = await rows();
  check('Enter adds the typed memory at the top as “手动添加” and clears the box', list[0].content === '喜欢樱花，不太能吃辣' && list[0].category === '喜好习惯' && /^手动添加/.test(list[0].source) && await evaluate(`document.querySelector('#memory-add-input').value===''`) && (await status()).text === '已添加。', list);
  await evaluate(`(()=>{const n=document.querySelector('#memory-add-input');n.value='我的密码是 hunter2';return true;})()`);
  await evaluate(`document.querySelector('#memory-add-button').click();true`);
  await waitFor(`${memoryIdle}&&document.querySelector('#memory-status').dataset.state==='error'`, 'refusal');
  check('a password is refused with the reason and nothing is added', /为了安全不保存/.test((await status()).text) && (await rows()).length === 2, await status());

  // 4. Inline edit: Escape cancels without closing the dialog; Enter saves.
  const target = list.find(row => row.content === '我下周三有期末考试').id;
  await evaluate(`[...document.querySelectorAll('#memory-list .memory-item')].find(r=>r.dataset.id===${JSON.stringify(target)}).querySelector('.memory-edit').click();true`);
  await waitFor(`document.activeElement?.classList.contains('memory-edit-input')`, 'edit box focused');
  check('edit opens a text box inside the row with the old text, focused', await evaluate(`document.activeElement.value==='我下周三有期末考试'&&document.activeElement.closest('.memory-item').classList.contains('editing')`));
  await key('Escape', 27); await delay(200);
  check('Escape cancels the edit and keeps the dialog open', await evaluate(`${dialogOpen}&&${snap}.memory.editing===null&&!document.querySelector('#memory-list .memory-item.editing')`), await evaluate(`({open:${dialogOpen},editing:${snap}.memory.editing})`));
  await evaluate(`[...document.querySelectorAll('#memory-list .memory-item')].find(r=>r.dataset.id===${JSON.stringify(target)}).querySelector('.memory-edit').click();true`);
  await waitFor(`document.activeElement?.classList.contains('memory-edit-input')`, 'edit box focused again');
  await evaluate(`document.activeElement.select();true`); await type('10月7日（星期三）有期末考试');
  await evaluate(`(()=>{const row=document.querySelector('#memory-list .memory-item.editing');row.querySelector('.memory-edit-category').value='event';row.querySelector('.memory-edit-category').dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  await evaluate(`document.querySelector('#memory-list .memory-item.editing .memory-edit-input').focus();true`); await key('Enter', 13);
  await waitFor(`${memoryIdle}&&!document.querySelector('#memory-list .memory-item.editing')`, 'edit saved');
  list = await rows();
  const edited = list.find(row => row.id === target);
  check('Enter saves the new text and category; the source stays', edited?.content === '10月7日（星期三）有期末考试' && edited.category === '近况安排' && /^来自 《/.test(edited.source) && (await status()).text === '已保存。', { edited, status: await status() });
  const stored = JSON.parse(await readFile(memoryFile, 'utf8'));
  check('the memory is kept in memory.json next to the application database', stored.version === 1 && stored.items.length === 2 && stored.items.some(item => item.content === '10月7日（星期三）有期末考试' && item.source?.conversationId === conversation), stored.items.map(item => item.content));
  const shot1 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-memory-1280.png'), Buffer.from(shot1.data, 'base64'));

  // 5. Tabs work with the keyboard.
  await evaluate(`document.querySelector('#settings-tab-memory').focus();true`); await key('ArrowLeft', 37); await delay(150);
  check('ArrowLeft on the tabs goes to the connection page and moves focus', await evaluate(`!document.querySelector('#settings-page-general').hidden&&document.querySelector('#memory-page').hidden&&document.activeElement.id==='settings-tab-general'`));
  await key('ArrowRight', 39); await waitFor(memoryIdle, 'memory page again');
  check('ArrowRight comes back to the memory page', await evaluate(`!document.querySelector('#memory-page').hidden&&document.activeElement.id==='settings-tab-memory'`));

  // 6. The switch: off records nothing and is saved in config.env; on again.
  await evaluate(`document.querySelector('#memory-toggle').click();true`);
  await waitFor(`${memoryIdle}&&document.querySelector('#memory-toggle').getAttribute('aria-checked')==='false'`, 'switch off');
  check('turning the switch off says so and writes MEMORY=off', /^MEMORY=off$/m.test(await configText()) && /已关闭长期记忆/.test((await status()).text) && /已关闭/.test(await evaluate(`document.querySelector('#memory-intro').textContent`)), await status());
  await evaluate(`document.querySelector('#close-connection').click();true`);
  const before = stats().memoryCount;
  await say('记住：喜欢猫', 4); await delay(800);
  check('with the switch off a reply is not followed by an update and shows no note', stats().memoryCount === before && (await notes())[1] === '', { before, after: stats().memoryCount, notes: await notes() });
  await evaluate(`window.NezukoApp.openMemory();true`); await waitFor(`${dialogOpen}&&${memoryIdle}`, 'memory page');
  await evaluate(`document.querySelector('#memory-toggle').click();true`);
  await waitFor(`${memoryIdle}&&document.querySelector('#memory-toggle').getAttribute('aria-checked')==='true'`, 'switch on');
  check('turning it back on writes MEMORY=on', /^MEMORY=on$/m.test(await configText()) && (await rows()).length === 2);

  // 7. The source link opens its conversation.
  await evaluate(`document.querySelector('#memory-list .memory-source-link').click();true`);
  await waitFor(`!${dialogOpen}&&${snap}.sessionId===${JSON.stringify(conversation)}&&!${snap}.viewLoading`, 'source conversation opened');
  check('the source link closes the dialog and opens that conversation', await evaluate(`${snap}.messages.length===4`));

  // 8. A slow update is awaited: the note appears without a reload.
  await evaluate(`window.NezukoApp.newConversation();true`); await delay(200);
  await say('记住：MEMORY_DELAY 喜欢下雨天的声音', 2);
  await waitFor(`!!document.querySelector('#messages .message.assistant .message-memory:not([hidden])')`, 'slow memory note', 15000);
  check('after a slow update the note appears on its own; the page asked the service to wait for it', JSON.stringify(await notes()) === JSON.stringify(['记下了：MEMORY_DELAY 喜欢下雨天的声音']) && (stats().api['GET /api/memory/wait'] || 0) >= 1, { notes: await notes(), waits: stats().api['GET /api/memory/wait'] });
  const second = await evaluate(`${snap}.sessionId`);

  // 9. “忘掉” in chat removes a memory; deleting the source conversation keeps the memory.
  await say('忘掉下雨天', 4);
  await waitFor(`[...document.querySelectorAll('#messages .message.assistant .message-memory')].some(n=>!n.hidden&&/^忘掉了：/.test(n.textContent))`, 'forget note', 15000);
  check('saying “忘掉” removes the memory and the reply says “忘掉了”', (await notes())[1] === '忘掉了：MEMORY_DELAY 喜欢下雨天的声音', await notes());
  await evaluate(`window.NezukoApp.deleteConversation(${JSON.stringify(conversation)})`);
  await evaluate(`window.NezukoApp.openMemory();true`); await waitFor(`${dialogOpen}&&${memoryIdle}`, 'memory page after delete');
  list = await rows();
  check('deleting a conversation keeps what was remembered from it and says the source was deleted', list.length === 2 && list.some(row => row.content === '10月7日（星期三）有期末考试' && /^来源对话已删除/.test(row.source)) && !list.some(row => /下雨天/.test(row.content)), list);

  // 10. Delete one, then clear all with the inline two-step confirmation.
  const manual = list.find(row => row.content === '喜欢樱花，不太能吃辣').id;
  await evaluate(`[...document.querySelectorAll('#memory-list .memory-item')].find(r=>r.dataset.id===${JSON.stringify(manual)}).querySelector('.memory-delete').click();true`);
  await waitFor(`${memoryIdle}&&document.querySelectorAll('#memory-list .memory-item').length===1`, 'deleted one');
  check('the trash button deletes that memory only', (await status()).text === '已删除。' && (await rows())[0].content === '10月7日（星期三）有期末考试');
  await evaluate(`document.querySelector('#memory-clear').click();true`); await delay(50);
  const confirm = await evaluate(`({row:!document.querySelector('#memory-clear-confirm').hidden,button:document.querySelector('#memory-clear').hidden,armed:!document.querySelector('#memory-clear-yes').disabled,text:document.querySelector('#memory-clear-text').textContent,focus:document.activeElement.id})`);
  check('“清空全部记忆” first turns into a confirmation that is not clickable yet', confirm.row && confirm.button && !confirm.armed && confirm.text === '清空全部 1 条记忆？清空后无法恢复。' && confirm.focus === 'memory-clear-no', confirm);
  await evaluate(`document.querySelector('#memory-clear-yes').click();true`); await delay(100);
  check('an immediate second click does not clear', (await rows()).length === 1);
  await delay(500); await evaluate(`document.querySelector('#memory-clear-yes').click();true`);
  await waitFor(`${memoryIdle}&&document.querySelectorAll('#memory-list .memory-item').length===0`, 'cleared');
  check('after a moment the confirmation clears everything', (await status()).text === '已清空全部记忆。' && await evaluate(`!document.querySelector('#memory-empty').hidden&&document.querySelector('#memory-clear-confirm').hidden&&document.querySelector('#memory-count').textContent==='共 0 条'`));
  check('memory.json is empty after clearing', JSON.parse(await readFile(memoryFile, 'utf8')).items.length === 0);

  // 11. A reload keeps the notes on old replies.
  await evaluate(`document.querySelector('#close-connection').click();true`);
  check('no alert, confirm or prompt was used before the reload', await evaluate(`window.__dialogs.length===0`), await evaluate(`window.__dialogs`));
  const load2 = loaded(); await s('Page.reload'); await load2; await waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading&&${snap}.messages.length===4`, 'reloaded conversation', 20000);
  await trapDialogs();
  check('after a reload the notes under the replies are still there', JSON.stringify(await notes()) === JSON.stringify(['记下了：MEMORY_DELAY 喜欢下雨天的声音', '忘掉了：MEMORY_DELAY 喜欢下雨天的声音']), await notes());

  // 12. Phone layout.
  await evaluate(`window.NezukoApp.addMemory('名字叫小葵','identity')`); await evaluate(`window.NezukoApp.addMemory('周末常去图书馆看书，最喜欢靠窗的位置','event')`);
  await s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(500);
  await evaluate(`window.NezukoApp.openMemory();true`); await waitFor(`${dialogOpen}&&${memoryIdle}`, 'phone memory page');
  const phone = await evaluate(`(()=>{const d=document.querySelector('#connection-settings').getBoundingClientRect(),inside=[...document.querySelectorAll('#memory-page input,#memory-page textarea,#memory-page select,#memory-page button,.settings-tab')].filter(n=>n.getClientRects().length).map(n=>n.getBoundingClientRect()).every(r=>r.left>=d.left-0.5&&r.right<=d.right+0.5);return {left:d.left,right:d.right,inside,font:parseFloat(getComputedStyle(document.querySelector('#memory-add-input')).fontSize),select:parseFloat(getComputedStyle(document.querySelector('#memory-add-category')).fontSize),action:document.querySelector('#memory-list .memory-delete').getBoundingClientRect().width,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the memory page fits the dialog, inputs use 16px text, buttons are big enough, no sideways scrolling', phone.left >= 0 && phone.right <= 390 && phone.inside && phone.font >= 16 && phone.select >= 16 && phone.action >= 36 && phone.scroll <= phone.client, phone);
  await delay(200); const shot2 = await s('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, 'shot-memory-390.png'), Buffer.from(shot2.data, 'base64'));
  await evaluate(`document.querySelector('#close-connection').click();true`);
  await s('Emulation.clearDeviceMetricsOverride'); await delay(300);

  check('the page never called alert, confirm or prompt', await evaluate(`window.__dialogs.length===0`));
  const unexpected = issues.filter(issue => !(issue.includes('status of 400') && issue.includes('/api/memory/add')));
  check('no console errors, exceptions or failed resources besides the refused add', unexpected.length === 0, issues);
  check('no real model request was made (all updates went to the local mock)', stats().memory.every(record => record.model === 'gpt-6-astra') && stats().upstream.every(record => record.model === 'gpt-6-astra'));
  await cdp.send('Target.closeTarget', { targetId });
} catch (error) { fatal = String(error.stack || error); check('the script ran to the end', false, fatal); }
finally {
  await writeFile(path.join(out, 'browser-result.json'), JSON.stringify({ realApiRequests: 0, checks: checks.length, failed: failures, fatal, issues, results: checks }, null, 2));
  await browser.close();
  await fixture.close().catch(() => {});
}
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
