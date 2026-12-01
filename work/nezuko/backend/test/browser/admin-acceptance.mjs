// 后台管理的浏览器验收（无头 Chrome + ui-acceptance-fixture，自动登录的管理员 13800138000，模拟模型）。管理员从设置进 /admin，普通账号进不去；
// 加号码、生成邀请码并复制（邀请码，和带登录地址的一段话）；对方在另一台设备（另一个浏览器上下文）用它登录；停用以后那台设备立即掉线；
// 踢下线；改备注、设为管理员和取消；删除；最后一个管理员删不掉、停不了；登录记录只有打码的号码；1366 两栏、390 单列；
// 控制台除了预期的网络记录（401、403、409）外没有报错。用法：npm run acceptance -- admin。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture();
const ADMIN = '13800138000', USER = '13900139000';
const snap = 'window.NezukoApp.snapshot()', admin$ = `${snap}.admin`;
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const expected = (issue, statuses) => issue.startsWith('log: network ') && new RegExp(`status of (${statuses})`).test(issue) && issue.includes('/api/');
async function until(page, expression, label, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { try { if (await page.evaluate(expression)) return true; } catch {} await delay(100); }
  throw new Error('timeout waiting for ' + label);
}
async function typeInto(page, selector, text) {
  await page.evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.value='';n.focus();return true;})()`);
  await page.s('Input.insertText', { text });
}
const click = (page, selector) => page.evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.disabled)return false;n.click();return true;})()`);
const idle = page => until(page, `!${admin$}.busy&&!${admin$}.loading`, 'the admin page idle');
const accountId = phone => fixture.authStore().findByPhone(phone).id;
// 一行账号在页面上的样子：号码、备注、身份、状态、设备和最近登录，以及按钮。
const row = (page, phone) => page.evaluate(`(()=>{const r=[...document.querySelectorAll('#admin-accounts .admin-account')].find(n=>n.querySelector('.admin-account-phone')?.textContent===${JSON.stringify(phone)});if(!r)return null;
  return {text:r.textContent,note:r.querySelector('.admin-account-note')?.textContent||'',meta:r.querySelector('.admin-account-meta')?.textContent||'',badges:[...r.querySelectorAll('.admin-badge')].map(b=>b.textContent),buttons:[...r.querySelectorAll('.admin-actions button')].map(b=>({text:b.textContent,disabled:b.disabled})),confirm:r.querySelector('.admin-confirm-text')?.textContent||''};})()`);
// 二次确认：点那一行的按钮，确认条出来，等红色按钮能点了再点。
async function confirmed(page, selector, label) {
  // 点下去的同时确认条就画好了，这时红色按钮还不能点。
  check(`${label}: the button opens a confirm strip in the page`, await click(page, selector));
  const strip = await page.evaluate(`({text:document.querySelector('.admin-confirm-text')?.textContent||'',yes:document.querySelector('.admin-confirm-yes')?.disabled,focus:document.activeElement?.dataset?.focus||''})`);
  await until(page, `${admin$}.confirm?.armed===true`, 'the armed confirm button', 3000);
  await click(page, '.admin-confirm-yes'); await idle(page); await delay(150);
  return strip;
}
async function inviteFor(page, phone) {
  await click(page, `[data-focus="invite:${accountId(phone)}"]`);
  await until(page, `document.querySelector('#admin-invite').open&&${admin$}.invite`, 'the invite dialog');
  return page.evaluate(`({code:document.querySelector('#admin-invite-code').textContent,phone:document.querySelector('#admin-invite-phone').textContent,expiry:document.querySelector('#admin-invite-expiry').textContent})`);
}
async function signInAs(page, phone, code) {
  await page.navigate(fixture.url); await until(page, `${snap}.auth.view==='login'`, 'the login card');
  await typeInto(page, '#login-phone', phone); await typeInto(page, '#login-code', code);
  await page.evaluate(`document.querySelector('#login-submit').click();true`);
  await until(page, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'signed in', 20000);
}

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  const issues = [], page = await openPage(cdp, { width: 1366, height: 900, issues }); page.issues = issues;
  // 1. 管理员在设置里看得到“后台管理”，点进 /admin。
  await page.navigate(fixture.url);
  await until(page, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'the chat');
  await click(page, '#open-settings'); await until(page, `document.querySelector('#connection-settings').open`, 'settings');
  // 账号在设置的“账号”这一页。
  await click(page, '#settings-tab-account'); await until(page, `!document.querySelector('#account-page').hidden`, 'the account page');
  const entry = await page.evaluate(`({shown:!document.querySelector('#open-admin').hidden,href:document.querySelector('#open-admin').getAttribute('href'),current:document.querySelector('#account-current').textContent,role:document.querySelector('#account-role').textContent})`);
  check('an admin sees the way to the admin page in Settings', entry.shown && entry.href === '/admin' && entry.current === '当前登录：138****8000' && entry.role === '管理员', entry);
  const chatReads = () => (fixture.stats().api['GET /api/connection'] || 0) + (fixture.stats().api['GET /api/sessions'] || 0);
  const before = chatReads();
  await page.navigate(fixture.url + '/admin');
  await until(page, `${snap}.auth.view==='admin'&&${admin$}.loaded`, 'the admin page');
  const head = await page.evaluate(`({who:document.querySelector('#admin-whoami').textContent,count:document.querySelector('#admin-count').textContent,chat:!document.querySelector('#nezuko-view').hidden,devices:[...document.querySelectorAll('#admin-devices .admin-device')].map(n=>n.querySelector('.admin-device-name').textContent)})`);
  check('/admin opens the admin page for an admin, without the chat', head.who === '当前登录：138****8000（管理员）' && head.count === '白名单里有 1 个手机号。' && !head.chat, head);
  check('the admin page reads no chat data', chatReads() === before, fixture.stats().api);
  // 这个会话是测试服务从 Node 登录的（User-Agent 是 node），所以设备名认不出；浏览器里登录的设备见下面第 4 步。
  check('this device is listed and marked as the current one', head.devices.length === 1 && head.devices[0] === '未知设备当前设备', head.devices);
  const wide = await page.evaluate(`(()=>{const a=document.querySelector('.admin-accounts').getBoundingClientRect(),d=document.querySelector('.admin-devices').getBoundingClientRect();return {accounts:[Math.round(a.left),Math.round(a.right)],devices:[Math.round(d.left),Math.round(d.right)],scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('1366: two columns, the accounts on the left and the devices on the right', wide.accounts[1] <= wide.devices[0] && wide.scroll <= wide.client, wide);
  await shot(page, 'admin-1366.png');

  // 2. 加号码：格式不对的不收；加进来以后一行显示号码、备注、身份、状态、在线设备数和最近登录。
  await typeInto(page, '#admin-add-phone', '12345'); await click(page, '#admin-add-button'); await idle(page);
  const refused = await page.evaluate(`({text:document.querySelector('#admin-accounts-result').textContent,state:document.querySelector('#admin-accounts-result').dataset.state})`);
  check('a malformed number is refused with the reason', refused.text === '请填写正确的 11 位手机号。' && refused.state === 'error', refused);
  await typeInto(page, '#admin-add-phone', '139 0013 9000'); await typeInto(page, '#admin-add-note', '我的平板'); await click(page, '#admin-add-button');
  await until(page, `${admin$}.count===2`, 'the new number');
  let line = await row(page, USER);
  check('the new number is on the whitelist with its note, as a normal account, not signed in yet', line && line.note === '备注：我的平板' && line.badges.join(',') === '普通账号,正常' && line.meta === '没有设备在线 · 还没登录过', line);
  check('the count and the form follow', (await page.evaluate(`document.querySelector('#admin-count').textContent`)) === '白名单里有 2 个手机号。' && (await page.evaluate(`document.querySelector('#admin-add-phone').value+document.querySelector('#admin-add-note').value`)) === '');
  check('every row offers the five actions', JSON.stringify(line.buttons.map(button => button.text)) === JSON.stringify(['生成邀请码', '改备注', '设为管理员', '停用', '删除']), line.buttons);

  // 3. 生成邀请码：对话框里有邀请码和到期时间，两个复制按钮；关掉以后页面上就没有它了。
  await page.evaluate(`(()=>{window.__copied=[];const c=navigator.clipboard;if(c&&c.writeText){const original=c.writeText.bind(c);c.writeText=text=>{window.__copied.push(text);return original(text).catch(()=>{});};}return true;})()`);
  const shown = await inviteFor(page, USER);
  check('the invite shows in a dialog: 8 easy characters, the number and when it runs out', /^[A-HJKMNP-Z2-9]{8}$/.test(shown.code) && shown.phone === '手机号：' + USER && /前有效（7 天），只能用一次。$/.test(shown.expiry), shown);
  await click(page, '#admin-copy-code'); await until(page, `${admin$}.copied==='code'||document.querySelector('#admin-invite-result').dataset.state==='error'`, 'copied');
  const copiedCode = await page.evaluate(`({copied:window.__copied.at(-1),note:document.querySelector('#admin-invite-result').textContent})`);
  check('"复制邀请码" copies just the code', copiedCode.copied === shown.code && copiedCode.note === '已复制邀请码。', copiedCode);
  await click(page, '#admin-copy-message'); await until(page, `${admin$}.copied==='message'`, 'the message copied');
  const message = await page.evaluate(`window.__copied.at(-1)`);
  check('"复制发给对方的一段话" copies the address, the number and the code', message.includes(`登录地址：${fixture.url}/`) && message.includes('手机号：' + USER) && message.includes('邀请码：' + shown.code) && message.includes('7 天内有效'), message);
  await page.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(300);
  const dialog = await page.evaluate(`(()=>{const r=document.querySelector('#admin-invite').getBoundingClientRect();return {left:r.left,right:r.right};})()`);
  check('390px: the invite dialog fits the screen', dialog.left >= 0 && dialog.right <= 390, dialog);
  await shot(page, 'invite-390.png');
  await page.s('Emulation.clearDeviceMetricsOverride'); await delay(200);
  // 邀请码在对话框的 close 事件里清空（close 事件比 open 变成 false 晚一点）：等那一格空了再查。
  await click(page, '#admin-invite-close'); await until(page, `!document.querySelector('#admin-invite').open&&!document.querySelector('#admin-invite-code').textContent`, 'the dialog closed');
  check('once closed, the code is nowhere in the page', !(await page.evaluate(`document.body.textContent.includes(${JSON.stringify(shown.code)})||JSON.stringify(${snap}).includes(${JSON.stringify(shown.code)})`)));
  line = await row(page, USER);
  check('the row says an invite is waiting and until when', /有一个邀请码还没用，.* 前有效$/.test(line.meta), line.meta);

  // 4. 对方在另一台设备用它登录；普通账号打开 /admin 只看到“只有管理员能进”，后台的接口也不给。
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  const userIssues = [], device = await openPage(cdp, { width: 1280, height: 860, issues: userIssues, browserContextId }); device.issues = userIssues;
  await signInAs(device, USER, shown.code);
  check('the invited number signs in on its own device', (await device.evaluate(`${snap}.auth.account.phone`)) === '139****9000');
  await device.navigate(fixture.url + '/admin');
  await until(device, `${snap}.auth.view==='admin'&&${admin$}.denied===true`, 'the refusal');
  const denied = await device.evaluate(`({denied:!document.querySelector('#admin-denied').hidden,main:!document.querySelector('#admin-main').hidden,text:document.body.textContent,status:0})`);
  const apiStatus = await device.evaluate(`fetch('/api/auth/me').then(r=>r.json()).then(me=>fetch('/api/admin/overview',{headers:{'X-Nezuko-Token':me.csrfToken}})).then(r=>r.status)`);
  check('a normal account cannot get into the admin page: a refusal, no list, no numbers', denied.denied && !denied.main && !denied.text.includes(ADMIN) && !denied.text.includes(USER) && apiStatus === 403, { denied: denied.denied, main: denied.main, apiStatus });
  await device.navigate(fixture.url); await until(device, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'back in the chat');
  await page.evaluate(`window.NezukoApp.loadAdmin();true`); await idle(page);
  const devices = await page.evaluate(`[...document.querySelectorAll('#admin-devices .admin-device-group')].map(g=>({who:g.querySelector('.admin-device-who').textContent,devices:[...g.querySelectorAll('.admin-device')].map(d=>({name:d.querySelector('.admin-device-name').textContent,meta:d.querySelector('.admin-device-meta').textContent}))}))`);
  const theirs = devices.find(group => group.who.startsWith(USER));
  check('the devices list shows its device by name, with first login, last activity and a rough IP', theirs && theirs.devices.length === 1 && theirs.devices[0].name === 'Windows · Chrome' && /^首次登录 .+ · 最近活动 .+ · IP 本机$/.test(theirs.devices[0].meta), devices);
  line = await row(page, USER);
  check('its row now says one device and when it signed in', /^1 台设备在线 · 最近登录 /.test(line.meta), line.meta);

  // 5. 停用：确认以后，那台设备马上掉线（正在看的回复的事件流立刻断开，页面回到登录卡片）。
  await device.evaluate(`window.NezukoApp.setDraft('SLOW 慢慢说，别停');document.querySelector('#send').click();true`);
  await until(device, `${snap}.responding===true`, 'a reply streaming on the other device');
  const strip = await confirmed(page, `[data-focus="disable:${accountId(USER)}"]`, 'disable');
  check('the confirm strip says what happens, the red button waits and the focus is on cancel', /^停用 13900139000？它的所有设备会马上下线/.test(strip.text) && strip.yes === true && strip.focus === 'confirm-no', strip);
  const dropped = Date.now();
  await until(device, `${snap}.auth.view==='login'`, 'the other device signed out', 5000);
  check('the disabled number\'s device drops off at once', Date.now() - dropped < 5000 && /登录已失效/.test(await device.evaluate(`document.querySelector('#login-result').textContent`)), Date.now() - dropped);
  line = await row(page, USER);
  check('the row says disabled, no device, and no invite can be generated for it', line.badges.includes('已停用') && /^没有设备在线/.test(line.meta) && line.buttons.find(button => button.text === '生成邀请码').disabled && line.buttons.some(button => button.text === '启用'), line);

  // 6. 启用、再生成邀请码、再登录；然后在“登录设备”里把它踢下线。
  await click(page, `[data-focus="disable:${accountId(USER)}"]`); await idle(page);
  check('enabling takes one click', (await row(page, USER)).badges.includes('正常'));
  const again = await inviteFor(page, USER); await click(page, '#admin-invite-close');
  await signInAs(device, USER, again.code);
  await page.evaluate(`window.NezukoApp.loadAdmin();true`); await idle(page);
  const session = fixture.authStore().listDevices().find(item => item.accountId === accountId(USER));
  const kick = await confirmed(page, `[data-focus="kick:${session.id}"]`, 'kick');
  check('kicking a device asks first, then it is gone from the list', /^把这台设备（Windows · Chrome）踢下线？/.test(kick.text) && !(await page.evaluate(`document.querySelector('#admin-devices').textContent.includes(${JSON.stringify(USER)})`)), kick);
  await device.evaluate(`window.NezukoApp.loadHistory();true`);
  await until(device, `${snap}.auth.view==='login'`, 'the kicked device signed out', 5000);
  check('the kicked device is signed out on its next request', true);

  // 7. 改备注；设为管理员再取消。
  await click(page, `[data-focus="note:${accountId(USER)}"]`);
  await until(page, `document.querySelector('.admin-note-input')`, 'the note field');
  check('the note is edited in place, starting from the old one', (await page.evaluate(`document.querySelector('.admin-note-input').value`)) === '我的平板');
  await page.evaluate(`document.querySelector('.admin-note-input').select();true`); await page.s('Input.insertText', { text: '小明的手机' });
  for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await until(page, `!document.querySelector('.admin-note-input')`, 'the note saved'); await idle(page);
  check('Enter saves the new note', (await row(page, USER)).note === '备注：小明的手机');
  await click(page, `[data-focus="role:${accountId(USER)}"]`); await idle(page);
  check('"设为管理员" makes it an admin', (await row(page, USER)).badges.includes('管理员'));
  const demote = await confirmed(page, `[data-focus="role:${accountId(USER)}"]`, 'demote');
  check('"取消管理员" asks first, then it is a normal account again', /取消 13900139000 的管理员身份/.test(demote.text) && (await row(page, USER)).badges.includes('普通账号'), demote);

  // 8. 删除；最后一个管理员删不掉、停不了。
  const remove = await confirmed(page, `[data-focus="delete:${accountId(USER)}"]`, 'delete');
  check('deleting asks first, then the number is gone', /^删除 13900139000？/.test(remove.text) && (await page.evaluate(`document.querySelector('#admin-count').textContent`)) === '白名单里有 1 个手机号。', remove);
  const last = await confirmed(page, `[data-focus="delete:${accountId(ADMIN)}"]`, 'delete the last admin');
  const lastResult = await page.evaluate(`({text:document.querySelector('#admin-accounts-result').textContent,state:document.querySelector('#admin-accounts-result').dataset.state,view:${snap}.auth.view})`);
  check('the last admin cannot be deleted: the page says why and nothing changes', /^删除你自己的号码 13800138000？/.test(last.text) && lastResult.text === '这是最后一个管理员，不能删除。先把另一个号码设为管理员。' && lastResult.state === 'error' && lastResult.view === 'admin' && (await page.evaluate(`${admin$}.count`)) === 1, { last, lastResult });
  await confirmed(page, `[data-focus="disable:${accountId(ADMIN)}"]`, 'disable the last admin');
  check('nor disabled', (await page.evaluate(`document.querySelector('#admin-accounts-result').textContent`)) === '这是最后一个管理员，不能停用。先把另一个号码设为管理员。' && (await row(page, ADMIN)).badges.includes('正常'));

  // 9. 登录记录：成功和失败都在，号码只有打码的样子。
  await typeInto(device, '#login-phone', USER); await typeInto(device, '#login-code', 'ABCDEFGH');
  await device.evaluate(`document.querySelector('#login-submit').click();true`); await delay(600);
  await page.evaluate(`window.NezukoApp.loadAdmin();true`); await idle(page);
  const log = await page.evaluate(`[...document.querySelectorAll('#admin-logins .admin-log-row')].map(r=>({outcome:r.dataset.outcome,phone:r.querySelector('.admin-log-phone').textContent,ip:r.querySelector('.admin-log-ip').textContent,text:r.querySelector('.admin-log-outcome').textContent}))`);
  check('the login records show recent attempts with time, masked number, IP and outcome', log.length >= 3 && log[0].outcome === 'failure' && log[0].text === '失败 · 号码不在白名单' && log.some(item => item.outcome === 'success' && item.text === '成功 · Windows · Chrome' && item.phone.startsWith('139****9000')) && log.every(item => /^\d{3}\*{4}\d{4}/.test(item.phone) && item.ip === '127.0.0.1'), log.slice(0, 5));
  check('no full number appears in the login records', !(await page.evaluate(`document.querySelector('#admin-logins').textContent`)).match(/\d{11}/));

  // 10. 390 宽：一列，卡片和按钮都在屏幕里，不会左右滚，输入框 16px 字。
  await page.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await delay(400);
  const phone = await page.evaluate(`(()=>{const cards=[...document.querySelectorAll('.admin-card')].map(n=>{const r=n.getBoundingClientRect();return [Math.round(r.left),Math.round(r.right)];});const buttons=[...document.querySelectorAll('#admin-view button')].filter(b=>b.getClientRects().length&&!b.closest('dialog')).map(b=>b.getBoundingClientRect());
    return {cards,inside:buttons.every(r=>r.left>=0&&r.right<=390),fonts:[...document.querySelectorAll('#admin-add input')].map(n=>parseFloat(getComputedStyle(n).fontSize)),scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: one column, everything inside the screen, 16px fields, no sideways scrolling', phone.cards.every(card => card[0] === phone.cards[0][0] && card[1] <= 390 && card[0] >= 0) && phone.inside && phone.fonts.every(size => size >= 16) && phone.scroll <= phone.client, phone);
  await shot(page, 'admin-390.png');
  check('the admin page has no errors besides the refused malformed number and the refused deletion', page.issues.filter(issue => !expected(issue, '400|409')).length === 0, page.issues);
  check('the other device has no errors besides the expected refusals', userIssues.filter(issue => !expected(issue, '401|403')).length === 0, userIssues);
  await device.close(); await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
