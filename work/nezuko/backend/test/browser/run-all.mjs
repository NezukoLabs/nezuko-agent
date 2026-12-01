// Runs the headless-browser acceptance suites one after another: `npm run acceptance` in work/nezuko/backend.
//   npm run acceptance                        package the page (node work/package.cjs), then run every suite
//   npm run acceptance -- hair portrait       only the suites whose name contains one of the words
//   npm run acceptance -- --no-package hair   skip packaging (the page in outputs/ is already current)
//   npm run acceptance -- --timeout 600       seconds each suite may take (default 300)
// A suite is a file named <name>-acceptance.mjs in this folder. It prints PASS/FAIL lines and ends with
// {"checks":N,"failed":M}; its exit code is 0 only when every check passed. Each suite's output goes to
// test/tmp/browser/<name>/run.log next to its screenshots and report; the folder is emptied before the suite runs.
// A suite that runs past its timeout is ended together with the browser it started.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backendDir, browserTmp, delay, killTree, profilesDir, repoRoot, suiteName } from './cdp-lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2), words = [];
let timeoutSeconds = 300, packagePage = true;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--no-package') packagePage = false;
  else if (argv[i] === '--timeout') timeoutSeconds = Number(argv[++i]);
  else words.push(argv[i]);
}
if (!(timeoutSeconds > 0)) throw new Error('--timeout needs a number of seconds');

const suites = readdirSync(here).filter(file => file.endsWith('-acceptance.mjs')).sort()
  .map(file => ({ name: suiteName(file), file: path.join(here, file) }))
  .filter(suite => !words.length || words.some(word => suite.name.includes(word)));
if (!suites.length) { console.error(`没有名字里含 ${words.join('、')} 的验收套件。`); process.exit(1); }

if (packagePage) {
  console.log('打包页面：node work/package.cjs');
  const packed = spawnSync(process.execPath, [path.join(repoRoot, 'work', 'package.cjs')], { cwd: repoRoot, encoding: 'utf8' });
  if (packed.status !== 0) { console.error(packed.stdout + packed.stderr); console.error('打包失败，验收没有运行。'); process.exit(1); }
}

// A browser whose suite ended without closing it: end it only if that PID is still a browser.
function stillBrowser(pid) {
  if (process.platform === 'win32') {
    const listed = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout || '';
    return /^"(chrome|msedge)\.exe"/im.test(listed.trim());
  }
  try { return /chrom|edge/i.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8')); } catch { try { process.kill(pid, 0); return true; } catch { return false; } }
}
async function endLeftoverBrowsers() {
  if (!existsSync(profilesDir)) return 0;
  let ended = 0;
  for (const dir of readdirSync(profilesDir)) {
    const profile = path.join(profilesDir, dir);
    let pid = 0; try { pid = Number(readFileSync(path.join(profile, 'browser.pid'), 'utf8')); } catch {}
    if (pid && stillBrowser(pid)) { killTree(pid); ended++; await delay(300); }
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
  return ended;
}
// The test service keeps each run's config and databases in test/tmp/ui-acceptance-*; move the ones a suite
// created into its own folder, so they are kept with its screenshots and replaced by the next run.
const fixtureRoot = path.join(backendDir, 'test', 'tmp');
const fixtureDirs = () => existsSync(fixtureRoot) ? readdirSync(fixtureRoot).filter(name => name.startsWith('ui-acceptance-')) : [];

function runSuite(suite, log) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [suite.file], { cwd: backendDir, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    const chunks = []; child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.on('data', chunk => chunks.push(chunk));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutSeconds * 1000);
    child.on('close', async code => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8') + (timedOut ? `\n[run-all] 超过 ${timeoutSeconds} 秒，已结束这一套和它启动的浏览器。\n` : '');
      await writeFile(log, text);
      resolve({ code, timedOut, text });
    });
  });
}

const results = [], started = Date.now();
await mkdir(browserTmp, { recursive: true });
await endLeftoverBrowsers();
console.log(`依次运行 ${suites.length} 套浏览器验收，每套最多 ${timeoutSeconds} 秒：${suites.map(suite => suite.name).join('、')}`);
for (const suite of suites) {
  const dir = path.join(browserTmp, suite.name), log = path.join(dir, 'run.log');
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); await mkdir(dir, { recursive: true });
  const before = new Set(fixtureDirs()), began = Date.now();
  const { code, timedOut, text } = await runSuite(suite, log);
  const seconds = Math.round((Date.now() - began) / 1000);
  const leftover = await endLeftoverBrowsers();
  for (const name of fixtureDirs().filter(name => !before.has(name))) {
    await mkdir(path.join(dir, 'fixture'), { recursive: true });
    await rename(path.join(fixtureRoot, name), path.join(dir, 'fixture', name)).catch(() => {});
  }
  const lines = text.split(/\r?\n/);
  const summary = lines.map(line => { try { const value = JSON.parse(line); return Number.isInteger(value?.checks) ? value : null; } catch { return null; } }).filter(Boolean).at(-1);
  const failedLines = lines.filter(line => line.startsWith('FAIL '));
  const checks = summary?.checks ?? lines.filter(line => /^(PASS|FAIL) /.test(line)).length;
  const failed = summary?.failed ?? failedLines.length;
  const pass = code === 0 && !timedOut && Boolean(summary) && failed === 0;
  const note = timedOut ? '超时' : !summary ? '没有汇总行' : leftover ? `结束了 ${leftover} 个遗留浏览器` : '';
  results.push({ name: suite.name, pass, checks, failed, seconds, note });
  console.log(`${pass ? '通过' : '失败'}  ${suite.name}  ${checks - failed}/${checks}  ${seconds} 秒${note ? '  ' + note : ''}`);
  if (!pass) for (const line of (failedLines.length ? failedLines : lines.filter(Boolean).slice(-5)).slice(0, 8)) console.log('    ' + line.slice(0, 300));
}

const width = Math.max(4, ...results.map(result => result.name.length));
console.log('\n' + ['套名'.padEnd(width - 2), '结果', '检查（通过/总数）', '用时'].join('  '));
for (const result of results) console.log([result.name.padEnd(width), result.pass ? '通过' : '失败', `${result.checks - result.failed}/${result.checks}`.padEnd(16), `${result.seconds} 秒`, result.note].filter(Boolean).join('  '));
const failures = results.filter(result => !result.pass).length, total = Math.round((Date.now() - started) / 1000);
console.log(`\n${results.length} 套，${results.length - failures} 套通过，${failures} 套失败，共 ${Math.floor(total / 60)} 分 ${total % 60} 秒。日志在 ${path.relative(backendDir, browserTmp)}${path.sep}<套名>${path.sep}run.log。`);
process.exit(failures ? 1 : 0);
