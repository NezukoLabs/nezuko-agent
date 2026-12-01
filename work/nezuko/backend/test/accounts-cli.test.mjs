import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../server.mjs';

// 命令行工具 accounts.mjs：真的起一个 node 进程去跑，账号数据在 test/tmp/accounts-cli-*/data/auth.sqlite。
const parent = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.resolve(parent, 'tmp'); await mkdir(tmpRoot, { recursive: true });
const script = path.resolve(parent, '..', 'accounts.mjs');
async function cli(dir, ...args) {
  try { const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, ...args, '--data', path.join(dir, 'data')], { windowsHide: true }); return { code: 0, stdout, stderr }; }
  catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
}
const login = (url, phone, code) => fetch(url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone, code }) });

test('the command line adds the first admin and prints an invite that logs in; it works with the service running or stopped', async t => {
  const dir = await mkdtemp(path.join(tmpRoot, 'accounts-cli-'));
  const configPath = path.join(dir, 'config.env'), indexPath = path.join(dir, 'index.html');
  await writeFile(configPath, 'API_BASE_URL=http://127.0.0.1:9/v1\nAPI_KEY=mock-local-key\n'); await writeFile(indexPath, '<!doctype html><title>cli</title>');
  let app = null;
  t.after(async () => { if (app?.listening) { app.closeAllConnections(); await new Promise(resolve => app.close(resolve)); await app.historyClosed; } assert(path.resolve(dir).startsWith(tmpRoot + path.sep)); await rm(dir, { recursive: true, force: true }); });
  const usage = await cli(dir);
  assert.equal(usage.code, 0); assert.match(usage.stdout, /用法/); assert.match(usage.stdout, /add-admin/);
  // 服务还没开：先加管理员，生成邀请码。
  const added = await cli(dir, 'add-admin', '+86 138-0013-8000', '--note', '我的电脑');
  assert.equal(added.code, 0, added.stderr); assert.match(added.stdout, /已添加管理员：13800138000（我的电脑）。/); assert.match(added.stdout, /node accounts\.mjs invite 13800138000/);
  const invite = await cli(dir, 'invite', '13800138000');
  const code = invite.stdout.match(/已为 13800138000 生成邀请码：([A-HJKMNP-Z2-9]{8})/)?.[1];
  assert(code, invite.stdout); assert.match(invite.stdout, /有效期到 \d{4}-\d{2}-\d{2} \d{2}:\d{2}（7 天），只能用一次/);
  // 开服务，用这个邀请码登录。
  app = createNezukoServer({ configPath, indexPath }); await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
  const url = `http://127.0.0.1:${app.address().port}`;
  const admin = await login(url, '13800138000', code);
  assert.equal(admin.status, 200); assert.equal((await admin.json()).account.role, 'admin');
  assert.equal((await login(url, '13800138000', code)).status, 401, 'the printed code works only once');
  const list = await cli(dir, 'list');
  assert.match(list.stdout, /白名单里有 1 个手机号/); assert.match(list.stdout, /13800138000 {2}管理员 {2}正常 {2}1 台设备 {2}最近登录 \d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}备注：我的电脑/);
  // 服务开着时：加普通账号、登录，再从命令行踢掉它的设备，开着的服务马上不认它了。
  assert.match((await cli(dir, 'add', '13900139000')).stdout, /已添加普通账号：13900139000。/);
  const userCode = (await cli(dir, 'invite', '13900139000')).stdout.match(/邀请码：([A-HJKMNP-Z2-9]{8})/)[1];
  const user = await login(url, '13900139000', userCode), cookie = user.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await fetch(url + '/api/auth/me', { headers: { Cookie: cookie } })).status, 200);
  assert.match((await cli(dir, 'list')).stdout, /13900139000 {2}普通账号 {2}正常 {2}1 台设备/);
  assert.match((await cli(dir, 'kick', '13900139000')).stdout, /已踢掉 13900139000 的 1 台设备/);
  assert.equal((await fetch(url + '/api/auth/me', { headers: { Cookie: cookie } })).status, 401);
  // 最后一个管理员停不了；普通账号停用、启用；把它设为管理员。
  const last = await cli(dir, 'disable', '13800138000');
  assert.equal(last.code, 1); assert.match(last.stderr, /最后一个管理员/);
  assert.match((await cli(dir, 'disable', '13900139000')).stdout, /已停用 13900139000，踢掉了 0 台设备。/);
  assert.match((await cli(dir, 'list')).stdout, /13900139000 {2}普通账号 {2}已停用/);
  assert.match((await cli(dir, 'enable', '13900139000')).stdout, /已启用 13900139000/);
  assert.match((await cli(dir, 'add-admin', '13900139000')).stdout, /已把 13900139000 设为管理员。/);
  assert.match((await cli(dir, 'add-admin', '13900139000')).stdout, /已经在白名单里了（管理员）/);
  // 说不清的命令和号码：退出码 1，说明原因。
  const missing = await cli(dir, 'invite', '13700137000');
  assert.equal(missing.code, 1); assert.match(missing.stderr, /白名单里没有这个号码：13700137000/);
  const badPhone = await cli(dir, 'add-admin', '123');
  assert.equal(badPhone.code, 1); assert.match(badPhone.stderr, /11 位手机号/);
  const unknown = await cli(dir, 'bogus');
  assert.equal(unknown.code, 1); assert.match(unknown.stdout, /用法/);
  const option = await cli(dir, 'list', '--colour', 'red');
  assert.equal(option.code, 1); assert.match(option.stderr, /不认识的选项：--colour/);
  // 关掉服务以后照样能用。
  app.closeAllConnections(); await new Promise(resolve => app.close(resolve)); await app.historyClosed;
  assert.match((await cli(dir, 'list')).stdout, /白名单里有 2 个手机号/);
});
