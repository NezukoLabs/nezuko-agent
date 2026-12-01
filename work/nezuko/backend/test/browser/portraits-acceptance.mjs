// Headless Chrome (CDP) acceptance for the two portraits (human by default, demon), switched in Settings > 祢豆子.
// Run `node work/package.cjs` first; the isolated mock fixture serves outputs/祢豆子Agent.html. No real API request is made.
// Usage: npm run acceptance -- <name> (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, decodePng, delay, suiteDir, installMotionProbe } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };

// Portrait-pixel geometry (1024x1536). The muzzle sits over the mouth of the demon portrait; the human one smiles there.
const MUZZLE = [470, 425, 555, 465], EYES = [380, 300, 650, 400];
const HUMAN = { ribbon: { x: 707, y: 118, rx: 56, ry: 72 }, hairLeft: { x: 371, y: 484, rx: 36, ry: 52 }, hairRight: { x: 671, y: 460, rx: 32, ry: 46 }, crown: { x: 512, y: 93, rx: 174, ry: 76 } };
const DEMON = { ribbon: { x: 705, y: 143, rx: 82, ry: 99 }, hairLeft: { x: 228, y: 719, rx: 150, ry: 365 }, hairRight: { x: 829, y: 698, rx: 140, ry: 365 } };

function regionStats(ref, frame, box, toClient) {
  const a = toClient(box[0], box[1]), b = toClient(box[2], box[3]);
  const x0 = Math.ceil(a.x), y0 = Math.ceil(a.y), x1 = Math.floor(b.x), y1 = Math.floor(b.y);
  let sum = 0, changed = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const o = ((y - ref.y0) * ref.width + (x - ref.x0)) * 3;
    const d = Math.max(Math.abs(ref.data[o] - frame.data[o]), Math.abs(ref.data[o + 1] - frame.data[o + 1]), Math.abs(ref.data[o + 2] - frame.data[o + 2]));
    sum += d; if (d > 40) changed++; n++;
  }
  return { mean: +(sum / n).toFixed(2), changed: +(changed / n * 100).toFixed(2) };
}
function meanColor(shot, box, toClient) {
  const a = toClient(box[0], box[1]), b = toClient(box[2], box[3]); let r = 0, g = 0, bl = 0, n = 0;
  for (let y = Math.ceil(a.y); y < Math.floor(b.y); y++) for (let x = Math.ceil(a.x); x < Math.floor(b.x); x++) { const o = ((y - shot.y0) * shot.width + (x - shot.x0)) * 3; r += shot.data[o]; g += shot.data[o + 1]; bl += shot.data[o + 2]; n++; }
  return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(bl / n) };
}
async function readyPage(cdp, url, { width, height, mobile = false, issues, clear = false }) {
  const page = await openPage(cdp, { width, height, mobile, issues });
  await page.navigate(url);
  await page.waitFor(`window.NezukoApp?.snapshot().connection.ready===true`, 'connection ready');
  await page.waitFor(`['webgl','fallback'].includes(document.querySelector('#character-canvas').dataset.renderer)`, 'renderer', 20000);
  await page.evaluate(`document.head.insertAdjacentHTML('beforeend','<style>.character-float{animation-play-state:paused!important}#character-mover{transform:none!important}${clear ? '.workspace,.topbar,.footer,.rail{opacity:0!important;pointer-events:none!important}' : ''}</style>');true`);
  page.measure = async () => { const r = await page.evaluate(`(r=>({l:r.left,t:r.top,w:r.width,h:r.height}))(document.querySelector('#character-canvas').getBoundingClientRect())`); page.rect = r; page.toClient = (x, y) => ({ x: r.l + x / 1024 * r.w, y: r.t + y / 1536 * r.h }); return r; };
  await page.measure();
  page.shot = async () => Object.assign(await page.screenshot(), { x0: 0, y0: 0 });
  page.persona = () => page.evaluate(`({app:window.NezukoApp.snapshot().persona,character:window.NezukoCharacter.getStats().persona,canvas:document.querySelector('#character-canvas').dataset.persona,alt:document.querySelector('#character-fallback').alt,src:document.querySelector('#character-fallback').src===document.querySelector(window.NezukoApp.snapshot().persona==='demon'?'#character-demon':'#character-human').src})`);
  return page;
}
const hotspotRect = (page, zone) => page.evaluate(`(r=>({x:r.left,y:r.top,w:r.width,h:r.height}))(document.querySelector('.character-hotspot[data-zone="${zone}"]').getBoundingClientRect())`);
const expectedRect = (page, zone) => { const a = page.toClient(zone.x - zone.rx, zone.y - zone.ry), b = page.toClient(zone.x + zone.rx, zone.y + zone.ry); return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y }; };
const close = (a, b) => ['x', 'y', 'w', 'h'].every(key => Math.abs(a[key] - b[key]) < 1.5);

const fixture = await createUiAcceptanceFixture();
let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  // 1. Default: the human portrait, everywhere it shows.
  {
    const issues = [], page = await readyPage(browser.cdp, fixture.url, { width: 1280, height: 900, issues });
    check('the portrait renders with WebGL', await page.evaluate(`document.querySelector('#character-canvas').dataset.renderer`) === 'webgl');
    const p = await page.persona();
    check('by default the page, the character and the fallback picture are the human portrait', p.app === 'human' && p.character === 'human' && p.canvas === 'human' && p.src && p.alt === '身着粉色和服、盘着发髻的祢豆子', p);
    await delay(700);
    const humanShot = await page.shot(), humanMuzzle = meanColor(humanShot, MUZZLE, page.toClient);
    check('where the demon wears the muzzle, the human portrait shows her face (skin tones, no green)', humanMuzzle.r > humanMuzzle.g + 25 && humanMuzzle.g >= humanMuzzle.b - 5, humanMuzzle);
    await writeFile(path.join(outDir, 'human-1280.png'), encodePng(humanShot));
    check('the status line speaks in sentences', /[\u4e00-\u9fff]{4,}/.test(await page.evaluate(`document.querySelector('#follow-note').textContent`)), await page.evaluate(`document.querySelector('#follow-note').textContent`));
    // 2. The touch zones sit on the bow and the two locks.
    for (const name of ['ribbon', 'hairLeft', 'hairRight', 'crown']) check(`the ${name} touch zone sits on the human portrait`, close(await hotspotRect(page, name), expectedRect(page, HUMAN[name])), { actual: await hotspotRect(page, name), expected: expectedRect(page, HUMAN[name]) });
    // 3. Switching in Settings > 祢豆子: one click, the portrait follows, the notice says so.
    await page.evaluate(`document.querySelector('#open-settings').click();true`);
    await page.waitFor(`document.querySelector('#connection-settings').open&&!window.NezukoApp.snapshot().settings.loading&&document.querySelector('#setting-PERSONA-human').checked`, 'settings open with human checked');
    const section = await page.evaluate(`(()=>{const s=document.querySelector('.persona-section'),r=s.getBoundingClientRect();return {title:s.querySelector('h3').textContent,options:[...s.querySelectorAll('.persona-option')].map(o=>o.textContent.trim()),visible:r.height>0,first:s.parentElement.firstElementChild===s,page:s.parentElement.id};})()`);
    check('Settings opens on 她 with the 人设 section first, the two portraits and a line about each', section.title === '人设' && section.page === 'settings-page-her' && section.first && section.visible && section.options.length === 2 && /人类时期.*盘着发髻/.test(section.options[0]) && /鬼时期.*竹筒/.test(section.options[1]), section);
    const posts = () => fixture.stats().api['POST /api/settings'] || 0, before = posts();
    await page.evaluate(`document.querySelector('#setting-PERSONA-demon').closest('label').click();true`);
    await page.waitFor(`window.NezukoApp.snapshot().persona==='demon'&&!window.NezukoApp.snapshot().personaStatus.saving`, 'switched to demon');
    await delay(600);
    const d = await page.persona();
    check('one click saves the setting once and switches the page, the character and the fallback picture', posts() === before + 1 && d.character === 'demon' && d.canvas === 'demon' && d.src && d.alt === '身着粉色和服、戴着竹筒的祢豆子', { ...d, posts: posts() - before });
    check('the section says the portrait and the way she talks changed', await page.evaluate(`document.querySelector('#persona-result').textContent`) === '已换成鬼时期的祢豆子，下一条消息起用她的说话方式。');
    await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(300);
    const demonShot = await page.shot(), demonMuzzle = meanColor(demonShot, MUZZLE, page.toClient);
    check('after the switch the muzzle is there: the same pixels turn bamboo green', demonMuzzle.g > demonMuzzle.b + 30 && demonMuzzle.g >= demonMuzzle.r - 10 && humanMuzzle.b - demonMuzzle.b > 60, { human: humanMuzzle, demon: demonMuzzle });
    await writeFile(path.join(outDir, 'demon-1280.png'), encodePng(demonShot));
    for (const name of ['ribbon', 'hairLeft', 'hairRight']) check(`the ${name} touch zone moved back to the demon portrait`, close(await hotspotRect(page, name), expectedRect(page, DEMON[name])));
    const demonNote = await page.evaluate(`document.querySelector('#follow-note').textContent`);
    check('the demon status line is a little sound', Array.from(demonNote).length <= 8 && /[嗯唔]/.test(demonNote), demonNote);
    // 4. A reload keeps the saved choice without flashing the other portrait first.
    await page.navigate(fixture.url);
    await page.waitFor(`window.NezukoApp?.snapshot().connection.ready===true&&window.NezukoCharacter.getStats().persona==='demon'`, 'reloaded as demon');
    check('after a reload the saved portrait is back', (await page.persona()).character === 'demon');
    // Back to human for the rest, through the controller API this time.
    await page.evaluate(`window.NezukoApp.setPersona('human')`); await delay(600);
    check('switching back restores the human portrait', (await page.persona()).character === 'human' && meanColor(await page.shot(), MUZZLE, page.toClient).r > meanColor(await page.shot(), MUZZLE, page.toClient).g + 25);
    check('no console errors or warnings while switching', issues.length === 0, issues.join(' | '));
  }
  // 5. Blinking and petting close the human eyes with her closed-eye picture.
  {
    const issues = [], page = await readyPage(browser.cdp, fixture.url, { width: 1280, height: 900, issues });
    const rest = page.toClient(512, 340); await page.mouse(rest.x, rest.y); await delay(400);
    const open = await page.shot();
    let blinkShot = null, maxClosed = 0; const started = Date.now();
    while (Date.now() - started < 9000 && !blinkShot) {
      const pose = await page.evaluate(`JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}')`); maxClosed = Math.max(maxClosed, pose.closed || 0);
      if ((pose.closed || 0) > .6) blinkShot = await page.shot(); else await delay(15);
    }
    check('the human portrait blinks on its own', !!blinkShot && maxClosed > .6, { maxClosed });
    if (blinkShot) { const eye = regionStats(open, blinkShot, EYES, page.toClient); check('a blink changes the eyes', eye.changed >= 2, eye); await writeFile(path.join(outDir, 'human-blink.png'), encodePng(blinkShot)); }
    await delay(1500);
    const beforePet = await page.shot();
    await page.evaluate(`document.querySelector('.character-hotspot[data-zone="crown"]').click()`);
    await page.waitFor(`document.querySelector('#character-canvas').dataset.state==='pet'&&JSON.parse(document.querySelector('#character-canvas').dataset.pose).closed>.95`, 'eyes closed while petted', 4000);
    await delay(60);
    const petted = await page.shot(), eyes = regionStats(beforePet, petted, EYES, page.toClient);
    check('patting the head closes both eyes with the human closed-eye picture', eyes.changed >= 5, eyes);
    const face = meanColor(petted, [455, 330, 570, 360], page.toClient);
    check('the closed eyes still sit on her face (no hole, no demon eyes): skin between them', face.r > 180 && face.r > face.b + 30, face);
    await writeFile(path.join(outDir, 'human-petted.png'), encodePng(petted));
    check('petting and blinking: no page errors', issues.length === 0, issues.join(' | '));
  }
  // 6. Clicks land on the new places: the bow on the bun, the locks beside the face; the old ribbon place is just hair now.
  {
    const issues = [], page = await readyPage(browser.cdp, fixture.url, { width: 1280, height: 900, issues, clear: true });
    const noteAfterClick = async (x, y) => { const p = page.toClient(x, y); await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await delay(900); await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 }); await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 }); await delay(120); return page.evaluate(`document.querySelector('#follow-note').textContent`); };
    check('a click on the bow sways the bow', await noteAfterClick(705, 120) === '蝴蝶结也在和你打招呼');
    const ribbonPose = await page.evaluate(`JSON.parse(document.querySelector('#character-canvas').dataset.pose).ribbon`);
    check('the ribbon turns', Math.abs(ribbonPose) > .01, ribbonPose);
    await delay(1200);
    check('a click on the left lock raises a little wind', await noteAfterClick(385, 505) === '风轻轻吹过来啦');
    await delay(1200);
    check('a click on the right lock raises a little wind', await noteAfterClick(668, 480) === '风轻轻吹过来啦');
    await delay(1200);
    check('the place of the demon ribbon (below the bun) is not the ribbon any more', await noteAfterClick(705, 200) === '这里也开了一朵花');
    await delay(1200);
    check('the place of the long demon hair is not hair any more', await noteAfterClick(150, 900) === '这里也开了一朵花');
    check('clicks: no page errors', issues.length === 0, issues.join(' | '));
  }
  // 7. The locks sway, the sleeves and the kimono do not. The locks sit on the head, which turns towards the pointer,
  // so any sweep moves them a little even without wind: frames are compared from 0.8s after the sweep, once the head
  // has turned back, and against a slow sweep over the same path that raises no wind. The page behind the portrait is
  // made white for this measurement so that the dark locks' movement shows in the pixels.
  for (const layout of [{ name: '1280-clear', width: 1280, height: 900 }, { name: '390-clear', width: 390, height: 844, mobile: true }]) {
    const issues = [], page = await readyPage(browser.cdp, fixture.url, { ...layout, issues, clear: true });
    await page.evaluate(`document.head.insertAdjacentHTML('beforeend','<style>html,body,#nezuko-view,.app-shell,main{background:#fff!important}.ambient,.character-glow,.character-label,.follow-note{display:none!important}.character-mover{filter:none!important}</style>');true`);
    const regions = {
      locks: { 'left lock': [345, 455, 410, 535], 'right lock': [640, 430, 700, 505] },
      follow: { 'lower face': [440, 395, 590, 440], collar: [430, 520, 600, 600], ...(layout.name === '1280-clear' ? { 'left sleeve': [175, 1010, 460, 1200], 'right sleeve': [640, 1060, 875, 1200] } : { 'left sleeve': [175, 1035, 460, 1200], 'right sleeve': [640, 1060, 810, 1200] }) },
      still: layout.name === '1280-clear' ? { 'left kimono edge': [400, 700, 470, 1000], 'right kimono edge': [600, 700, 665, 1000], 'left upper arm': [215, 692, 395, 712] } : { 'left kimono edge': [400, 700, 470, 1000] },
    };
    const all = { ...regions.locks, ...regions.follow, ...regions.still };
    const offscreen = Object.entries(all).filter(([, b]) => { const a = page.toClient(b[0], b[1]), c = page.toClient(b[2], b[3]); return a.x < 0 || a.y < 0 || c.x > layout.width || c.y > layout.height; }).map(([n]) => n);
    check(`${layout.name}: measured regions are on screen`, offscreen.length === 0, offscreen.join(','));
    const boxes = Object.values(all).map(b => [page.toClient(b[0], b[1]), page.toClient(b[2], b[3])]);
    const clip = { x: Math.max(0, Math.floor(Math.min(...boxes.map(b => b[0].x)) - 6)), y: Math.max(0, Math.floor(Math.min(...boxes.map(b => b[0].y)) - 6)) };
    clip.width = Math.min(layout.width, Math.ceil(Math.max(...boxes.map(b => b[1].x)) + 6)) - clip.x; clip.height = Math.min(layout.height, Math.ceil(Math.max(...boxes.map(b => b[1].y)) + 6)) - clip.y;
    const capture = async () => { const shot = decodePng(Buffer.from((await page.s('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } })).data, 'base64')); const pose = await page.evaluate(`JSON.parse(document.querySelector('#character-canvas').dataset.pose||'{}')`); return Object.assign(shot, { x0: clip.x, y0: clip.y, pose }); };
    const rest = page.toClient(512, 330);
    // Sweeps across the face and both locks at lock height: fast steps raise the wind, 160ms steps do not.
    const paths = [[[300, 470], [470, 470]], [[560, 460], [740, 460]]];
    const sweep = async ([from, to], stepDelay) => { for (let k = 0; k <= 6; k++) { const p = page.toClient(from[0] + (to[0] - from[0]) * k / 6, from[1] + (to[1] - from[1]) * k / 6); await page.mouse(p.x, p.y); await delay(stepDelay); } await delay(160); };
    // Keep the pointer barely moving while resting (3px every 0.4s): too slow for any wind, but the character never
    // counts as idle, so no idle nod moves the head between the reference and the measured frames.
    let wiggle = 0; const nudge = () => { wiggle = 1 - wiggle; return page.mouse(rest.x + wiggle * 3, rest.y); };
    const rest2 = async ms => { const until = Date.now() + ms; while (Date.now() < until) { await nudge(); await delay(400); } };
    // The gust is read from the engine (installMotionProbe, nothing held here): the fast sweep must leave wind on both
    // sides and the slow one none. Comparing the two sweeps' largest lock sway instead depended on timing: both include
    // the swing of the head turning back to the face, which in the slow sweep reached 4.5 against 6 in the fast one.
    const probe = await installMotionProbe(page);
    const measure = async fast => {
      await nudge(); await rest2(2600);
      const reference = await capture();
      const stepDelay = fast ? 16 : 160;
      const started = await probe.now();
      for (let round = 0; round < 2; round++) for (const p of paths) await sweep(p, stepDelay);
      const sweptAt = await probe.now();
      await page.mouse(rest.x, rest.y);
      const swept = Date.now(), frames = [];
      let nudged = Date.now();
      while (Date.now() - swept < 2600) { if (Date.now() - nudged > 400) { await nudge(); nudged = Date.now(); } const frame = await capture(); frame.at = Date.now() - swept; frames.push(frame); }
      const settled = frames.filter(frame => frame.at >= 800), per = {};
      for (const [name, box] of Object.entries(all)) { const stats = settled.map(f => regionStats(reference, f, box, page.toClient)); per[name] = { changed: Math.max(...stats.map(s => s.changed)), mean: Math.max(...stats.map(s => s.mean)) }; }
      const during = await probe.between(started, sweptAt), after = await probe.between(sweptAt, await probe.now());
      return { per, wind: during.wind, hairPeak: after.hair, sleevePeak: Math.max(during.sleeve, after.sleeve), frames: settled };
    };
    const fast = await measure(true), slow = await measure(false);
    check(`${layout.name}: a fast sweep raises a gentle gust in the locks`, fast.wind.every(w => Math.abs(w) >= 8) && slow.wind.every(w => Math.abs(w) < 0.5) && fast.hairPeak >= 2 && fast.hairPeak <= 10, { fast: { wind: fast.wind, hair: fast.hairPeak }, slow: { wind: slow.wind, hair: slow.hairPeak }, sleeve: fast.sleevePeak });
    for (const [name, r] of Object.entries(fast.per)) {
      const control = slow.per[name];
      if (name in regions.locks) check(`${layout.name}: the ${name} visibly sways`, r.changed >= 1 && r.changed > control.changed + 0.5 && r.mean > control.mean + 0.5, { ...r, control });
      else if (name in regions.follow) check(`${layout.name}: the ${name} moves no more than when the pointer passes without wind`, r.changed <= control.changed + 0.5 && r.mean <= control.mean + 1, { ...r, control });
      else check(`${layout.name}: the ${name} stays still while the locks sway`, r.changed <= 0.5 && r.mean <= 1.5, { ...r, control });
    }
    const best = fast.frames.reduce((a, f) => { const v = Object.values(regions.locks).reduce((s, b) => s + regionStats(fast.frames[0], f, b, page.toClient).changed, 0); return v > a.v ? { f, v } : a; }, { f: fast.frames[0], v: -1 }).f;
    await writeFile(path.join(outDir, `gust-${layout.name}.png`), encodePng(best));
    check(`${layout.name}: no page errors`, issues.length === 0, issues.join(' | '));
  }
  // 8. Phone layout: the portrait, the settings section and the page fit.
  {
    const issues = [], page = await readyPage(browser.cdp, fixture.url, { width: 390, height: 844, mobile: true, issues });
    await delay(500); await writeFile(path.join(outDir, 'human-390.png'), encodePng(await page.shot()));
    await page.evaluate(`document.querySelector('#open-settings').click();true`);
    await page.waitFor(`document.querySelector('#connection-settings').open&&!window.NezukoApp.snapshot().settings.loading`, 'phone settings');
    const phone = await page.evaluate(`(()=>{const d=document.querySelector('#connection-settings').getBoundingClientRect(),opts=[...document.querySelectorAll('.persona-option')].map(o=>o.getBoundingClientRect()),inputs=[...document.querySelectorAll('#connection-settings input:not([type=hidden]),#connection-settings select')].filter(n=>n.getClientRects().length).map(n=>n.getBoundingClientRect());return {optionsInside:opts.every(r=>r.left>=d.left&&r.right<=d.right),stacked:opts.length===2&&opts[1].top>=opts[0].bottom-1,fieldsInside:inputs.every(r=>r.left>=d.left&&r.right<=d.right),radio:opts.length?document.querySelector('#setting-PERSONA-human').getBoundingClientRect().width:0,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
    check('390px: the two options stack, fit the dialog, and nothing scrolls sideways', phone.optionsInside && phone.stacked && phone.fieldsInside && phone.scroll <= phone.client, phone);
    await delay(200); await writeFile(path.join(outDir, 'settings-390.png'), encodePng(await page.shot()));
    await page.evaluate(`document.querySelector('#setting-PERSONA-demon').closest('label').click();true`);
    await page.waitFor(`window.NezukoCharacter.getStats().persona==='demon'`, 'phone switch'); await page.evaluate(`document.querySelector('#close-connection').click();true`); await delay(600);
    await writeFile(path.join(outDir, 'demon-390.png'), encodePng(await page.shot()));
    await page.evaluate(`window.NezukoApp.setPersona('human')`); await delay(300);
    check('390px: no page errors', issues.length === 0, issues.join(' | '));
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); await fixture.close(); }

// 9. Without WebGL the plain picture is the current portrait.
{
  const issues = []; let noGl = null, fallbackFixture = null;
  try {
    noGl = await launch({ extraArgs: ['--disable-webgl', '--disable-3d-apis'] });
    fallbackFixture = await createUiAcceptanceFixture(); await fallbackFixture.signIn(noGl.cdp);
    const page = await readyPage(noGl.cdp, fallbackFixture.url, { width: 1280, height: 900, issues });
    const state = await page.evaluate(`(()=>{const i=document.querySelector('#character-fallback');return {renderer:document.querySelector('#character-canvas').dataset.renderer,image:getComputedStyle(i).opacity,human:i.src===document.querySelector('#character-human').src,alt:i.alt,loaded:i.complete&&i.naturalWidth===1024};})()`);
    check('without WebGL the human picture is shown with its alt text', state.renderer === 'fallback' && state.image === '1' && state.human && state.loaded && state.alt === '身着粉色和服、盘着发髻的祢豆子', state);
    await page.evaluate(`window.NezukoApp.setPersona('demon')`); await delay(400);
    const demon = await page.evaluate(`(()=>{const i=document.querySelector('#character-fallback');return {demon:i.src===document.querySelector('#character-demon').src,alt:i.alt,loaded:i.complete&&i.naturalWidth===1024};})()`);
    check('without WebGL switching changes the plain picture and its alt text', demon.demon && demon.loaded && demon.alt === '身着粉色和服、戴着竹筒的祢豆子', demon);
    await writeFile(path.join(outDir, 'fallback-demon.png'), encodePng(await page.shot()));
    const unexpected = issues.filter(text => !text.includes('人物动画已使用兼容模式'));
    check('without WebGL: only the expected compatibility warning', unexpected.length === 0, issues.join(' | '));
  } catch (error) { check('fallback run completed', false, error.stack || String(error)); }
  finally { await noGl?.close(); await fallbackFixture?.close(); }
}
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
