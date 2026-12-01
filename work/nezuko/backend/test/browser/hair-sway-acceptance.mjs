// Headless Chrome (CDP) acceptance: the hair sway ("发梢微风") moves the hair but not the arms and sleeves.
// Run `node work/package.cjs` first: the isolated mock fixture serves outputs/祢豆子Agent.html. No real API request is made.
// Usage: npm run acceptance -- <name> (in work/nezuko/backend), or node <this file> [--build <html>] [--label <name>]
//   --build measures another packaged HTML (for example the build before the fix) and skips the extra checks.
//
// Method: rest the pointer on the face, take a reference, sweep quickly across both sides of the hair (the
// "发梢微风" gesture), return to the face and screenshot for two seconds. Each region is compared with the
// reference: % of pixels that changed by more than 40 (of 255) and the mean change. Three effects that have
// nothing to do with the hair shader are held still while measuring: the 7s "breathing" float and the body
// following the pointer (translate on #character-mover), and the sleeves' own sway ("袖子轻摆", held in the
// drawing by installMotionProbe; the engine keeps running unchanged). A slow sweep over the same path (too slow to
// raise any wind) is the control: it shows what the head following the pointer alone does.
// Why the sleeves are held: they follow the body, and the demon's also pick up a quarter of the hair's sway, which
// swings with sin(time). How far a sleeve had moved in a screenshot depended on where that swing and the body's lag
// happened to be, so a sleeve changed 3.5-5.8% in the gust and 4-5.5% in the windless control, run to run. Held
// still, the sleeves (like the arms) change 0% unless the hair sway itself reaches them, which is what is checked.
// The gust itself is read from the engine: the fast sweep must leave wind on both sides, the slow one none.
import path from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import { launch, openPage, encodePng, decodePng, delay, suiteDir, installMotionProbe } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const build = arg('--build'), label = arg('--label') || (build ? path.basename(build, '.html') : 'after');
const extras = !build;
// Without --build or --label the pictures go straight into the suite's folder, otherwise into a subfolder named by the label.
const outDir = build || arg('--label') ? path.join(await suiteDir(import.meta.url), label) : await suiteDir(import.meta.url); await mkdir(outDir, { recursive: true });

const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
// Arms, kimono edges and sleeves must not move at all while the hair sways (the sleeves' own sway is held still,
// see above). Hair must visibly move, more than in the control. The fast sweep must leave at least GUST_WIND of
// wind on each side and raise the hair sway to GUST_HAIR px; the slow sweep must leave no wind.
const ARM_CHANGED = 0.5, ARM_MEAN = 1.5, HAIR_CHANGED = 5, HAIR_MEAN = 5, GUST_WIND = 8, GUST_HAIR = 6;

// Regions in portrait pixels (1024x1536). Page controls cover part of the portrait (the composer spans
// x175-967,y682-930 at 1280; at 390 the composer area, with the row of side buttons above the input box since
// 2026-10-04, spans x191-781,y692-1064 and the greeting starts at y554), so regions are chosen per layout and
// checked below. At 390px the portrait is wider than the screen and its outer hair tips are off-screen; the
// visible hair beside the face is used there. "clear" hides the page controls to reach the upper arms,
// the kimono edges and the left curls, which sit behind the composer.
// steps: how many steps one sweep takes. At 390px the portrait is drawn at 0.59 scale and the right-hand path is
// short, so six steps are about 10 screen px each; the steps arrive 22-33ms apart, which is under the 0.45 px/ms a
// sweep needs, and the right side often got no wind at all. Three steps (about 20 px each) always count as a sweep.
const layouts = [
  { name: '1280', width: 1280, height: 900, swipeY: 950, left: [340, 115], right: [730, 925],
    arms: { 'left sleeve': [175, 1010, 460, 1200], 'right sleeve': [640, 1060, 875, 1200], 'left kimono edge': [400, 935, 470, 1000], 'right kimono edge': [600, 935, 665, 1000] },
    hair: { 'left tips': [20, 850, 150, 1050], 'right tips': [895, 935, 1010, 1100], 'right curls': [690, 935, 830, 1010] } },
  { name: '390', width: 390, height: 844, mobile: true, swipeY: 520, left: [350, 160], right: [710, 812], steps: 3,
    arms: { 'left sleeve': [175, 1075, 460, 1200], 'right sleeve': [640, 1075, 810, 1200] },
    hair: { 'hair beside left cheek': [160, 400, 290, 545], 'right curl strip': [783, 760, 812, 1025] } },
  { name: '1280-clear', width: 1280, height: 900, clear: true, swipeY: 950, left: [340, 115], right: [730, 925],
    arms: { 'left upper arm': [215, 692, 395, 712], 'right upper arm': [700, 692, 822, 738], 'left kimono edge': [400, 700, 470, 1000], 'right kimono edge': [600, 700, 665, 1000], 'left sleeve': [175, 1010, 460, 1200], 'right sleeve': [640, 1060, 875, 1200] },
    hair: { 'left tips': [20, 850, 150, 1050], 'right tips': [895, 800, 1010, 1100], 'left curls': [240, 760, 380, 960], 'right curls': [690, 780, 830, 1000] } },
];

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

async function readyPage(browserCdp, url, { width, height, mobile = false, media, issues }) {
  const page = await openPage(browserCdp, { width, height, mobile, issues });
  if (media) await page.s('Emulation.setEmulatedMedia', { features: media });
  await page.navigate(url);
  await page.waitFor(`window.NezukoApp?.snapshot().connection.ready===true`, 'connection ready');
  await page.waitFor(`['webgl','fallback'].includes(document.querySelector('#character-canvas').dataset.renderer)`, 'renderer', 20000);
  const rect = await page.evaluate(`(r=>({l:r.left,t:r.top,w:r.width,h:r.height}))(document.querySelector('#character-canvas').getBoundingClientRect())`);
  page.toClient = (x, y) => ({ x: rect.l + x / 1024 * rect.w, y: rect.t + y / 1536 * rect.h });
  page.rect = rect;
  return page;
}

// 这套检查的是鬼时期的长发：测试服务按鬼时期立绘启动（默认已是人类时期）。
const fixture = await createUiAcceptanceFixture({ ...(build ? { indexPath: build } : {}), configExtra: 'PERSONA=demon' });
const report = { label, layouts: {} };
let browser = null;
try {
  browser = await launch(); await fixture.signIn(browser.cdp);
  for (const layout of layouts) {
    const issues = [], { name, width } = layout;
    const page = await readyPage(browser.cdp, fixture.url, { ...layout, issues });
    check(`${name}: portrait renders with WebGL`, await page.evaluate(`document.querySelector('#character-canvas').dataset.renderer`) === 'webgl');
    const { toClient } = page;
    const regions = { ...layout.arms, ...layout.hair };
    // Measurement-only styles: hold the breathing float and the body offset still; optionally hide the page controls.
    await page.evaluate(`document.head.insertAdjacentHTML('beforeend','<style>.character-float{animation-play-state:paused!important}#character-mover{transform:none!important}${layout.clear ? '.workspace,.topbar,.footer{opacity:0!important;pointer-events:none!important}' : ''}</style>');true`);
    // Every sampled point of every region must show the portrait, not a control or text over it.
    const blocked = await page.evaluate(`(()=>{const c=document.querySelector('#character-canvas'),out=[];const regions=${JSON.stringify(regions)},r=${JSON.stringify(page.rect)};
      for(const [name,b] of Object.entries(regions))for(let i=0;i<=6;i++)for(let j=0;j<=6;j++){const x=r.l+(b[0]+(b[2]-b[0])*i/6)/1024*r.w,y=r.t+(b[1]+(b[3]-b[1])*j/6)/1536*r.h;
        if(x<0||y<0||x>=innerWidth||y>=innerHeight){out.push(name+' off-screen');continue;}
        const e=document.elementFromPoint(x,y);if(!(e===c||e.classList.contains('character-hotspot')||e.id==='interaction-effects'||e.contains(c)))out.push(name+' '+(e.id||e.className||e.tagName));}
      return [...new Set(out)];})()`);
    check(`${name}: measured regions are visible and not covered by page controls`, blocked.length === 0, blocked.join(', '));
    const swipeClear = await page.evaluate(`(()=>{const r=${JSON.stringify(page.rect)},bad=[];for(const x of [...${JSON.stringify(layout.left)},...${JSON.stringify(layout.right)}]){const px=r.l+x/1024*r.w,py=r.t+${layout.swipeY}/1536*r.h;const e=document.elementFromPoint(px,py);const hit=e&&e.closest('button:not(.character-hotspot),a,input,textarea,select,form,.rail,.message,.typing,.welcome,.composer-area,dialog');if(!e||hit)bad.push(x);}return bad;})()`);
    check(`${name}: the swipe path crosses the hair, not a control`, swipeClear.length === 0, swipeClear.join(','));

    const boxes = Object.values(regions).map(b => [toClient(b[0], b[1]), toClient(b[2], b[3])]);
    const clip = { x: Math.max(0, Math.floor(Math.min(...boxes.map(b => b[0].x)) - 6)), y: Math.max(0, Math.floor(Math.min(...boxes.map(b => b[0].y)) - 6)) };
    clip.width = Math.min(width, Math.ceil(Math.max(...boxes.map(b => b[1].x)) + 6)) - clip.x; clip.height = Math.min(layout.height, Math.ceil(Math.max(...boxes.map(b => b[1].y)) + 6)) - clip.y;
    const capture = async () => {
      const shot = decodePng(Buffer.from((await page.s('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } })).data, 'base64'));
      return Object.assign(shot, { x0: clip.x, y0: clip.y });
    };
    const rest = toClient(512, 340);
    // One sweep across one side. Fast steps raise the wind; 160ms steps are too slow to count as a sweep.
    const steps = layout.steps || 6;
    const sweep = async ([from, to], stepDelay) => { for (let k = 0; k <= steps; k++) { const p = toClient(from + (to - from) * k / steps, layout.swipeY); await page.mouse(p.x, p.y); await delay(stepDelay); } await delay(160); };
    const probe = await installMotionProbe(page);
    await probe.holdSleeves(true);
    const measure = async fast => {
      await page.mouse(rest.x, rest.y); await delay(2600);
      const reference = await capture();
      await delay(150);
      const second = await capture();
      const stepDelay = fast ? 16 : 160;
      const started = await probe.now();
      await sweep(layout.left, stepDelay); await sweep(layout.right, stepDelay); await sweep(layout.left, stepDelay); await sweep(layout.right, stepDelay);
      const sweptAt = await probe.now();
      await page.mouse(rest.x, rest.y);
      const swept = Date.now();
      const frames = [];
      while (Date.now() - swept < 2000) { const shot = await capture(); frames.push({ at: Date.now() - swept, shot }); }
      const perRegion = {};
      for (const [regionName, box] of Object.entries(regions)) {
        const stats = frames.map(f => regionStats(reference, f.shot, box, toClient));
        perRegion[regionName] = { changed: Math.max(...stats.map(s => s.changed)), mean: Math.max(...stats.map(s => s.mean)), noise: regionStats(reference, second, box, toClient).changed };
      }
      // The engine's own values, every frame: the wind the sweep left, and the largest hair and sleeve sway after it.
      const during = await probe.between(started, sweptAt), after = await probe.between(sweptAt, await probe.now());
      const score = f => Object.values(layout.hair).reduce((sum, box) => sum + regionStats(reference, f.shot, box, toClient).changed, 0);
      const best = frames.reduce((a, f) => { const v = score(f); return v > a.v ? { f, v } : a; }, { f: frames[0], v: -1 }).f;
      return { reference, best, perRegion, wind: during.wind, hairPeak: after.hair, sleevePeak: Math.max(during.sleeve, after.sleeve), frames: frames.length };
    };
    const fast = await measure(true);
    const slow = await measure(false);
    const gust = { fast: { wind: fast.wind, hair: fast.hairPeak }, slow: { wind: slow.wind, hair: slow.hairPeak }, ownSleeveSway: { fast: fast.sleevePeak, slow: slow.sleevePeak }, frames: fast.frames };
    check(`${name}: the fast sweep raises a hair gust`, fast.wind.every(w => Math.abs(w) >= GUST_WIND) && slow.wind.every(w => Math.abs(w) < 0.5) && fast.hairPeak >= GUST_HAIR, gust);
    for (const [regionName, r] of Object.entries(fast.perRegion)) {
      const control = slow.perRegion[regionName];
      if (regionName.includes('sleeve')) check(`${name}: ${regionName} stays still while the hair sways (its own sway held)`, r.changed <= ARM_CHANGED && r.mean <= ARM_MEAN, { ...r, control });
      else if (regionName in layout.arms) check(`${name}: ${regionName} stays still while the hair sways`, r.changed <= ARM_CHANGED && r.mean <= ARM_MEAN, { ...r, control });
      else check(`${name}: ${regionName} visibly sways`, r.changed >= HAIR_CHANGED && r.mean >= HAIR_MEAN && r.changed > control.changed, { ...r, control });
    }
    await writeFile(path.join(outDir, `rest-${name}.png`), encodePng(fast.reference));
    await writeFile(path.join(outDir, `gust-${name}.png`), encodePng(fast.best.shot));
    report.layouts[name] = { rect: page.rect, clip, regions, arms: Object.keys(layout.arms), steps, gust, fast: { perRegion: fast.perRegion, bestAt: fast.best.at }, slow: { perRegion: slow.perRegion } };
    check(`${name}: no page errors or renderer warnings`, issues.length === 0, issues.join(' | '));
  }

  if (extras) {
    // Reduced motion: the engine starts paused, so a sweep must not move the hair at all.
    const issues = [];
    const page = await readyPage(browser.cdp, fixture.url, { width: 1280, height: 900, media: [{ name: 'prefers-reduced-motion', value: 'reduce' }], issues });
    const { toClient } = page, lay = layouts[0];
    const shot = async () => Object.assign(await page.screenshot(), { x0: 0, y0: 0 });
    const rest = toClient(512, 340); await page.mouse(rest.x, rest.y); await delay(600);
    const reference = await shot();
    for (const [from, to] of [lay.left, lay.right]) for (let k = 0; k <= 6; k++) { const p = toClient(from + (to - from) * k / 6, lay.swipeY); await page.mouse(p.x, p.y); await delay(16); }
    await page.mouse(rest.x, rest.y); await delay(600);
    const after = await shot();
    const moved = Object.entries(lay.hair).map(([regionName, box]) => [regionName, regionStats(reference, after, box, toClient).changed]);
    const state = await page.evaluate(`document.querySelector('#character-canvas').dataset.state`);
    check('reduced motion: the portrait stays paused and a sweep moves no hair', state === 'paused' && moved.every(([, c]) => c === 0), { state, moved });

    // Closed eyes still come from the closed-eye picture: patting the head closes both eyes.
    const page2 = await readyPage(browser.cdp, fixture.url, { width: 1280, height: 900, issues });
    await page2.evaluate(`document.head.insertAdjacentHTML('beforeend','<style>.character-float{animation-play-state:paused!important}</style>');true`);
    const open = Object.assign(await page2.screenshot(), { x0: 0, y0: 0 });
    await page2.evaluate(`document.querySelector('.character-hotspot[data-zone="crown"]').click()`);
    await page2.waitFor(`document.querySelector('#character-canvas').dataset.state==='pet'&&JSON.parse(document.querySelector('#character-canvas').dataset.pose).closed>.95`, 'eyes closed while petted', 4000);
    await delay(60);
    const closed = Object.assign(await page2.screenshot(), { x0: 0, y0: 0 });
    const eyeChange = regionStats(open, closed, [380, 300, 650, 400], page2.toClient);
    check('patting the head still closes the eyes with the closed-eye picture', eyeChange.changed >= 5, eyeChange);
    await writeFile(path.join(outDir, 'eyes-closed-1280.png'), encodePng(closed));
    check('reduced motion and interactions: no page errors', issues.length === 0, issues.join(' | '));
  }
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally {
  await browser?.close();
  await fixture.close();
}

if (extras) {
  // Without WebGL the portrait falls back to the plain image and says so.
  const issues = [];
  let noGl = null, fallbackFixture = null;
  try {
    noGl = await launch({ extraArgs: ['--disable-webgl', '--disable-3d-apis'] });
    fallbackFixture = await createUiAcceptanceFixture({ configExtra: 'PERSONA=demon' }); await fallbackFixture.signIn(noGl.cdp);
    const page = await readyPage(noGl.cdp, fallbackFixture.url, { width: 1280, height: 900, issues });
    const state = await page.evaluate(`({renderer:document.querySelector('#character-canvas').dataset.renderer,canvas:getComputedStyle(document.querySelector('#character-canvas')).opacity,image:getComputedStyle(document.querySelector('#character-fallback')).opacity})`);
    check('without WebGL the plain portrait is shown', state.renderer === 'fallback' && state.canvas === '0' && state.image === '1', state);
    const unexpected = issues.filter(text => !text.includes('人物动画已使用兼容模式'));
    check('without WebGL: only the expected compatibility warning', unexpected.length === 0, issues.join(' | '));
  } catch (error) {
    check('fallback run completed', false, error.stack || String(error));
  } finally { await noGl?.close(); await fallbackFixture?.close(); }
}

await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ ...report, checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
