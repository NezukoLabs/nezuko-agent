import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAuth, normalizePhone, maskPhone, deviceLabel, roughIp, cleanIp, readCookie, sessionCookie, clearedCookie, cookieName, AUTH_LIMITS } from '../auth.mjs';
import { INVITE_ALPHABET, INVITE_LENGTH, normalizeInviteCode, generateInviteCode, hashInviteCode, inviteMatches } from '../auth-invite.mjs';

// 账号和登录（auth.mjs）与邀请码（auth-invite.mjs）：每个测试一个独立的 test/tmp/auth-*/data/auth.sqlite，时钟由测试拨动。
const parent = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.resolve(parent, 'tmp'); await mkdir(tmpRoot, { recursive: true });
const MINUTE = 60000, DAY = 86400000;
async function store(t) {
  const dir = await mkdtemp(path.join(tmpRoot, 'auth-'));
  const clock = { value: Date.parse('2026-10-03T10:00:00+08:00') }, dbPath = path.join(dir, 'data', 'auth.sqlite');
  const auth = openAuth({ dbPath, clock: () => clock.value });
  // 直接看库里存了什么（另开一个只读连接，用完就关）。
  const rows = sql => { const db = new DatabaseSync(dbPath, { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } };
  t.after(async () => { auth.close(); assert(path.resolve(dir).startsWith(tmpRoot + path.sep)); await rm(dir, { recursive: true, force: true }); });
  return { auth, clock, dbPath, rows, advance: ms => { clock.value += ms; } };
}
const attempt = (auth, phone, code, ip = '203.0.113.7') => auth.login({ phone, code, ip, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' });
const refused = (promise, status, code) => assert.rejects(promise, error => error.status === status && (!code || error.code === code));
// 换一个不是正确邀请码的 8 位码（同样的字母表）。
const wrong = code => (code[0] === 'A' ? 'B' : 'A') + code.slice(1);

test('mainland phone numbers are normalized from +86, spaces and dashes, and masked as 138****5678', () => {
  for (const input of ['13812345678', '+86 138 1234 5678', '+86-138-1234-5678', '0086 13812345678', '8613812345678', '138-1234-5678', '（+86）138 1234 5678', '１３８１２３４５６７８', ' 138 1234 5678 ', 13812345678]) assert.equal(normalizePhone(input), '13812345678', String(input));
  for (const input of ['12812345678', '1381234567', '138123456789', '+1 13812345678', '+86 1381234567', '86 1381234567', 'abc', '', null, undefined, {}, '138 1234 567８9', '1'.repeat(41)]) assert.equal(normalizePhone(input), null, String(input));
  assert.equal(maskPhone('13812345678'), '138****5678');
  assert.equal(maskPhone('not a phone'), '***');
});

test('invite codes are 8 unambiguous characters from a secure random source, and only a salted scrypt hash is stored', async t => {
  assert.equal(INVITE_LENGTH, 8);
  for (const letter of '0O1IL') assert(!INVITE_ALPHABET.includes(letter), `${letter} is easy to confuse and left out`);
  const codes = Array.from({ length: 300 }, generateInviteCode);
  assert(codes.every(code => code.length === 8 && [...code].every(letter => INVITE_ALPHABET.includes(letter))));
  assert.equal(new Set(codes).size, codes.length);
  assert.equal(normalizeInviteCode(' abcd-efgh '), 'ABCDEFGH');
  assert.equal(normalizeInviteCode('ＡＢＣＤ ＥＦＧＨ'), 'ABCDEFGH', 'full-width letters count');
  for (const bad of ['ABCDEFG', 'ABCDEFGHJ', 'ABCDEFG0', 'ABCDEFGI', '', null, 12345678]) assert.equal(normalizeInviteCode(bad), null, String(bad));
  const hash = await hashInviteCode('ABCDEFGH'), again = await hashInviteCode('ABCDEFGH');
  assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert(!hash.includes('ABCDEFGH')); assert.notEqual(hash, again, 'each code has its own salt');
  assert.equal(await inviteMatches('ABCDEFGH', hash), true); assert.equal(await inviteMatches('ABCDEFGJ', hash), false); assert.equal(await inviteMatches('ABCDEFGH', 'garbage'), false);
  const s = await store(t), account = s.auth.addAccount({ phone: '13812345678' }), invite = await s.auth.issueInvite(account.id);
  assert.match(invite.code, /^[A-HJKMNP-Z2-9]{8}$/); assert.equal(invite.phone, '13812345678');
  assert.equal(invite.expiresAt - invite.createdAt, 7 * DAY);
  const stored = JSON.stringify(s.rows('SELECT * FROM invites'));
  assert(!stored.includes(invite.code), 'the plain code is never stored'); assert.match(stored, /scrypt\$/);
});

test('an invite opens one session once, within 7 days; generating a new one voids the old', async t => {
  const s = await store(t), account = s.auth.addAccount({ phone: '13812345678', note: '我的平板' });
  const first = await s.auth.issueInvite(account.id), login = await attempt(s.auth, '+86 138 1234 5678', first.code.toLowerCase());
  assert.match(login.token, /^[A-Za-z0-9_-]{43}$/); assert.equal(login.account.phone, '13812345678'); assert.equal(login.account.lastLoginAt, s.clock.value);
  await refused(attempt(s.auth, '13812345678', first.code), 401, 'LOGIN_FAILED');
  assert.equal(s.auth.listAccounts()[0].invite, null, 'a used code is no longer pending');
  // 7 天以内有效，过了就不行。
  const late = await s.auth.issueInvite(account.id);
  assert.equal(s.auth.listAccounts()[0].invite.expiresAt, late.expiresAt);
  s.advance(7 * DAY - MINUTE); await attempt(s.auth, '13812345678', late.code);
  const expired = await s.auth.issueInvite(account.id);
  s.advance(7 * DAY + MINUTE); await refused(attempt(s.auth, '13812345678', expired.code), 401);
  assert.equal(s.auth.listAccounts()[0].invite, null);
  // 重新生成：之前没用掉的立即作废。
  const old = await s.auth.issueInvite(account.id), fresh = await s.auth.issueInvite(account.id);
  await refused(attempt(s.auth, '13812345678', old.code), 401);
  await attempt(s.auth, '13812345678', fresh.code);
  // 号码格式不对、邀请码格式不对是 400，说的是格式，不涉及白名单。
  await refused(attempt(s.auth, '1381234', fresh.code), 400, 'INVALID_PHONE');
  await refused(attempt(s.auth, '13812345678', 'ABC'), 400, 'INVALID_CODE');
});

test('a session lasts while it is used: last activity is written at most every 10 minutes, and 30 idle days end it', async t => {
  const s = await store(t), account = s.auth.addAccount({ phone: '13812345678' });
  const { token, session } = await attempt(s.auth, '13812345678', (await s.auth.issueInvite(account.id)).code);
  const seen = () => s.rows('SELECT last_seen_at AS at FROM sessions')[0]?.at;
  const created = s.clock.value;
  assert.equal(s.auth.authenticate(token, { ip: '203.0.113.7' }).refreshed, false);
  s.advance(5 * MINUTE); assert.equal(s.auth.authenticate(token).refreshed, false); assert.equal(seen(), created, 'no write within 10 minutes');
  s.advance(6 * MINUTE); const touched = s.auth.authenticate(token, { ip: '198.51.100.20' });
  assert.equal(touched.refreshed, true); assert.equal(seen(), s.clock.value); assert.equal(touched.account.id, account.id); assert.equal(touched.session.id, session.id);
  assert.equal(s.auth.listDevices()[0].ip, '198.51.100.*', 'the latest IP is kept, shown roughly');
  // 按最后活动时间顺延：每 20 天来一次，过了 100 天也还登录着。
  for (let n = 0; n < 5; n++) { s.advance(20 * DAY); assert(s.auth.authenticate(token), `still signed in after visit ${n + 1}`); }
  s.advance(30 * DAY); assert.equal(s.auth.authenticate(token), null, '30 idle days end the session');
  assert.equal(s.rows('SELECT COUNT(*) AS n FROM sessions')[0].n, 0, 'the expired session is removed');
  assert.equal(s.auth.authenticate('x'.repeat(43)), null); assert.equal(s.auth.authenticate('short'), null);
  // 防跨站请求伪造的令牌跟着会话走：同一个会话不变，换一个会话就不一样，别的字符串都不算。
  const other = await attempt(s.auth, '13812345678', (await s.auth.issueInvite(account.id)).code);
  assert.equal(s.auth.csrfFor(other.token), other.csrfToken); assert.notEqual(other.csrfToken, s.auth.csrfFor(token));
  assert.equal(s.auth.checkCsrf(other.token, other.csrfToken), true); assert.equal(s.auth.checkCsrf(other.token, s.auth.csrfFor(token)), false); assert.equal(s.auth.checkCsrf(other.token, ''), false);
});

test('five failures in 15 minutes lock that IP and that number, the same for listed and unlisted numbers', async t => {
  const s = await store(t), listed = s.auth.addAccount({ phone: '13812345678' }), invite = await s.auth.issueInvite(listed.id);
  // 号码锁：同一个号码从不同的地方试错 5 次，第 6 次连正确的码也不收，邀请码也不会因此用掉。
  const failures = [];
  for (let n = 0; n < 5; n++) failures.push(await attempt(s.auth, '13812345678', wrong(invite.code), `198.51.100.${n + 1}`).catch(error => error));
  assert(failures.every(error => error.status === 401 && error.message === '手机号或邀请码不对。'));
  const locked = await attempt(s.auth, '13812345678', invite.code, '198.51.100.99').catch(error => error);
  assert.equal(locked.status, 429); assert.equal(locked.code, 'LOGIN_LOCKED'); assert.match(locked.message, /试错次数太多了，请 \d+ 分钟后再试/); assert(locked.retryAfter > 0);
  s.advance(15 * MINUTE + 1000);
  assert((await attempt(s.auth, '13812345678', invite.code, '198.51.100.99')).token, 'after 15 minutes the right code works');
  // 不在白名单的号码一样会被锁，失败的回答也和码不对时一模一样。
  const unlisted = [];
  for (let n = 0; n < 5; n++) unlisted.push(await attempt(s.auth, '13900139000', 'ABCDEFGH', `192.0.2.${n + 1}`).catch(error => error));
  assert(unlisted.every(error => error.status === 401 && error.message === failures[0].message && error.code === failures[0].code));
  assert.equal((await attempt(s.auth, '13900139000', 'ABCDEFGH', '192.0.2.99').catch(error => error)).status, 429);
  // IP 锁：同一个 IP 换着号码试错 5 次，第 6 次换哪个号码都不收；别的 IP 不受影响。
  for (let n = 0; n < 5; n++) await refused(attempt(s.auth, `1370013700${n}`, 'ABCDEFGH', '203.0.113.50'), 401);
  await refused(attempt(s.auth, '13600136000', 'ABCDEFGH', '203.0.113.50'), 429, 'LOGIN_LOCKED');
  await refused(attempt(s.auth, '13600136000', 'ABCDEFGH', '203.0.113.51'), 401, 'LOGIN_FAILED');
  // 登录记录：成功、失败、被锁都在，号码只有打码的，库里任何地方都没有完整的号码（白名单除外）。
  const logins = s.auth.recentLogins(100);
  assert.deepEqual([...new Set(logins.map(row => row.outcome))].sort(), ['failure', 'locked', 'success']);
  assert(logins.every(row => /^\d{3}\*{4}\d{4}$/.test(row.phone)));
  assert.deepEqual(logins.filter(row => row.outcome === 'locked').map(row => row.reason).sort(), ['ip', 'phone', 'phone']);
  assert.equal(logins.find(row => row.outcome === 'success').device, 'Windows · Chrome');
  assert.deepEqual([...new Set(logins.filter(row => row.outcome === 'failure').map(row => row.reason))].sort(), ['code', 'unlisted']);
  const events = JSON.stringify(s.rows('SELECT * FROM login_events'));
  for (const phone of ['13812345678', '13900139000', '13600136000']) assert(!events.includes(phone), `${phone} is only kept masked`);
  // 同时进来的一大串尝试也都算数：20 次一起来，只有 5 次真的去比对，其余直接被锁。
  const burst = await Promise.all(Array.from({ length: 20 }, () => attempt(s.auth, '13500135000', 'ABCDEFGH', '192.0.2.200').catch(error => error.status)));
  assert.deepEqual([burst.filter(status => status === 401).length, burst.filter(status => status === 429).length], [5, 15]);
});

test('disabling an account ends its sessions at once and voids its unused invite; enabling needs a new invite', async t => {
  const s = await store(t), admin = s.auth.addAccount({ phone: '13800138000', role: 'admin' }), user = s.auth.addAccount({ phone: '13812345678' });
  const one = await attempt(s.auth, '13812345678', (await s.auth.issueInvite(user.id)).code, '198.51.100.1');
  const two = await attempt(s.auth, '13812345678', (await s.auth.issueInvite(user.id)).code, '198.51.100.2');
  const mine = await attempt(s.auth, '13800138000', (await s.auth.issueInvite(admin.id)).code);
  const pending = await s.auth.issueInvite(user.id);
  assert.equal(s.auth.listAccounts().find(row => row.id === user.id).devices, 2);
  const dropped = s.auth.setDisabled(user.id, true);
  assert.deepEqual(dropped.sort(), [one.session.id, two.session.id].sort());
  assert.equal(s.auth.authenticate(one.token), null); assert.equal(s.auth.authenticate(two.token), null); assert.equal(s.auth.sessionAlive(one.session.id), false);
  assert(s.auth.authenticate(mine.token), 'other accounts stay signed in');
  assert.equal(s.auth.listAccounts().find(row => row.id === user.id).invite, null, 'its unused invite is void');
  await refused(attempt(s.auth, '13812345678', pending.code), 401);
  await refused(s.auth.issueInvite(user.id), 409, 'ACCOUNT_DISABLED');
  assert.deepEqual(s.auth.setDisabled(user.id, true), [], 'disabling twice changes nothing');
  s.auth.setDisabled(user.id, false);
  await refused(attempt(s.auth, '13812345678', pending.code), 401, 'LOGIN_FAILED');
  assert((await attempt(s.auth, '13812345678', (await s.auth.issueInvite(user.id)).code)).token);
});

test('kicking a device or every device of an account ends just those sessions; logout-all is the same for oneself', async t => {
  const s = await store(t), user = s.auth.addAccount({ phone: '13812345678', note: '小明' }), other = s.auth.addAccount({ phone: '13900139000' });
  const phone = await s.auth.login({ phone: '13812345678', code: (await s.auth.issueInvite(user.id)).code, ip: '::ffff:192.168.3.21', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
  const laptop = await attempt(s.auth, '13812345678', (await s.auth.issueInvite(user.id)).code);
  const theirs = await attempt(s.auth, '13900139000', (await s.auth.issueInvite(other.id)).code);
  const devices = s.auth.listDevices();
  assert.deepEqual(devices.filter(row => row.accountId === user.id).map(row => [row.device, row.ip, row.note]).sort(), [['Windows · Chrome', '203.0.113.*', '小明'], ['iPhone · Safari', '192.168.3.*', '小明']]);
  assert.deepEqual(s.auth.kickDevice(phone.session.id), [phone.session.id]);
  assert.equal(s.auth.authenticate(phone.token), null); assert(s.auth.authenticate(laptop.token));
  await refused(Promise.resolve().then(() => s.auth.kickDevice(phone.session.id)), 404, 'DEVICE_NOT_FOUND');
  assert.deepEqual(s.auth.kickAccount(user.id), [laptop.session.id]);
  assert.equal(s.auth.authenticate(laptop.token), null); assert(s.auth.authenticate(theirs.token));
  const again = await attempt(s.auth, '13900139000', (await s.auth.issueInvite(other.id)).code);
  assert.equal(s.auth.logout(theirs.session.id).length, 1); assert(s.auth.authenticate(again.token));
  assert.equal(s.auth.logoutAll(other.id).length, 1); assert.equal(s.auth.authenticate(again.token), null);
});

test('the last admin cannot be deleted, disabled or demoted; a second admin makes it possible', async t => {
  const s = await store(t), first = s.auth.addAccount({ phone: '13800138000', role: 'admin' });
  await refused(Promise.resolve().then(() => s.auth.removeAccount(first.id)), 409, 'LAST_ADMIN');
  await refused(Promise.resolve().then(() => s.auth.setDisabled(first.id, true)), 409, 'LAST_ADMIN');
  await refused(Promise.resolve().then(() => s.auth.setRole(first.id, 'user')), 409, 'LAST_ADMIN');
  assert.match(await Promise.resolve().then(() => s.auth.removeAccount(first.id)).catch(error => error.message), /最后一个管理员/);
  const second = s.auth.addAccount({ phone: '13900139000' });
  s.auth.setRole(second.id, 'admin');
  assert.equal(s.auth.setRole(first.id, 'user').role, 'user');
  await refused(Promise.resolve().then(() => s.auth.removeAccount(second.id)), 409, 'LAST_ADMIN');
  // 停用的管理员不算数：还在用的只剩一个时，它同样受保护；停用的那个可以删。
  s.auth.setRole(first.id, 'admin'); s.auth.setDisabled(first.id, true);
  await refused(Promise.resolve().then(() => s.auth.setDisabled(second.id, true)), 409, 'LAST_ADMIN');
  s.auth.removeAccount(first.id);
  assert.deepEqual(s.auth.listAccounts().map(row => [row.phone, row.role, row.disabled]), [['13900139000', 'admin', false]]);
  await refused(Promise.resolve().then(() => s.auth.setRole(second.id, 'owner')), 400, 'INVALID_ROLE');
});

test('the whitelist refuses bad and duplicate numbers and keeps notes short; deleting an account removes its sessions and invites', async t => {
  const s = await store(t);
  await refused(Promise.resolve().then(() => s.auth.addAccount({ phone: '12345' })), 400, 'INVALID_PHONE');
  const account = s.auth.addAccount({ phone: '138 1234 5678', note: '  我的\n平板  ' });
  assert.equal(account.note, '我的 平板'); assert.equal(account.role, 'user'); assert.equal(account.disabled, false);
  await refused(Promise.resolve().then(() => s.auth.addAccount({ phone: '+86 13812345678' })), 409, 'PHONE_EXISTS');
  await refused(Promise.resolve().then(() => s.auth.updateNote(account.id, '长'.repeat(AUTH_LIMITS.noteChars + 1))), 400, 'INVALID_NOTE');
  await refused(Promise.resolve().then(() => s.auth.updateNote(account.id, 'a\u0000b')), 400, 'INVALID_NOTE');
  assert.equal(s.auth.updateNote(account.id, '长'.repeat(AUTH_LIMITS.noteChars)).note.length, AUTH_LIMITS.noteChars);
  await refused(Promise.resolve().then(() => s.auth.updateNote('ffffffffffffffff', 'x')), 404, 'ACCOUNT_NOT_FOUND');
  const login = await attempt(s.auth, '13812345678', (await s.auth.issueInvite(account.id)).code);
  await s.auth.issueInvite(account.id);
  assert.deepEqual(s.auth.removeAccount(account.id), [login.session.id]);
  assert.equal(s.auth.authenticate(login.token), null);
  assert.deepEqual([s.rows('SELECT COUNT(*) AS n FROM invites')[0].n, s.rows('SELECT COUNT(*) AS n FROM sessions')[0].n], [0, 0]);
  assert.equal(s.auth.findByPhone('13812345678'), null);
});

test('device names, rough IPs and the session cookie', () => {
  const ua = {
    'Windows · Chrome': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    'Windows · Edge': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
    'iPhone · Safari': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    'Android · 微信': 'Mozilla/5.0 (Linux; Android 14; V2309A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0 Mobile Safari/537.36 MicroMessenger/8.0.50',
    'Mac · Firefox': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:131.0) Gecko/20100101 Firefox/131.0',
    '鸿蒙 · 华为浏览器': 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0 Safari/537.36 ArkWeb/4.1 HuaweiBrowser/5.0',
    'iPad · Chrome': 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1',
    '未知设备': '',
  };
  for (const [label, text] of Object.entries(ua)) assert.equal(deviceLabel(text), label, text);
  assert.equal(roughIp('192.168.1.23'), '192.168.1.*'); assert.equal(roughIp('::ffff:10.0.0.7'), '10.0.0.*'); assert.equal(roughIp('127.0.0.1'), '本机'); assert.equal(roughIp('::1'), '本机');
  assert.equal(roughIp('2408:8207:1234:5678:abcd:ef01:2345:6789'), '2408:8207:1234:5678:*'); assert.equal(roughIp('not-an-ip'), '');
  assert.equal(cleanIp(' ::FFFF:203.0.113.9 '), '203.0.113.9'); assert.equal(cleanIp('fe80::1%eth0'), 'fe80::1'); assert.equal(cleanIp('<script>'), '');
  const token = 'a'.repeat(43), plain = sessionCookie(token, false), secure = sessionCookie(token, true);
  assert.equal(plain, `nezuko_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`);
  assert.equal(secure, `__Host-nezuko_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}; Secure`);
  assert.match(clearedCookie(false), /^nezuko_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
  assert.equal(readCookie(`theme=dark; ${cookieName(false)}=${token}; other=1`, 'nezuko_session'), token);
  assert.equal(readCookie('nezuko_session_old=x', 'nezuko_session'), ''); assert.equal(readCookie(undefined, 'nezuko_session'), '');
});
