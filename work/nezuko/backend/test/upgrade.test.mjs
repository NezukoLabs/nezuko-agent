import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { backupDatabase, backupDatabases, inspectDatabase, stopServer, assertStopped, prepareRelease, applyRelease, restoreCode, protectedDigest, APP_ID } from '../upgrade.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-work', randomUUID());
await mkdir(root, { recursive: true });
// Start a child process and read the {pid, port} line it prints once it listens.
async function startChild(script) {
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  let output = '';
  const instance = await new Promise((resolve, reject) => {
    child.once('error', reject); child.once('exit', code => reject(new Error('child exited early: ' + code)));
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) resolve(JSON.parse(output.trim().split('\n')[0])); });
  });
  return { child, closed, instance };
}

test('SQLite backup includes committed WAL content and returns only metadata', async () => {
  const source = path.join(root, 'wal-source.sqlite'), target = path.join(root, 'wal-backup.sqlite');
  const isolated = path.join(root, 'standalone-copy.sqlite');
  const database = new DatabaseSync(source);
  try {
    database.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sample (id INTEGER PRIMARY KEY, content TEXT);');
    database.prepare('INSERT INTO sample(content) VALUES (?)').run('synthetic-private-test-message');
    assert.ok((await stat(source + '-wal')).size > 0);
    const result = await backupDatabase(source, target);
    assert.equal(result.integrity, 'ok');
    assert.equal(result.sha256.length, 64);
    assert.ok(result.pageCount > 0);
    assert.ok(!JSON.stringify(result).includes('synthetic-private-test-message'));
    const restored = new DatabaseSync(target, { readOnly: true });
    try {
      assert.equal(restored.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
      assert.equal(restored.prepare('SELECT content FROM sample').get().content, 'synthetic-private-test-message');
    } finally { restored.close(); }
    // A copied main file must work without the temporary WAL/SHM sidecars.
    await copyFile(target, isolated);
    assert.equal(inspectDatabase(isolated).integrity, 'ok');
    const standalone = new DatabaseSync(isolated, { readOnly: true });
    try { assert.equal(standalone.prepare('SELECT content FROM sample').get().content, 'synthetic-private-test-message'); }
    finally { standalone.close(); }
    for (const suffix of ['-wal', '-shm']) {
      await assert.rejects(stat(target + suffix), { code: 'ENOENT' });
      await assert.rejects(stat(isolated + suffix), { code: 'ENOENT' });
    }
    assert.equal((await readdir(root)).filter(name => name.startsWith('wal-backup.sqlite.incomplete-')).length, 0);
    await assert.rejects(backupDatabase(source, target), { code: 'BACKUP_DESTINATION_MUST_BE_NEW' });
    assert.equal(inspectDatabase(source).integrity, 'ok');
  } finally { database.close(); }
});

test('safe stop and allowlisted upgrade preserve protected bytes; rollback restores old code', async () => {
  const target = path.join(root, 'app'), source = path.join(root, 'release'), backupDir = path.join(root, 'upgrade-backup');
  for (const folder of [target, source, path.join(source, 'backends'), path.join(target, '.runtime'), path.join(target, 'data')]) await mkdir(folder, { recursive: true });
  await writeFile(path.join(target, 'config.env'), 'API_KEY=synthetic-secret-only\n');
  await writeFile(path.join(target, 'data', 'preserve.bin'), 'synthetic-history');
  await writeFile(path.join(target, 'server.mjs'), 'old-code');
  await writeFile(path.join(source, 'server.mjs'), 'new-code');
  await writeFile(path.join(source, 'adapter.mjs'), 'new-adapter');
  await writeFile(path.join(source, 'backends', 'registry.mjs'), 'nested-backend-registry');
  const stubPath = path.join(root, 'stub-server.mjs');
  await writeFile(stubPath, `import http from 'node:http';
const server=http.createServer((req,res)=>{
 if(req.url==='/api/status'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({app:${JSON.stringify(APP_ID)},csrfToken:'synthetic-token'}));}
 else if(req.url==='/api/shutdown'&&req.headers['x-nezuko-token']==='synthetic-token'){res.end('{}');setTimeout(()=>{server.close();server.closeAllConnections();},20);}
 else {res.statusCode=404;res.end();}
});
server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({pid:process.pid,port:server.address().port})));
`);
  const child = spawn(process.execPath, [stubPath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  let output = '';
  const instance = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) resolve(JSON.parse(output.trim())); });
  });
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ ...instance, app: APP_ID }));
  await assert.rejects(assertStopped(target), { code: 'SERVER_IS_RUNNING' });
  const stopped = await stopServer(target);
  assert.equal(stopped.stopped, true);
  await closed;
  const original = await protectedDigest(target);
  const manifest = await prepareRelease({ sourceDir: source, targetDir: target, backupDir, allowlist: ['server.mjs', 'adapter.mjs', 'backends'] });
  assert.equal(manifest.entries.length, 3);
  assert.equal(JSON.stringify(manifest).includes('synthetic-secret-only'), false);
  assert.deepEqual(await applyRelease(backupDir), { updated: true, files: 3, protectedUnchanged: true });
  assert.equal(await readFile(path.join(target, 'server.mjs'), 'utf8'), 'new-code');
  assert.equal(await readFile(path.join(target, 'backends', 'registry.mjs'), 'utf8'), 'nested-backend-registry');
  assert.equal((await protectedDigest(target)).sha256, original.sha256);
  await restoreCode(backupDir);
  assert.equal(await readFile(path.join(target, 'server.mjs'), 'utf8'), 'old-code');
  await assert.rejects(stat(path.join(target, 'adapter.mjs')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(target, 'backends')), { code: 'ENOENT' });
  assert.equal((await protectedDigest(target)).sha256, original.sha256);
  await assert.rejects(prepareRelease({ sourceDir: source, targetDir: target, backupDir: path.join(root, 'bad'), allowlist: ['data'] }), { code: 'PROTECTED_PATH_IN_ALLOWLIST' });
  await assert.rejects(prepareRelease({ sourceDir: source, targetDir: target, backupDir: path.join(root, 'bad'), allowlist: ['../outside'] }), { code: 'ALLOWLIST_REQUIRES_TOP_LEVEL_NAMES' });
  await writeFile(path.join(backupDir, 'new-code', 'server.mjs'), 'tampered');
  await assert.rejects(applyRelease(backupDir), { code: 'STAGED_CODE_HASH_MISMATCH' });
  assert.equal(await readFile(path.join(target, 'server.mjs'), 'utf8'), 'old-code');
});

test('a server with web login is stopped with the maintenance token it wrote to .runtime, never without it; backups include the account database', async () => {
  const target = path.join(root, 'login-app'), backupDir = path.join(root, 'login-backup');
  await mkdir(path.join(target, '.runtime'), { recursive: true });
  const configPath = path.join(target, 'config.env'), indexPath = path.join(target, 'index.html'), maintenance = path.join(target, '.runtime', 'maintenance.json');
  await writeFile(configPath, 'API_BASE_URL=http://127.0.0.1:9/v1\nAPI_KEY=synthetic-secret-only\n');
  await writeFile(indexPath, '<!doctype html><title>login</title>');
  // The real server, in its own process (stopServer waits for that process to exit), started the way server.mjs starts itself.
  const script = path.join(root, 'login-server.mjs');
  await writeFile(script, `const { createNezukoServer } = await import(${JSON.stringify(pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')).href)});
const app = createNezukoServer({ configPath: ${JSON.stringify(configPath)}, indexPath: ${JSON.stringify(indexPath)}, maintenanceFile: ${JSON.stringify(maintenance)} });
app.auth.addAccount({ phone: '13800138000', role: 'admin', note: 'synthetic' });
app.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ pid: process.pid, port: app.address().port })));
`);
  const { closed, instance } = await startChild(script);
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ ...instance, app: APP_ID }));
  const status = await (await fetch(`http://127.0.0.1:${instance.port}/api/status`)).json();
  assert.deepEqual(status, { app: APP_ID, ok: true }, 'no token in the status any more');
  await assert.rejects(assertStopped(target), { code: 'SERVER_IS_RUNNING' });
  // Without the record nothing is sent; a record for another port is not used either.
  const record = await readFile(maintenance, 'utf8');
  await rm(maintenance);
  await assert.rejects(stopServer(target), { code: 'MAINTENANCE_RECORD_REQUIRED' });
  await writeFile(maintenance, JSON.stringify({ ...JSON.parse(record), port: instance.port + 1 }));
  await assert.rejects(stopServer(target), { code: 'INVALID_MAINTENANCE_RECORD' });
  await writeFile(maintenance, record);
  assert.deepEqual(await stopServer(target), { stopped: true, pid: instance.pid, port: instance.port });
  await closed;
  await assert.rejects(stat(maintenance), { code: 'ENOENT' }, 'the server removes its token file when it stops');
  const manifest = await backupDatabases(target, backupDir);
  // history.sqlite (Pi's own database) only appears with the first conversation; this server never had one.
  assert.deepEqual(manifest.databases.map(item => path.basename(item.destination)).sort(), ['app.sqlite', 'auth.sqlite']);
  assert(manifest.databases.every(item => item.integrity === 'ok'));
  const copy = new DatabaseSync(path.join(backupDir, 'auth.sqlite'), { readOnly: true });
  try { assert.equal(copy.prepare('SELECT COUNT(*) AS count FROM accounts').get().count, 1); } finally { copy.close(); }
  assert(!JSON.stringify(manifest).includes('13800138000'), 'the manifest names files, not their content');
});
