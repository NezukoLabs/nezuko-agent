// 网页版的登录和账号。只有白名单里的手机号能登录：管理员把号码加进白名单、生成邀请码（auth-invite.mjs），对方用手机号加邀请码登录。
// 登录以后一台设备就是一个会话：30 天内来过就一直保持登录，按最后活动时间顺延；30 天没来就失效。所有账号用的是同一份祢豆子的数据
// （聊天、记忆、日记、设置），这里只管“谁能进来”；每个请求都知道是哪个账号、哪台设备，以后要各人数据分开时从这里接。
// 数据在 data/auth.sqlite（Node 自带的 SQLite，不碰应用库 app.sqlite），升级时和另外两个数据库一起备份、受保护，不进 git：
//   accounts     白名单：手机号、备注、身份（admin 管理员 / user 普通账号）、是否停用、创建时间、最近登录时间；
//   invites      邀请码：只存哈希、有效期、是否用过（表由 auth-invite.mjs 建）；
//   sessions     会话：只存令牌的 SHA-256，加上设备（User-Agent 和认出来的设备名）、首次和最近活动时间、IP；
//   login_events 登录记录：时间、打码的号码、IP、设备、结果（成功、失败、被锁定）和原因，最多留 2000 条。
// 会话的最近活动时间每 10 分钟最多写一次库。防跨站请求伪造的令牌由会话令牌算出来（HMAC），只发给已登录的页面。
// 限速和锁定在内存里：15 分钟内同一个 IP、或者同一个号码失败 5 次就暂时锁住（不在白名单的号码也一样锁，免得从“锁不锁”看出号码在不在白名单）。
// 服务和命令行工具（accounts.mjs）都用这里的 openAuth；两边同时开着同一个库也没关系（WAL，写的时候排队）。
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createInviteVerifier, normalizeInviteCode } from './auth-invite.mjs';

const MINUTE = 60000, DAY = 86400000;
// sessionDays：多久没来会话就失效；touchMinutes：最近活动时间最多多久写一次库；lockMinutes、lockAfter：多长时间里失败几次就锁住；
// noteChars：备注最多几个字；logins：登录记录最多留多少条。
export const AUTH_LIMITS = Object.freeze({ sessionDays: 30, touchMinutes: 10, lockMinutes: 15, lockAfter: 5, noteChars: 40, logins: 2000 });
const SESSION_MS = AUTH_LIMITS.sessionDays * DAY, TOUCH_MS = AUTH_LIMITS.touchMinutes * MINUTE, LOCK_MS = AUTH_LIMITS.lockMinutes * MINUTE;
const SCHEMA = 1;
const problem = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const sha256 = text => createHash('sha256').update(text).digest('hex');
const ACCOUNT_ID = /^[a-f0-9]{16}$/, SESSION_ID = /^[a-f0-9]{16}$/, TOKEN = /^[A-Za-z0-9_-]{43}$/;

// ---- 手机号、IP 和设备 ----
// 中国大陆的 11 位手机号：全角先换成半角，去掉空格、横线和括号，再去掉开头的 +86、0086 或 86。不像手机号时返回 null。
export function normalizePhone(input) {
  if (typeof input !== 'string' && typeof input !== 'number') return null;
  let text = String(input).normalize('NFKC');
  if (text.length > 40) return null;
  text = text.replace(/[\s\-\u2010-\u2015()]+/g, '');
  if (text.startsWith('+86')) text = text.slice(3);
  else if (text.startsWith('0086')) text = text.slice(4);
  else if (/^86\d{11}$/.test(text)) text = text.slice(2);
  return /^1[3-9]\d{9}$/.test(text) ? text : null;
}
// 日志和登录记录里只记打码后的号码：138****5678。
export const maskPhone = phone => /^\d{11}$/.test(String(phone)) ? `${String(phone).slice(0, 3)}****${String(phone).slice(7)}` : '***';
// 去掉 IPv4 映射到 IPv6 的前缀（::ffff:）和区域编号；不像 IP 的一律当作空的。
export function cleanIp(value) {
  let text = String(value || '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').replace(/%.*$/, '');
  if (text.length > 45) return '';
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(text) || /^[0-9a-f:]+$/i.test(text) && text.includes(':') ? text.toLowerCase() : '';
}
export const isLoopback = ip => ip === '::1' || /^127\.\d+\.\d+\.\d+$/.test(ip);
// 后台“登录设备”里显示的大致 IP：IPv4 去掉最后一段，IPv6 只留前四组；本机直接写“本机”。
export function roughIp(value) {
  const ip = cleanIp(value);
  if (!ip) return '';
  if (isLoopback(ip)) return '本机';
  if (!ip.includes(':')) return ip.replace(/\.\d+$/, '.*');
  return ip.split('::')[0].split(':').filter(Boolean).slice(0, 4).join(':') + ':*';
}
// 从 User-Agent 认出“Windows · Chrome”这样的设备名，认不出来就是“未知设备”。
export function deviceLabel(userAgent) {
  const text = String(userAgent || '').slice(0, 400);
  const system = /HarmonyOS|OpenHarmony/i.test(text) ? '鸿蒙' : /iPad/.test(text) ? 'iPad' : /iPhone|iPod/.test(text) ? 'iPhone' : /Android/i.test(text) ? 'Android'
    : /Windows/i.test(text) ? 'Windows' : /Macintosh|Mac OS X/.test(text) ? 'Mac' : /CrOS/.test(text) ? 'ChromeOS' : /Linux/i.test(text) ? 'Linux' : '';
  const browser = /MicroMessenger/i.test(text) ? '微信' : /QQBrowser/i.test(text) ? 'QQ 浏览器' : /\bQQ\//.test(text) ? 'QQ' : /UCBrowser|UCWEB/i.test(text) ? 'UC 浏览器'
    : /Quark/i.test(text) ? '夸克' : /HuaweiBrowser/i.test(text) ? '华为浏览器' : /MiuiBrowser/i.test(text) ? '小米浏览器' : /SamsungBrowser/i.test(text) ? '三星浏览器'
    : /EdgA?\/|EdgiOS\/|Edg\//.test(text) ? 'Edge' : /OPR\/|Opera/.test(text) ? 'Opera' : /Firefox\/|FxiOS\//.test(text) ? 'Firefox' : /CriOS\/|Chrome\//.test(text) ? 'Chrome'
    : /Safari\//.test(text) ? 'Safari' : '';
  return system && browser ? `${system} · ${browser}` : system || browser || '未知设备';
}

// ---- cookie ----
// 会话令牌放在 HttpOnly、SameSite=Lax、Path=/ 的 cookie 里；用 HTTPS 访问时加 Secure，名字带 __Host- 前缀（浏览器只认这台主机自己设的）。
export const cookieName = secure => secure ? '__Host-nezuko_session' : 'nezuko_session';
export const sessionCookie = (token, secure) => `${cookieName(secure)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`;
export const clearedCookie = secure => `${cookieName(secure)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
export function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

// ---- 限速 ----
// 每个键（ip:… 或 phone:…）记下最近 15 分钟里失败的时刻；满 5 次就锁住，直到其中最早的那次过了 15 分钟。被锁时的尝试不再加次数。
// 只在内存里：重启服务就清空；键最多留 5000 个，最旧的先丢。
function createLimiter(clock) {
  const failures = new Map();
  const recent = key => (failures.get(key) || []).filter(at => at > clock() - LOCK_MS);
  return {
    wait(key) { const list = recent(key); return list.length < AUTH_LIMITS.lockAfter ? 0 : Math.max(1, list[list.length - AUTH_LIMITS.lockAfter] + LOCK_MS - clock()); },
    fail(key) {
      const list = recent(key); list.push(clock()); failures.delete(key); failures.set(key, list);
      while (failures.size > 5000) failures.delete(failures.keys().next().value);
    },
    clear(key) { failures.delete(key); },
  };
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value || 0);
  if (version > SCHEMA) throw problem(500, 'data/auth.sqlite 是更新版本的祢豆子写的，这个版本读不了，请换回新版本。', 'AUTH_SCHEMA_NEWER');
  db.exec(`CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    phone TEXT NOT NULL UNIQUE,
    note TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    user_agent TEXT NOT NULL DEFAULT '',
    device TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
  CREATE TABLE IF NOT EXISTS login_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    phone_masked TEXT NOT NULL,
    account_id TEXT,
    ip TEXT NOT NULL DEFAULT '',
    device TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'locked')),
    reason TEXT NOT NULL DEFAULT ''
  );`);
  if (!version) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)").run(String(SCHEMA));
}

// dbPath：data/auth.sqlite；clock：返回毫秒的时钟，测试用它快进（会话过期、邀请码过期、锁定到期都按它算）。
export function openAuth({ dbPath, clock = () => Date.now() } = {}) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  let verifier;
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    migrate(db);
    verifier = createInviteVerifier({ db, clock });
  } catch (error) { db.close(); throw error; }
  const limiter = createLimiter(clock);
  let open = true, recorded = 0;
  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  const accountOf = row => row && { id: row.id, phone: row.phone, note: row.note, role: row.role, disabled: row.disabled === 1, createdAt: row.created_at, lastLoginAt: row.last_login_at ?? null };
  const accountRow = id => typeof id === 'string' && ACCOUNT_ID.test(id) ? db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) : undefined;
  function requireAccount(id) { const row = accountRow(id); if (!row) throw problem(404, '找不到这个账号，可能刚被删除了。', 'ACCOUNT_NOT_FOUND'); return row; }
  // 不能删除、停用或降级最后一个管理员（还在用的那个）。
  function keepAnAdmin(row, action) {
    if (row.role !== 'admin' || row.disabled) return;
    if (db.prepare("SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin' AND disabled = 0").get().count <= 1) throw problem(409, `这是最后一个管理员，不能${action}。先把另一个号码设为管理员。`, 'LAST_ADMIN');
  }
  function cleanNote(input) {
    const note = String(input ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
    if (/[\x00-\x1f\x7f\u2028\u2029]/.test(note)) throw problem(400, '备注里不能有控制字符。', 'INVALID_NOTE');
    if (Array.from(note).length > AUTH_LIMITS.noteChars) throw problem(400, `备注最多 ${AUTH_LIMITS.noteChars} 个字。`, 'INVALID_NOTE');
    return note;
  }
  // 删掉一批会话，返回它们的标识（服务据此马上断开这些设备还开着的连接）。
  function dropSessions(where, ...params) {
    const ids = db.prepare(`SELECT id FROM sessions WHERE ${where}`).all(...params).map(row => row.id);
    if (ids.length) db.prepare(`DELETE FROM sessions WHERE ${where}`).run(...params);
    return ids;
  }
  function record({ phone, accountId = null, ip = '', device = '', outcome, reason = '' }) {
    db.prepare('INSERT INTO login_events (at, phone_masked, account_id, ip, device, outcome, reason) VALUES (?, ?, ?, ?, ?, ?, ?)').run(clock(), phone, accountId, ip, device, outcome, reason);
    if (++recorded % 50 === 1) db.prepare('DELETE FROM login_events WHERE id <= (SELECT MAX(id) FROM login_events) - ?').run(AUTH_LIMITS.logins);
  }
  const csrfFor = token => createHmac('sha256', token).update('nezuko-csrf-v1').digest('base64url');
  function prune() {
    const now = clock();
    db.prepare('DELETE FROM sessions WHERE last_seen_at <= ?').run(now - SESSION_MS);
    verifier.prune();
    db.prepare('DELETE FROM login_events WHERE id <= (SELECT MAX(id) FROM login_events) - ?').run(AUTH_LIMITS.logins);
  }
  prune();

  return {
    limits: AUTH_LIMITS, verification: verifier.kind, inviteDays: verifier.days,
    // ---- 白名单 ----
    addAccount({ phone, note = '', role = 'user' } = {}) {
      const number = normalizePhone(phone);
      if (!number) throw problem(400, '请填写正确的 11 位手机号。', 'INVALID_PHONE');
      if (!['admin', 'user'].includes(role)) throw problem(400, '身份只能是管理员或普通账号。', 'INVALID_ROLE');
      const text = cleanNote(note), id = randomBytes(8).toString('hex');
      return transaction(() => {
        if (db.prepare('SELECT 1 FROM accounts WHERE phone = ?').get(number)) throw problem(409, '这个号码已经在白名单里了。', 'PHONE_EXISTS');
        db.prepare('INSERT INTO accounts (id, phone, note, role, disabled, created_at) VALUES (?, ?, ?, ?, 0, ?)').run(id, number, text, role, clock());
        return accountOf(accountRow(id));
      });
    },
    account: id => accountOf(accountRow(id)) || null,
    findByPhone(phone) { const number = normalizePhone(phone); return number ? accountOf(db.prepare('SELECT * FROM accounts WHERE phone = ?').get(number)) || null : null; },
    // 后台的列表：每个号码的在线设备数（还没过期的会话），和眼下能用的邀请码什么时候到期。
    listAccounts() {
      return db.prepare('SELECT a.*, (SELECT COUNT(*) FROM sessions s WHERE s.account_id = a.id AND s.last_seen_at > ?) AS devices FROM accounts a ORDER BY a.created_at, a.id').all(clock() - SESSION_MS)
        .map(row => ({ ...accountOf(row), devices: row.devices, invite: verifier.pending(row.id) }));
    },
    updateNote(id, note) { const text = cleanNote(note); requireAccount(id); db.prepare('UPDATE accounts SET note = ? WHERE id = ?').run(text, id); return accountOf(accountRow(id)); },
    setRole(id, role) {
      if (!['admin', 'user'].includes(role)) throw problem(400, '身份只能是管理员或普通账号。', 'INVALID_ROLE');
      return transaction(() => {
        const row = requireAccount(id);
        if (row.role === 'admin' && role === 'user') keepAnAdmin(row, '取消管理员');
        db.prepare('UPDATE accounts SET role = ? WHERE id = ?').run(role, id);
        return accountOf(accountRow(id));
      });
    },
    // 停用：马上踢掉这个号码的所有设备，没用掉的邀请码一起作废。返回被踢掉的会话。
    setDisabled(id, disabled) {
      return transaction(() => {
        const row = requireAccount(id);
        if (!disabled) { db.prepare('UPDATE accounts SET disabled = 0 WHERE id = ?').run(id); return []; }
        if (row.disabled) return [];
        keepAnAdmin(row, '停用');
        db.prepare('UPDATE accounts SET disabled = 1 WHERE id = ?').run(id);
        verifier.revokeAll(id);
        return dropSessions('account_id = ?', id);
      });
    },
    removeAccount(id) {
      return transaction(() => {
        const row = requireAccount(id);
        keepAnAdmin(row, '删除');
        const dropped = dropSessions('account_id = ?', id);
        db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
        return dropped;
      });
    },
    // 生成邀请码：{code, createdAt, expiresAt, phone}。停用的号码不给生成。
    async issueInvite(id, { by = '' } = {}) {
      const row = requireAccount(id);
      if (row.disabled) throw problem(409, '这个号码已停用，先启用再生成邀请码。', 'ACCOUNT_DISABLED');
      try { return { ...await verifier.issue(id, { by }), phone: row.phone }; }
      catch (error) { if (!accountRow(id)) throw problem(404, '找不到这个账号，可能刚被删除了。', 'ACCOUNT_NOT_FOUND'); throw error; }
    },

    // ---- 登录 ----
    // 手机号加邀请码登录。成功返回 {token, csrfToken, session, account}：token 只放进 cookie，库里只有它的哈希。
    // 失败一律是“手机号或邀请码不对”（401）：号码不在白名单、已停用、码不对、过期、用过都一样，所用的时间也一样；锁住时是 429。
    async login({ phone, code, ip = '', userAgent = '' } = {}) {
      const number = normalizePhone(phone);
      if (!number) throw problem(400, '请输入 11 位手机号。', 'INVALID_PHONE');
      const typed = normalizeInviteCode(code);
      if (!typed) throw problem(400, '邀请码是 8 位字母和数字，请再看一下。', 'INVALID_CODE');
      const device = deviceLabel(userAgent), masked = maskPhone(number), keys = ['ip:' + ip, 'phone:' + number];
      const row = db.prepare('SELECT * FROM accounts WHERE phone = ?').get(number);
      const waits = keys.map(key => limiter.wait(key)), wait = Math.max(...waits);
      if (wait > 0) {
        record({ phone: masked, accountId: row?.id || null, ip, device, outcome: 'locked', reason: waits[0] > 0 ? 'ip' : 'phone' });
        throw Object.assign(problem(429, `试错次数太多了，请 ${Math.max(1, Math.ceil(wait / MINUTE))} 分钟后再试。`, 'LOGIN_LOCKED'), { retryAfter: Math.ceil(wait / 1000) });
      }
      // 比对要几十毫秒：先按失败记上一次，同时进来的一大串尝试也都算数，比对成功再清掉。
      for (const key of keys) limiter.fail(key);
      const checked = await verifier.verify(row && !row.disabled ? row.id : null, typed);
      if (checked.ok) {
        const session = transaction(() => {
          const fresh = accountRow(row.id);
          if (!fresh || fresh.disabled || !verifier.consume(checked.inviteId)) return null;
          const now = clock(), token = randomBytes(32).toString('base64url'), id = randomBytes(8).toString('hex');
          db.prepare('INSERT INTO sessions (id, account_id, token_hash, user_agent, device, ip, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, row.id, sha256(token), String(userAgent || '').slice(0, 400), device, ip, now, now);
          db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').run(now, row.id);
          record({ phone: masked, accountId: row.id, ip, device, outcome: 'success' });
          return { id, token, createdAt: now, device };
        });
        if (session) {
          for (const key of keys) limiter.clear(key);
          return { token: session.token, csrfToken: csrfFor(session.token), session: { id: session.id, device: session.device, createdAt: session.createdAt }, account: accountOf(accountRow(row.id)) };
        }
      }
      record({ phone: masked, accountId: row?.id || null, ip, device, outcome: 'failure', reason: !row ? 'unlisted' : row.disabled ? 'disabled' : 'code' });
      throw problem(401, '手机号或邀请码不对。', 'LOGIN_FAILED');
    },
    // cookie 里的令牌 → {account, session, refreshed}；没有、过期、账号停用时返回 null（过期的顺手删掉）。
    // 距上次写库满 10 分钟才更新最近活动时间和 IP，这时 refreshed 为 true，服务顺便把 cookie 的有效期也往后顺延。
    authenticate(token, { ip = '' } = {}) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const row = db.prepare('SELECT s.id, s.account_id, s.device, s.ip, s.created_at, s.last_seen_at, a.phone, a.role, a.note, a.disabled FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?').get(sha256(token));
      if (!row) return null;
      const now = clock();
      if (row.disabled || now - row.last_seen_at >= SESSION_MS) { db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id); return null; }
      const refreshed = now - row.last_seen_at >= TOUCH_MS;
      if (refreshed) db.prepare('UPDATE sessions SET last_seen_at = ?, ip = ? WHERE id = ?').run(now, ip || row.ip, row.id);
      return { account: { id: row.account_id, phone: row.phone, role: row.role, note: row.note }, session: { id: row.id, device: row.device, createdAt: row.created_at, lastSeenAt: refreshed ? now : row.last_seen_at }, refreshed };
    },
    // 这个会话还在不在（服务给开着的事件流定时看一眼，被踢掉的设备马上断开）。
    sessionAlive(id) {
      const row = SESSION_ID.test(String(id)) ? db.prepare('SELECT s.last_seen_at, a.disabled FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?').get(id) : null;
      return !!row && !row.disabled && clock() - row.last_seen_at < SESSION_MS;
    },
    csrfFor,
    checkCsrf(token, given) {
      if (typeof token !== 'string' || typeof given !== 'string' || given.length !== 43) return false;
      const expected = Buffer.from(csrfFor(token)), actual = Buffer.from(given);
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    },
    logout: sessionId => dropSessions('id = ?', String(sessionId)),
    logoutAll: accountId => dropSessions('account_id = ?', String(accountId)),

    // ---- 登录设备和登录记录 ----
    listDevices() {
      return db.prepare('SELECT s.*, a.phone, a.note, a.role FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.last_seen_at > ? ORDER BY a.created_at, a.id, s.last_seen_at DESC').all(clock() - SESSION_MS)
        .map(row => ({ id: row.id, accountId: row.account_id, phone: row.phone, note: row.note, role: row.role, device: row.device || '未知设备', createdAt: row.created_at, lastSeenAt: row.last_seen_at, ip: roughIp(row.ip) }));
    },
    kickDevice(sessionId) {
      if (!SESSION_ID.test(String(sessionId))) throw problem(404, '这台设备已经不在了。', 'DEVICE_NOT_FOUND');
      const dropped = dropSessions('id = ?', sessionId);
      if (!dropped.length) throw problem(404, '这台设备已经不在了。', 'DEVICE_NOT_FOUND');
      return dropped;
    },
    kickAccount(accountId) { requireAccount(accountId); return dropSessions('account_id = ?', accountId); },
    recentLogins(limit = 100) {
      return db.prepare('SELECT e.*, a.note FROM login_events e LEFT JOIN accounts a ON a.id = e.account_id ORDER BY e.id DESC LIMIT ?').all(Math.min(500, Math.max(1, Math.floor(Number(limit)) || 100)))
        .map(row => ({ id: row.id, at: row.at, phone: row.phone_masked, note: row.note || '', ip: row.ip, device: row.device, outcome: row.outcome, reason: row.reason }));
    },
    prune,
    close() { if (open) { open = false; db.close(); } },
  };
}
