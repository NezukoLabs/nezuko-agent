// Headless Chrome (CDP) acceptance: on a special day she gives you a picture (gifts.mjs; app.js “特别的日子她送你的画”). The service draws with the
// fixture's fake drawing service (drawing: true, as SiliconFlow would), never a real one. Run `node work/package.cjs` first (npm run acceptance does).
// Your birthday (from the memory) with the greeting on, at 1280: the page opening is the day's first use, so the picture is drawn in the background
// once; the greeting says she drew you one and the picture is in the greeting, opens large with 下载 (a PNG named 祢豆子的画-<day>.png); no card is
// left on the welcome page. 她画的画 lists it once, saying 送你的生日礼物; 我们的回忆 has 画了一张画送你 with the picture. A reload draws nothing more.
// With the greeting off: a small card “她给你画了一张画” on the welcome page; it opens the picture and then goes away, also after a reload; at 390
// it fits the screen. 设置 → 她 → “特别的日子送你一张画” saves GIFTS by itself; with 画画 off it is greyed and says why, and on a relay (nothing can
// draw) it says so. No real API request is made; no console errors or warnings.
// Usage: npm run acceptance -- gifts (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const QUIET = 'HER_LIFE=off\nYOUR_WEEK=off\n';
async function ready(cdp, url, { width = 1280, height = 800, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
const control = (fixture, body) => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) });
const shot = async (page, name) => { await delay(250); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };
const gifts = async fixture => { try { return JSON.parse(await readFile(path.join(fixture.dir, 'data', 'gifts.json'), 'utf8')).gifts; } catch { return []; } };
const waitDrawn = async fixture => { for (let n = 0; n < 200; n++) { const item = (await gifts(fixture))[0]; if (item?.status === 'done') return item; await delay(50); } return null; };
const configValue = async (fixture, key) => { const text = await readFile(path.join(fixture.dir, 'config.env'), 'utf8'); return [...text.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].at(-1)?.[1]?.trim() ?? null; };
const centerOf = (page, selector) => page.evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node)return null;node.scrollIntoView({block:'center'});const r=node.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null;})()`);
const realClick = async (page, at) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }); await delay(300); };
const PREVIEW = `(()=>{const dialog=document.querySelector('#image-preview'),link=document.querySelector('#image-preview-download'),img=document.querySelector('.image-preview-image');return {open:dialog.open,src:img?.getAttribute('src')||'',loaded:!!img?.naturalWidth,name:document.querySelector('#image-preview-name').textContent,download:link.hidden?null:{href:link.getAttribute('href'),name:link.download}};})()`;
const KEYS = { Escape: 27 };
const key = async (page, name) => { for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: KEYS[name], nativeVirtualKeyCode: KEYS[name] }); await delay(250); };
const birthday = fixture => fixture.memoryStore().apply([{ op: 'add', category: 'identity', content: '生日是9月20日' }, { op: 'add', category: 'preference', content: '喜欢草莓蛋糕' }]);

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  // ---- 生日那天，开场问候开着 ----
  const fixture = await createUiAcceptanceFixture({ drawing: true, configExtra: `GREETING=on\n${QUIET}` }); fixtures.push(fixture); await fixture.signIn(cdp);
  await birthday(fixture); await control(fixture, { today: '2026-09-20T10:00', greetingDelayMs: 200 });
  const page = await ready(cdp, fixture.url);
  const gift = await waitDrawn(fixture);
  check('the page opening on your birthday draws one picture in the background', gift?.kind === 'birthday' && fixture.stats().drawing.length === 1, { gift, drawing: fixture.stats().drawing.length });
  check('…the picture is described without your name or birthday, with what you like', /草莓蛋糕/.test(fixture.stats().drawing[0]?.prompt || '') && !/9月20日|生日是/.test(fixture.stats().drawing[0]?.prompt || ''), fixture.stats().drawing[0]?.prompt);
  await page.waitFor(`${snap}.greeting?.status==='ready'`, 'the greeting', 20000);
  const greetingPrompt = fixture.greetingPrompts().at(-1)?.system || '';
  check('her greeting is asked to say she drew one for you', /今天你画了一张画送给对方（送你的生日礼物/.test(greetingPrompt));
  await page.waitFor(`!!document.querySelector('#messages .message.greeting .drawing-link img')`, 'the picture in the greeting', 10000);
  await page.waitFor(`document.querySelector('#messages .message.greeting .drawing-link img').complete`, 'the picture loaded', 10000);
  const shown = await page.evaluate(`(()=>{const link=document.querySelector('#messages .message.greeting .drawing-link'),img=link.querySelector('img');return {id:link.dataset.id,width:img.naturalWidth,card:!document.querySelector('#gift-card').hidden};})()`);
  check('the picture is in her greeting', shown.id === gift.ref.slice(7) && shown.width > 0, shown);
  check('…and no card is left on the welcome page', !shown.card);
  await shot(page, 'greeting-gift-1280.png');
  await realClick(page, await centerOf(page, '#messages .message.greeting .drawing-link'));
  let preview = await page.evaluate(PREVIEW);
  check('it opens large, with 下载 named 祢豆子的画-<day>.png', preview.open && preview.src.endsWith(gift.ref.slice(7)) && preview.download?.name === '祢豆子的画-2026-09-20.png' && preview.download.href.endsWith(gift.ref.slice(7)), preview);
  await key(page, 'Escape');
  // 她画的画、我们的回忆。
  await page.evaluate(`window.NezukoApp.openNotebook('drawings').then(()=>true)`); await page.waitFor(`${snap}.notebook.drawings?.loaded!==false&&document.querySelectorAll('#drawings-list .drawing-card').length>0`, 'the album', 10000);
  const album = await page.evaluate(`[...document.querySelectorAll('#drawings-list .drawing-card')].map(card=>({id:card.dataset.id,gift:card.querySelector('.drawing-gift')?.textContent||'',open:!!card.querySelector('.drawing-open'),download:card.querySelector('.drawing-download')?.download||''}))`);
  check('她画的画 lists it once, saying it was a birthday present', album.length === 1 && album[0].id === gift.ref.slice(7) && album[0].gift === '送你的生日礼物' && album[0].download === '祢豆子的画-2026-09-20.png', album);
  await shot(page, 'album-1280.png');
  await page.evaluate(`window.NezukoApp.setNotebookPage('moments');true`); await page.waitFor(`!!document.querySelector('#moments-list .moment-entry.kind-gift')`, 'the moment', 10000);
  const moment = await page.evaluate(`(()=>{const row=document.querySelector('#moments-list .moment-entry.kind-gift');return {title:row.querySelector('.moment-title').textContent,kind:row.querySelector('.moment-kind')?.textContent||'',detail:row.querySelector('.moment-detail')?.textContent||'',image:row.querySelector('.moment-image')?.dataset.id||''};})()`);
  check('我们的回忆 has “画了一张画送你” with the picture', moment.title === '画了一张画送你' && moment.kind === '她送你的画' && moment.image === gift.ref.slice(7) && /^送你的生日礼物：/.test(moment.detail), moment);
  await shot(page, 'moments-1280.png');
  await realClick(page, await centerOf(page, '#moments-list .moment-entry.kind-gift .moment-image'));
  preview = await page.evaluate(PREVIEW);
  check('…which opens large too, with 下载', preview.open && preview.download?.name === '祢豆子的画-2026-09-20.png', preview);
  await key(page, 'Escape'); await page.evaluate('window.NezukoApp.closeNotebook();true');
  await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true`, 'reloaded'); await delay(800);
  check('a reload draws nothing more: one picture a day', fixture.stats().drawing.length === 1, fixture.stats().drawing.length);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues);
  await page.close();

  // ---- 开场问候关着：欢迎页的小卡片 ----
  const quiet = await createUiAcceptanceFixture({ drawing: true, configExtra: QUIET }); fixtures.push(quiet); await quiet.signIn(cdp);
  await birthday(quiet); await control(quiet, { today: '2026-09-20T10:00' });
  const card = await ready(cdp, quiet.url);
  const quietGift = await waitDrawn(quiet);
  await card.evaluate('window.NezukoApp.loadGift().then(()=>true)'); await card.waitFor(`!document.querySelector('#gift-card').hidden`, 'the card', 10000);
  await card.waitFor(`document.querySelector('#gift-card-image').complete&&document.querySelector('#gift-card-image').naturalWidth>0`, 'the card picture', 10000);
  const shownCard = await card.evaluate(`(()=>{const node=document.querySelector('#gift-card'),r=node.getBoundingClientRect();return {text:node.textContent,top:r.top,bottom:r.bottom,label:node.getAttribute('aria-label')};})()`);
  check('with the greeting off, a small card on the welcome page: “她给你画了一张画”', /她给你画了一张画/.test(shownCard.text) && /送你的生日礼物/.test(shownCard.text), shownCard);
  await shot(card, 'card-1280.png');
  await realClick(card, await centerOf(card, '#gift-card'));
  preview = await card.evaluate(PREVIEW);
  check('the card opens the picture large', preview.open && preview.src.endsWith(quietGift.ref.slice(7)) && !!preview.download, preview);
  await key(card, 'Escape');
  check('…and then goes away (seen)', await card.evaluate(`document.querySelector('#gift-card').hidden`) && Number.isSafeInteger((await gifts(quiet))[0]?.seenAt));
  await card.navigate(quiet.url); await card.waitFor(`${snap}.connection.ready===true`, 'reloaded'); await delay(600);
  check('…also after a reload', await card.evaluate(`document.querySelector('#gift-card').hidden`));
  // 设置：开关点一下就保存；画画关着时灰掉并说明。
  await card.evaluate(`window.NezukoApp.openSettings('gifts');true`); await delay(400);
  const toggle = await centerOf(card, '#setting-GIFTS');
  check('the switch is on 她 → 她会做的事, on and usable', !!toggle && await card.evaluate(`(()=>{const input=document.querySelector('#setting-GIFTS');return input.checked&&!input.disabled&&document.querySelector('#gift-unavailable').hidden;})()`));
  await realClick(card, toggle); await card.waitFor(`${snap}.giftSetting.enabled===false&&!${snap}.giftSetting.saving`, 'saved');
  check('…a click saves GIFTS=off in config.env by itself', await configValue(quiet, 'GIFTS') === 'off');
  await card.evaluate(`window.NezukoApp.setGiftsEnabled(true).then(()=>window.NezukoApp.setDrawingEnabled(false)).then(()=>true)`); await delay(300);
  const greyed = await card.evaluate(`(()=>{const input=document.querySelector('#setting-GIFTS');return {disabled:input.disabled,why:document.querySelector('#gift-unavailable').hidden?'':document.querySelector('#gift-unavailable-text').textContent,jump:document.querySelector('#gift-unavailable-jump').textContent};})()`);
  check('with 画画 off it is greyed and says why, with a way to turn 画画 on', greyed.disabled && greyed.why === '“画画”关着，打开以后才能送。' && greyed.jump === '去打开', greyed);
  await card.evaluate(`window.NezukoApp.setDrawingEnabled(true).then(()=>true)`); await key(card, 'Escape');
  check('card page: no console errors or warnings', card.issues.length === 0, card.issues);
  await card.close();
  // 390：卡片在屏幕里。
  const narrow = await createUiAcceptanceFixture({ drawing: true, configExtra: QUIET }); fixtures.push(narrow); await narrow.signIn(cdp);
  await birthday(narrow); await control(narrow, { today: '2026-09-20T10:00' });
  const phone = await ready(cdp, narrow.url, { width: 390, height: 844, mobile: true });
  await waitDrawn(narrow); await phone.evaluate('window.NezukoApp.loadGift().then(()=>true)'); await phone.waitFor(`!document.querySelector('#gift-card').hidden`, 'the card', 10000);
  await phone.waitFor(`document.querySelector('#gift-card-image').complete`, 'the card picture', 10000);
  const fit = await phone.evaluate(`(()=>{const r=document.querySelector('#gift-card').getBoundingClientRect(),prompt=document.querySelector('#prompt').closest('form').getBoundingClientRect();return {left:r.left,right:r.right,bottom:r.bottom,promptTop:prompt.top,sideways:document.documentElement.scrollWidth>innerWidth};})()`);
  check('390: the card fits the screen above the input box', fit.left >= 0 && fit.right <= 390 && fit.bottom <= fit.promptTop + 1 && !fit.sideways, fit);
  await shot(phone, 'card-390.png');
  check('390: no console errors or warnings', phone.issues.length === 0, phone.issues);
  await phone.close();
  // 中转站（不能画）：开关灰掉，说现在接的不能画；什么都不画。
  const relay = await createUiAcceptanceFixture({ configExtra: QUIET }); fixtures.push(relay); await relay.signIn(cdp);
  await birthday(relay); await control(relay, { today: '2026-09-20T10:00' });
  const plain = await ready(cdp, relay.url); await delay(500);
  await plain.evaluate(`window.NezukoApp.openSettings('gifts');true`); await delay(300);
  const relayed = await plain.evaluate(`({disabled:document.querySelector('#setting-GIFTS').disabled,why:document.querySelector('#gift-unavailable-text').textContent,card:!document.querySelector('#gift-card').hidden})`);
  check('on a relay nothing can draw: greyed, says so, and no card', relayed.disabled && /^现在接的.*不能画；换成硅基流动以后可以送。$/.test(relayed.why) && !relayed.card && (await gifts(relay)).length === 0, relayed);
  check('relay: no console errors or warnings', plain.issues.length === 0, plain.issues);
  await plain.close();
  check('acceptance run completed', true);
} catch (error) {
  check('acceptance run completed', false, error.stack || error.message);
} finally {
  for (const fixture of fixtures) await fixture.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2) + '\n');
  console.log(JSON.stringify({ checks: checks.length, failed: failures }));
  process.exitCode = failures ? 1 : 0;
}
