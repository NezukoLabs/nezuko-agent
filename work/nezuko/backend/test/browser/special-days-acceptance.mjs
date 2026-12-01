// 特别的日子的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型，开场问候打开）。把测试服务的“今天”分别设成中秋、她的生日、
// 我的生日和平常的日子，看开场问候有没有被要求说这件事、欢迎页的那一行、背景的花瓣、人物的状态小字和聊天的系统提示；两种人设；
// 问候关着时只有装饰；390px 放得下。用法：npm run acceptance -- special（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { GREETINGS } from '../greeting-mock.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

// 她自己的小日子（HER_LIFE）关着：不然平常日子的问候有时会从她的小日子说起，这里核对的是说起的方向。
const fixture = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nHER_LIFE=off' });
const test = (route, body = {}) => fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const control = body => test('/__test/control', body);
const restart = () => test('/__test/restart');  // 服务里“3 小时一次”和“今天已经说过”的记录清零，数据库和记忆不变
// 本地服务的接口（和页面一样带令牌），用来加记忆、换人设、关问候。
async function api(route, body) {
  const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const stats = () => fixture.stats();
const snap = 'window.NezukoApp.snapshot()';
// 打开页面：从一开始就记下状态小字的每一次变化（特别日子的那一句在连上服务后马上出现，问候的点头会接着盖过它）。
// fresh：清掉这台浏览器的问候记录，再点“新对话”，就会要一次问候。
async function open(cdp, { width = 1280, height = 900, mobile = false, fresh = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues;
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: "window.__notes=[];document.addEventListener('DOMContentLoaded',()=>{const n=document.querySelector('#follow-note');if(n)new MutationObserver(()=>{const t=n.textContent;if(window.__notes.at(-1)!==t)window.__notes.push(t);}).observe(n,{childList:true,characterData:true,subtree:true});});" });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  await delay(800);
  if (fresh) { await page.evaluate(`window.NezukoApp.dismissGreeting();localStorage.removeItem('nezuko-greeting-at');localStorage.removeItem('nezuko-greeting-tried');window.NezukoApp.newConversation();true`); }
  return page;
}
const decoration = `(()=>{const l=document.querySelector('#special-day'),w=document.querySelector('#welcome'),r=l.getBoundingClientRect(),b=w.getBoundingClientRect();return {text:l.textContent,hidden:l.hidden,welcome:!w.hidden,shown:!w.hidden&&!l.hidden&&r.width>0&&r.height>0,centred:Math.abs((r.left+r.right)/2-(b.left+b.right)/2)<2,petals:document.querySelectorAll('#petals .petal').length,festive:document.querySelectorAll('#petals .petal.festive').length,special:document.querySelector('#character-canvas').dataset.special||'',notes:window.__notes,snapshot:${snap}.specialDay};})()`;
const greetingDone = async (page, count) => { await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting ready', 10000); return stats().greetingCount === count; };
const say = async (page, text, count) => {
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply ' + count, 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  // 1. 中秋节，人类时期。问候晚一点到，先看得到状态小字里的那一句。
  await control({ today: '2026-09-25T20:00', greetingDelayMs: 1500 }); await restart();
  let page = await open(cdp);
  await page.waitFor(`document.querySelector('#character-canvas').dataset.special`, 'her special line', 5000);
  let view = await page.evaluate(decoration);
  check('Mid-Autumn: the page knows the day, the line is set and twice the petals fall', view.snapshot?.text === '今天是中秋节' && view.text === '今天是中秋节' && !view.hidden && view.petals === 24 && view.festive === 12, view);
  check('Mid-Autumn: she says it in a sentence under the portrait', view.special === '今天是中秋节呢' && view.notes.includes('今天是中秋节呢'), view.notes);
  check('the first page load of the day asks for the greeting at once', await greetingDone(page, 1), stats().greetingCount);
  let asked = fixture.greetingPrompts().at(-1);
  check('Mid-Autumn: the greeting is asked to say it, as the human Nezuko, without inventing', asked.special === '中秋节' && asked.persona === 'human' && /- 中秋节：赏月、吃月饼、家人团圆。/.test(asked.system) && /人类时期的样子说/.test(asked.system) && /记忆里没有的一概不说/.test(asked.system) && /当前本机时间：2026年9月25日 星期五 20:0\d/.test(asked.system), { special: asked.special, persona: asked.persona });
  check('Mid-Autumn: her greeting shows as the first message and she nods', await page.evaluate(`document.querySelector('#messages .message.greeting .message-body')?.textContent`) === GREETINGS.human && await page.evaluate(`window.__notes.includes('你回来啦，欢迎')`));
  await shot(page, 'midautumn-greeting-1280.png');
  // 3 小时内点“新对话”：不再问候，欢迎页上看得到那一行，在问候下面居中。
  await page.evaluate(`window.NezukoApp.newConversation();true`); await delay(600);
  view = await page.evaluate(decoration);
  check('Mid-Autumn: a new conversation shows the welcome page with the line centred under the greeting words', view.welcome && view.shown && view.centred && view.text === '今天是中秋节' && stats().greetingCount === 1, view);
  await shot(page, 'midautumn-welcome-1280.png');
  await say(page, '中秋晚上好', 2);
  check('Mid-Autumn: the chat request is told the day right after the time', stats().upstream.at(-1).today === '今天是中秋节。' && stats().upstream.at(-1).persona === 'human', stats().upstream.at(-1));
  check('Mid-Autumn: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 2. 她的生日，鬼时期。
  check('switching to the demon Nezuko', (await api('/api/settings', { changes: { PERSONA: 'demon' } })).status === 200);
  await control({ today: '2025-12-28T10:00', greetingDelayMs: 300 }); await restart();
  page = await open(cdp, { fresh: true });
  check('her birthday: the fresh page asks for a greeting', await greetingDone(page, 2), stats().greetingCount);
  asked = fixture.greetingPrompts().at(-1);
  check('her birthday: the greeting is asked to say it the demon way', asked.special === '你（祢豆子）自己的生日' && asked.persona === 'demon' && /- 你自己的生日（12 月 28 日）/.test(asked.system) && /鬼时期的样子说：只说几个字，用括号写动作/.test(asked.system), { special: asked.special, persona: asked.persona });
  view = await page.evaluate(decoration);
  check('her birthday: her line is a little sound in brackets, the page line says it is her birthday', view.special === '嗯嗯！（我的生日）' && view.notes.includes('嗯嗯！（我的生日）') && view.text === '今天是我的生日' && view.petals === 24, view);
  check('her birthday: her greeting is the demon one', await page.evaluate(`document.querySelector('#messages .message.greeting .message-body')?.textContent`) === GREETINGS.demon);
  await page.evaluate(`window.NezukoApp.newConversation();true`); await delay(600);
  check('her birthday: the welcome page shows the line', (await page.evaluate(decoration)).shown);
  await shot(page, 'her-birthday-welcome-1280.png');
  check('her birthday: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 3. 我的生日（记在记忆的“个人信息”里），人类时期。
  check('remembering the birthday and switching back to the human Nezuko', (await api('/api/memory/add', { content: '生日是3月5日', category: 'identity' })).status === 200 && (await api('/api/settings', { changes: { PERSONA: 'human' } })).status === 200);
  await control({ today: '2026-03-05T09:00' }); await restart();
  page = await open(cdp, { fresh: true });
  check('my birthday: the fresh page asks for a greeting', await greetingDone(page, 3), stats().greetingCount);
  asked = fixture.greetingPrompts().at(-1);
  check('my birthday: the greeting is asked to wish a happy birthday from what memory says', asked.special === '用户的生日' && asked.persona === 'human' && /长期记忆里记着“生日是3月5日”。祝对方生日快乐。/.test(asked.system) && /- 个人信息：生日是3月5日/.test(asked.system), { special: asked.special });
  view = await page.evaluate(decoration);
  check('my birthday: the page line and her line say it is your birthday', view.text === '今天是你的生日' && view.special === '今天是你的生日呢' && view.notes.includes('今天是你的生日呢'), view);
  await page.evaluate(`window.NezukoApp.dismissGreeting();true`); await say(page, '我今天生日哦', 2);
  check('my birthday: the chat request is told it is the user birthday', stats().upstream.at(-1).today === '今天是用户的生日。', stats().upstream.at(-1).today);
  check('my birthday: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 4. 平常的日子：问候照常，没有那一行，花瓣照旧，状态小字里没有“今天是”。
  await control({ today: null }); await restart();
  page = await open(cdp, { fresh: true });
  check('an ordinary day: the fresh page asks for a greeting', await greetingDone(page, 4), stats().greetingCount);
  asked = fixture.greetingPrompts().at(-1);
  check('an ordinary day: the greeting is as before, with an opening to start from', asked.special === '' && /这次可以从/.test(asked.system) && !/今天是/.test(asked.system), { special: asked.special });
  view = await page.evaluate(decoration);
  check('an ordinary day: no line, the usual petals, nothing said about the day', view.hidden && view.text === '' && view.petals === 12 && view.festive === 0 && view.special === '' && !view.notes.some(text => /今天是/.test(text)) && view.snapshot === null, view);
  await page.evaluate(`window.NezukoApp.dismissGreeting();true`); await say(page, '平常的一天', 2);
  check('an ordinary day: the chat request has no line about the day', stats().upstream.at(-1).today === '', stats().upstream.at(-1).today);
  check('an ordinary day: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 5. 问候关着的国庆节：只有装饰，不发问候请求。
  check('switching the greeting off', (await api('/api/settings', { changes: { GREETING: 'off' } })).status === 200);
  await control({ today: '2026-10-01T10:00' }); await restart();
  const before = stats().greetingCount;
  page = await open(cdp, { fresh: true }); await delay(1200);
  view = await page.evaluate(decoration);
  check('greeting off on National Day: the welcome page shows the line and the petals, and nothing is asked', view.shown && view.centred && view.text === '今天是国庆节' && view.petals === 24 && view.special === '今天是国庆节呢' && stats().greetingCount === before && await page.evaluate(`${snap}.greeting`) === null, view);
  await shot(page, 'national-day-greeting-off-1280.png');
  check('greeting off: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();

  // 6. 390px：两种人设，欢迎页那一行和状态小字都放得下，不横向滚动。
  for (const persona of ['human', 'demon']) {
    check(`390px ${persona}: persona set`, (await api('/api/settings', { changes: { PERSONA: persona } })).status === 200);
    await restart();
    page = await open(cdp, { width: 390, height: 844, mobile: true });
    const line = persona === 'demon' ? '嗯嗯！（国庆节）' : '今天是国庆节呢';
    await page.waitFor(`document.querySelector('#follow-note').textContent===${JSON.stringify(line)}`, 'the special line on the phone', 5000).catch(() => {});
    const phone = await page.evaluate(`(()=>{const l=document.querySelector('#special-day').getBoundingClientRect(),n=document.querySelector('.follow-note').getBoundingClientRect(),c=document.querySelector('#chat-form').getBoundingClientRect();return {scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,line:{left:Math.round(l.left),right:Math.round(l.right),top:Math.round(l.top),bottom:Math.round(l.bottom),width:Math.round(l.width)},note:{left:Math.round(n.left),right:Math.round(n.right),text:document.querySelector('#follow-note').textContent},composer:{top:Math.round(c.top)}};})()`);
    check(`390px ${persona}: the line and her words fit, nothing scrolls sideways`, phone.scroll <= phone.client && phone.line.width > 0 && phone.line.left >= 0 && phone.line.right <= phone.client && phone.line.bottom <= phone.composer.top && phone.note.left >= 0 && phone.note.right <= phone.client && phone.note.text === line, phone);
    await delay(200); await shot(page, `national-day-390-${persona}.png`);
    check(`390px ${persona}: no page errors`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
