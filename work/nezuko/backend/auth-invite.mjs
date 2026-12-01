// 登录的“验证方式”：现在是邀请码。管理员给白名单里的号码生成一个，8 位，用不易混淆的字母和数字（没有 0、O、1、I、L），7 天内有效，
// 用一次就作废；同一个号码重新生成时，之前没用掉的立即作废。数据库里只存邀请码的 scrypt 哈希（每个码各自加盐），明文只在生成的那一刻交给管理员。
// 账号、会话、限速和登录记录在 auth.mjs，它只通过下面 createInviteVerifier 返回的几个方法用这一块：issue（给一个账号发码）、verify（比对）、
// consume（登录成功时作废）、revokeAll、pending。以后换成短信验证码时只替换这个文件：issue 改成给号码发一条验证码短信，verify 照旧比对，
// 表和有效期按短信的规矩来；auth.mjs、接口和页面都不用动（页面要多一个“获取验证码”的按钮）。
import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';

export const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_LENGTH = 8, INVITE_DAYS = 7;
const DAY = 86400000;
// N=16384、r=8 时算一次大约 20 到 50 毫秒：登录时只算一两次，拿到数据库的人要一个个去试 8 位码就太慢了。参数写进哈希里，以后能换。
const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1 }), KEY_BYTES = 32;

// 邀请码按大写比较；输入里的空格和横线不算，全角字母和数字先换成半角。不是 8 位、带了表外的字时返回 null。
export function normalizeInviteCode(input) {
  if (typeof input !== 'string' || input.length > 64) return null;
  const code = input.normalize('NFKC').toUpperCase().replace(/[\s-]+/g, '');
  return code.length === INVITE_LENGTH && [...code].every(letter => INVITE_ALPHABET.includes(letter)) ? code : null;
}
// 安全随机数逐位抽，没有取模偏差。
export function generateInviteCode() {
  let code = '';
  for (let index = 0; index < INVITE_LENGTH; index++) code += INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)];
  return code;
}
const derive = (code, salt, { N, r, p }) => new Promise((resolve, reject) => {
  scrypt(code, salt, KEY_BYTES, { N, r, p, maxmem: 128 * N * r * 2 }, (error, key) => error ? reject(error) : resolve(key));
});
// 存进数据库的样子：scrypt$N$r$p$盐$哈希（盐和哈希是 base64url）。
export async function hashInviteCode(code) {
  const salt = randomBytes(16), key = await derive(code, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}
// 常数时间比较；存的哈希读不懂时按不对算。
export async function inviteMatches(code, stored) {
  const [kind, n, r, p, salt, key] = String(stored).split('$');
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  if (kind !== 'scrypt' || !salt || !key || ![params.N, params.r, params.p].every(Number.isSafeInteger) || params.N > 1048576 || params.r > 32 || params.p > 16) return false;
  const expected = Buffer.from(key, 'base64url'), actual = await derive(code, Buffer.from(salt, 'base64url'), params);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// db：auth.mjs 打开的 auth.sqlite（DatabaseSync）；clock：返回毫秒的时钟，测试可以换掉。
export function createInviteVerifier({ db, clock }) {
  db.exec(`CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS invites_account ON invites(account_id, created_at);`);
  // 号码不在白名单、或者这个号码眼下没有能用的邀请码时，也照样算一次哈希，失败所用的时间和“码不对”一样，看不出号码在不在白名单里。
  const decoy = hashInviteCode(generateInviteCode());
  const usable = 'used_at IS NULL AND revoked_at IS NULL AND expires_at > ?';
  return {
    kind: 'invite',
    days: INVITE_DAYS,
    // 给一个账号生成邀请码：之前没用掉的同时作废。返回 {code, createdAt, expiresAt}，code 是明文，只在这一刻有。
    async issue(accountId, { by = '' } = {}) {
      const code = generateInviteCode(), hash = await hashInviteCode(code), now = clock(), expiresAt = now + INVITE_DAYS * DAY;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`UPDATE invites SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL`).run(now, accountId);
        db.prepare('INSERT INTO invites (id, account_id, code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(randomBytes(8).toString('hex'), accountId, hash, String(by).slice(0, 40), now, expiresAt);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { code, createdAt: now, expiresAt };
    },
    // 比对：accountId 为 null（号码不在白名单或已停用）时只算一次假的。对上了返回 {ok:true, inviteId}，还没作废，由 consume 作废。
    async verify(accountId, code) {
      const rows = accountId ? db.prepare(`SELECT id, code_hash FROM invites WHERE account_id = ? AND ${usable} ORDER BY created_at DESC LIMIT 3`).all(accountId, clock()) : [];
      if (!rows.length) { await inviteMatches(code, await decoy); return { ok: false }; }
      let found = null;
      for (const row of rows) if (await inviteMatches(code, row.code_hash) && !found) found = row.id;
      return found ? { ok: true, inviteId: found } : { ok: false };
    },
    // 登录成功时作废这个码。两个请求同时拿同一个码来时只有一个能作废成功，另一个按失败算。
    consume(inviteId) {
      const now = clock();
      return db.prepare(`UPDATE invites SET used_at = ? WHERE id = ? AND ${usable}`).run(now, inviteId, now).changes === 1;
    },
    // 停用、删除账号时，这个号码没用掉的邀请码一起作废。
    revokeAll(accountId) { db.prepare('UPDATE invites SET revoked_at = ? WHERE account_id = ? AND used_at IS NULL AND revoked_at IS NULL').run(clock(), accountId); },
    // 这个号码眼下能用的邀请码什么时候到期（后台列表里显示），没有就是 null。
    pending(accountId) {
      const row = db.prepare(`SELECT expires_at AS expiresAt FROM invites WHERE account_id = ? AND ${usable} ORDER BY created_at DESC LIMIT 1`).get(accountId, clock());
      return row ? { expiresAt: row.expiresAt } : null;
    },
    // 用掉、作废或过期 30 天以上的码不再留着。
    prune() { const now = clock(); db.prepare('DELETE FROM invites WHERE (used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= ?) AND created_at <= ?').run(now, now - 30 * DAY); },
  };
}
