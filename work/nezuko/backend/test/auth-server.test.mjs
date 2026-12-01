import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer, accessOf } from '../server.mjs';
import { signIn } from './auth-helper.mjs';

// 网页版登录在服务这一层的样子：哪些地址不登录也能到、令牌、cookie、后台的权限、维护通道和可配置的访问地址。
// 每个测试一个独立的服务（test/tmp/auth-server-*），模型接口指向一个没人监听的端口，不会发出任何模型请求。
const parent = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.resolve(parent, 'tmp'); await mkdir(tmpRoot, { recursive: true });
const DAY = 86400000, MINUTE = 60000;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
async function start(t, { config = '', clock } = {}) {
  const dir = await mkdtemp(path.join(tmpRoot, 'auth-server-'));
  const configPath = path.join(dir, 'config.env'), indexPath = path.join(dir, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>auth test page</title>');
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:9/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\n${config}`);
  const app = createNezukoServer({ configPath, indexPath, maintenanceFile: path.join(dir, '.runtime', 'maintenance.json'), ...(clock ? { authClock: () => clock.value } : {}) });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
  t.after(async () => {
    if (app.listening) { app.closeAllConnections(); await new Promise(resolve => app.close(resolve)); }
    await app.historyClosed; assert(path.resolve(dir).startsWith(tmpRoot + path.sep)); await rm(dir, { recursive: true, force: true });
  });
  return { app, dir, port: app.address().port, base: `http://127.0.0.1:${app.address().port}` };
}
// 原始的 HTTP 请求：Host、Origin、Sec-Fetch-Site 这些头要原样发出去。body 是对象时按 JSON 发。
function call(base, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(route, base), payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const request = http.request({ hostname: '127.0.0.1', port: url.port, path: url.pathname + url.search, method, headers: { ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: response.statusCode, headers: response.headers, text, json }); });
    });
    request.on('error', reject); request.end(payload);
  });
}
const cookieOf = response => response.headers['set-cookie']?.[0]?.split(';')[0] || '';
const headersOf = login => ({ 'content-type': 'application/json', cookie: cookieOf(login), 'x-nezuko-token': login.json.csrfToken });
const login = (f, phone, code, headers = {}) => call(f.base, 'POST', '/api/auth/login', { body: { phone, code }, headers });

// server.mjs 里出现过的每一个 /api/ 地址，加上用正则和前缀认的接口各一个具体的地址。新接口写进 server.mjs 就自动在这里被挨个调到。
const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const literal = [...new Set([...source.matchAll(/'(\/api\/[A-Za-z0-9/_-]*)'/g)].map(match => match[1]))];
const sampleId = randomUUID();
const dynamic = [`/api/sessions/${sampleId}/events`, `/api/uploads/${'a'.repeat(64)}.png`, `/api/voice/audio/${'b'.repeat(64)}.mp3`, `/api/runs/${sampleId}`, `/api/sessions/${sampleId}`, `/api/memory/wait?runId=${sampleId}`];
const ROUTES = [...literal, ...dynamic], METHODS = ['GET', 'POST'];

test('every route refuses a visitor who is not logged in; only the page, the slim status and the login are open', async t => {
  assert(literal.length > 40, `found ${literal.length} routes in server.mjs`);
  assert.equal((source.match(/route\.match\(/g) || []).length, 3, 'a new pattern route in server.mjs needs a sample address in this test');
  const f = await start(t), open = [];
  for (const route of ROUTES) for (const method of METHODS) {
    const response = await call(f.base, method, route, method === 'POST' ? { body: {} } : {});
    if (![401, 403].includes(response.status)) { open.push(`${method} ${route}`); continue; }
    const key = `${method} ${route}`;
    if (route === '/api/shutdown') assert.equal(response.status, 403, key);
    else { assert.equal(response.status, 401, key); assert.deepEqual(response.json, { error: '请先登录。', code: 'AUTH_REQUIRED' }, key); }
    assert.equal(response.headers['set-cookie'], undefined, key);
  }
  assert.deepEqual(open.sort(), ['GET /api/status', 'POST /api/auth/login']);
  assert.equal(accessOf('GET', '/api/status'), 'public'); assert.equal(accessOf('POST', '/api/auth/login'), 'public'); assert.equal(accessOf('GET', '/api/new-route-nobody-registered'), 'session');
  // 精简的状态接口只说服务在不在，不带令牌、配置和账号。
  const status = await call(f.base, 'GET', '/api/status');
  assert.deepEqual(status.json, { app: 'nezuko-pi-local-v1', ok: true });
  // 页面本身（含后台的地址）能打开，登录视图就在里面；别的地址都没有。
  for (const route of ['/', '/admin']) {
    const page = await call(f.base, 'GET', route);
    assert.equal(page.status, 200, route); assert.match(page.headers['content-type'], /^text\/html/); assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  }
  for (const route of ['/admin/', '/index.html', '/config.env', '/server.mjs', '/data/auth.sqlite', '/.runtime/maintenance.json', '/api']) assert.equal((await call(f.base, 'GET', route)).status, 404, route);
});

test('with a login, every route still needs the page token of that very session, except reading who is signed in, an uploaded file and her voice', async t => {
  const f = await start(t), a = await signIn(f.app), b = await signIn(f.app, { phone: '13900139000', role: 'user' });
  const without = { cookie: a.cookie }, special = {};
  for (const route of ROUTES) for (const method of METHODS) {
    const response = await call(f.base, method, route, { headers: without, ...(method === 'POST' ? { body: {} } : {}) });
    const key = `${method} ${route}`;
    if (response.status !== 403 || route === '/api/shutdown') { special[key] = response.status; continue; }
    assert.deepEqual(response.json, { error: '请求来源无效，请刷新页面。', code: 'TOKEN_REQUIRED' }, key);
  }
  assert.deepEqual(special, { 'GET /api/status': 200, 'POST /api/auth/login': 400, 'GET /api/auth/me': 200, [`GET /api/uploads/${'a'.repeat(64)}.png`]: 404, [`GET /api/voice/audio/${'b'.repeat(64)}.mp3`]: 404, 'GET /api/shutdown': 403, 'POST /api/shutdown': 403 });
  // 令牌和会话绑在一起：拿别人的令牌不行，自己的才行。
  assert.equal((await call(f.base, 'GET', '/api/connection', { headers: { cookie: a.cookie, 'x-nezuko-token': b.token } })).status, 403);
  const mine = await call(f.base, 'GET', '/api/connection', { headers: { cookie: a.cookie, 'x-nezuko-token': a.token } });
  assert.equal(mine.status, 200); assert.equal(mine.json.ready, true); assert.equal(mine.json.history, 'sqlite');
  assert.deepEqual(mine.json.account, { id: a.account.id, phone: '138****8000', role: 'admin' });
  assert(!mine.text.includes('mock-local-key') && !mine.text.includes('csrf'));
});

test('logging in sets an HttpOnly, SameSite=Lax cookie (Secure over HTTPS); a failure never tells whether the number is on the whitelist', async t => {
  const f = await start(t), admin = f.app.auth.addAccount({ phone: '13800138000', role: 'admin' }), invite = await f.app.auth.issueInvite(admin.id);
  const other = (invite.code[0] === 'A' ? 'B' : 'A') + invite.code.slice(1);
  const wrong = await login(f, '13800138000', other), unlisted = await login(f, '13900139000', invite.code);
  assert.equal(wrong.status, 401); assert.equal(unlisted.status, 401); assert.deepEqual(wrong.json, unlisted.json); assert.deepEqual(wrong.json, { error: '手机号或邀请码不对。', code: 'LOGIN_FAILED' });
  assert.equal((await call(f.base, 'POST', '/api/auth/login', { body: 'phone=13800138000', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await login(f, '1380013', invite.code)).json.code, 'INVALID_PHONE');
  const ok = await login(f, '+86 138-0013-8000', invite.code.toLowerCase(), { 'user-agent': IPHONE });
  assert.equal(ok.status, 200);
  assert.match(ok.headers['set-cookie'][0], /^nezuko_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  assert.deepEqual(ok.json.account, { id: admin.id, phone: '138****8000', role: 'admin' });
  assert(!ok.text.includes(cookieOf(ok).split('=')[1]), 'the session token goes only into the cookie');
  assert.equal((await login(f, '13800138000', invite.code)).status, 401, 'the same code cannot be used twice');
  const me = await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: cookieOf(ok) } });
  assert.deepEqual(me.json, { account: { id: admin.id, phone: '138****8000', role: 'admin' }, sessionId: ok.json.sessionId, csrfToken: ok.json.csrfToken });
  // 用 HTTPS 访问（前面的 Nginx 用 X-Forwarded-Proto 说明）：cookie 带 Secure，名字带 __Host- 前缀；这时只认这个名字的 cookie。
  const secure = await login(f, '13800138000', (await f.app.auth.issueInvite(admin.id)).code, { 'x-forwarded-proto': 'https' });
  assert.match(secure.headers['set-cookie'][0], /^__Host-nezuko_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  assert.equal((await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: cookieOf(secure), 'x-forwarded-proto': 'https' } })).status, 200);
  assert.equal((await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: cookieOf(secure) } })).status, 401, 'over plain http the __Host- cookie is not read');
  // 伪造或已经失效的 cookie：401，并且清掉它。
  const forged = await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: 'nezuko_session=' + 'x'.repeat(43) } });
  assert.equal(forged.status, 401); assert.match(forged.headers['set-cookie'][0], /^nezuko_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
  // 已经登录的这台设备再登录一次：原来的会话退出，一台设备只留一个会话。
  const again = await login(f, '13800138000', (await f.app.auth.issueInvite(admin.id)).code, { cookie: cookieOf(ok) });
  assert.equal(again.status, 200); assert.equal((await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: cookieOf(ok) } })).status, 401);
  assert.deepEqual(f.app.auth.listDevices().map(device => device.id).sort(), [secure.json.sessionId, again.json.sessionId].sort());
  // 试错太多被锁：429，带 Retry-After；登录记录里只有打码的号码。
  for (let n = 0; n < 5; n++) await login(f, '13700137000', 'ABCDEFGH');
  const locked = await login(f, '13700137000', 'ABCDEFGH');
  assert.equal(locked.status, 429); assert.equal(locked.json.code, 'LOGIN_LOCKED'); assert(Number(locked.headers['retry-after']) > 0);
  const records = f.app.auth.recentLogins();
  assert(records.every(row => /^\d{3}\*{4}\d{4}$/.test(row.phone)), JSON.stringify(records));
  for (const phone of ['13800138000', '13900139000', '13700137000']) assert(!JSON.stringify(records).includes(phone));
});

test('admin routes need an admin; a normal account is refused there but uses the rest', async t => {
  const f = await start(t), user = await signIn(f.app, { phone: '13900139000', role: 'user' }), admin = await signIn(f.app);
  const overview = await call(f.base, 'GET', '/api/admin/overview', { headers: user.headers });
  assert.equal(overview.status, 403); assert.deepEqual(overview.json, { error: '只有管理员能打开后台。', code: 'ADMIN_REQUIRED' });
  for (const route of literal.filter(route => route.startsWith('/api/admin/') && route !== '/api/admin/')) {
    const response = await call(f.base, 'POST', route, { headers: user.headers, body: { phone: '13600136000', id: user.account.id, role: 'admin', disabled: true } });
    assert.equal(response.status, 403, route);
  }
  assert.deepEqual(f.app.auth.listAccounts().map(account => [account.phone, account.role, account.disabled]), [['13900139000', 'user', false], ['13800138000', 'admin', false]], 'nothing changed');
  assert.equal((await call(f.base, 'GET', '/api/connection', { headers: user.headers })).status, 200);
  const allowed = await call(f.base, 'GET', '/api/admin/overview', { headers: admin.headers });
  assert.equal(allowed.status, 200); assert.equal(allowed.json.self.sessionId, admin.sessionId); assert.equal(allowed.json.accounts.length, 2);
});

test('the admin adds numbers, generates invites, renames, promotes, disables, kicks and deletes; a disabled number drops off at once; the last admin stays', async t => {
  const f = await start(t), admin = await signIn(f.app);
  const post = (route, body, headers = admin.headers) => call(f.base, 'POST', route, { headers, body });
  let response = await post('/api/admin/accounts/add', { phone: '139 0013 9000', note: '我的平板' });
  assert.equal(response.status, 200);
  const user = response.json.accounts.find(account => account.phone === '13900139000');
  assert.deepEqual([user.note, user.role, user.disabled, user.devices, user.invite], ['我的平板', 'user', false, 0, null]);
  assert.equal((await post('/api/admin/accounts/add', { phone: '+86 13900139000' })).json.code, 'PHONE_EXISTS');
  assert.equal((await post('/api/admin/accounts/add', { phone: '123' })).status, 400);
  response = await post('/api/admin/accounts/invite', { id: user.id });
  const { invite } = response.json;
  assert.match(invite.code, /^[A-HJKMNP-Z2-9]{8}$/); assert.equal(invite.phone, '13900139000'); assert.equal(invite.expiresAt - invite.createdAt, 7 * DAY);
  assert.equal(response.json.accounts.find(account => account.id === user.id).invite.expiresAt, invite.expiresAt);
  assert(!(await call(f.base, 'GET', '/api/admin/overview', { headers: admin.headers })).text.includes(invite.code), 'the plain code is shown only once');
  const userLogin = await login(f, '13900139000', invite.code, { 'user-agent': IPHONE }), userHeaders = headersOf(userLogin);
  let overview = (await call(f.base, 'GET', '/api/admin/overview', { headers: admin.headers })).json;
  assert.deepEqual(overview.devices.filter(device => device.accountId === user.id).map(device => [device.device, device.ip, device.note]), [['iPhone · Safari', '本机', '我的平板']]);
  assert.equal(overview.accounts.find(account => account.id === user.id).devices, 1);
  assert.deepEqual(overview.logins.slice(0, 1).map(row => [row.phone, row.outcome, row.device]), [['139****9000', 'success', 'iPhone · Safari']]);
  assert.equal((await post('/api/admin/accounts/note', { id: user.id, note: '小明的手机' })).json.accounts.find(account => account.id === user.id).note, '小明的手机');
  assert.equal((await post('/api/admin/accounts/role', { id: user.id, role: 'admin' })).json.accounts.find(account => account.id === user.id).role, 'admin');
  assert.equal((await post('/api/admin/accounts/role', { id: user.id, role: 'user' })).json.accounts.find(account => account.id === user.id).role, 'user');
  // 停用：这个号码开着的事件流马上断开，下一个请求就要重新登录。
  const conversation = randomUUID(); f.app.application.store.createConversation({ id: conversation, title: '测试对话' });
  const stream = await fetch(`${f.base}/api/sessions/${conversation}/events`, { headers: { Cookie: userHeaders.cookie, 'X-Nezuko-Token': userHeaders['x-nezuko-token'] } });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader(); await reader.read();
  response = await post('/api/admin/accounts/disable', { id: user.id, disabled: true });
  assert.equal(response.status, 200); assert.equal(response.json.accounts.find(account => account.id === user.id).disabled, true);
  const ended = await Promise.race([(async () => { for (;;) { if ((await reader.read()).done) return true; } })(), delay(3000).then(() => false)]);
  assert.equal(ended, true, 'the open event stream of the disabled number ends at once');
  assert.equal((await call(f.base, 'GET', '/api/connection', { headers: userHeaders })).status, 401);
  assert.equal(response.json.devices.filter(device => device.accountId === user.id).length, 0);
  assert.equal((await post('/api/admin/accounts/invite', { id: user.id })).json.code, 'ACCOUNT_DISABLED');
  // 启用、再发邀请码、登录，然后把这台设备踢下线。
  await post('/api/admin/accounts/disable', { id: user.id, disabled: false });
  const back = await login(f, '13900139000', (await post('/api/admin/accounts/invite', { id: user.id })).json.invite.code);
  assert.equal(back.status, 200);
  overview = (await post('/api/admin/devices/kick', { id: back.json.sessionId })).json;
  assert.equal((await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: cookieOf(back) } })).status, 401);
  assert.equal((await post('/api/admin/devices/kick', { id: back.json.sessionId })).json.code, 'DEVICE_NOT_FOUND');
  const twice = [await login(f, '13900139000', (await post('/api/admin/accounts/invite', { id: user.id })).json.invite.code), await login(f, '13900139000', (await post('/api/admin/accounts/invite', { id: user.id })).json.invite.code)];
  assert.equal((await post('/api/admin/devices/kick-account', { accountId: user.id })).json.devices.filter(device => device.accountId === user.id).length, 0);
  for (const one of twice) assert.equal((await call(f.base, 'GET', '/api/auth/me', { headers: { cookie: cookieOf(one) } })).status, 401);
  // 删除；最后一个管理员删不掉、停不了、降不了。
  assert.deepEqual((await post('/api/admin/accounts/delete', { id: user.id })).json.accounts.map(account => account.phone), ['13800138000']);
  for (const [route, body] of [['/api/admin/accounts/delete', { id: admin.account.id }], ['/api/admin/accounts/disable', { id: admin.account.id, disabled: true }], ['/api/admin/accounts/role', { id: admin.account.id, role: 'user' }]]) {
    const refused = await post(route, body);
    assert.equal(refused.status, 409, route); assert.equal(refused.json.code, 'LAST_ADMIN'); assert.match(refused.json.error, /最后一个管理员/);
  }
  // 踢掉自己正在用的这台：顺手清掉这台浏览器的 cookie。
  const self = await post('/api/admin/devices/kick', { id: admin.sessionId });
  assert.equal(self.status, 200); assert.match(self.headers['set-cookie'][0], /^nezuko_session=; .*Max-Age=0/);
  assert.equal((await call(f.base, 'GET', '/api/admin/overview', { headers: admin.headers })).status, 401);
});

test('a session ends after 30 idle days; using it moves the end, and the cookie is renewed at most every 10 minutes', async t => {
  const clock = { value: Date.now() }, f = await start(t, { clock }), s = await signIn(f.app);
  const me = () => call(f.base, 'GET', '/api/auth/me', { headers: { cookie: s.cookie } });
  let response = await me(); assert.equal(response.status, 200); assert.equal(response.headers['set-cookie'], undefined, 'not renewed within 10 minutes');
  clock.value += 11 * MINUTE; response = await me();
  assert.equal(response.status, 200); assert.match(response.headers['set-cookie'][0], /^nezuko_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  clock.value += 29 * DAY; assert.equal((await me()).status, 200);
  clock.value += 29 * DAY; assert.equal((await me()).status, 200);
  clock.value += 31 * DAY; response = await me();
  assert.equal(response.status, 401); assert.match(response.headers['set-cookie'][0], /Max-Age=0/);
});

test('logout ends this device and clears its cookie; logout-all ends every device of the account and no other', async t => {
  const f = await start(t), one = await signIn(f.app), two = await signIn(f.app), other = await signIn(f.app, { phone: '13900139000', role: 'user' });
  const me = session => call(f.base, 'GET', '/api/auth/me', { headers: { cookie: session.cookie } });
  assert.equal((await call(f.base, 'POST', '/api/auth/logout', { headers: { cookie: one.cookie }, body: {} })).status, 403, 'logging out needs the page token too');
  const out = await call(f.base, 'POST', '/api/auth/logout', { headers: one.headers, body: {} });
  assert.deepEqual(out.json, { ok: true, devices: 1 }); assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await me(one)).status, 401); assert.equal((await me(two)).status, 200);
  const all = await call(f.base, 'POST', '/api/auth/logout-all', { headers: two.headers, body: {} });
  assert.deepEqual(all.json, { ok: true, devices: 1 });
  assert.equal((await me(two)).status, 401); assert.equal((await me(other)).status, 200);
});

test('cross-site requests are refused even with a login; the page itself still opens from a link anywhere', async t => {
  const f = await start(t), s = await signIn(f.app);
  const read = headers => call(f.base, 'GET', '/api/connection', { headers: { ...s.headers, ...headers } });
  assert.equal((await read({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await read({ origin: 'null' })).status, 403);
  assert.equal((await read({ 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await read({ 'sec-fetch-site': 'same-site' })).status, 403, 'another port on this computer is the same site but not the same origin');
  assert.equal((await read({ 'sec-fetch-site': 'same-origin', origin: f.base })).status, 200);
  assert.equal((await read({ 'sec-fetch-site': 'none' })).status, 200);
  const user = f.app.auth.addAccount({ phone: '13900139000' }), invite = await f.app.auth.issueInvite(user.id);
  assert.equal((await login(f, '13900139000', invite.code, { origin: 'https://evil.example' })).status, 403, 'no login from another site');
  assert.equal((await call(f.base, 'GET', '/', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200);
  assert.equal((await login(f, '13900139000', invite.code, { origin: f.base })).status, 200);
});

test('the allowed addresses can be extended in config.env (by default only this computer), and the visitor IP comes from the proxy only when asked', async t => {
  const local = await start(t);
  assert.equal((await call(local.base, 'GET', '/api/status', { headers: { host: 'nezuko.example.com' } })).status, 403);
  assert.equal((await call(local.base, 'GET', '/', { headers: { host: 'nezuko.example.com' } })).status, 403);
  assert.equal((await call(local.base, 'GET', '/api/status', { headers: { host: `localhost:${local.port}` } })).status, 200);
  // 没开 TRUST_PROXY 时不信 X-Forwarded-For：记下的是连过来的地址。
  await login(local, '13900139000', 'ABCDEFGH', { 'x-forwarded-for': '198.51.100.7' });
  assert.equal(local.app.auth.recentLogins()[0].ip, '127.0.0.1');
  const server = await start(t, { config: 'ALLOWED_ORIGINS=https://nezuko.example.com, http://192.168.1.5:8080/, not a url, https://x.example/path\nTRUST_PROXY=on\n' });
  for (const host of ['nezuko.example.com', '192.168.1.5:8080', `127.0.0.1:${server.port}`]) assert.equal((await call(server.base, 'GET', '/api/status', { headers: { host } })).status, 200, host);
  for (const host of ['x.example', 'nezuko.example.com:8443', 'evil.example']) assert.equal((await call(server.base, 'GET', '/api/status', { headers: { host } })).status, 403, host);
  const user = server.app.auth.addAccount({ phone: '13900139000' });
  const viaPublic = { host: 'nezuko.example.com', origin: 'https://nezuko.example.com', 'x-forwarded-for': '203.0.113.9, 198.51.100.23' };
  assert.equal((await login(server, '13900139000', (await server.app.auth.issueInvite(user.id)).code, { ...viaPublic, origin: 'http://nezuko.example.com' })).status, 403, 'the scheme must match too');
  const ok = await login(server, '13900139000', (await server.app.auth.issueInvite(user.id)).code, viaPublic);
  assert.equal(ok.status, 200); assert.match(ok.headers['set-cookie'][0], /^__Host-nezuko_session=.*; Secure$/, 'an https address gets a Secure cookie');
  assert.equal(server.app.auth.recentLogins()[0].ip, '198.51.100.23', 'the last X-Forwarded-For entry is the visitor as the proxy saw it');
  // 代理后面按访客的 IP 限速：一个访客试错被锁，别的访客照样能登录。
  for (let n = 0; n < 5; n++) await login(server, `1370013700${n}`, 'ABCDEFGH', { ...viaPublic, 'x-forwarded-for': '198.51.100.1' });
  assert.equal((await login(server, '13600136000', 'ABCDEFGH', { ...viaPublic, 'x-forwarded-for': '198.51.100.1' })).status, 429);
  assert.equal((await login(server, '13600136000', 'ABCDEFGH', { ...viaPublic, 'x-forwarded-for': '198.51.100.2' })).status, 401);
});

test('only the maintenance token stops the service: not a login, not even an admin; the token never leaves the machine', async t => {
  const f = await start(t), admin = await signIn(f.app);
  const file = path.join(f.dir, '.runtime', 'maintenance.json'), record = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual([record.app, record.port, record.pid, record.token], ['nezuko-pi-local-v1', f.port, process.pid, f.app.maintenanceToken]);
  assert.match(record.token, /^[a-f0-9]{64}$/);
  for (const response of [await call(f.base, 'GET', '/api/status'), await call(f.base, 'GET', '/api/auth/me', { headers: admin.headers }), await call(f.base, 'GET', '/api/connection', { headers: admin.headers }), await call(f.base, 'GET', '/api/admin/overview', { headers: admin.headers })]) assert(!response.text.includes(record.token));
  const stop = headers => call(f.base, 'POST', '/api/shutdown', { headers, body: {} });
  assert.equal((await stop(admin.headers)).status, 403);
  assert.equal((await stop({ 'x-nezuko-maintenance': 'f'.repeat(64) })).status, 403);
  assert.equal((await call(f.base, 'GET', '/api/shutdown', { headers: { 'x-nezuko-maintenance': record.token } })).status, 403);
  assert.equal(f.app.listening, true);
  const stopped = await stop({ 'x-nezuko-maintenance': record.token });
  assert.deepEqual(stopped.json, { ok: true });
  await f.app.historyClosed; assert.equal(f.app.listening, false);
  await assert.rejects(access(file), { code: 'ENOENT' }, 'the token file is removed when the service stops');
});
