// 测试用的登录：在进程里给服务加一个账号（默认是管理员，号码已经在白名单里就直接用）、生成邀请码，再走真正的登录接口，
// 拿到会话 cookie 和防跨站请求伪造的令牌。headers 可以直接给 fetch 用：Content-Type、Cookie 和 X-Nezuko-Token 都在里面。
// app 是 createNezukoServer 建的服务（已经在监听）；url 默认是它自己的地址。
export async function signIn(app, { phone = '13800138000', role = 'admin', url = `http://127.0.0.1:${app.address().port}`, userAgent = '' } = {}) {
  const account = app.auth.findByPhone(phone) || app.auth.addAccount({ phone, role, note: '测试账号' });
  const { code } = await app.auth.issueInvite(account.id);
  const response = await fetch(url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(userAgent ? { 'User-Agent': userAgent } : {}) }, body: JSON.stringify({ phone, code }) });
  const data = await response.json();
  if (!response.ok) throw new Error(`TEST_SIGN_IN_FAILED ${response.status} ${data.error || ''}`);
  const cookie = response.headers.getSetCookie().map(item => item.split(';')[0]).join('; ');
  return { cookie, token: data.csrfToken, account: data.account, sessionId: data.sessionId, headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-Nezuko-Token': data.csrfToken } };
}
// 浏览器验收的测试服务用：照上面登录一次，拆出 cookie 的名字和值，好用 putSessionCookie 设进浏览器。
export async function browserSession(app, options = {}) {
  const session = await signIn(app, options), at = session.cookie.indexOf('=');
  return { ...session, name: session.cookie.slice(0, at), value: session.cookie.slice(at + 1) };
}
// 把会话 cookie 设进浏览器（CDP 的 Storage.setCookies，在浏览器这一层设，不用先开页面）。url 是浏览器要打开的地址（测试服务的代理）；
// browserContextId 是另开的浏览器上下文，cookie 和默认的分开，像另一台设备。cookie 不分端口：同一个浏览器换一个测试服务前要重新设。
export async function putSessionCookie(cdp, url, session, { browserContextId } = {}) {
  await cdp.send('Storage.setCookies', { cookies: [{ name: session.name, value: session.value, url, path: '/', httpOnly: true, sameSite: 'Lax', expires: Math.floor(Date.now() / 1000) + 30 * 86400 }], ...(browserContextId ? { browserContextId } : {}) });
}
// 登录以后页面连上服务时读的状态（模型配置好了没有、历史、执行后端、各个开关……，以前在 /api/status 里）。
export async function connection(url, headers) {
  const response = await fetch(url + '/api/connection', { headers });
  if (!response.ok) throw new Error(`TEST_CONNECTION_FAILED ${response.status}`);
  return response.json();
}
