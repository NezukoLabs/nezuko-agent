// 两种人设和开场问候的浏览器验收（无头 Chrome + ui-acceptance-fixture，模拟模型，开场问候打开）。
// 用法（在仓库根目录，先 node work/package.cjs）：node <本文件>。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';
import { GREETINGS } from '../greeting-mock.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

// 她自己的小日子（HER_LIFE）关着：不然问候有时会从她的小日子说起，这里核对的是固定的那句问候（小日子见 life-acceptance.mjs）。
const fixture = await createUiAcceptanceFixture({ configExtra: 'GREETING=on\nHER_LIFE=off' });
const test = (route, body = {}) => fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
const control = body => test('/__test/control', body);
const restart = () => test('/__test/restart');  // 本地服务重启：服务里“3 小时一次”的记录清零，数据库不变
const stats = () => fixture.stats();
const snap = 'window.NezukoApp.snapshot()';
const layout = `(()=>({welcome:!document.querySelector('#welcome').hidden,conversation:!document.querySelector('#conversation').hidden,inConversation:document.body.classList.contains('in-conversation')}))()`;
async function ready(cdp, { width = 1280, height = 900, mobile = false, fresh = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true`, 'connection ready');
  // 清掉这台浏览器的问候记录：先等页面加载阶段决定完要不要问候（连接就绪之后还有一小段），丢掉可能已经在要的那句，再清两个时间。
  if (fresh) { await page.waitFor(`!${snap}.viewLoading`, 'loaded'); await delay(800); await page.evaluate(`window.NezukoApp.dismissGreeting();localStorage.removeItem('nezuko-greeting-at');localStorage.removeItem('nezuko-greeting-tried');true`); }
  return page;
}
const say = async (page, text, count) => {
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${count}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply ' + count, 30000);
};
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  // 1. 打开页面落在新的空对话上：先是等待的小点，再是她的话，输入框一直能用，人物点头。
  await control({ greetingDelayMs: 1500 });
  let page = await ready(cdp);
  await page.waitFor(`${snap}.greeting?.status==='pending'`, 'greeting pending', 5000);
  const waiting = await page.evaluate(`(()=>{const n=document.querySelector('#messages .message.greeting.pending'),w=n?.querySelector('.greeting-wait'),r=w?.getBoundingClientRect();return {...${layout},count:document.querySelectorAll('#messages .message').length,wait:!!w&&r.width>0&&r.height>0,text:w?.textContent||'',dots:w?.querySelectorAll('.typing i').length||0,label:n?.querySelector('.message-label')?.textContent||'',actionsHidden:n?.querySelector('.message-actions')?.hidden};})()`);
  check('a new empty conversation opens with her greeting as the first message, waiting dots first', !waiting.welcome && waiting.conversation && waiting.inConversation && waiting.count === 1 && waiting.wait && waiting.dots === 3 && waiting.text.includes('在想怎么跟你打招呼') && waiting.label === '✿ 祢豆子' && waiting.actionsHidden, waiting);
  await shot(page, 'waiting-1280.png');
  await page.evaluate(`document.querySelector('#prompt').focus();true`); await page.s('Input.insertText', { text: '我在等你' });
  check('the input box stays usable while she thinks', await page.evaluate(`document.querySelector('#prompt').value==='我在等你'&&!document.querySelector('#send').disabled`));
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'greeting ready', 8000);
  const shown = await page.evaluate(`(()=>{const n=document.querySelector('#messages .message.greeting');return {...${layout},text:n?.querySelector('.message-body')?.textContent||'',wait:!!n?.querySelector('.greeting-wait'),pending:n?.classList.contains('pending'),count:document.querySelectorAll('#messages .message').length,draft:document.querySelector('#prompt').value,snapshot:${snap}.messages.map(r=>[r.role,r.content,r.status])};})()`);
  check('then her words replace the dots in the same message, and the draft is untouched', shown.text === GREETINGS.human && !shown.wait && !shown.pending && shown.count === 1 && shown.draft === '我在等你' && JSON.stringify(shown.snapshot) === JSON.stringify([['assistant', GREETINGS.human, 'done']]), shown);
  let nod = true; try { await page.waitFor(`document.querySelector('#follow-note').textContent==='你回来啦，欢迎'`, 'nod', 2500); } catch { nod = false; }
  check('the character gives the "welcome back" nod', nod, await page.evaluate(`document.querySelector('#follow-note').textContent`));
  let st = stats();
  check('one greeting request, no chat request, and nothing saved before a reply', st.greetingCount === 1 && st.upstreamCount === 0 && st.totals.conversations === 0 && st.greeting[0].persona === 'human', { greeting: st.greetingCount, upstream: st.upstreamCount, conversations: st.totals.conversations });
  await shot(page, 'greeting-1280.png');
  // 2. 回复：问候留在对话开头，也进了模型的上下文。
  const greetingId = await page.evaluate(`${snap}.greeting.messageId`);
  await page.evaluate(`window.NezukoApp.setDraft('');true`);
  await say(page, 'PERSONA_PROBE 你好呀', 3);
  const replied = await page.evaluate(`(x=>({roles:x.messages.map(r=>r.role),first:x.messages[0].id,firstText:x.messages[0].content,reply:x.messages[2].content,greeting:x.greeting,dom:document.querySelector('#messages .message')?.classList.contains('greeting'),title:x.title}))(${snap})`);
  check('after the reply the greeting stays as the first message', JSON.stringify(replied.roles) === '["assistant","user","assistant"]' && replied.first === greetingId && replied.firstText === GREETINGS.human && replied.dom && replied.greeting === null, replied);
  st = stats(); const upstream = st.upstream.at(-1), conversationId = st.conversations[0]?.id;
  check('the model context holds the greeting before the first message, and the human Nezuko answers', upstream.greetingInContext && upstream.persona === 'human' && replied.reply === '我是人类时期的祢豆子，今天也辛苦啦。', { greetingInContext: upstream.greetingInContext, persona: upstream.persona, reply: replied.reply });
  const rows = st.messages.filter(row => row.conversationId === conversationId);
  check('the application history saved the greeting first, outside any run, and titled the conversation by the first message', rows.length === 3 && rows[0].role === 'assistant' && rows[0].runId === null && rows[1].role === 'user' && replied.title === 'PERSONA_PROBE 你好呀', { rows, title: replied.title });
  // 3. 刷新：对话照样打开，问候还在第一条，不再要新的问候。
  await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true&&${snap}.messages.length===3&&!${snap}.viewLoading`, 'reopened');
  check('after a refresh the conversation opens with the greeting still first, and no new greeting is asked', await page.evaluate(`${snap}.messages[0].id`) === greetingId && stats().greetingCount === 1);
  // 4. 3 小时内点“新对话”、再刷新：直接是欢迎页。
  await page.evaluate(`window.NezukoApp.newConversation();true`); await delay(700);
  let view = await page.evaluate(`(x=>({...${layout},greeting:x.greeting,messages:x.messages.length}))(${snap})`);
  check('a new conversation right after shows the plain welcome page without asking again', view.welcome && !view.conversation && view.greeting === null && view.messages === 0 && stats().greetingCount === 1, view);
  await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true`, 'ready again'); await delay(800);
  view = await page.evaluate(`(x=>({...${layout},greeting:x.greeting}))(${snap})`);
  check('refreshing the welcome page does not greet again either', view.welcome && view.greeting === null && stats().greetingCount === 1, view);
  check('1280: no page errors so far', page.issues.length === 0, page.issues.join(' | '));
  // 5. 在设置里换成鬼时期：立绘马上换，同一段对话的下一条回复换了说话方式，之前的回复不变。
  await page.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(conversationId)});true`);
  await page.waitFor(`${snap}.messages.length===3&&!${snap}.viewLoading`, 'opened the conversation');
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading`, 'settings open');
  const section = await page.evaluate(`(()=>{const s=document.querySelector('.persona-section'),d=document.querySelector('.deeds-section');return {options:[...s.querySelectorAll('.persona-option')].map(o=>o.textContent.trim()),note:s.querySelector('.persona-note').textContent,greeting:d.querySelector('.greeting-switch')?.textContent.trim()||'',checked:document.querySelector('#setting-GREETING').checked,page:s.parentElement.id===d.parentElement.id&&s.parentElement.id==='settings-page-her'&&!s.parentElement.hidden};})()`);
  check('Settings opens on 她: 人设 says the portrait and the way she talks change together, and 她会做的事 below it has the greeting switch', section.page && /人类时期.*温柔长女，好好说话/.test(section.options[0]) && /鬼时期.*只会说几个字，认真的事写在小纸条上/.test(section.options[1]) && /立绘和说话方式一起换/.test(section.note) && !/聊天内容不受影响/.test(section.note) && /开场问候/.test(section.greeting) && section.checked, section);
  await page.evaluate(`document.querySelector('#setting-PERSONA-demon').closest('label').click();true`);
  await page.waitFor(`${snap}.persona==='demon'&&!${snap}.personaStatus.saving`, 'switched to demon'); await delay(500);
  const switched = await page.evaluate(`({notice:document.querySelector('#persona-result').textContent,character:window.NezukoCharacter.getStats().persona,canvas:document.querySelector('#character-canvas').dataset.persona})`);
  check('one click switches the portrait at once and says the way she talks changes from the next message', switched.character === 'demon' && switched.canvas === 'demon' && switched.notice === '已换成鬼时期的祢豆子，下一条消息起用她的说话方式。', switched);
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(300);
  await say(page, 'PERSONA_PROBE 还在吗', 5);
  const demonTurn = await page.evaluate(`(x=>({earlier:x.messages[2].content,reply:x.messages[4].content,first:x.messages[0].id}))(${snap})`), demonUpstream = stats().upstream.at(-1);
  check('the next reply talks the demon way, in the same conversation, with the greeting still in context', demonUpstream.persona === 'demon' && demonUpstream.greetingInContext && demonTurn.reply === '（歪头）嗯嗯！鬼时期的祢豆子在这里。' && demonTurn.earlier === '我是人类时期的祢豆子，今天也辛苦啦。' && demonTurn.first === greetingId, { ...demonTurn, persona: demonUpstream.persona });
  await shot(page, 'demon-reply-1280.png');
  check('1280: no page errors after switching', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 6. 过了间隔再开新对话：问候跟着当前的人设（鬼时期）。
  await restart(); page = await ready(cdp, { fresh: true });
  await page.evaluate(`window.NezukoApp.newConversation();true`);
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'demon greeting', 8000);
  const demonGreeting = await page.evaluate(`(()=>({text:document.querySelector('#messages .message.greeting .message-body')?.textContent||'',persona:${snap}.greeting.persona}))()`);
  let demonNod = true; try { await page.waitFor(`document.querySelector('#follow-note').textContent==='嗯嗯！'`, 'demon nod', 2500); } catch { demonNod = false; }
  check('the greeting follows the current persona: the demon Nezuko greets her way, with her little nod', demonGreeting.text === GREETINGS.demon && demonGreeting.persona === 'demon' && fixture.greetingPrompts().at(-1).persona === 'demon' && demonNod, demonGreeting);
  await shot(page, 'demon-greeting-1280.png');
  // 7. 问候还在路上时打开历史对话：问候丢掉，那段空对话什么都不保存。
  await control({ greetingDelayMs: 2500 }); await page.close(); await restart(); page = await ready(cdp, { fresh: true });
  const before = stats();
  await page.evaluate(`window.NezukoApp.newConversation();true`);
  await page.waitFor(`${snap}.greeting?.status==='pending'`, 'pending before leaving', 5000);
  await page.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(conversationId)});true`);
  await page.waitFor(`${snap}.messages.length===5&&!${snap}.viewLoading`, 'opened history');
  await delay(3000);
  view = await page.evaluate(`(x=>({greeting:x.greeting,messages:x.messages.length,greetingNodes:document.querySelectorAll('#messages .message.greeting').length}))(${snap})`);
  check('a greeting still coming is dropped when you open another conversation, and the empty one is never saved', view.greeting === null && view.messages === 5 && view.greetingNodes === 1 && stats().totals.conversations === before.totals.conversations && stats().greetingCount === before.greetingCount + 1, view);
  // 8. 关掉开关：新对话直接是欢迎页，不再请求。
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading`, 'settings open again');
  const settingPosts = stats().api['POST /api/settings'] || 0;
  await page.evaluate(`document.querySelector('#setting-GREETING').click();true`);
  await page.waitFor(`${snap}.greetingSetting.enabled===false&&!${snap}.greetingSetting.saving`, 'greeting switched off');
  check('the greeting switch saves once and says so', (stats().api['POST /api/settings'] || 0) === settingPosts + 1 && await page.evaluate(`document.querySelector('#greeting-result').textContent`) === '已关闭开场问候：新的对话直接显示欢迎页。');
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);
  check('no page errors while leaving a greeting and switching it off', page.issues.length === 0, page.issues.join(' | '));
  await page.close(); await restart(); page = await ready(cdp, { fresh: true });
  const offBefore = stats().greetingCount;
  await page.evaluate(`window.NezukoApp.newConversation();true`); await delay(1200);
  view = await page.evaluate(`(x=>({...${layout},greeting:x.greeting,enabled:x.greetingSetting.enabled}))(${snap})`);
  check('with the greeting off a new conversation shows the welcome page and asks nothing', view.welcome && view.greeting === null && !view.enabled && stats().greetingCount === offBefore, view);
  await page.evaluate(`window.NezukoApp.setGreetingEnabled(true)`);
  // 9. 生成失败：回到欢迎页，聊天照常。
  await control({ greetingMode: 'fail', greetingDelayMs: 300 }); await page.close(); await restart(); page = await ready(cdp, { fresh: true });
  await page.evaluate(`window.NezukoApp.newConversation();true`);
  await page.waitFor(`${snap}.greeting?.status==='pending'`, 'pending before failing', 5000);
  let failedBack = true; try { await page.waitFor(`(x=>x.greeting===null&&!document.querySelector('#welcome').hidden)(${snap})`, 'welcome after failure', 5000); } catch { failedBack = false; }
  const failedCount = stats().greetingCount;
  await say(page, '你好', 2);
  const failedChat = await page.evaluate(`(x=>({roles:x.messages.map(r=>r.role),greetingNodes:document.querySelectorAll('#messages .message.greeting').length}))(${snap})`);
  check('a failed greeting falls back to the welcome page, and the chat works without it', failedBack && failedCount >= 1 && JSON.stringify(failedChat.roles) === '["user","assistant"]' && failedChat.greetingNodes === 0, failedChat);
  const triedBefore = stats().greetingCount;
  await page.evaluate(`window.NezukoApp.newConversation();true`); await delay(1000);
  view = await page.evaluate(`(x=>({...${layout},greeting:x.greeting,tried:Number(localStorage.getItem('nezuko-greeting-tried'))>0,greeted:localStorage.getItem('nezuko-greeting-at')}))(${snap})`);
  check('right after a failed greeting a new conversation does not ask again (it retries after ten minutes)', view.welcome && view.greeting === null && view.tried && view.greeted === null && stats().greetingCount === triedBefore, view);
  check('no page errors after a failed greeting', page.issues.length === 0, page.issues.join(' | '));
  await page.close(); await control({ greetingMode: 'ok', greetingDelayMs: 1200 });
  // 10. 390px：等待状态、问候、设置里的开关都放得下，不横向滚动。
  await restart(); page = await ready(cdp, { width: 390, height: 844, mobile: true, fresh: true });
  await page.evaluate(`window.NezukoApp.newConversation();true`);
  await page.waitFor(`${snap}.greeting?.status==='pending'`, 'phone pending', 5000); await delay(150); await shot(page, 'waiting-390.png');
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'phone ready', 8000); await delay(300);
  const phone = await page.evaluate(`(()=>{const n=document.querySelector('#messages .message.greeting'),b=n.querySelector('.message-body').getBoundingClientRect(),c=document.querySelector('#chat-form').getBoundingClientRect();return {scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,bubble:{left:Math.round(b.left),right:Math.round(b.right),top:Math.round(b.top),bottom:Math.round(b.bottom)},composer:{top:Math.round(c.top),bottom:Math.round(c.bottom)},height:innerHeight};})()`);
  check('390px: the greeting bubble and the composer fit, nothing scrolls sideways', phone.scroll <= phone.client && phone.bubble.left >= 0 && phone.bubble.right <= phone.client && phone.bubble.bottom <= phone.composer.top && phone.composer.bottom <= phone.height, phone);
  await shot(page, 'greeting-390.png');
  await page.evaluate(`document.querySelector('#open-settings').click();true`);
  await page.waitFor(`document.querySelector('#connection-settings').open&&!${snap}.settings.loading`, 'phone settings');
  const phoneSettings = await page.evaluate(`(()=>{const d=document.querySelector('#connection-settings').getBoundingClientRect(),g=document.querySelector('.greeting-switch').getBoundingClientRect(),o=[...document.querySelectorAll('.persona-option')].map(e=>e.getBoundingClientRect());return {inside:g.left>=d.left-0.5&&g.right<=d.right+0.5&&o.every(r=>r.left>=d.left-0.5&&r.right<=d.right+0.5),width:Math.round(g.width),scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
  check('390px: the persona options and the greeting switch fit the settings dialog', phoneSettings.inside && phoneSettings.scroll <= phoneSettings.client, phoneSettings);
  await delay(200); await shot(page, 'settings-390.png');
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(200);
  check('390px: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
