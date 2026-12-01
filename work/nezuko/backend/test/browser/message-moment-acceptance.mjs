// Headless Chrome (CDP) acceptance: “记进回忆” under a message. With the human Nezuko at 1280 and the service clock on the real time
// (greetings on): before you reply, her greeting has no 记进回忆; after a chat each finished message (hers and yours) has it. Clicking it opens
// a small form under that message, the title in focus and the detail filled in from her words (the action in brackets gone, the
// lines run together); Esc and 取消 close it with nothing kept; a title longer than 30 characters cannot be typed. Two days later,
// 记下 keeps it: the form closes and “记进回忆了” shows above the input box; the moment's day is the day of the message. Clicking
// 记进回忆 on that message again says it is kept already, also after the page is reloaded. The line's 去看看 opens the notebook on
// 我们的回忆, where it shows as 记下的这一刻 with “来自《…》”; from another conversation, clicking that opens the conversation with the
// message in view, lit up. One that looks like a password is refused and said so in the form. At 390px the form and the line fit
// the screen. No model request is made for any of it. No console errors or warnings besides the refused one.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made.
// Usage: npm run acceptance -- message-moment (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const MODEL_COUNTS = ['upstreamCount', 'memoryCount', 'greetingCount', 'diaryCount', 'goodnightCount', 'reminderCount', 'onboardingCount', 'recentCount', 'lifeCount', 'weekCount', 'speechCount', 'listenCount'];
const modelCalls = fixture => { const stats = fixture.stats(); return MODEL_COUNTS.reduce((sum, key) => sum + (stats[key] || 0), 0); };
const adds = fixture => fixture.stats().api['POST /api/moments/add'] || 0;
const pad = value => String(value).padStart(2, '0');
const local = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const clockOf = date => `${local(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
const dayWords = date => { const [year, month, day] = date.split('-').map(Number); return `${year}年${month}月${day}日`; };
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const api = async (fixture, route) => { const response = await fetch(fixture.url + route, { headers: fixture.headers }); return { status: response.status, data: await response.json() }; };
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length>=${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done'&&!x.messages.some(row=>String(row.id).startsWith('local_')))(${snap})`, 'reply done', 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
const KEYS = { Escape: 27 };
const key = async (page, name) => { for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: KEYS[name], nativeVirtualKeyCode: KEYS[name] }); await delay(150); };
const type = async (page, text) => { await page.s('Input.insertText', { text }); await delay(100); };
const node = id => `document.querySelector('#messages [data-message-id=${JSON.stringify(id)}]')`;
const remember = (page, id) => page.evaluate(`(()=>{const button=${node(id)}?.querySelector('.message-moment');if(!button||button.hidden)return false;button.click();return true;})()`);
const formOpen = (page, id) => page.waitFor(`!!${node(id)}?.querySelector('.moment-inline')`, 'the form under the message', 5000).then(() => delay(150)).then(() => true, () => false);
// 表单现在的样子：在不在那条消息下面、焦点、两个输入框、按钮、错误、位置。
const FORM = id => `(()=>{const message=${node(id)},form=message?.querySelector('.moment-inline');if(!form)return null;const r=form.getBoundingClientRect(),actions=message.querySelector('.message-actions').getBoundingClientRect();
  const [title,detail]=form.querySelectorAll('input');return {head:form.querySelector('.moment-inline-head').textContent,labels:[...form.querySelectorAll('.moment-inline-field')].map(label=>label.firstChild.textContent),title:title.value,titleMax:title.maxLength,detail:detail.value,detailMax:detail.maxLength,
  focused:document.activeElement===title,save:form.querySelector('.moment-inline-save').disabled,error:form.querySelector('.moment-inline-error').hidden?'':form.querySelector('.moment-inline-error').textContent,
  below:r.top>=actions.bottom-1,left:r.left,right:r.right,width:innerWidth,expanded:message.querySelector('.message-moment').getAttribute('aria-expanded'),sideways:document.documentElement.scrollWidth>document.documentElement.clientWidth};})()`;
const TOAST = `(()=>{const toast=document.querySelector('#moment-toast'),r=toast.getBoundingClientRect(),input=document.querySelector('#prompt')?.closest('form')?.getBoundingClientRect();return {shown:!toast.hidden,text:document.querySelector('#moment-toast-text').textContent,left:r.left,right:r.right,bottom:r.bottom,width:innerWidth,inputTop:input?input.top:null,open:document.querySelector('#moment-toast-open').textContent};})()`;
const save = (page, id) => page.evaluate(`(()=>{const form=${node(id)}?.querySelector('.moment-inline');if(!form)return false;form.querySelector('.moment-inline-save').click();return true;})()`);

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  // 开场问候开着；日记、记忆和她的小日子关掉：不补写日记、聊完不整理记忆，这样能数清楚“记进回忆”一个模型请求都没有。
  // 服务的时钟对准真实的现在（消息按真实的时刻存），过一会儿再往后拨两天。
  const fixture = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nDIARY=off\nMEMORY=off\nHER_LIFE=off' }); fixtures.push(fixture);
  await control(fixture, { today: clockOf(new Date()) }); await fixture.signIn(cdp);
  let page = await ready(cdp, fixture.url);
  // 1. Before you reply, her greeting is not saved yet: no 记进回忆 under it.
  await page.waitFor(`${snap}.greeting?.status==='ready'&&!!document.querySelector('#messages .message.greeting')`, 'greeting shown', 10000).catch(() => {});
  const greeting = await page.evaluate(`(()=>{const node=document.querySelector('#messages .message.greeting');return node?{id:node.dataset.messageId||'',hidden:node.querySelector('.message-moment').hidden}:null;})()`);
  check('before you reply, her greeting has no 记进回忆', !!greeting && greeting.hidden === true, greeting);
  // 2. A chat: each finished message, hers and yours, has 记进回忆.
  await say(page, 'SPLIT_PROBE 今天面试过了！');
  const rows = await page.evaluate(`${snap}.messages.map(row=>({id:row.id,role:row.role,status:row.status,content:row.content}))`);
  const mine = rows.findLast(row => row.role === 'user'), reply = rows.at(-1), conversationId = await page.evaluate(`${snap}.sessionId`), said = local(new Date());
  const buttons = await page.evaluate(`[...document.querySelectorAll('#messages .message')].map(node=>({id:node.dataset.messageId,shown:!node.querySelector('.message-moment').hidden,label:node.querySelector('.message-moment').textContent}))`);
  check('after the chat, your message and her reply both have 记进回忆', ['user', 'assistant'].every(role => buttons.find(item => item.id === (role === 'user' ? mine.id : reply.id))?.shown) && buttons.every(item => item.label === '记进回忆'), buttons);
  await delay(1200);
  const calls0 = modelCalls(fixture);
  // 3. Click it under her reply: a small form under it, the title in focus, the detail filled in from her words.
  check('clicking it under her reply…', await remember(page, reply.id));
  check('…opens a small form under that message', await formOpen(page, reply.id));
  let form = await page.evaluate(FORM(reply.id));
  check('the form asks 这一刻是什么 and 细节, the title empty and in focus, 记下 not yet possible', !!form && form.head === '记进回忆' && JSON.stringify(form.labels) === JSON.stringify(['这一刻是什么', '细节']) && form.title === '' && form.focused && form.save && form.below && form.expanded === 'true', form);
  check('the detail is her words cleaned up: the action in brackets gone, the lines run together, at most 60', form?.detail === '好呀，我在呢。今天也辛苦啦，要好好吃饭。早点休息哦。' && form.titleMax === 30 && form.detailMax === 60, form?.detail);
  await shot(page, 'moment-form-1280.png');
  // 4. Esc closes it, 取消 too, with nothing kept; a title over 30 characters cannot be typed.
  await key(page, 'Escape');
  form = await page.evaluate(FORM(reply.id));
  check('Esc closes it with nothing kept', form === null && adds(fixture) === 0 && await page.evaluate(`${node(reply.id)}.querySelector('.message-moment').getAttribute('aria-expanded')==='false'`));
  await remember(page, reply.id); await formOpen(page, reply.id);
  await type(page, '一'.repeat(40));
  form = await page.evaluate(FORM(reply.id));
  check('a title longer than 30 characters cannot be typed', Array.from(form?.title || '').length === 30, Array.from(form?.title || '').length);
  await page.evaluate(`${node(reply.id)}.querySelector('.moment-inline-cancel').click();true`); await delay(150);
  check('取消 closes it with nothing kept', await page.evaluate(FORM(reply.id)) === null && adds(fixture) === 0);
  // 5. Two days later, 记下 keeps it; the form closes and a line shows above the input box.
  const later = new Date(Date.now() + 2 * 86400000); later.setHours(21, 0, 0, 0);
  await control(fixture, { today: clockOf(later) });
  await remember(page, reply.id); await formOpen(page, reply.id);
  form = await page.evaluate(FORM(reply.id));
  check('opened again, it starts afresh with her words', form?.title === '' && form.detail === '好呀，我在呢。今天也辛苦啦，要好好吃饭。早点休息哦。', form);
  await type(page, '面试过了，她比我还开心');
  check('记下 can be pressed once there is a title', await page.evaluate(`!${node(reply.id)}.querySelector('.moment-inline-save').disabled`));
  await save(page, reply.id);
  await page.waitFor(`!document.querySelector('#moment-toast').hidden`, 'the line above the input', 8000).catch(() => {});
  let toast = await page.evaluate(TOAST);
  check('记下 keeps it: the form closes and “记进回忆了” shows above the input box with 去看看', toast.shown && toast.text === '记进回忆了。' && toast.open === '去看看' && await page.evaluate(FORM(reply.id)) === null && adds(fixture) === 1 && (toast.inputTop === null || toast.bottom <= toast.inputTop + 1), toast);
  await shot(page, 'moment-saved-1280.png');
  const kept = (await api(fixture, '/api/moments')).data.items.find(item => item.title === '面试过了，她比我还开心');
  check('the moment is 记下的这一刻 on the day of the message, not today, with where it came from', !!kept && kept.kind === 'manual' && kept.label === '记下的这一刻' && kept.date === said && kept.date !== local(later) && kept.detail === '好呀，我在呢。今天也辛苦啦，要好好吃饭。早点休息哦。' && kept.conversationId === conversationId && kept.messageId === reply.id && kept.from?.exists === true, kept);
  // 6. Clicking 记进回忆 on that message again says it is kept already.
  await page.evaluate(`document.querySelector('#moment-toast-close').click();true`); await delay(150);
  await remember(page, reply.id); await delay(400);
  toast = await page.evaluate(TOAST);
  check('clicking it again on the same message says “这句已经记进回忆了”, with no form and nothing sent', toast.shown && toast.text === '这句已经记进回忆了。' && await page.evaluate(FORM(reply.id)) === null && adds(fixture) === 1, toast);
  // 7. The line's 去看看 opens the notebook on 我们的回忆, where the moment says where it came from.
  await page.evaluate(`document.querySelector('#moment-toast-open').click();true`);
  await page.waitFor(`${snap}.notebook.open&&${snap}.notebook.page==='moments'&&${snap}.notebook.moments.loaded&&!${snap}.notebook.loading`, 'notebook on our moments', 10000).catch(() => {});
  const title = (await api(fixture, '/api/sessions/' + conversationId)).data.conversation.title;
  const row = await page.evaluate(`(()=>{const row=[...document.querySelectorAll('#moments-list .moment-entry')].find(node=>node.querySelector('.moment-title').textContent==='面试过了，她比我还开心');return row?{date:row.querySelector('.moment-date').textContent,detail:row.querySelector('.moment-detail').textContent,source:row.querySelector('.moment-source')?.textContent||'',link:row.querySelector('.moment-source-link')?.textContent||''}:null;})()`);
  check('去看看 opens the notebook on 我们的回忆, the toast gone', await page.evaluate(`document.querySelector('#notebook-tab-moments').getAttribute('aria-selected')==='true'&&document.querySelector('#moment-toast').hidden`));
  check('the moment shows as 记下的这一刻 on the day of the message, “来自《…》” that conversation', !!row && row.date === dayWords(said) + '记下的这一刻' && row.detail === '好呀，我在呢。今天也辛苦啦，要好好吃饭。早点休息哦。' && row.link === `《${title}》` && row.source === `来自 《${title}》`, { row, title });
  await shot(page, 'moment-timeline-1280.png');
  // 8. From another conversation, clicking 来自《…》 opens that conversation with the message in view, lit up.
  await page.evaluate(`document.querySelector('#close-notebook').click();true`); await delay(200);
  await page.evaluate(`window.NezukoApp.newConversation();true`); await delay(600);
  check('now in another conversation', await page.evaluate(`${snap}.sessionId`) !== conversationId);
  await page.evaluate(`window.NezukoApp.openNotebook('moments').then(()=>true)`);
  await page.waitFor(`${snap}.notebook.moments.loaded&&!!document.querySelector('#moments-list .moment-source-link')`, 'the timeline', 10000).catch(() => {});
  await page.evaluate(`[...document.querySelectorAll('#moments-list .moment-entry')].find(node=>node.querySelector('.moment-title').textContent==='面试过了，她比我还开心').querySelector('.moment-source-link').click();true`);
  const back = await page.waitFor(`!document.querySelector('#notebook').open&&${snap}.sessionId===${JSON.stringify(conversationId)}&&!${snap}.viewLoading&&!!${node(reply.id)}?.classList.contains('revealed')`, 'back to the conversation', 10000).then(() => true, () => false);
  const seen = await page.evaluate(`(()=>{const r=${node(reply.id)}.getBoundingClientRect(),list=document.querySelector('#messages').getBoundingClientRect();return {top:r.top,bottom:r.bottom,listTop:list.top,listBottom:list.bottom,height:innerHeight};})()`);
  check('clicking 来自《…》 closes the notebook and opens that conversation with the message in view, lit up', back && seen.bottom > Math.max(0, seen.listTop) && seen.top < Math.min(seen.height, seen.listBottom), seen);
  await delay(300); await shot(page, 'moment-back-1280.png');
  // 9. One that looks like a password is refused, said so in the form, and nothing is kept.
  await remember(page, mine.id); await formOpen(page, mine.id);
  form = await page.evaluate(FORM(mine.id));
  check('under your own message the detail is your words', form?.detail === 'SPLIT_PROBE 今天面试过了！', form?.detail);
  const kept0 = (await api(fixture, '/api/moments')).data.items.length;
  await type(page, '我的密码是 hunter22');
  await save(page, mine.id);
  await page.waitFor(`!!${node(mine.id)}?.querySelector('.moment-inline-error:not([hidden])')`, 'refused', 8000).catch(() => {});
  form = await page.evaluate(FORM(mine.id));
  const count = (await api(fixture, '/api/moments')).data.items.length;
  check('one that looks like a password is refused, said so in the form, nothing kept', form?.error === '这里面像是密码、密钥、证件号、卡号或手机号，为了安全不记下来。' && !form.save && adds(fixture) === 2 && count === kept0, { form, count, kept0 });
  await shot(page, 'moment-refused-1280.png');
  await key(page, 'Escape');
  check('Esc closes the refused one', await page.evaluate(FORM(mine.id)) === null);
  // 10. Reloaded, the page still knows that her reply is kept already.
  await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading&&!!${node(reply.id)}`, 'reloaded', 15000).catch(() => {});
  await remember(page, reply.id); await delay(500);
  toast = await page.evaluate(TOAST);
  check('after a reload, clicking it on the kept message still says it is kept already', toast.shown && toast.text === '这句已经记进回忆了。' && await page.evaluate(FORM(reply.id)) === null && adds(fixture) === 2, toast);
  check('1280: no model request for any of it', modelCalls(fixture) === calls0, { before: calls0, after: modelCalls(fixture) });
  const unexpected = page.issues.filter(issue => !(issue.includes('status of 400') && issue.includes('/api/moments/add')));
  check('1280: no console errors or warnings besides the refused one', unexpected.length === 0, page.issues.join(' | '));
  await page.close();

  // 11. Phone, 390px: the form under your message and the line above the input fit the screen.
  page = await ready(cdp, fixture.url, { width: 390, height: 844, mobile: true });
  await page.waitFor(`!!${node(mine.id)}`, 'the conversation on the phone', 10000).catch(() => {});
  const heights = await page.evaluate(`[...document.querySelectorAll('#messages .message-actions .message-copy')].filter(n=>!n.hidden&&n.getClientRects().length).map(n=>Math.round(n.getBoundingClientRect().height))`);
  check('390px: with 记进回忆 added, the buttons under each message keep their words on one line', heights.length >= 6 && heights.every(height => height <= 32), heights);
  await remember(page, mine.id); await formOpen(page, mine.id);
  form = await page.evaluate(FORM(mine.id));
  check('390px: the form opens under your message and fits the screen, nothing scrolls sideways', !!form && form.below && form.left >= 0 && form.right <= form.width && !form.sideways, form);
  await shot(page, 'moment-form-390.png');
  await type(page, '第一次跟她说面试的事');
  await save(page, mine.id);
  await page.waitFor(`!document.querySelector('#moment-toast').hidden`, 'phone line', 8000).catch(() => {});
  toast = await page.evaluate(TOAST);
  check('390px: “记进回忆了” shows above the input box, inside the screen', toast.shown && toast.text === '记进回忆了。' && toast.left >= 0 && toast.right <= toast.width && (toast.inputTop === null || toast.bottom <= toast.inputTop + 1), toast);
  await shot(page, 'moment-saved-390.png');
  await page.evaluate(`document.querySelector('#moment-toast-open').click();true`);
  await page.waitFor(`${snap}.notebook.open&&['面试过了，她比我还开心','第一次跟她说面试的事'].every(title=>${snap}.notebook.moments.items.some(item=>item.title===title))`, 'phone timeline', 10000).then(() => true, () => false)
    .then(ok => check('390px: 去看看 shows both moments on 我们的回忆', ok));
  check('390px: no model request for any of it', modelCalls(fixture) === calls0, { before: calls0, after: modelCalls(fixture) });
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
