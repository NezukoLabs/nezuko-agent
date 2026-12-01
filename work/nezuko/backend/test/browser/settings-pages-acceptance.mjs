// 设置窗口整理的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型，测试服务自己的临时 config.env）：
// 五页（她、模型和服务、记忆、用量、账号）：右上角的“设置”先看“她”，分页下面一行字说这一页点了就生效还是要点“保存设置”；“她”这一页的开关点一下就写进
// config.env，不用“保存设置”。“模型和服务”里改了没保存：保存条写着几项、分页按钮上一个小点，切到别的页再回来还在；点 ×、按 Esc、点窗口外面都先出一条确认条
// （保存 / 不保存 / 接着改，“不保存”等一小会儿才能点），接着改回到改着的那一格，不保存什么都不写，保存写进 config.env 再关窗口。
// 最上面的搜索框：打字列出找到的（在哪一页哪一栏），回车跳到第一个（落到那一页、滚到眼前、轻轻亮一下，窗口的标题和分页不动），点一个跳到那一个，Esc 清空。
// 从别处跳进来：页面底部的连接状态落到“模型和服务”；小本子“去设置里打开提醒和待办”落到那个开关；中转站上声音、画画灰掉时的“去换服务商”、按住说话的提示里的
// “去换服务商”落到服务商，都滚到眼前、亮一下。390 宽的手机上五个分页一行放得下，确认条和保存条在屏幕里。控制台没有报错。
// 用法：npm run acceptance -- settings-pages（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const fixture = await createUiAcceptanceFixture();
const configValue = async key => { const text = await readFile(path.join(fixture.dir, 'config.env'), 'utf8'); return [...text.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].at(-1)?.[1]?.trim() ?? null; };
const shot = async (page, name) => { await delay(250); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };
const evaluate = (page, expression) => page.evaluate(expression);
// 真的鼠标点一下（元素的正中间），真的按一个键，真的打字（交给有焦点的那个框）。
async function realClick(page, selector) {
  const at = await page.evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n)return null;const r=n.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null;})()`);
  if (!at) throw new Error('nothing to click: ' + selector);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
  await delay(120);
}
async function clickAt(page, x, y) { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 }); await delay(150); }
const KEYS = { Escape: 27, Enter: 13 };
async function key(page, name) { for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: KEYS[name], nativeVirtualKeyCode: KEYS[name] }); await delay(150); }
const typeText = (page, text) => page.s('Input.insertText', { text });
// 窗口现在的样子：开没开、在哪一页、分页下面那一行、确认条、保存条、标题和分页的位置、搜索框。
const WINDOW = `(()=>{const d=document.querySelector('#connection-settings'),r=d.getBoundingClientRect(),bar=document.querySelector('#settings-leave'),b=bar.getBoundingClientRect(),s=${snap}.settings;
  return {open:d.open,page:s.page,rule:document.querySelector('#settings-rule').textContent,kind:document.querySelector('#settings-rule').dataset.kind,dirty:s.dirty,dot:document.querySelector('#settings-tab-general').dataset.dirty||'',
    count:document.querySelector('#settings-dirty').hidden?'':document.querySelector('#settings-dirty').textContent,leave:!bar.hidden,leaveText:document.querySelector('#settings-leave-text').textContent,
    leaveInside:!bar.hidden&&b.top>=r.top-0.5&&b.bottom<=r.bottom+0.5&&b.left>=r.left-0.5&&b.right<=r.right+0.5,discard:document.querySelector('#settings-leave-discard').disabled,focus:document.activeElement?.id||'',
    box:{left:Math.round(r.left),top:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)},title:Math.round(document.querySelector('#connection-title').getBoundingClientRect().top),
    tabs:Math.round(document.querySelector('.settings-tabs').getBoundingClientRect().top),scrollTop:d.scrollTop,search:document.querySelector('#settings-search').value,found:s.found,revealed:s.revealed};})()`;
// 一项在它那一页里看不看得见（在那一页的可见区域里），有没有在亮。
const SEEN = selector => `(()=>{const n=document.querySelector(${JSON.stringify(selector)}),row=n.closest('[data-find]')||n,page=row.closest('.settings-page'),r=row.getBoundingClientRect(),p=page.getBoundingClientRect();
  return {page:page.id,shown:!page.hidden,inView:r.height>0&&r.top>=p.top-1&&r.bottom<=p.bottom+1,glow:row.classList.contains('settings-glow')};})()`;
const settingsOpen = page => page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading&&!!${snap}.settings.values`, 'settings open', 10000).then(() => delay(250));
const closed = page => page.waitFor(`!document.querySelector('#connection-settings').open`, 'settings closed', 5000).then(() => true, () => false);

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  const issues = [], page = await openPage(cdp, { width: 1280, height: 860, issues });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready', 20000);

  // ---- 1. 五页，右上角的“设置”先看“她”；每一页下面一行说要不要点“保存设置” ----
  await realClick(page, '#open-settings'); await settingsOpen(page);
  let w = await evaluate(page, WINDOW);
  check('the settings button opens the window on 她, the first of five tabs', w.open && w.page === 'her' && (await evaluate(page, `[...document.querySelectorAll('.settings-tab')].map(t=>t.textContent).join('|')`)) === '她|模型和服务|记忆|用量|账号', w);
  check('under the tabs, 她 says a click takes effect and nothing needs saving', w.kind === 'instant' && w.rule === '这一页点了就生效，不用保存。', w);
  const rules = [];
  for (const tab of ['general', 'memory', 'usage', 'account', 'her']) { await realClick(page, '#settings-tab-' + tab); await delay(200); const now = await evaluate(page, WINDOW); rules.push([tab, now.kind, now.rule]); }
  check('only 模型和服务 says its changes wait for 保存设置; the other pages take effect at once', rules.every(([tab, kind]) => kind === (tab === 'general' ? 'save' : 'instant')) && rules[0][2] === '这一页改完要点“保存设置”才生效。', rules);
  await shot(page, 'her-1280.png');

  // ---- 2. 她这一页的开关点一下就写进 config.env ----
  const quickBefore = await configValue('QUICK_REPLIES');
  await evaluate(page, `document.querySelector('#setting-QUICK_REPLIES').scrollIntoView({block:'nearest'});true`); await delay(150);
  await realClick(page, '#setting-QUICK_REPLIES');
  await page.waitFor(`!${snap}.quickRepliesSetting.saving&&${snap}.quickRepliesSetting.state==='ready'`, 'saved', 8000).catch(() => {});
  check('a switch on 她 is written to config.env as soon as it is clicked, with no 保存设置', quickBefore !== 'off' && await configValue('QUICK_REPLIES') === 'off' && (await evaluate(page, WINDOW)).dirty.length === 0, { before: quickBefore, after: await configValue('QUICK_REPLIES') });
  await realClick(page, '#setting-QUICK_REPLIES');
  await page.waitFor(`!${snap}.quickRepliesSetting.saving&&${snap}.quickRepliesSetting.enabled===true`, 'saved back', 8000).catch(() => {});

  // ---- 3. 模型和服务：改了没保存，保存条和小点；切到别的页再回来还在 ----
  await realClick(page, '#settings-tab-general'); await delay(200);
  await evaluate(page, `document.querySelector('.settings-more').open=true;document.querySelector('#setting-MAX_OUTPUT_TOKENS').scrollIntoView({block:'center'});document.querySelector('#connection-settings').scrollTop=0;true`); await delay(150);
  await realClick(page, '#setting-MAX_OUTPUT_TOKENS'); await evaluate(page, `document.querySelector('#setting-MAX_OUTPUT_TOKENS').select();true`);
  await typeText(page, '4096'); await delay(200);
  w = await evaluate(page, WINDOW);
  const savebar = await evaluate(page, `(()=>{const b=document.querySelector('.settings-savebar').getBoundingClientRect(),p=document.querySelector('#settings-page-general').getBoundingClientRect();return {bottom:Math.round(b.bottom),pageBottom:Math.round(p.bottom),visible:b.top>=p.top&&b.bottom<=p.bottom+9};})()`);
  check('an unsaved change on 模型和服务: the save bar says how many, the tab gets a dot, and the save bar stays at the bottom of the page', w.dirty.join() === 'MAX_OUTPUT_TOKENS' && w.count === '有 1 项改动还没保存。' && w.dot === 'true' && savebar.visible, { w, savebar });
  await shot(page, 'unsaved-1280.png');
  for (const tab of ['her', 'memory', 'account', 'general']) { await realClick(page, '#settings-tab-' + tab); await delay(150); }
  check('switching pages keeps the unsaved change', await evaluate(page, `document.querySelector('#setting-MAX_OUTPUT_TOKENS').value`) === '4096' && (await evaluate(page, WINDOW)).dirty.join() === 'MAX_OUTPUT_TOKENS');

  // ---- 4. 关窗口时的确认条：×、Esc、点窗口外面 ----
  const box = (await evaluate(page, WINDOW)).box;
  await realClick(page, '#close-connection'); await delay(200);
  w = await evaluate(page, WINDOW);
  check('× with an unsaved change does not close: a bar under the title asks 保存 / 不保存 / 接着改, focus on 接着改', w.open && w.leave && w.leaveInside && w.leaveText === '有改动还没保存：' && w.focus === 'settings-leave-stay' && (await evaluate(page, `[...document.querySelectorAll('#settings-leave button')].map(b=>b.textContent).join('|')`)) === '保存|不保存|接着改', w);
  check('…and 不保存 waits a moment before it can be pressed, like the other confirmation bars', w.discard === true);
  await delay(600);
  check('…then 不保存 can be pressed', (await evaluate(page, WINDOW)).discard === false);
  await shot(page, 'leave-1280.png');
  await realClick(page, '#settings-leave-stay'); await delay(250);
  w = await evaluate(page, WINDOW); const kept = await evaluate(page, SEEN('#setting-MAX_OUTPUT_TOKENS'));
  check('接着改 puts the bar away and goes back to the changed field, in view and lit up', w.open && !w.leave && w.page === 'general' && kept.shown && kept.inView && kept.glow && w.focus === 'setting-MAX_OUTPUT_TOKENS', { w, kept });
  await key(page, 'Escape');
  check('Esc with an unsaved change asks first instead of closing', (await evaluate(page, WINDOW)).leave && (await evaluate(page, WINDOW)).open);
  await key(page, 'Escape');
  check('Esc on the bar is 接着改', !(await evaluate(page, WINDOW)).leave && (await evaluate(page, WINDOW)).open);
  await clickAt(page, Math.max(4, Math.round(box.left / 2)), Math.round(box.top + box.height / 2));
  check('a click on the dim space outside asks first too', (await evaluate(page, WINDOW)).leave && (await evaluate(page, WINDOW)).open);
  await delay(600); await realClick(page, '#settings-leave-discard');
  check('不保存 closes the window and writes nothing', await closed(page) && await configValue('MAX_OUTPUT_TOKENS') === null);
  await realClick(page, '#open-settings'); await settingsOpen(page); await realClick(page, '#settings-tab-general'); await delay(150);
  check('opened again, the field shows the saved value and nothing is unsaved', await evaluate(page, `document.querySelector('#setting-MAX_OUTPUT_TOKENS').value`) === '8192' && (await evaluate(page, WINDOW)).dirty.length === 0 && (await evaluate(page, WINDOW)).dot === '');
  await evaluate(page, `(()=>{const n=document.querySelector('#setting-MAX_OUTPUT_TOKENS');n.value='4096';n.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
  await realClick(page, '#close-connection'); await delay(150); await realClick(page, '#settings-leave-save');
  check('保存 writes the change to config.env and then closes the window', await closed(page) && await configValue('MAX_OUTPUT_TOKENS') === '4096');

  // ---- 5. 搜索框 ----
  await realClick(page, '#open-settings'); await settingsOpen(page);
  const before = await evaluate(page, WINDOW);
  await realClick(page, '#settings-search'); await typeText(page, '音量'); await delay(250);
  w = await evaluate(page, WINDOW);
  check('typing 音量 lists her speaking volume, with the page and section it is in', w.found?.[0]?.name === '她说话的音量' && w.found[0].page === 'her' && w.found[0].section === '声音' && !(await evaluate(page, `document.querySelector('#settings-found').hidden`)), w.found);
  await shot(page, 'search-1280.png');
  await key(page, 'Enter'); await delay(200);
  w = await evaluate(page, WINDOW); const volume = await evaluate(page, SEEN('#setting-VOICE_VOLUME'));
  check('Enter jumps to the first: on its page, scrolled into view, lit up; the list folds and the words stay', w.page === 'her' && volume.shown && volume.inView && volume.glow && w.search === '音量' && (await evaluate(page, `document.querySelector('#settings-found').hidden`)), { w, volume });
  check('…and the window itself does not move: the title and the tabs stay where they were', w.title === before.title && w.tabs === before.tabs && w.scrollTop === 0 && JSON.stringify(w.box) === JSON.stringify(before.box), { before: [before.title, before.tabs], after: [w.title, w.tabs, w.scrollTop] });
  await shot(page, 'search-jump-1280.png');
  await key(page, 'Escape');
  w = await evaluate(page, WINDOW);
  check('Esc in the search box clears it and keeps the window open', w.open && w.search === '' && !w.leave);
  await typeText(page, '密钥'); await delay(250);
  check('密钥 finds API Key, on 模型和服务', (await evaluate(page, WINDOW)).found?.[0]?.name === 'API Key' && (await evaluate(page, WINDOW)).found[0].page === 'general');
  await realClick(page, '#settings-found .settings-found-item'); await delay(200);
  const keyRow = await evaluate(page, SEEN('#setting-API_KEY'));
  check('a click on a result jumps there', (await evaluate(page, WINDOW)).page === 'general' && keyRow.shown && keyRow.inView && keyRow.glow, keyRow);
  await realClick(page, '#settings-search-clear');
  await realClick(page, '#close-connection');
  check('with nothing unsaved the window simply closes', await closed(page));

  // ---- 6. 从别处跳进来 ----
  await realClick(page, '#api-status'); await settingsOpen(page);
  check('the connection status at the bottom of the page opens 模型和服务', (await evaluate(page, WINDOW)).page === 'general');
  await realClick(page, '#settings-tab-her'); await delay(150);
  const voiceGrey = await evaluate(page, `({shown:!document.querySelector('#voice-unavailable').hidden,text:document.querySelector('#voice-unavailable-text').textContent,drawing:!document.querySelector('#drawing-unavailable').hidden,drawingOff:document.querySelector('#setting-IMAGES').disabled})`);
  check('on a relay the voice and drawing are greyed and say why', voiceGrey.shown && /没有语音接口/.test(voiceGrey.text) && voiceGrey.drawing && voiceGrey.drawingOff, voiceGrey);
  await evaluate(page, `document.querySelector('#voice-unavailable').scrollIntoView({block:'nearest'});document.querySelector('#connection-settings').scrollTop=0;true`); await delay(100);
  await realClick(page, '#voice-unavailable-jump'); await delay(200);
  let provider = await evaluate(page, SEEN('#setting-PROVIDER'));
  check('the voice section\'s 去换服务商 lands on the provider on 模型和服务, in view and lit up', (await evaluate(page, WINDOW)).page === 'general' && provider.shown && provider.inView && provider.glow, provider);
  await shot(page, 'jump-provider-1280.png');
  await realClick(page, '#settings-tab-her'); await delay(150);
  await evaluate(page, `document.querySelector('#drawing-unavailable').scrollIntoView({block:'nearest'});document.querySelector('#connection-settings').scrollTop=0;true`); await delay(100);
  await realClick(page, '#drawing-unavailable-jump'); await delay(200);
  provider = await evaluate(page, SEEN('#setting-PROVIDER'));
  check('so does the drawing switch\'s 去换服务商', (await evaluate(page, WINDOW)).page === 'general' && provider.inView && provider.glow, provider);
  // 提醒和待办关着：小本子里“去设置里打开提醒和待办”落到“她”这一页的那个开关。
  await realClick(page, '#settings-tab-her'); await delay(100);
  await evaluate(page, `window.NezukoApp.setRemindersEnabled(false);true`); await page.waitFor(`${snap}.remindersSetting.enabled===false&&!${snap}.remindersSetting.saving`, 'reminders off', 8000);
  await realClick(page, '#close-connection'); await closed(page);
  await evaluate(page, `window.NezukoApp.openNotebook('reminders');true`); await page.waitFor(`${snap}.notebook.open&&!${snap}.notebook.loading&&!document.querySelector('#reminders-open-settings').hidden`, 'notebook says why', 8000);
  await realClick(page, '#reminders-open-settings'); await settingsOpen(page);
  const reminders = await evaluate(page, SEEN('#setting-REMINDERS'));
  check('the notebook\'s 去设置里打开提醒和待办 closes it and lands on that switch on 她, in view and lit up', !(await evaluate(page, `document.querySelector('#notebook').open`)) && (await evaluate(page, WINDOW)).page === 'her' && reminders.inView && reminders.glow, reminders);
  await realClick(page, '#setting-REMINDERS'); await page.waitFor(`${snap}.remindersSetting.enabled===true&&!${snap}.remindersSetting.saving`, 'reminders on again', 8000);
  await realClick(page, '#close-connection'); await closed(page);
  // 按住说话灰着（中转站听不了）：她说为什么，旁边的“去换服务商”。
  await realClick(page, '#mic-button'); await page.waitFor(`!!document.querySelector('#mic-note .mic-jump')`, 'mic note', 5000).catch(() => {});
  await realClick(page, '#mic-note .mic-jump'); await settingsOpen(page);
  provider = await evaluate(page, SEEN('#setting-PROVIDER'));
  check('the 说话 note\'s 去换服务商 lands on the provider too', (await evaluate(page, WINDOW)).page === 'general' && provider.inView && provider.glow, provider);
  await realClick(page, '#close-connection'); await closed(page);
  check('1280: no console errors or warnings', issues.length === 0, issues.join(' | '));
  await page.close();

  // ---- 7. 390 宽的手机 ----
  {
    const phoneIssues = [], phone = await openPage(cdp, { width: 390, height: 844, mobile: true, issues: phoneIssues });
    await phone.navigate(fixture.url); await phone.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'phone ready', 20000);
    await phone.evaluate(`document.querySelector('#open-settings').click();true`); await settingsOpen(phone);
    const tabs = await phone.evaluate(`(()=>{const d=document.querySelector('#connection-settings').getBoundingClientRect(),list=[...document.querySelectorAll('.settings-tab')].map(n=>({r:n.getBoundingClientRect(),whole:n.scrollWidth<=n.clientWidth+1}));return {rows:new Set(list.map(x=>Math.round(x.r.top))).size,whole:list.every(x=>x.whole),inside:list.every(x=>x.r.left>=d.left&&x.r.right<=d.right),page:document.documentElement.scrollWidth<=document.documentElement.clientWidth};})()`);
    check('390px: the five tabs fit in one row, whole, inside the window; nothing scrolls sideways', tabs.rows === 1 && tabs.whole && tabs.inside && tabs.page, tabs);
    await shot(phone, 'her-390.png');
    await phone.evaluate(`document.querySelector('#settings-tab-general').click();(()=>{const n=document.querySelector('#setting-API_MODEL_OPTIONS');n.value=n.value+',phone-model';n.dispatchEvent(new Event('input',{bubbles:true}));})();true`); await delay(200);
    const bar = await phone.evaluate(`(()=>{const b=document.querySelector('.settings-savebar').getBoundingClientRect(),d=document.querySelector('#connection-settings').getBoundingClientRect();return {inside:b.left>=d.left&&b.right<=d.right&&b.bottom<=d.bottom,count:document.querySelector('#settings-dirty').textContent};})()`);
    check('390px: the save bar is inside the window and says what is unsaved', bar.inside && bar.count === '有 1 项改动还没保存。', bar);
    await shot(phone, 'unsaved-390.png');
    await phone.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);
    const leave = await phone.evaluate(WINDOW);
    check('390px: the confirmation bar shows whole inside the window', leave.leave && leave.leaveInside, leave);
    await shot(phone, 'leave-390.png');
    await delay(500); await phone.evaluate(`document.querySelector('#settings-leave-discard').click();true`);
    check('390px: 不保存 closes it', await closed(phone));
    await phone.evaluate(`document.querySelector('#open-settings').click();true`); await settingsOpen(phone);
    await phone.evaluate(`(()=>{const i=document.querySelector('#settings-search');i.focus();i.value='晚安';i.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`); await delay(250);
    const list = await phone.evaluate(`(()=>{const l=document.querySelector('#settings-found').getBoundingClientRect(),d=document.querySelector('#connection-settings').getBoundingClientRect();return {shown:!document.querySelector('#settings-found').hidden,inside:l.left>=d.left-1&&l.right<=d.right+1&&l.bottom<=844,first:${snap}.settings.found?.[0]?.name};})()`);
    check('390px: the search results fit the window', list.shown && list.inside && list.first === '晚安', list);
    await shot(phone, 'search-390.png');
    await phone.evaluate(`document.querySelector('#close-connection').click();true`);
    check('390px: no console errors or warnings', phoneIssues.length === 0, phoneIssues.join(' | '));
    await phone.close();
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
