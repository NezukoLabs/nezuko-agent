// 登录的浏览器验收（无头 Chrome + ui-acceptance-fixture，不自动登录，模拟模型）。没登录时只有登录视图，不读任何聊天数据；邀请码不对、
// 号码不在白名单（回答一样）、成功登录、同一个码不能用两次（另一个浏览器上下文当作另一台设备）、刷新后仍然登录、登录时钟快进 31 天后要重新登录、
// 多次失败被锁（15 分钟后可以）、退出登录；1280 和 390 宽都看布局；控制台除了预期的 401/429 网络记录外没有报错。
// 用法：npm run acceptance -- login。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const fixture = await createUiAcceptanceFixture({ signedIn: false });
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const PHONE = '13900139000', MASKED = '139****9000';
const user = fixture.authStore().addAccount({ phone: PHONE, note: '验收用户' });
const invite = async () => (await fixture.authStore().issueInvite(user.id)).code;
const snap = 'window.NezukoApp.snapshot()';
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
// 预期中的网络记录：没登录时问“现在是谁”的 401、登录失败的 401 和被锁的 429、会话没了以后的请求的 401。页面自己不该有任何报错。
const expected = issue => issue.startsWith('log: network ') && /status of (401|429)/.test(issue) && issue.includes('/api/');
// 等到某个条件成立；页面正在重新载入时读不了，过一会儿再看。
async function until(page, expression, label, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { try { if (await page.evaluate(expression)) return true; } catch {} await delay(100); }
  throw new Error('timeout waiting for ' + label);
}
// 像人一样：点进输入框，清空，再打字。
async function typeInto(page, selector, text) {
  await page.evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});n.value='';n.focus();return true;})()`);
  await page.s('Input.insertText', { text });
}
async function submit(page, phone, code) {
  await typeInto(page, '#login-phone', phone); await typeInto(page, '#login-code', code);
  await page.evaluate(`document.querySelector('#login-submit').click();true`);
  await until(page, `!${snap}.auth.busy&&document.querySelector('#login-submit').textContent==='登录'`, 'the login answer', 10000);
  await delay(150);
}
const loginView = page => page.evaluate(`(()=>{const v=document.querySelector('#login-view'),c=document.querySelector('#login-form').getBoundingClientRect(),p=document.querySelector('#login-portrait'),r=p.getBoundingClientRect(),result=document.querySelector('#login-result');
  return {view:${snap}.auth.view,shown:!v.hidden,chat:!document.querySelector('#nezuko-view').hidden,admin:!document.querySelector('#admin-view').hidden,result:result.textContent,state:result.dataset.state||'',hint:document.querySelector('.login-hint').textContent,
    card:{left:Math.round(c.left),right:Math.round(c.right),top:Math.round(c.top),bottom:Math.round(c.bottom),width:Math.round(c.width)},portrait:{data:(p.getAttribute('src')||'').startsWith('data:image/png;base64,'),loaded:p.complete&&p.naturalWidth>0,width:Math.round(r.width),height:Math.round(r.height)},
    scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,fonts:[...document.querySelectorAll('#login-form input')].map(n=>parseFloat(getComputedStyle(n).fontSize)),focus:document.activeElement?.id||''};})()`);
const apiAsked = () => Object.keys(fixture.stats().api).filter(key => /^(GET|POST) \/api\//.test(key));

let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  const issues = [], page = await openPage(cdp, { width: 1280, height: 860, issues }); page.issues = issues;
  // 1. 没登录：只有登录卡片，背景是她的立绘；除了“现在是谁”什么都没问。
  await page.navigate(fixture.url);
  await until(page, `${snap}.auth.view==='login'`, 'the login view');
  let view = await loginView(page);
  check('signed out, the page shows only the login card', view.shown && !view.chat && !view.admin && view.card.width >= 320 && view.card.left >= 0 && view.card.right <= 1280, view);
  check('the card says where an invite comes from', view.hint === '没有邀请码？请联系管理员', view.hint);
  check('her portrait is in the background, from the page itself', view.portrait.data && view.portrait.loaded && view.portrait.height > 400 && view.portrait.width > 200, view.portrait);
  check('nothing but who is signed in was asked: no history, settings or chat data', JSON.stringify(apiAsked()) === JSON.stringify(['GET /api/auth/me']), fixture.stats().api);
  check('the phone field has the focus', view.focus === 'login-phone', view.focus);
  check('1280: nothing scrolls sideways', view.scroll <= view.client, view);
  await shot(page, 'login-1280.png');

  // 2. 邀请码不对、号码不在白名单：一样的笼统说法，还在登录页。
  const first = await invite(), other = (first[0] === 'A' ? 'B' : 'A') + first.slice(1);
  await submit(page, PHONE, other);
  view = await loginView(page);
  check('a wrong invite is refused with the general reason and the page stays on the login card', view.shown && view.result === '手机号或邀请码不对。' && view.state === 'error' && view.focus === 'login-code', view);
  await submit(page, '13700137000', first);
  view = await loginView(page);
  check('a number that is not on the whitelist gets exactly the same answer', view.shown && view.result === '手机号或邀请码不对。', view.result);
  check('still nothing of the chat was read', !apiAsked().some(key => !/^(GET \/api\/auth\/me|POST \/api\/auth\/login)$/.test(key)), apiAsked());

  // 3. 成功登录：+86、横线和小写字母都行；进入原来的页面，设置里显示打码的号码和退出登录。
  await submit(page, '+86 139-0013-9000', first.toLowerCase());
  await until(page, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'signed in and connected');
  view = await loginView(page);
  check('the right invite signs in: the login card goes and the chat opens and connects', !view.shown && view.chat && (await page.evaluate(`${snap}.auth.account.phone`)) === MASKED, view);
  check('the session cookie is HttpOnly: page scripts cannot read it', await page.evaluate(`!document.cookie.includes('nezuko_session')`));
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await until(page, `document.querySelector('#connection-settings').open`, 'settings');
  // 账号在设置的“账号”这一页。
  await page.evaluate(`document.querySelector('#settings-tab-account').click();true`); await until(page, `!document.querySelector('#account-page').hidden`, 'the account page');
  const account = await page.evaluate(`({current:document.querySelector('#account-current').textContent,role:document.querySelector('#account-role').textContent,admin:!!document.querySelector('#open-admin:not([hidden])'),logout:!document.querySelector('#logout').hidden&&document.querySelector('#logout').getClientRects().length>0})`);
  check('Settings says who is signed in (masked) with a way to log out; a normal account has no way to the admin page', account.current === '当前登录：' + MASKED && account.role === '普通账号' && !account.admin && account.logout, account);
  check('人设 is still the first section, on the first page 她; the account has its own page, 账号, the last one', await page.evaluate(`(()=>{const s=document.querySelector('.persona-section'),a=document.querySelector('.account-section'),tabs=[...document.querySelectorAll('.settings-tab')];return s.parentElement.id==='settings-page-her'&&s.parentElement.firstElementChild===s&&!!a.closest('#account-page')&&tabs[0].id==='settings-tab-her'&&tabs.at(-1).id==='settings-tab-account';})()`));
  await page.evaluate(`document.querySelector('.account-section').scrollIntoView({block:'center'});true`); await delay(200);
  await shot(page, 'settings-account-1280.png');
  await page.evaluate(`document.querySelector('#close-connection').click();true`);

  // 4. 同一个码不能用两次：另一台设备（另一个浏览器上下文，cookie 分开）拿它登录不行；新的邀请码可以，两台同时登录着。
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  const otherIssues = [], device = await openPage(cdp, { width: 1280, height: 860, issues: otherIssues, browserContextId }); device.issues = otherIssues;
  await device.navigate(fixture.url); await until(device, `${snap}.auth.view==='login'`, 'the login view on the other device');
  await submit(device, PHONE, first);
  view = await loginView(device);
  check('the same invite does not work a second time, not even on another device', view.shown && view.result === '手机号或邀请码不对。', view.result);
  await submit(device, PHONE, await invite());
  await until(device, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'the other device signed in');
  await page.evaluate(`window.NezukoApp.checkConnection();true`); await delay(400);
  check('a new invite signs in the second device, and the first one stays signed in', (await page.evaluate(`${snap}.auth.view`)) === 'chat' && fixture.authStore().listDevices().filter(item => item.accountId === user.id).length === 2);
  check('the other device has no page errors besides the refused login', otherIssues.filter(issue => !expected(issue)).length === 0, otherIssues);
  await device.close(); await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});

  // 5. 刷新以后还登录着；聊天照常。
  await page.navigate(fixture.url);
  await until(page, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'still signed in after a reload');
  check('after a reload the page is still signed in', (await loginView(page)).chat);
  await page.evaluate(`window.NezukoApp.setDraft('登录以后说的第一句话');document.querySelector('#send').click();true`);
  await until(page, `(x=>x.messages.length===2&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'a reply', 30000);
  check('signed in, the chat works', (await page.evaluate(`${snap}.messages.at(-1).content`)).includes('本地验收测试回复'));

  // 6. 30 天没来：登录时钟快进 31 天，下一次请求就要重新登录；聊天藏在登录卡片后面。
  await control({ authAdvanceMinutes: 31 * 1440 });
  await page.evaluate(`window.NezukoApp.loadHistory();true`);
  await until(page, `${snap}.auth.view==='login'`, 'back on the login card', 10000);
  view = await loginView(page);
  check('31 days later the session has ended: the next request brings the login card back with the reason', view.shown && !view.chat && /登录已失效/.test(view.result), view);
  check('the expired session is gone from the server too', fixture.authStore().listDevices().length === 0);
  await page.navigate(fixture.url); await until(page, `${snap}.auth.view==='login'`, 'the login card after a reload');
  check('a reload after that shows the login card as well', (await loginView(page)).shown);

  // 7. 多次失败被锁：5 次不对，第 6 次连正确的码也不收，邀请码也没用掉；15 分钟以后正确的码可以登录，之前的对话都在。
  const fresh = await invite();
  for (let n = 0; n < 5; n++) await submit(page, PHONE, other);
  await submit(page, PHONE, fresh);
  view = await loginView(page);
  check('five wrong invites in a row lock this number and this computer for a while: even the right one is refused', view.shown && /^试错次数太多了，请 1[45] 分钟后再试。$/.test(view.result) && view.state === 'error', view.result);
  const records = fixture.authStore().recentLogins(20);
  check('the login records keep the failures and the lock, with the number masked', records.slice(0, 6).map(row => row.outcome).join(',') === 'locked,failure,failure,failure,failure,failure' && records.every(row => /^\d{3}\*{4}\d{4}$/.test(row.phone)), records.slice(0, 7));
  await control({ authAdvanceMinutes: 31 * 1440 + 16 });
  await submit(page, PHONE, fresh);
  await until(page, `${snap}.auth.view==='chat'&&${snap}.connection.ready===true`, 'signed in after the lock ran out', 20000);
  await until(page, `${snap}.historyItems.length>=1`, 'the history');
  check('after the lock runs out the right invite signs in, and the earlier conversation is still there', (await page.evaluate(`${snap}.historyItems.map(item=>item.title)`)).includes('登录以后说的第一句话'));

  // 8. 退出登录：设置里点“退出登录”，页内再确认一次；回到登录卡片，服务也不认这个会话了。
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await until(page, `document.querySelector('#connection-settings').open`, 'settings');
  await page.evaluate(`document.querySelector('#settings-tab-account').click();true`); await until(page, `!document.querySelector('#account-page').hidden`, 'the account page');
  await page.evaluate(`document.querySelector('#logout').click();true`);
  const asking = await page.evaluate(`({confirm:!document.querySelector('#logout-confirm').hidden,text:document.querySelector('#logout-confirm-text').textContent,yes:document.querySelector('#logout-yes').disabled,focus:document.activeElement?.id})`);
  check('logging out asks once more in the page, and the red button waits a moment', asking.confirm && /之后要用新的邀请码才能再登录/.test(asking.text) && asking.yes === true && asking.focus === 'logout-no', asking);
  await until(page, `!document.querySelector('#logout-yes').disabled`, 'the logout button armed', 3000);
  await page.evaluate(`document.querySelector('#logout-yes').click();true`);
  await until(page, `${snap}.auth.view==='login'&&document.querySelector('#login-result').textContent==='已退出登录。'`, 'logged out', 15000);
  check('after logging out the page is back on the login card and says so', (await loginView(page)).shown);
  check('the server no longer accepts this browser', (await page.evaluate(`fetch('/api/auth/me').then(r=>r.status)`)) === 401 && fixture.authStore().listDevices().length === 0);

  // 9. 390 宽：卡片放得下，输入框 16px 字（手机上不会自动放大），不会左右滚，立绘在后面。
  await page.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.navigate(fixture.url); await until(page, `${snap}.auth.view==='login'`, 'the login card at 390');
  await delay(300);
  view = await loginView(page);
  check('390px: the card fits the screen, the fields use 16px text and nothing scrolls sideways', view.card.left >= 0 && view.card.right <= 390 && view.card.width >= 320 && view.fonts.every(size => size >= 16) && view.scroll <= view.client, view);
  check('390px: her portrait is still behind the card', view.portrait.loaded && view.portrait.height > 300, view.portrait);
  await shot(page, 'login-390.png');
  check('no page errors; the only console lines are the expected 401 and 429 answers', page.issues.filter(issue => !expected(issue)).length === 0, page.issues);
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
