// Headless Chrome (CDP) acceptance: the first time she meets you, she introduces herself and asks your name, city and birthday.
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made: the fixture starts from a data folder
// she has never seen (onboarding: true) and the mock model says her last line (ONBOARDING_LINES). Checked: the card on the welcome
// page instead of a greeting; her introduction; name, city (the weather search, saved to Settings) and birthday step by step; her
// last line, then the memory has the name and the birthday from the first meeting and Settings has the city; not shown again after
// a reload; 重新认识一下 in Settings brings it back and 以后再说 ends it; the demon persona at 390px, skipping every step, where the
// card fits the screen above the composer; no console errors or warnings.
// Usage: npm run acceptance -- onboarding (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture, ONBOARDING_LINES } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const api = async (fixture, route) => (await fetch(fixture.url + route, { headers: fixture.headers })).json();
async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  return page;
}
// The card as shown: step, her words, which form, the buttons, and where it sits.
const CARD = `(()=>{const card=document.querySelector('#onboarding'),box=card.getBoundingClientRect(),shown=id=>{const e=document.querySelector(id);return !!e&&!e.hidden&&e.getBoundingClientRect().width>0;},composer=document.querySelector('#chat-form').getBoundingClientRect();
  return {visible:!card.hidden&&box.width>0,step:card.dataset.step,label:document.querySelector('#onboarding-step').textContent,says:document.querySelector('#onboarding-says').textContent,note:document.querySelector('#onboarding-note').textContent,
    forms:['#onboarding-name','#onboarding-city','#onboarding-birthday'].filter(shown).map(id=>id.slice(12)),next:shown('#onboarding-next')?document.querySelector('#onboarding-next').textContent:null,skip:shown('#onboarding-skip'),later:shown('#onboarding-later'),
    left:Math.round(box.left),right:Math.round(box.right),top:Math.round(box.top),bottom:Math.round(box.bottom),width:innerWidth,height:innerHeight,composer:Math.round(composer.top),scroll:document.documentElement.scrollWidth<=document.documentElement.clientWidth,
    greeting:!!document.querySelector('#messages .message.greeting'),welcome:!document.querySelector('#welcome').hidden};})()`;
const click = (page, selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();true`);
const type = (page, selector, text) => page.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
const stepIs = (page, step) => page.waitFor(`document.querySelector('#onboarding').dataset.step===${JSON.stringify(step)}&&!${snap}.onboarding.busy`, 'step ' + step, 8000);
const shot = async (page, name) => { await delay(350); await writeFile(path.join(outDir, name), encodePng(await page.screenshot())); };

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  // 1. A data folder she has never seen, with greetings on: her introduction instead of a greeting.
  const fixture = await createUiAcceptanceFixture({ onboarding: true, configExtra: 'GREETING=on' }); fixtures.push(fixture); await fixture.signIn(cdp);
  check('the service says the guide should show', (await api(fixture, '/api/connection')).onboarding === true);
  let page = await ready(cdp, fixture.url);
  await page.waitFor(`!document.querySelector('#onboarding').hidden`, 'the card', 8000); await delay(400);
  let card = await page.evaluate(CARD);
  check('the welcome page shows her introduction, not a greeting', card.visible && card.welcome && card.step === 'intro' && card.says === '初次见面，我是灶门祢豆子。以后就在这间月下小屋里陪着你啦。想先多认识你一点，可以吗？' && card.next === '好呀' && card.later && !card.skip && !card.greeting && fixture.stats().greetingCount === 0, card);
  check('1280: the card sits in the welcome area above the composer', card.left >= 0 && card.right <= card.width && card.bottom <= card.composer && card.scroll, card);
  await shot(page, 'intro-1280.png');
  // 2. Name, city, birthday.
  await click(page, '#onboarding-next'); await stepIs(page, 'name');
  card = await page.evaluate(CARD);
  check('the name step: a field, 跳过这一步 and 以后再说', JSON.stringify(card.forms) === '["name"]' && card.label === '1 / 3 · 名字' && card.skip && card.later && card.next === null, card);
  await type(page, '#onboarding-name-input', '小葵'); await click(page, '#onboarding-name-save'); await stepIs(page, 'city');
  await type(page, '#onboarding-city-input', '上海'); await click(page, '#onboarding-city-search');
  await page.waitFor(`document.querySelectorAll('#onboarding-places .onboarding-place').length>0`, 'places', 8000);
  const places = await page.evaluate(`[...document.querySelectorAll('#onboarding-places .onboarding-place')].map(b=>b.textContent)`);
  check('the city step searches the same places as the weather settings', places.length === 2 && places[0].startsWith('上海'), places);
  await shot(page, 'city-1280.png');
  await click(page, '#onboarding-places .onboarding-place'); await stepIs(page, 'birthday');
  await page.evaluate(`(()=>{const m=document.querySelector('#onboarding-month');m.value='3';m.dispatchEvent(new Event('change'));const d=document.querySelector('#onboarding-day');d.value='5';return true;})()`);
  await shot(page, 'birthday-1280.png');
  await click(page, '#onboarding-birthday-save');
  await page.waitFor(`${snap}.onboarding.step==='finish'&&!!${snap}.onboarding.line`, 'her last line', 10000);
  card = await page.evaluate(CARD);
  check('her last line, with the name she was told, then 开始聊天', card.says === ONBOARDING_LINES.human('小葵') && card.next === '开始聊天' && !card.later && !card.skip, card);
  const asked = fixture.stats().onboarding.at(-1);
  check('her last line was asked once, in her human voice, with what she was told', fixture.stats().onboardingCount === 1 && asked.persona === 'human' && asked.told === '刚才对方告诉你：名字（或者希望你这么叫）是“小葵”；住在上海；生日是3月5日。', asked);
  await shot(page, 'finish-1280.png');
  await click(page, '#onboarding-next'); await delay(200);
  check('开始聊天 puts the card away', !(await page.evaluate(CARD)).visible);
  const memory = (await api(fixture, '/api/memory')).items.map(({ content, category, origin }) => ({ content, category, origin }));
  check('the memory has the name and the birthday, as personal facts from the first meeting', JSON.stringify(memory.sort((a, b) => a.content.localeCompare(b.content))) === JSON.stringify([{ content: '名字叫小葵', category: 'identity', origin: 'onboarding' }, { content: '生日是3月5日', category: 'identity', origin: 'onboarding' }].sort((a, b) => a.content.localeCompare(b.content))), memory);
  const settings = (await api(fixture, '/api/settings')).settings;
  check('Settings has the city with its coordinates', settings.WEATHER_CITY === '上海' && Math.abs(Number(settings.WEATHER_LATITUDE) - 31.22222) < 0.001, { city: settings.WEATHER_CITY, latitude: settings.WEATHER_LATITUDE });
  check('the service says it is done', (await api(fixture, '/api/connection')).onboarding === false);
  // 3. A reload: no card any more (the greeting may come instead).
  await page.navigate(fixture.url); await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'reloaded'); await delay(800);
  check('after a reload the card is not shown again', !(await page.evaluate(CARD)).visible && fixture.stats().onboardingCount === 1);
  // The memory page says where the name came from.
  await page.evaluate(`window.NezukoApp.openMemory();true`);
  await page.waitFor(`document.querySelectorAll('#memory-list li').length===2`, 'memory page', 8000);
  const origins = await page.evaluate(`[...document.querySelectorAll('#memory-list li')].map(li=>li.textContent)`);
  check('the memory page says they were told at the first meeting', origins.every(text => text.includes('第一次见面时告诉她的')), origins);
  // 4. 重新认识一下 brings it back; 以后再说 ends it.
  await page.evaluate(`window.NezukoApp.setSettingsPage('her');true`); await delay(150);
  await click(page, '#onboarding-restart');
  await page.waitFor(`!document.querySelector('#connection-settings').open&&document.querySelector('#onboarding').dataset.step==='intro'&&!document.querySelector('#onboarding').hidden`, 'restarted', 8000);
  check('重新认识一下 closes Settings and starts again from her introduction on a new conversation', (await page.evaluate(CARD)).step === 'intro' && (await api(fixture, '/api/onboarding')).again === true);
  await click(page, '#onboarding-later');
  await page.waitFor(`${snap}.onboarding.step==='later'&&!!${snap}.onboarding.line`, 'later line', 8000);
  card = await page.evaluate(CARD);
  check('以后再说 ends it with a short line from her', card.says === '好呀，那我们以后慢慢认识。' && card.next === '开始聊天' && fixture.stats().onboardingCount === 1, card);
  await click(page, '#onboarding-next');
  check('then it is not shown on a new conversation', (await page.evaluate(`(window.NezukoApp.newConversation(),new Promise(r=>setTimeout(r,300))).then(()=>document.querySelector('#onboarding').hidden)`)) === true && (await api(fixture, '/api/connection')).onboarding === false);
  check('1280: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  // 5. The demon Nezuko on a phone, every step skipped.
  const demon = await createUiAcceptanceFixture({ onboarding: true, configExtra: 'PERSONA=demon' }); fixtures.push(demon); await demon.signIn(cdp);
  page = await ready(cdp, demon.url, { width: 390, height: 844, mobile: true });
  await page.waitFor(`!document.querySelector('#onboarding').hidden`, 'the demon card', 8000); await delay(400);
  card = await page.evaluate(CARD);
  check('390px: the demon introduces herself her way', card.says === '（从箱子里探出脑袋）嗯…！祢豆子。（指指自己）认识…你？', card.says);
  check('390px: the card fits the screen above the composer, nothing scrolls sideways', card.left >= 0 && card.right <= card.width && card.bottom <= card.composer && card.top >= 0 && card.scroll, card);
  await shot(page, 'intro-demon-390.png');
  await click(page, '#onboarding-next'); await stepIs(page, 'name');
  card = await page.evaluate(CARD);
  check('390px: her question about the name is hers too', card.says === '（歪头）名字…？叫你…什么？' && card.right <= card.width && card.bottom <= card.composer, card);
  await shot(page, 'name-demon-390.png');
  for (const step of ['name', 'city', 'birthday']) { await stepIs(page, step); await click(page, '#onboarding-skip'); }
  await page.waitFor(`${snap}.onboarding.step==='finish'&&!!${snap}.onboarding.line`, 'demon last line', 10000);
  card = await page.evaluate(CARD);
  check('390px: skipping every step still ends with her line, without a name', card.says === ONBOARDING_LINES.demon('') && demon.stats().onboarding.at(-1).told === '刚才对方没有告诉你什么，只是来打了个招呼。', card.says);
  check('390px: nothing was written to the memory or the city', (await api(demon, '/api/memory')).items.length === 0 && (await api(demon, '/api/settings')).settings.WEATHER_CITY === '');
  await shot(page, 'finish-demon-390.png');
  check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  const upstream = fixtures.flatMap(item => item.stats().upstream);
  check('no chat request was needed', upstream.length === 0, upstream.length);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
