// Headless Chrome (CDP) acceptance: the character acts along with her words (NezukoMotion.cuesFrom, nezuko:cue).
// Run `node work/package.cjs` first (npm run acceptance does). No real API request is made: the mock model's CUE_PROBE
// reply streams （歪头）, 嗯嗯！, a （脸红） inside inline code, and 摸摸头嘛, a piece every 0.45 s.
// For the human and the demon portrait: the cues play in order (tilt, nod, then the invitation to pat her) about 1.2 s
// apart and each shows in the pose; the code gives nothing; the head zone lights up and a pat within 8 s makes her
// happier than usual; opening the conversation again from the history, or reloading the page, plays nothing; with the
// character's motion switched off nothing plays. Then the 390px layout, and no console errors or warnings.
// Usage: npm run acceptance -- reply-cues (in work/nezuko/backend), or node <this file>
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { launch, openPage, encodePng, delay, suiteDir } from './cdp-lib.mjs';
import { createUiAcceptanceFixture } from '../ui-acceptance-fixture.mjs';

const outDir = await suiteDir(import.meta.url);
const checks = []; let failures = 0;
const check = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); if (!pass) failures++; console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail !== '' ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const snap = 'window.NezukoApp.snapshot()';
const canvas = `document.querySelector('#character-canvas')`, crown = `document.querySelector('.character-hotspot[data-zone="crown"]')`;
const LINES = { human: { waiting: '在等你摸摸头', happier: '嘿嘿…最喜欢被你摸头了' }, demon: { waiting: '嗯…（等摸头）', happier: '嗯嗯！（蹭蹭）' } };
// In the page: every 40 ms, the character's state, cue counter ("3:invite") and pose. The counter starts at 0 per page.
// Also the nezuko:cue events the page sends, for the report when a check fails.
const RECORD = `(()=>{const c=${canvas};window.__poses=[];window.__sent=[];clearInterval(window.__recorder);window.__recorder=setInterval(()=>{window.__poses.push({t:performance.now(),cue:c.dataset.cue||'',state:c.dataset.state,...JSON.parse(c.dataset.pose||'{}')});},40);
  if(!window.__sentListener){window.__sentListener=event=>window.__sent.push({t:Math.round(performance.now()),cue:event.detail?.cue});window.addEventListener('nezuko:cue',window.__sentListener);}return true;})()`;
const whySo = page => page.evaluate(`({sent:window.__sent,character:window.NezukoCharacter.getStats(),hidden:document.hidden,reply:${snap}.messages.at(-1)?.content})`);

async function ready(cdp, url, { width = 1280, height = 900, mobile = false } = {}) {
  const issues = [], page = await openPage(cdp, { width, height, mobile, issues });
  page.issues = issues; await page.navigate(url);
  await page.waitFor(`${snap}.connection.ready===true&&!${snap}.viewLoading`, 'connection ready');
  await page.waitFor(`${canvas}.dataset.renderer==='webgl'`, 'renderer', 20000);
  await page.evaluate(RECORD);
  return page;
}
const say = async (page, text) => {
  const before = await page.evaluate(`${snap}.messages.length`);
  await page.evaluate(`window.NezukoApp.setDraft(${JSON.stringify(text)});document.querySelector('#send').click();true`);
  await page.waitFor(`(x=>x.messages.length===${before + 2}&&!x.responding&&!x.remoteBusy&&x.messages.at(-1).status==='done')(${snap})`, 'reply done', 30000);
};
// The cues played since the recorder started: [{cue, t}] at the first frame each counter value was seen.
const played = async page => { const poses = await page.evaluate('window.__poses'); const out = []; for (const row of poses) if (row.cue && row.cue !== out.at(-1)?.cue) out.push({ cue: row.cue, t: Math.round(row.t) }); return { out, poses }; };
const peak = (poses, from, to, key) => Math.max(...poses.filter(row => row.t >= from && row.t < to).map(row => Math.abs(row[key] ?? 0)));
const shot = async (page, name) => writeFile(path.join(outDir, name), encodePng(await page.screenshot()));
// The head zone: its glow, and the middle of its part on screen. The zone reaches under the top bar, but a click there
// still lands on her head: the page maps clicks to the portrait by position, and the bar is not one of its controls.
const headZone = page => page.evaluate(`(()=>{const b=${crown},r=b.getBoundingClientRect(),top=Math.max(0,r.top),bottom=Math.min(innerHeight,r.bottom);return {glow:b.classList.contains('inviting'),shadow:getComputedStyle(b).boxShadow,x:Math.round(r.left+r.width/2),y:Math.round((top+bottom)/2),left:Math.round(r.left),right:Math.round(r.right),visible:Math.round(bottom-top),state:${canvas}.dataset.state,note:document.querySelector('#follow-note').textContent,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth};})()`);
// A real mouse click (move, press, release) where the head zone shows.
const clickAt = async (page, { x, y }) => { await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };

const fixtures = [];
let browser = null;
try {
  browser = await launch();
  const { cdp } = browser;
  for (const persona of ['human', 'demon']) {
    const fixture = await createUiAcceptanceFixture(persona === 'demon' ? { configExtra: 'PERSONA=demon' } : {}); fixtures.push(fixture); await fixture.signIn(cdp);
    const page = await ready(cdp, fixture.url);
    await page.waitFor(`${snap}.persona===${JSON.stringify(persona)}&&${canvas}.dataset.persona===${JSON.stringify(persona)}`, 'persona');
    // 1. A reply with cues, as it streams.
    await say(page, 'CUE_PROBE 陪我说说话');
    await page.waitFor(`${canvas}.dataset.cue==='3:invite'`, 'the invitation', 10000).catch(() => {});
    await delay(300);
    const { out, poses } = await played(page);
    check(`${persona}: the cues play in the order of her words, and the one in inline code does not`, JSON.stringify(out.map(row => row.cue)) === JSON.stringify(['1:tilt', '2:nod', '3:invite']), { played: out, ...(out.length === 3 ? {} : await whySo(page)) });
    const [tilt, nod, invite] = out;
    if (tilt && nod && invite) {
      // The engine keeps 1.2 s; the portrait publishes its state every 90 ms and this page reads it every 40 ms.
      check(`${persona}: one at a time, about 1.2 s apart`, nod.t - tilt.t >= 1050 && invite.t - nod.t >= 1050, { tiltToNod: nod.t - tilt.t, nodToInvite: invite.t - nod.t });
      check(`${persona}: （歪头） tilts her head`, peak(poses, tilt.t, nod.t, 'tilt') > 0.05, { tilt: peak(poses, tilt.t, nod.t, 'tilt') });
      check(`${persona}: 嗯嗯！ makes her nod`, peak(poses, nod.t, nod.t + 1000, 'headY') > 3, { headY: peak(poses, nod.t, nod.t + 1000, 'headY') });
    }
    // 2. 摸摸头嘛: she looks at you and the head zone glows; a pat within 8 s makes her happier than usual.
    const inviting = await headZone(page);
    check(`${persona}: asking to be patted lights up the head zone and she waits for you`, inviting.glow && inviting.shadow !== 'none' && inviting.state === 'invite' && inviting.note === LINES[persona].waiting && inviting.visible >= 40, inviting);
    await shot(page, `invite-${persona}-1280.png`);
    await clickAt(page, inviting); await delay(120);
    const petted = await page.evaluate(`({note:document.querySelector('#follow-note').textContent,petals:document.querySelectorAll('#interaction-effects .touch-petal').length,glow:${crown}.classList.contains('inviting'),state:${canvas}.dataset.state})`);
    await delay(600);
    const pose = await page.evaluate(`JSON.parse(${canvas}.dataset.pose)`);
    check(`${persona}: a pat while she asks makes her happier: closed eyes, a deep blush, twice the petals, her own line`, petted.note === LINES[persona].happier && petted.petals >= 12 && !petted.glow && petted.state === 'pet' && pose.closed > 0.9 && pose.blush > 0.8, { ...petted, closed: pose.closed, blush: pose.blush });
    await shot(page, `petted-${persona}-1280.png`);
    // 3. Opening the conversation again from the history, or reloading the page, plays nothing.
    const id = await page.evaluate(`${snap}.sessionId`), cueBefore = await page.evaluate(`${canvas}.dataset.cue`);
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(400);
    await page.evaluate(`window.NezukoApp.openConversation(${JSON.stringify(id)}).then(()=>true)`);
    await page.waitFor(`(x=>x.sessionId===${JSON.stringify(id)}&&!x.viewLoading&&x.messages.length===2)(${snap})`, 'history opened');
    await delay(2500);
    check(`${persona}: opening the conversation again from the history plays nothing`, await page.evaluate(`${canvas}.dataset.cue`) === cueBefore && !(await page.evaluate(`${crown}.classList.contains('inviting')`)), { before: cueBefore, after: await page.evaluate(`${canvas}.dataset.cue`) });
    await page.navigate(fixture.url);
    await page.waitFor(`(x=>x.connection.ready&&!x.viewLoading&&x.messages.length===2)(${snap})`, 'reloaded with the conversation');
    await page.waitFor(`${canvas}.dataset.renderer==='webgl'`, 'renderer after reload', 20000);
    await delay(2500);
    check(`${persona}: reloading the page with that conversation open plays nothing`, await page.evaluate(`${canvas}.dataset.cue`) === '', await page.evaluate(`${canvas}.dataset.cue`));
    // 4. With the character's motion switched off, a reply with cues plays nothing.
    await page.evaluate(RECORD);
    await page.evaluate(`document.querySelector('#motion-toggle').click();true`);
    check(`${persona}: the motion switch is off`, await page.evaluate(`document.querySelector('#motion-toggle').getAttribute('aria-pressed')`) === 'false');
    await say(page, 'CUE_PROBE 再说一次'); await delay(1500);
    const quiet = await page.evaluate(`({cue:${canvas}.dataset.cue,glow:${crown}.classList.contains('inviting'),state:${canvas}.dataset.state})`);
    check(`${persona}: with the motion off her words play nothing`, quiet.cue === '' && !quiet.glow && quiet.state === 'paused', quiet);
    await page.evaluate(`document.querySelector('#motion-toggle').click();true`);
    check(`${persona}: no console errors or warnings`, page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  // 5. Phone layout: the cues play, the glowing head zone is on screen and can be tapped, the page does not scroll sideways.
  {
    const page = await ready(cdp, fixtures[1].url, { width: 390, height: 844, mobile: true });
    await page.evaluate('window.NezukoApp.newConversation();true'); await delay(300);
    await say(page, 'CUE_PROBE 手机上');
    await page.waitFor(`${canvas}.dataset.cue==='3:invite'`, 'the invitation at 390px', 10000).catch(() => {});
    // The recorder samples every 40 ms: let it catch up with the cue just seen before reading it (as above).
    await delay(300);
    const { out } = await played(page);
    check('390px: the cues play in order', JSON.stringify(out.map(row => row.cue)) === JSON.stringify(['1:tilt', '2:nod', '3:invite']), { played: out, ...(out.length === 3 ? {} : await whySo(page)) });
    const layout = await headZone(page);
    check('390px: the glowing head zone is on screen and the page does not scroll sideways', layout.glow && layout.left >= 0 && layout.right <= 390 && layout.visible >= 40 && layout.scroll <= layout.client, layout);
    await shot(page, 'invite-demon-390.png');
    await clickAt(page, layout); await delay(120);
    check('390px: tapping the glowing head makes her happier', await page.evaluate(`document.querySelector('#follow-note').textContent`) === LINES.demon.happier, await page.evaluate(`document.querySelector('#follow-note').textContent`));
    check('390px: no console errors or warnings', page.issues.length === 0, page.issues.join(' | '));
    await page.close();
  }
  const upstream = fixtures.flatMap(fixture => fixture.stats().upstream);
  check('only the mock model was asked', upstream.length > 0 && upstream.every(record => record.model === 'gpt-6-astra'), upstream.length);
} catch (error) {
  check('acceptance run completed', false, error.stack || String(error));
} finally { await browser?.close(); for (const fixture of fixtures) await fixture.close(); }
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ checks }, null, 2));
console.log(JSON.stringify({ checks: checks.length, failed: failures }));
process.exit(failures ? 1 : 0);
