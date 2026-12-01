// Shared helpers for the headless-browser acceptance suites in this folder (see run-all.mjs):
// where the repository and a suite's output folder are, finding and starting Chrome or Edge, the
// Chrome DevTools Protocol (CDP) connection, a page helper and a small PNG codec.
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
export const backendDir = path.resolve(here, '../..');
export const repoRoot = path.resolve(backendDir, '../../..');
// Screenshots, reports, logs and generated input files; test/tmp is ignored by git.
export const browserTmp = path.join(backendDir, 'test', 'tmp', 'browser');
// Browser profiles live here while a suite runs. Each holds a browser.pid, so run-all.mjs can end a
// browser that a timed-out or crashed suite left behind.
export const profilesDir = path.join(browserTmp, '.profiles');
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// The suite's name is its file name without "-acceptance.mjs"; its output folder is test/tmp/browser/<name>/.
export const suiteName = file => path.basename(file).replace(/-acceptance\.mjs$/, '').replace(/\.mjs$/, '');
export async function suiteDir(metaUrl) {
  const dir = path.join(browserTmp, suiteName(fileURLToPath(metaUrl)));
  await mkdir(dir, { recursive: true });
  return dir;
}

// NEZUKO_BROWSER (or CHROME_PATH) names the browser; otherwise the usual Chrome, then Edge, locations.
export function findBrowser() {
  const chosen = process.env.NEZUKO_BROWSER || process.env.CHROME_PATH;
  if (chosen) {
    if (!existsSync(chosen)) throw new Error(`NEZUKO_BROWSER points to a missing file: ${chosen}`);
    return chosen;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    for (const root of roots) candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      const found = spawnSync('which', [name], { encoding: 'utf8' }).stdout?.trim();
      if (found) candidates.push(found);
    }
  }
  const found = candidates.find(file => existsSync(file));
  if (!found) throw new Error('No Chrome or Edge found; set NEZUKO_BROWSER to the browser executable.');
  return found;
}

// End a process and everything it started (on Windows a browser's helper processes, or a suite's browser).
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } }
}

export class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; ws.addEventListener('message', event => { const m = JSON.parse(event.data); if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } else if (m.method) for (const h of this.handlers) h(m); }); }
  send(method, params = {}, sessionId) { return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params, sessionId })); }); }
  on(handler) { this.handlers.push(handler); }
}

// Start a headless browser with its own temporary profile and connect to it. extraArgs are added to the
// command line (the older suites pass --disable-gpu). close() ends the browser and removes the profile;
// the browser is also ended if the suite exits without calling close().
// Flags only for the suites that need them (passed as extraArgs; the other suites keep the browser's defaults): AUTOPLAY_FLAGS lets
// her voice start without a click on the page (the voice suite; it also starts a browser with BLOCKED_AUTOPLAY_FLAGS to check that a
// page nobody has clicked stays quiet). FAKE_MIC_FLAGS gives a fake microphone that is allowed without asking (the voice input suite);
// fakeMicFile(file) makes it hear that WAV file.
export const AUTOPLAY_FLAGS = Object.freeze(['--autoplay-policy=no-user-gesture-required']);
export const BLOCKED_AUTOPLAY_FLAGS = Object.freeze(['--autoplay-policy=document-user-activation-required']);
export const FAKE_MIC_FLAGS = Object.freeze(['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']);
export const fakeMicFile = file => [...FAKE_MIC_FLAGS, `--use-file-for-fake-audio-capture=${file}`];
export async function launch({ width = 1280, height = 900, extraArgs = [] } = {}) {
  await mkdir(profilesDir, { recursive: true });
  const userDir = await mkdtemp(path.join(profilesDir, 'chrome-'));
  const chrome = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${userDir}`, '--no-first-run', '--no-default-browser-check', `--window-size=${width},${height}`, ...extraArgs, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  await writeFile(path.join(userDir, 'browser.pid'), String(chrome.pid));
  const endOnExit = () => killTree(chrome.pid);
  process.once('exit', endOnExit);
  const exited = new Promise(resolve => chrome.once('exit', resolve));
  let ws = null, cdp = null;
  // Ask the browser to quit; if it has not gone after 1.5 s, end it with all its helper processes.
  const close = async () => {
    process.off('exit', endOnExit);
    if (cdp) await Promise.race([cdp.send('Browser.close').catch(() => {}), delay(1500)]);
    try { ws?.close(); } catch {}
    const gone = await Promise.race([exited.then(() => true), delay(1500).then(() => false)]);
    if (!gone) { killTree(chrome.pid); await delay(300); }
    await rm(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  try {
    let port = null; for (let i = 0; i < 150 && !port; i++) { await delay(100); try { port = Number(readFileSync(path.join(userDir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {} }
    if (!port) throw new Error('Chrome did not expose a DevTools port');
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    ws = new WebSocket(version.webSocketDebuggerUrl); await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  } catch (error) { await close(); throw error; }
  cdp = new CDP(ws);
  return { cdp, userDir, pid: chrome.pid, close };
}

// browserContextId: a page in another browser context (Target.createBrowserContext), with cookies of its own, like another device.
export async function openPage(cdp, { width, height, mobile = false, issues = [], browserContextId }) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => cdp.send(method, params, sessionId);
  cdp.on(m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') issues.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) issues.push('console.' + m.params.type + ': ' + m.params.args.map(a => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') issues.push('log: ' + m.params.entry.source + ' ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
  });
  await s('Page.enable'); await s('Runtime.enable'); await s('Log.enable');
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  const evaluate = async expression => { const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
  const waitFor = async (expression, label, timeout = 15000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await evaluate(expression)) return true; await delay(80); } throw new Error('timeout waiting for ' + label); };
  const navigate = async url => { const loaded = new Promise(resolve => cdp.on(m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') resolve(); })); await s('Page.navigate', { url }); await loaded; };
  const screenshot = async () => decodePng(Buffer.from((await s('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  const mouse = (x, y) => s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const close = () => cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  return { s, evaluate, waitFor, navigate, screenshot, mouse, targetId, close };
}

// Test-only view into the portrait's motion engine. It wraps MotionEngine.prototype.step in the page, so every
// frame's hair sway, the sleeves' own sway and the wind are logged with the page time. While holdSleeves is on, the
// portrait is drawn without the sleeves' own sway (they follow the body, and for the demon a quarter of the hair's
// sway), so that a measurement sees only what the hair sway does to the picture. The engine's state and timing are
// untouched: only the pose handed to the renderer is a copy.
export async function installMotionProbe(page) {
  await page.evaluate(`(()=>{const P=window.NezukoMotion.MotionEngine.prototype;if(P.step.probe)return true;
    const step=P.step,probe=window.__motionProbe={log:[],holdSleeves:false};
    const wrapped=function(now,dt){const pose=step.call(this,now,dt);probe.log.push([now,pose.hairL,pose.hairR,pose.sleeveL,pose.sleeveR,this.windL,this.windR]);if(probe.log.length>6000)probe.log.splice(0,3000);return probe.holdSleeves?{...pose,sleeveL:0,sleeveR:0}:pose;};
    wrapped.probe=true;P.step=wrapped;return true;})()`);
  return {
    now: () => page.evaluate('performance.now()'),
    holdSleeves: on => page.evaluate(`window.__motionProbe.holdSleeves=${on ? 'true' : 'false'};true`),
    // The frames between two page times: the largest hair sway and sleeve sway, and the wind at the last frame.
    async between(from, to) {
      const rows = await page.evaluate(`window.__motionProbe.log.filter(r=>r[0]>=${from}&&r[0]<=${to})`);
      const peak = (...columns) => +Math.max(0, ...rows.flatMap(row => columns.map(i => Math.abs(row[i])))).toFixed(2);
      const last = rows.at(-1) || [];
      return { frames: rows.length, hair: peak(1, 2), sleeve: peak(3, 4), wind: [+(last[5] || 0).toFixed(1), +(last[6] || 0).toFixed(1)] };
    },
  };
}

// Minimal PNG decoder for Chrome screenshots (8-bit RGB/RGBA, not interlaced).
export function decodePng(buf) {
  let pos = 8, width = 0, height = 0, colorType = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG'); colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0; if (!bpp) throw new Error('unsupported PNG colour type ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * bpp, out = Buffer.alloc(width * height * 3), line = Buffer.alloc(stride), prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      line[i] = v & 255;
    }
    for (let x = 0; x < width; x++) for (let k = 0; k < 3; k++) out[(y * width + x) * 3 + k] = line[x * bpp + k];
    line.copy(prev);
  }
  return { width, height, data: out };
}

export function encodePng({ width, height, data }) {
  const stride = width * 3 + 1, raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (type, body) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); const td = Buffer.concat([Buffer.from(type, 'latin1'), body]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
