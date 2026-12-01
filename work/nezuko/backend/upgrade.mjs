import { DatabaseSync, backup } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Intentionally self-contained: never imports configuration or application code.
export const APP_ID = 'nezuko-pi-local-v1';
export const DEFAULT_ALLOWLIST = Object.freeze([
  'server.mjs', 'history.mjs', 'pi-session.mjs', 'config.mjs', 'launcher.mjs',
  'application.mjs', 'app-history.mjs', 'migration.mjs', 'migrate-history.mjs',
  'runtime-lease.mjs', 'secrets.mjs', 'search.mjs', 'uploads.mjs', 'documents.mjs', 'documents', 'settings.mjs', 'memory.mjs', 'memory-tidy.mjs', 'persona.mjs', 'greeting.mjs', 'special-days.mjs', 'diary.mjs', 'focus.mjs', 'weather.mjs', 'goodnight.mjs', 'reminders.mjs', 'onboarding.mjs', 'routing.mjs', 'recent.mjs', 'life.mjs', 'moments.mjs', 'week.mjs', 'gifts.mjs', 'drawing.mjs', 'models.mjs', 'usage.mjs', 'voice.mjs', 'auth.mjs', 'auth-invite.mjs', 'accounts.mjs', 'backends', 'tools', 'upgrade.mjs', '架构与迁移说明.md',
  '双界面使用与实现说明.md', '后台生成与会话切换说明.md', '联网搜索使用与实现说明.md',
  'package.json', 'package-lock.json', 'config.env.example', 'node_modules',
  '祢豆子Agent.html', '使用说明.txt', '插画提示词.txt', 'release.json',
  '启动祢豆子.cmd', '停止祢豆子.cmd', '配置接口.cmd',
]);
const PROTECTED = new Set(['config.env', 'data', '.runtime', '.git']);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const exists = async target => { try { await access(target); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
const safeError = code => Object.assign(new Error(code), { code });
const json = value => JSON.stringify(value, null, 2) + '\n';

function descendant(root, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw safeError('INVALID_RELATIVE_PATH');
  const absoluteRoot = path.resolve(root), target = path.resolve(absoluteRoot, relative);
  if (!target.startsWith(absoluteRoot + path.sep)) throw safeError('PATH_OUTSIDE_ROOT');
  return target;
}
function validateAllowlist(items) {
  if (!Array.isArray(items) || !items.length) throw safeError('EMPTY_ALLOWLIST');
  const result = [...new Set(items)];
  for (const item of result) {
    if (typeof item !== 'string' || !item || item.includes('/') || item.includes('\\') || item === '.' || item === '..' || item.includes(':')) throw safeError('ALLOWLIST_REQUIRES_TOP_LEVEL_NAMES');
    if (PROTECTED.has(item.toLowerCase())) throw safeError('PROTECTED_PATH_IN_ALLOWLIST');
  }
  return result;
}
async function assertRegularTree(target) {
  const entry = await lstat(target);
  if (entry.isSymbolicLink()) throw safeError('SYMLINK_NOT_ALLOWED');
  if (entry.isDirectory()) for (const name of await readdir(target)) await assertRegularTree(path.join(target, name));
  else if (!entry.isFile()) throw safeError('SPECIAL_FILE_NOT_ALLOWED');
}
export async function sha256File(target) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest('hex');
}
async function treeDigest(root, items) {
  const hash = createHash('sha256'); let files = 0, bytes = 0;
  async function visit(relative) {
    const target = descendant(root, relative);
    if (!(await exists(target))) { hash.update('missing\0' + relative + '\0'); return; }
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw safeError('SYMLINK_NOT_ALLOWED');
    if (info.isDirectory()) {
      hash.update('directory\0' + relative + '\0');
      for (const name of (await readdir(target)).sort()) await visit(path.join(relative, name));
    } else if (info.isFile()) {
      hash.update('file\0' + relative + '\0' + String(info.size) + '\0' + await sha256File(target) + '\0');
      files++; bytes += info.size;
    } else throw safeError('SPECIAL_FILE_NOT_ALLOWED');
  }
  for (const item of [...items].sort()) await visit(item);
  return { sha256: hash.digest('hex'), files, bytes };
}
export async function protectedDigest(targetDir) {
  // Hash bytes without parsing or returning any configuration or chat content.
  return treeDigest(path.resolve(targetDir), ['config.env', 'data', '.runtime']);
}
function pidExists(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) throw safeError('INVALID_SERVER_PID');
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw safeError('CANNOT_VERIFY_SERVER_EXIT'); }
}
async function readInstance(targetDir) {
  let instance;
  try { instance = JSON.parse(await readFile(descendant(targetDir, '.runtime/instance.json'), 'utf8')); }
  catch { throw safeError('RUNTIME_RECORD_REQUIRED'); }
  if (instance.app !== APP_ID || !Number.isInteger(instance.port) || instance.port < 1 || instance.port > 65535 || !Number.isSafeInteger(instance.pid) || instance.pid < 1) throw safeError('INVALID_RUNTIME_RECORD');
  return { pid: instance.pid, port: instance.port };
}
// Running server, or null when nothing listens. A server from before web login still returns its
// shutdown token (csrfToken) here; a newer one returns only {app, ok} and is stopped with the
// maintenance token it wrote to .runtime/maintenance.json.
async function serverStatus(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(900), redirect: 'error' });
    if (!response.ok) throw safeError('STATUS_HTTP_ERROR');
    const value = await response.json();
    if (value.app !== APP_ID) throw safeError('UNEXPECTED_APPLICATION');
    if (value.csrfToken !== undefined && (typeof value.csrfToken !== 'string' || !value.csrfToken)) throw safeError('INVALID_STATUS_RESPONSE');
    return { token: value.csrfToken || null };
  } catch (error) {
    if (error.code === 'UNEXPECTED_APPLICATION' || error.code === 'INVALID_STATUS_RESPONSE' || error.code === 'STATUS_HTTP_ERROR') throw error;
    if (error.cause?.code === 'ECONNREFUSED') return null;
    throw safeError('STATUS_UNVERIFIABLE');
  }
}
export async function assertStopped(targetDir) {
  const instance = await readInstance(targetDir);
  if (await serverStatus(instance.port)) throw safeError('SERVER_IS_RUNNING');
  if (pidExists(instance.pid)) throw safeError('SERVER_PROCESS_STILL_ALIVE');
  return { stopped: true, pid: instance.pid, port: instance.port };
}
// The maintenance token of a server with web login: written by that server at start-up, readable
// only on this machine, never sent by the server itself. It must belong to the recorded port.
async function readMaintenanceToken(targetDir, port) {
  let record;
  try { record = JSON.parse(await readFile(descendant(targetDir, '.runtime/maintenance.json'), 'utf8')); }
  catch { throw safeError('MAINTENANCE_RECORD_REQUIRED'); }
  if (record?.app !== APP_ID || record.port !== port || typeof record.token !== 'string' || !/^[a-f0-9]{64}$/.test(record.token)) throw safeError('INVALID_MAINTENANCE_RECORD');
  return record.token;
}
export async function stopServer(targetDir, { timeoutMs = 20000 } = {}) {
  const instance = await readInstance(targetDir), current = await serverStatus(instance.port);
  if (current) {
    const credential = current.token ? { 'X-Nezuko-Token': current.token } : { 'X-Nezuko-Maintenance': await readMaintenanceToken(targetDir, instance.port) };
    try {
      const response = await fetch(`http://127.0.0.1:${instance.port}/api/shutdown`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...credential },
        body: '{}', signal: AbortSignal.timeout(3000), redirect: 'error',
      });
      if (!response.ok) throw safeError('SHUTDOWN_NOT_ACCEPTED');
      await response.arrayBuffer();
    } catch (error) { if (error.code === 'SHUTDOWN_NOT_ACCEPTED') throw error; throw safeError('SHUTDOWN_UNVERIFIABLE'); }
  }
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 1000), 55000);
  while (Date.now() < deadline) {
    if (!pidExists(instance.pid) && !(await serverStatus(instance.port))) return { stopped: true, pid: instance.pid, port: instance.port };
    await delay(200);
  }
  throw safeError('SERVER_DID_NOT_EXIT_NO_FORCE_KILL_ATTEMPTED');
}
export function inspectDatabase(databasePath) {
  const database = new DatabaseSync(path.resolve(databasePath), { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw safeError('SQLITE_INTEGRITY_FAILED');
    // Do not read native Pi table contents. Application migration counts come
    // from Pi's public repository API, not ad-hoc queries of its private schema.
    const pageCount = database.prepare('PRAGMA page_count').get().page_count;
    const pageSize = database.prepare('PRAGMA page_size').get().page_size;
    return { integrity: 'ok', pageCount, pageSize };
  } finally { database.close(); }
}
export async function backupDatabase(sourcePath, destinationPath) {
  const source = path.resolve(sourcePath), destination = path.resolve(destinationPath);
  if (source === destination || await exists(destination)) throw safeError('BACKUP_DESTINATION_MUST_BE_NEW');
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) throw safeError('INVALID_DATABASE_SOURCE');
  await mkdir(path.dirname(destination), { recursive: true });
  const partial = destination + '.incomplete-' + randomUUID();
  const database = new DatabaseSync(source, { readOnly: true });
  let renamed = false;
  try {
    try {
      await backup(database, partial); // SQLite online backup copies a consistent snapshot including WAL.
    } catch { throw safeError('SQLITE_BACKUP_FAILED'); }
    finally { database.close(); }
    // The backup inherits the source's WAL journal mode. Make only the temporary
    // copy self-contained before renaming its main file; never checkpoint source.
    const copy = new DatabaseSync(partial);
    try {
      const checkpoint = copy.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint.busy !== 0) throw safeError('SQLITE_BACKUP_CHECKPOINT_BUSY');
      const mode = copy.prepare('PRAGMA journal_mode=DELETE').get().journal_mode;
      if (String(mode).toLowerCase() !== 'delete') throw safeError('SQLITE_BACKUP_JOURNAL_MODE_FAILED');
    } finally { copy.close(); }
    // Sidecars created while inspecting the temporary WAL copy are no longer
    // needed after the successful checkpoint and journal-mode change.
    await rm(partial + '-wal', { force: true });
    await rm(partial + '-shm', { force: true });
    const inspection = inspectDatabase(partial);
    await rename(partial, destination);
    renamed = true;
    inspectDatabase(destination); // Check the final, standalone name as well.
    return { source, destination, ...inspection, sha256: await sha256File(destination), bytes: (await stat(destination)).size };
  } catch (error) {
    await rm(partial, { force: true });
    await rm(partial + '-wal', { force: true });
    await rm(partial + '-shm', { force: true });
    if (renamed) await rm(destination, { force: true });
    throw error;
  }
}
export async function backupDatabases(targetDir, backupDir) {
  targetDir = path.resolve(targetDir); backupDir = path.resolve(backupDir);
  await assertStopped(targetDir);
  if (backupDir === targetDir || backupDir.startsWith(targetDir + path.sep)) throw safeError('BACKUP_MUST_BE_OUTSIDE_APPLICATION');
  const results = [];
  // auth.sqlite holds the web login whitelist, invite hashes and device sessions; it exists once
  // the new server has started or an account was added with accounts.mjs.
  for (const name of ['history.sqlite', 'app.sqlite', 'auth.sqlite']) {
    const source = descendant(targetDir, path.join('data', name));
    if (await exists(source)) results.push(await backupDatabase(source, descendant(backupDir, name)));
  }
  if (!results.length) throw safeError('NO_EXISTING_DATABASES');
  // 长期记忆、小本子的日记、陪你专注的记录、道晚安的时刻、提醒待办、第一次见面的引导、她自己的小日子、我们的回忆、最近一周的你、用量和特别的日子送的画是普通的 JSON 文件
  // （data/memory.json、data/diary.json、data/focus.json、data/goodnight.json、data/reminders.json、data/onboarding.json、data/life.json、
  // data/moments.json、data/week.json、data/usage.json、data/gifts.json 等），存在时原样复制一份，清单里只记名字、大小和哈希。送的画本身和你上传的
  // 图片一样在 data/uploads 里，升级不碰 data，不另外复制。
  // 她的声音的缓存（data/voice-cache，念过的声音）不备份：升级本来就不碰 data，缓存丢了也只是下次再念时重新合成（几分钱），而且最多有 200 MB。
  // 用录音做的音色存在模型服务那边，config.env 里只记它的地址，也不用另外备份。
  const files = [];
  for (const name of ['memory.json', 'memory-archive.json', 'memory-tidy.json', 'diary.json', 'focus.json', 'goodnight.json', 'reminders.json', 'onboarding.json', 'recent.json', 'life.json', 'moments.json', 'week.json', 'usage.json', 'gifts.json']) {
    const source = descendant(targetDir, path.join('data', name));
    if (!(await exists(source))) continue;
    const destination = descendant(backupDir, name);
    await cp(source, destination, { errorOnExist: true, force: false });
    files.push({ name, bytes: (await stat(destination)).size, sha256: await sha256File(destination) });
  }
  const manifest = { version: 1, createdAt: new Date().toISOString(), databases: results, ...(files.length ? { files } : {}) };
  await writeFile(descendant(backupDir, 'databases.json'), json(manifest), { flag: 'wx' });
  return manifest;
}
export async function prepareRelease({ sourceDir, targetDir, backupDir, allowlist = DEFAULT_ALLOWLIST }) {
  sourceDir = path.resolve(sourceDir); targetDir = path.resolve(targetDir); backupDir = path.resolve(backupDir);
  allowlist = validateAllowlist(allowlist);
  if (sourceDir === targetDir || backupDir === targetDir || backupDir.startsWith(targetDir + path.sep) || backupDir === sourceDir || backupDir.startsWith(sourceDir + path.sep)) throw safeError('OVERLAPPING_UPGRADE_PATHS');
  await assertStopped(targetDir);
  if (await exists(descendant(backupDir, 'upgrade.json'))) throw safeError('UPGRADE_MANIFEST_ALREADY_EXISTS');
  const archiveDir = descendant(backupDir, 'old-code'), stagedDir = descendant(backupDir, 'new-code');
  if (await exists(archiveDir) || await exists(stagedDir)) throw safeError('CODE_STAGING_ALREADY_EXISTS');
  await mkdir(archiveDir, { recursive: true }); await mkdir(stagedDir, { recursive: true });
  const entries = [];
  for (const name of allowlist) {
    const source = descendant(sourceDir, name), target = descendant(targetDir, name);
    if (!(await exists(source))) throw safeError('ALLOWLIST_SOURCE_MISSING');
    await assertRegularTree(source);
    const existed = await exists(target);
    if (existed) { await assertRegularTree(target); await cp(target, descendant(archiveDir, name), { recursive: true, errorOnExist: true, force: false }); }
    await cp(source, descendant(stagedDir, name), { recursive: true, errorOnExist: true, force: false });
    entries.push({ name, existed });
  }
  const manifest = {
    version: 1, createdAt: new Date().toISOString(), targetDir, entries,
    protectedBefore: await protectedDigest(targetDir),
    oldCode: await treeDigest(archiveDir, entries.filter(entry => entry.existed).map(entry => entry.name)),
    newCode: await treeDigest(stagedDir, allowlist),
  };
  await writeFile(descendant(backupDir, 'upgrade.json'), json(manifest), { flag: 'wx' });
  return manifest;
}
async function readUpgrade(backupDir) {
  const manifest = JSON.parse(await readFile(descendant(backupDir, 'upgrade.json'), 'utf8'));
  if (manifest.version !== 1 || !path.isAbsolute(manifest.targetDir) || !Array.isArray(manifest.entries)) throw safeError('INVALID_UPGRADE_MANIFEST');
  validateAllowlist(manifest.entries.map(entry => entry.name));
  return manifest;
}
async function replaceAllowed(targetDir, sourceDir, entry, present) {
  // The only recursive removal is a validated, non-protected allowlisted child.
  validateAllowlist([entry.name]);
  const target = descendant(targetDir, entry.name);
  if (await exists(target)) await assertRegularTree(target);
  await rm(target, { recursive: true, force: true });
  if (present) await cp(descendant(sourceDir, entry.name), target, { recursive: true, errorOnExist: true, force: false });
}
export async function restoreCode(backupDir) {
  backupDir = path.resolve(backupDir);
  const manifest = await readUpgrade(backupDir), { targetDir, entries } = manifest;
  await assertStopped(targetDir);
  const before = await protectedDigest(targetDir), archiveDir = descendant(backupDir, 'old-code');
  if ((await treeDigest(archiveDir, entries.filter(entry => entry.existed).map(entry => entry.name))).sha256 !== manifest.oldCode.sha256) throw safeError('CODE_ARCHIVE_HASH_MISMATCH');
  for (const entry of entries) await replaceAllowed(targetDir, archiveDir, entry, entry.existed);
  if ((await protectedDigest(targetDir)).sha256 !== before.sha256) throw safeError('PROTECTED_FILES_CHANGED');
  return { restored: true, files: entries.length, protectedUnchanged: true };
}
export async function applyRelease(backupDir) {
  backupDir = path.resolve(backupDir);
  const manifest = await readUpgrade(backupDir), { targetDir, entries } = manifest;
  await assertStopped(targetDir);
  if ((await protectedDigest(targetDir)).sha256 !== manifest.protectedBefore.sha256) throw safeError('PROTECTED_FILES_CHANGED_SINCE_STAGING');
  const stagedDir = descendant(backupDir, 'new-code');
  if ((await treeDigest(stagedDir, entries.map(entry => entry.name))).sha256 !== manifest.newCode.sha256) throw safeError('STAGED_CODE_HASH_MISMATCH');
  try {
    for (const entry of entries) await replaceAllowed(targetDir, stagedDir, entry, true);
    if ((await treeDigest(targetDir, entries.map(entry => entry.name))).sha256 !== manifest.newCode.sha256) throw safeError('INSTALLED_CODE_HASH_MISMATCH');
    if ((await protectedDigest(targetDir)).sha256 !== manifest.protectedBefore.sha256) throw safeError('PROTECTED_FILES_CHANGED');
    return { updated: true, files: entries.length, protectedUnchanged: true };
  } catch {
    try { await restoreCode(backupDir); } catch { throw safeError('UPDATE_FAILED_ROLLBACK_REQUIRES_REVIEW'); }
    throw safeError('UPDATE_FAILED_OLD_CODE_RESTORED');
  }
}

async function cli() {
  const [command, ...arguments_] = process.argv.slice(2), options = {};
  for (let index = 0; index < arguments_.length; index += 2) {
    if (!arguments_[index]?.startsWith('--') || arguments_[index + 1] === undefined) throw safeError('EXPECTED_NAMED_ARGUMENTS');
    options[arguments_[index].slice(2)] = arguments_[index + 1];
  }
  const required = name => { if (!options[name]) throw safeError('MISSING_' + name.toUpperCase()); return options[name]; };
  let result;
  if (command === 'stop') result = await stopServer(required('target'));
  else if (command === 'backup') result = await backupDatabases(required('target'), required('backup'));
  else if (command === 'inspect') result = { ...inspectDatabase(required('database')), sha256: await sha256File(required('database')) };
  else if (command === 'prepare') result = await prepareRelease({ sourceDir: required('source'), targetDir: required('target'), backupDir: required('backup'), allowlist: options.allowlist ? JSON.parse(await readFile(options.allowlist, 'utf8')) : DEFAULT_ALLOWLIST });
  else if (command === 'apply') result = await applyRelease(required('backup'));
  else if (command === 'rollback-code') result = await restoreCode(required('backup'));
  else if (command === 'fingerprint') result = await protectedDigest(required('target'));
  else throw safeError('COMMAND_MUST_BE_stop_backup_inspect_prepare_apply_rollback-code_fingerprint');
  console.log(json(result).trim());
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch(error => { console.error(json({ ok: false, code: /^[A-Z_]+$/.test(error.code || '') ? error.code : 'OPERATION_FAILED_NO_CONTENT_LOGGED' }).trim()); process.exitCode = 1; });
}
