// 背景场景的浏览器验收（无头 Chrome + ui-acceptance-fixture，测试服务里假的天气服务，设好了所在城市上海）。把测试服务的“今天”和天气换成
// 秋天晴夜、秋天下雨、冬天下雪、白天、雾天、雷雨、夏夜、特别的日子，看背景（.ambient）画的季节、天气、白天黑夜、月亮、薄雾和飘的东西对不对，
// 1920×1080 和 390×844 各截一组图（test/tmp/browser/scene/）；动的只有 transform 和 opacity，没有闪电；点背景开花、摸头、戳脸照旧有反应，
// 欢迎页的字和输入框在最上面；系统要求减少动态效果、关掉人物互动时什么都不飘；页面在后台时停下；陪你专注时少一半、慢一些；说晚安时暗下去；
// 设置里“场景跟着天气和季节”点一下就换回原来的 12 片樱花、写进 config.env，再点回来；没设城市时只有季节；手机上（CPU 慢 4 倍）量一下每一帧多花的主线程时间；
// 整个过程不发任何模型请求；控制台没有报错。用法：npm run acceptance -- scene（或打包后 node <本文件>）。最后一行输出 {"checks":N,"failed":0}。
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

const CITY = 'WEATHER_CITY=上海\nWEATHER_LATITUDE=31.2222\nWEATHER_LONGITUDE=121.4581';
const fixture = await createUiAcceptanceFixture({ configExtra: `${CITY}\nGOODNIGHT=on\nHER_LIFE=off` });
const control = body => fetch(fixture.url + '/__test/control', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui-acceptance-fixture': fixture.token }, body: JSON.stringify(body) }).then(response => response.json());
async function api(route, body) {
  const response = await fetch(fixture.url + route, { method: 'POST', headers: { 'content-type': 'application/json', ...fixture.headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const stats = () => fixture.stats();
const configText = () => readFile(path.join(fixture.dir, 'config.env'), 'utf8');
const snap = 'window.NezukoApp.snapshot()';
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
// 换一个“今天”和天气：再存一次城市，本地服务丢掉留着的天气、下次重新查（只发给测试服务里假的天气服务）。
async function weatherAt(today, weather) {
  await control({ today, weather });
  return (await api('/api/settings', { changes: { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.2222, WEATHER_LONGITUDE: 121.4581 } })).status === 200;
}
async function open(cdp, { width = 1920, height = 1080, mobile = false, reduced = false, weather = null } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; page.mobile = mobile;
  if (reduced) await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.navigate(fixture.url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  await page.evaluate('window.NezukoApp.newConversation();true');
  if (weather) await page.waitFor(`${snap}.scene.plan&&${snap}.scene.plan.weather===${JSON.stringify(weather)}`, 'the scene with ' + weather, 10000).catch(() => {});
  await delay(2400);  // 月亮、光晕、薄雾的渐变（2 秒）走完
  return page;
}
// 背景现在的样子：季节、天气、白天黑夜、每一层画了几个、月亮、光晕、薄雾和变暗的不透明度，以及 .ambient 里面所有动画动的属性。
const SCENE = `(()=>{const a=document.querySelector('.ambient'),num=s=>+getComputedStyle(document.querySelector(s)).opacity,
  anims=a.getAnimations({subtree:true}),props=[...new Set(anims.flatMap(x=>x.effect.getKeyframes().flatMap(k=>Object.keys(k).filter(p=>!['offset','computedOffset','easing','composite'].includes(p)))))].sort();
  return {scene:a.dataset.scene,season:a.dataset.season||'',flora:a.dataset.flora||'',weather:a.dataset.weather||'',time:a.dataset.time||'',
  floraBits:document.querySelectorAll('#scene-flora .scene-bit').length,fallBits:document.querySelectorAll('#scene-fall .scene-bit').length,kinds:[...new Set([...document.querySelectorAll('.scene-bit')].map(b=>b.className.split(' ')[1]))],
  moon:+num('.moon-disc').toFixed(3),glow:+num('.scene-glow').toFixed(3),haze:+num('.scene-fog').toFixed(3),shade:+num('.scene-shade').toFixed(3),
  mask:getComputedStyle(document.querySelector('.moon-disc')).maskImage,petals:getComputedStyle(document.querySelector('#petals')).display,
  pointer:[a,...a.querySelectorAll('*')].every(n=>getComputedStyle(n).pointerEvents==='none'),running:anims.filter(x=>x.playState==='running').length,paused:anims.filter(x=>x.playState==='paused').length,props,
  plan:${snap}.scene.plan};})()`;
// 欢迎页的字、天气那一行和输入框：都在视口里，正中间最上面的就是它们自己（背景不会盖住，也不会被点到）。
const TEXT = `(()=>{const out={};for(const s of ['#welcome h1','#welcome .intro','#weather-line','#prompt','#send']){const e=document.querySelector(s),r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);out[s]=!e.hidden&&r.width>0&&r.top>=0&&r.bottom<=innerHeight&&!!hit&&(e===hit||e.contains(hit))&&!hit.closest('.ambient');}return out;})()`;
const allTrue = value => Object.values(value).every(Boolean);
// 记下碰到她的每一下（MotionEngine.click 的返回值：部位，或者 background），和背景上开出的花。
const PROBE = `(()=>{const P=window.NezukoMotion.MotionEngine.prototype;if(!P.click.probe){const click=P.click,wrapped=function(...args){const zone=click.apply(this,args);(window.__clicks=window.__clicks||[]).push(zone);return zone;};wrapped.probe=true;P.click=wrapped;}
  window.__clicks=[];window.__flowers=0;if(!window.__flowerWatch){window.__flowerWatch=new MutationObserver(records=>{for(const r of records)for(const n of r.addedNodes)if(n.classList&&n.classList.contains('touch-flower'))window.__flowers++;});window.__flowerWatch.observe(document.querySelector('#interaction-effects'),{childList:true});}return true;})()`;
// 一个部位里能点到她的一点：从中间往外找，那里最上面的不是按钮、输入框这些（顶栏的空白处照样点得到她）。
const zonePoint = (page, zone) => page.evaluate(`(()=>{const r=document.querySelector('.character-hotspot[data-zone="${zone}"]').getBoundingClientRect();
  for(let ring=0;ring<=4;ring++)for(let j=-ring;j<=ring;j++)for(let i=-ring;i<=ring;i++){if(Math.max(Math.abs(i),Math.abs(j))!==ring)continue;const x=Math.round(r.left+r.width/2+i*r.width/12),y=Math.round(r.top+r.height/2+j*r.height/12);
  if(x<0||y<0||x>=innerWidth||y>=innerHeight)continue;const hit=document.elementFromPoint(x,y);if(hit&&(hit.closest('.character-hotspot')||!hit.closest('button,a,input,textarea,select,form,.rail,.welcome,.composer-area,dialog')))return {x,y};}return null;})()`);
async function tap(page, { x, y }) {
  if (page.mobile) {
    await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await delay(40);
    await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await delay(160);
    await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  await delay(300);
  return page.evaluate(`({clicks:window.__clicks.slice(),flowers:window.__flowers,state:document.querySelector('#character-canvas').dataset.state})`);
}
// 截图里一块区域的平均亮度（0–255）。
function brightness(image, { left, top, right, bottom }) {
  let sum = 0, count = 0;
  for (let y = Math.max(0, top); y < Math.min(image.height, bottom); y += 2) for (let x = Math.max(0, left); x < Math.min(image.width, right); x += 2) { const at = (y * image.width + x) * 3; sum += image.data[at] * 0.299 + image.data[at + 1] * 0.587 + image.data[at + 2] * 0.114; count++; }
  return count ? sum / count : 0;
}
// 几秒里每一帧都数：requestAnimationFrame 的次数和最长的一帧（毫秒）。
const FRAMES = seconds => `new Promise(done=>{let n=0,last=performance.now(),worst=0;const start=last;const step=t=>{worst=Math.max(worst,t-last);last=t;n++;if(t-start<${seconds * 1000})requestAnimationFrame(step);else done({fps:+(n/((t-start)/1000)).toFixed(1),worst:Math.round(worst)});};requestAnimationFrame(step);})`;

let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  const { cdp } = browser;
  // 模型请求：聊天、整理记忆、问候、日记、她的小日子、最近一周，和晚安（这里只有说晚安的那一次是自己点的）。
  const asks = () => { const s = stats(); return { chat: s.upstreamCount, memory: s.memoryCount, greeting: s.greetingCount, diary: s.diaryCount, life: s.lifeCount, week: s.weekCount, goodnight: s.goodnightCount }; };
  const asked0 = asks();

  // ---- 1. 五种样子，1920×1080 和 390×844 各一组 ----
  const CASES = [
    { name: 'autumn-clear-night', label: '秋天晴夜', today: '2026-10-24T21:00', weather: 'clear', season: 'autumn', flora: 'osmanthus', time: 'night', bits: [[14, 0], [8, 0]] },
    { name: 'autumn-rain', label: '秋天下雨', today: '2026-10-14T20:30', weather: 'rain', season: 'autumn', flora: 'osmanthus', time: 'night', bits: [[7, 44], [4, 24]] },
    { name: 'winter-snow', label: '冬天下雪', today: '2027-01-10T21:00', weather: 'snow', season: 'winter', flora: 'plum', time: 'night', bits: [[12, 40], [7, 22]] },
    { name: 'day', label: '白天', today: '2026-10-24T10:30', weather: 'clear', season: 'autumn', flora: 'osmanthus', time: 'day', bits: [[14, 0], [8, 0]] },
    { name: 'fog', label: '雾天', today: '2026-11-12T21:00', weather: 'fog', season: 'autumn', flora: 'leaves', time: 'night', bits: [[10, 0], [6, 0]] },
  ];
  const seen = {};
  for (const item of CASES) {
    check(`${item.label}: the test service is set to ${item.today} with ${item.weather}`, await weatherAt(item.today, item.weather));
    for (const [index, [width, height, mobile]] of [[1920, 1080, false], [390, 844, true]].entries()) {
      const page = await open(cdp, { width, height, mobile, weather: item.weather });
      const view = await page.evaluate(SCENE), [flora, fall] = item.bits[index];
      seen[`${item.name}-${width}`] = view;
      check(`${width}px ${item.label}: ${item.season}, ${item.flora}, ${item.weather}, ${item.time}`, view.scene === 'on' && view.season === item.season && view.flora === item.flora && view.weather === item.weather && view.time === item.time, view);
      check(`${width}px ${item.label}: ${flora} of the season's kind and ${fall} of the weather drift (fewer on the phone)`, view.floraBits === flora && view.fallBits === fall, { flora: view.floraBits, fall: view.fallBits, kinds: view.kinds });
      check(`${width}px ${item.label}: nothing in the scene takes a click; only transform and opacity move`, view.pointer && view.props.every(prop => ['transform', 'opacity'].includes(prop)) && view.running > 0, { props: view.props, running: view.running });
      check(`${width}px ${item.label}: the welcome words, the weather line and the input box stay on top and in view`, allTrue(await page.evaluate(TEXT)), await page.evaluate(TEXT));
      const scroll = await page.evaluate('({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth})');
      check(`${width}px ${item.label}: no sideways scrolling`, scroll.scroll <= scroll.client, scroll);
      await shot(page, `${item.name}-${width}.png`);
      check(`${width}px ${item.label}: no page errors`, page.issues.length === 0, page.issues.join(' | '));
      await page.close();
    }
  }
  const night = seen['autumn-clear-night-1920'], day = seen['day-1920'], rain = seen['autumn-rain-1920'], fog = seen['fog-1920'], snow = seen['winter-snow-1920'];
  check('a clear night: the moon is brighter, with its glow; full on the fifteenth, so no phase mask', night.moon > 0.4 && night.glow > 0.9 && night.haze === 0 && night.mask === 'none', { moon: night.moon, glow: night.glow, mask: night.mask });
  check('by day (the same date): the moon is fainter and has no glow; the page stays the moonlit night it was', day.moon < night.moon * 0.6 && day.glow === 0 && day.shade === 0, { day: day.moon, night: night.moon });
  check('rain: the moon is dimmer, a little haze and shade, and the rain falls in streaks', rain.moon < night.moon && rain.haze > 0.3 && rain.shade > 0 && rain.kinds.includes('scene-rain') && /radial-gradient/.test(rain.mask), { moon: rain.moon, haze: rain.haze, shade: rain.shade, mask: rain.mask.slice(0, 60) });
  check('fog: the moon is dim behind a thick haze; November leaves fall', fog.moon < rain.moon && fog.haze > 0.95 && fog.kinds.includes('scene-leaves'), { moon: fog.moon, haze: fog.haze });
  check('snow: plum blossoms and snow; no shade', snow.kinds.includes('scene-plum') && snow.kinds.includes('scene-snow') && snow.shade === 0, snow.kinds);

  // ---- 2. 雷雨：画面暗一点，不闪 ----
  await weatherAt('2026-08-10T21:00', 'storm');
  let page = await open(cdp, { weather: 'storm' });
  let view = await page.evaluate(SCENE);
  check('a thunderstorm: heavy rain, the page darker, no fireflies', view.weather === 'storm' && view.fallBits === 64 && view.floraBits === 0 && view.shade > 0.35 && view.moon < rain.moon, { fall: view.fallBits, flora: view.floraBits, shade: view.shade, moon: view.moon });
  const levels = [];
  for (let n = 0; n < 8; n++) { levels.push(brightness(await page.screenshot(), { left: 260, top: 100, right: 800, bottom: 1000 })); await delay(350); }
  check('a thunderstorm never flashes: the background\'s brightness stays within a few levels for three seconds', Math.max(...levels) - Math.min(...levels) < 4 && view.props.every(prop => ['transform', 'opacity'].includes(prop)), levels.map(value => +value.toFixed(1)));
  await shot(page, 'storm-1920.png'); await page.close();
  // 夏夜：萤火虫；下雨时没有。
  await weatherAt('2026-07-20T21:30', 'clear');
  page = await open(cdp, { weather: 'clear' }); view = await page.evaluate(SCENE);
  check('a summer night: fireflies wander and blink', view.season === 'summer' && view.flora === 'firefly' && view.floraBits === 10 && view.kinds.includes('scene-firefly'), view.kinds);
  await shot(page, 'summer-night-1920.png'); await page.close();
  await weatherAt('2026-07-20T10:00', 'cloudy');
  page = await open(cdp, { weather: 'cloudy' }); view = await page.evaluate(SCENE);
  check('a cloudy summer day: dandelion seeds float up, the moon is faint behind a light haze', view.flora === 'dandelion' && view.time === 'day' && view.haze > 0.4 && view.kinds.includes('scene-dandelion'), { flora: view.flora, haze: view.haze });
  await page.close();

  // ---- 3. 点背景开花、摸头、戳脸，照旧有反应 ----
  await weatherAt('2026-10-14T20:30', 'rain');
  page = await open(cdp, { width: 1280, height: 900, weather: 'rain' });
  await page.waitFor(`document.querySelector('#character-canvas').dataset.renderer`, 'renderer', 20000).catch(() => {});
  await page.evaluate(PROBE); await delay(600);
  let touched = await tap(page, { x: 360, y: 420 });
  check('in the rain, a click on the background still opens a flower', touched.clicks.at(-1) === 'background' && touched.flowers >= 1, touched);
  await delay(900);
  for (const [zone, state] of [['crown', 'pet'], ['cheekLeft', 'cheek'], ['nose', 'nose']]) {
    const point = await zonePoint(page, zone); await page.evaluate('window.__clicks=[];true');
    touched = point ? await tap(page, point) : { clicks: [] };
    check(`in the rain, her ${zone} reacts as before`, touched.clicks.at(-1) === zone && touched.state === state, { point, ...touched });
    await delay(zone === 'crown' ? 1900 : 1200);
  }
  check('clicks: no page errors', page.issues.length === 0, page.issues.join(' | '));
  await page.close();
  page = await open(cdp, { width: 390, height: 844, mobile: true, weather: 'rain' });
  await page.waitFor(`document.querySelector('#character-canvas').dataset.renderer`, 'renderer', 20000).catch(() => {});
  await page.evaluate(PROBE); await delay(600);
  for (const [zone, state] of [['cheekRight', 'cheek'], ['nose', 'nose']]) {
    const point = await zonePoint(page, zone); await page.evaluate('window.__clicks=[];true');
    touched = point ? await tap(page, point) : { clicks: [] };
    check(`390px in the rain: a finger on her ${zone} reacts`, touched.clicks.at(-1) === zone && touched.state === state, { point, ...touched });
    await delay(1300);
  }
  await page.close();

  // ---- 4. 减少动态效果、关掉人物互动、页面在后台 ----
  page = await open(cdp, { reduced: true, weather: 'rain' }); view = await page.evaluate(SCENE);
  check('the system asks for less motion: nothing drifts and nothing in the scene animates; the dim moon and the haze stay', view.floraBits === 0 && view.fallBits === 0 && view.running === 0 && view.moon < night.moon && view.haze > 0.3 && view.weather === 'rain', { flora: view.floraBits, fall: view.fallBits, running: view.running, moon: view.moon, haze: view.haze });
  await shot(page, 'reduced-motion-1920.png'); await page.close();
  page = await open(cdp, { weather: 'rain' });
  await page.evaluate(`document.querySelector('#motion-toggle').click();true`); await delay(300);
  view = await page.evaluate(SCENE);
  check('the character\'s motion switched off: nothing drifts; the haze stands still; the moon stays dim', view.floraBits === 0 && view.fallBits === 0 && view.running === 0 && view.haze > 0.3, { flora: view.floraBits, fall: view.fallBits, running: view.running, paused: view.paused });
  await page.evaluate(`document.querySelector('#motion-toggle').click();true`); await delay(300);
  view = await page.evaluate(SCENE);
  check('switched on again: the rain and the osmanthus come back', view.floraBits === 7 && view.fallBits === 44 && view.running > 0, { flora: view.floraBits, fall: view.fallBits });
  await page.evaluate(`Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));true`); await delay(200);
  view = await page.evaluate(SCENE);
  check('a page in the background: every animation in the scene is paused', view.running === 0 && view.paused > 40 && await page.evaluate(`document.querySelector('.ambient').classList.contains('scene-paused')`), { running: view.running, paused: view.paused });
  await page.evaluate(`delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));true`); await delay(200);
  view = await page.evaluate(SCENE);
  check('back in front: it moves again', view.running > 40 && view.paused === 0, { running: view.running, paused: view.paused });

  // ---- 5. 陪你专注：少一半、慢一些；说晚安：暗下去 ----
  const pace = () => page.evaluate(`(()=>{const b=document.querySelector('#scene-fall .scene-bit');return b?b.getAnimations()[0].effect.getTiming().duration:0;})()`);
  const quick = await pace();
  await page.evaluate('window.NezukoApp.startFocus(25);true'); await delay(400);
  view = await page.evaluate(SCENE); const slow = await pace();
  check('while you focus: half as many, and slower', view.fallBits === 22 && view.floraBits === 4 && slow > quick * 1.5, { flora: view.floraBits, fall: view.fallBits, quick, slow });
  await page.evaluate('window.NezukoApp.endFocus();true'); await delay(400);
  view = await page.evaluate(SCENE);
  check('the focus ended: as many as before', view.fallBits === 44 && view.floraBits === 7, { flora: view.floraBits, fall: view.fallBits });
  await page.close();
  await control({ today: '2026-10-14T23:00' });
  page = await open(cdp, { weather: 'rain' });
  await page.evaluate(`document.querySelector('#goodnight-toggle').click();true`); await delay(1800);
  const hushed = await page.evaluate(`({hush:document.querySelector('.ambient').classList.contains('scene-hush'),layer:+getComputedStyle(document.querySelector('#scene-fall')).opacity,glow:+getComputedStyle(document.querySelector('.scene-glow')).opacity})`);
  check('saying good night: the scene fades down with the page', hushed.hush && hushed.layer < 0.4 && hushed.glow < 0.05, hushed);
  await page.evaluate(`document.querySelector('#goodnight-stay').click();true`); await delay(1800);
  check('not going to sleep yet: the scene comes back', await page.evaluate(`!document.querySelector('.ambient').classList.contains('scene-hush')&&+getComputedStyle(document.querySelector('#scene-fall')).opacity>0.95`));
  await page.close();

  // ---- 6. 特别的日子：加倍的是当季的那一种 ----
  await weatherAt('2026-10-01T21:00', 'clear');
  page = await open(cdp, { weather: 'clear' }); view = await page.evaluate(SCENE);
  check('National Day: twice the osmanthus (the season\'s kind), the old petals stay hidden', view.floraBits === 28 && view.flora === 'osmanthus' && view.petals === 'none' && await page.evaluate(`document.querySelectorAll('#petals .petal.festive').length`) === 12, { flora: view.floraBits, petals: view.petals });
  await page.close();

  // ---- 7. 设置里的开关：关掉就是原来的 12 片樱花，马上生效 ----
  await weatherAt('2026-10-14T20:30', 'rain');
  page = await open(cdp, { weather: 'rain' });
  await page.evaluate('window.NezukoApp.openSettings();true'); await page.waitFor(`document.querySelector('#connection-settings').open`, 'settings');
  const placed = await page.evaluate(`(()=>{const s=document.querySelector('#setting-SCENE'),sec=s.closest('.settings-section');return {section:sec.querySelector('h3').textContent,label:s.closest('label').querySelector('b').textContent,checked:s.checked,afterWeather:!!(document.querySelector('#setting-WEATHER').compareDocumentPosition(s)&Node.DOCUMENT_POSITION_FOLLOWING),page:!!s.closest('#settings-page-her')&&!s.closest('#settings-page-her').hidden};})()`);
  check('Settings → 她 → 天气和场景 has the switch “场景跟着天气和季节”, on, under the weather switch', placed.section === '天气和场景' && placed.page && placed.label === '场景跟着天气和季节' && placed.checked && placed.afterWeather, placed);
  await page.evaluate(`document.querySelector('#setting-SCENE').click();true`);
  await page.waitFor(`${snap}.scene.saving===false&&${snap}.scene.enabled===false`, 'scene off', 6000).catch(() => {});
  view = await page.evaluate(SCENE);
  check('switched off: SCENE=off in config.env, at once back to the twelve cherry petals, no rain', /^SCENE=off$/m.test(await configText()) && view.scene === 'off' && view.petals !== 'none' && view.floraBits === 0 && view.fallBits === 0 && await page.evaluate(`document.querySelectorAll('#petals .petal:not(.festive)').length`) === 12 && await page.evaluate(`document.querySelector('#scene-result').textContent`) === '已关闭：背景回到原来的樱花。', view);
  await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(300);
  await shot(page, 'scene-off-1920.png');
  await page.close();
  page = await open(cdp); view = await page.evaluate(SCENE);
  check('a new page remembers it is off', view.scene === 'off' && view.petals !== 'none', view.scene);
  await page.evaluate('window.NezukoApp.setSceneEnabled(true).then(()=>true)'); await delay(400);
  view = await page.evaluate(SCENE);
  check('switched on again: SCENE=on, the rain is back without a reload', /^SCENE=on$/m.test(await configText()) && view.scene === 'on' && view.fallBits === 44, { scene: view.scene, fall: view.fallBits });
  await page.close();

  // ---- 8. 没设城市：只有季节 ----
  check('the city cleared', (await api('/api/settings', { changes: { WEATHER_CITY: '' } })).status === 200);
  page = await open(cdp); view = await page.evaluate(SCENE);
  check('without a city: only the season (osmanthus), no rain, day or night by the clock', view.scene === 'on' && view.weather === 'none' && view.fallBits === 0 && view.floraBits === 14 && view.time === 'night', { weather: view.weather, fall: view.fallBits, time: view.time });
  await page.close();

  // ---- 9. 手机上卡不卡：CPU 慢 4 倍，最重的雷雨和下雪，和关掉场景时比每一帧主线程多忙了多久（毫秒）、每秒排了几次版（Performance.getMetrics）。
  // 不按“每秒忙了多久”比：无头浏览器的帧率不跟着屏幕刷新（不忙时每秒 180 帧左右，按它算会把每帧的开销放大到 60 帧的三倍），机器忙的时候主线程
  // 又被占满（两边都是 0.9 多，看不出差别）。页面本来每一帧都要重算样式，场景开着时多算这几十颗在动的；每帧多出来的不超过 2 毫秒（屏幕每秒 60 帧时
  // 一帧 16.7 毫秒的八分之一），机器忙、每一帧本来就慢的时候不超过关掉场景时那一帧的一半。帧率和最长的一帧只记下来看看。 ----
  await api('/api/settings', { changes: { WEATHER_CITY: '上海', WEATHER_LATITUDE: 31.2222, WEATHER_LONGITUDE: 121.4581 } });
  const work = async () => { const read = async () => Object.fromEntries((await page.s('Performance.getMetrics')).metrics.map(m => [m.name, m.value])); const a = await read(); const frames = await page.evaluate(FRAMES(4)); const b = await read(), seconds = (b.Timestamp - a.Timestamp) || 4, busy = (b.TaskDuration - a.TaskDuration) / seconds; return { busy: +busy.toFixed(3), ms: +(busy * 1000 / Math.max(1, frames.fps)).toFixed(2), layouts: +((b.LayoutCount - a.LayoutCount) / seconds).toFixed(1), ...frames }; };
  const speed = {};
  for (const [label, today, weather] of [['storm', '2026-08-10T21:00', 'storm'], ['snow', '2027-01-10T21:00', 'snow']]) {
    await weatherAt(today, weather);
    page = await open(cdp, { width: 390, height: 844, mobile: true, weather });
    await page.s('Performance.enable', { timeDomain: 'timeTicks' });
    await page.s('Emulation.setCPUThrottlingRate', { rate: 4 }); await delay(500);
    const view = await page.evaluate(SCENE);
    speed[label] = { bits: view.fallBits + view.floraBits, ...await work() };
    await page.evaluate('window.NezukoApp.setSceneEnabled(false).then(()=>true)'); await delay(1500);
    speed[label + '-off'] = await work();
    await page.evaluate('window.NezukoApp.setSceneEnabled(true).then(()=>true)');
    await page.s('Emulation.setCPUThrottlingRate', { rate: 1 }); await page.close();
  }
  const light = label => { const on = speed[label], off = speed[label + '-off']; return on.ms - off.ms <= Math.max(2, off.ms * 0.5) && on.layouts <= off.layouts + 1; };
  check('390px with the CPU four times slower: the heaviest scenes (at most 48 bits) add little main-thread work to each frame and no layout', light('storm') && light('snow') && speed.storm.bits <= 48 && speed.snow.bits <= 48, speed);
  await writeFile(path.join(outDir, 'phone-speed.json'), JSON.stringify(speed, null, 2));

  const asked1 = asks();
  check('the scene asked the model nothing: the only model request was the good night we asked for', JSON.stringify({ ...asked1, goodnight: asked1.goodnight - 1 }) === JSON.stringify(asked0), { before: asked0, after: asked1 });
  const asked = stats().weather.filter(request => request.path === '/v1/forecast');
  check('the weather service was asked only for the coordinates, with sunrise and sunset in the same request', asked.length > 0 && asked.every(request => request.query.daily.endsWith(',sunrise,sunset') && Object.keys(request.query).join(',') === 'latitude,longitude,current,daily,timezone,past_days,forecast_days'), asked.at(-1)?.query);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
