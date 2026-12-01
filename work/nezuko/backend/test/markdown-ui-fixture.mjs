import http from 'node:http';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createNezukoServer } from '../server.mjs';
import { createMarkdownProvider } from './markdown-provider.mjs';
import { browserSession, putSessionCookie } from './auth-helper.mjs';

// Browser QA only. All configuration and SQLite data are created under
// backend/test/tmp, and the provider never reaches a real model or search API.
// Start: node test/markdown-ui-fixture.mjs [--port 4328] [--keep-data]
// GET /__test/stats shows request counts. POST /__test/restart and /__test/close
// require the x-markdown-fixture token printed at startup.
// Like ui-acceptance-fixture.mjs, it signs in an admin once: fixture.signIn(cdp) puts the session cookie into the
// browser before a suite opens the page, and fixture.headers carries the cookie and token for calls from Node.
// Like ui-acceptance-fixture.mjs, data/onboarding.json starts as skipped, so the welcome page has no first-meeting guide;
// pass onboarding: true to start from a data folder she has never seen.
const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
});
const closeHttp = server => new Promise(resolve => {
  if (!server?.listening) return resolve();
  server.close(resolve);
  server.closeAllConnections();
});
const json = (response, status, data) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
};

export async function createMarkdownUiFixture({
  port = 0,
  keepData = false,
  indexPath = path.resolve(here, '../../../../outputs/祢豆子Agent.html'),
  signedIn = true,
  onboarding = false,
} = {}) {
  indexPath = path.resolve(indexPath);
  await access(indexPath);
  const tmpRoot = path.join(here, 'tmp');
  await mkdir(tmpRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tmpRoot, 'markdown-ui-'));
  const configPath = path.join(dir, 'config.env');
  const token = randomUUID();
  const provider = createMarkdownProvider();
  await listen(provider.server);
  await writeFile(configPath,
    `API_BASE_URL=http://127.0.0.1:${provider.server.address().port}/v1\n` +
    'API_KEY=mock-markdown-only-key\nAPI_MODEL=mock-markdown-model\nREQUEST_TIMEOUT_SECONDS=120\nMAX_CONCURRENT_RUNS=3\n');

  if (!onboarding) { await mkdir(path.join(dir, 'data'), { recursive: true }); await writeFile(path.join(dir, 'data', 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 })); }
  let app = null;
  let closed = false;
  let restarting = false;
  let restarts = 0;
  const apiCounts = {};
  async function startApp() {
    app = createNezukoServer({ configPath, indexPath });
    await listen(app);
    await app.ready;
  }
  async function stopApp() {
    if (!app) return;
    await closeHttp(app);
    await app.historyClosed;
    app = null;
  }
  await startApp();

  const proxy = http.createServer((request, response) => {
    void (async () => {
      const host = `127.0.0.1:${proxy.address().port}`;
      if (![host, `localhost:${proxy.address().port}`].includes(request.headers.host)) return json(response, 403, { error: 'FIXTURE_LOCAL_ONLY' });
      const route = new URL(request.url, `http://${host}`).pathname;
      if (route.startsWith('/__test/')) {
        if (request.method === 'GET' && route === '/__test/stats') {
          return json(response, restarting ? 503 : 200, restarting ? { restarting: true } : {
            testOnly: true,
            restarts,
            apiCounts: { ...apiCounts },
            upstreamCount: provider.requests.length,
            upstream: provider.requests.map(record => ({ ...record })),
          });
        }
        if (request.method !== 'POST' || request.headers['x-markdown-fixture'] !== token) return json(response, 403, { error: 'FIXTURE_TOKEN_REQUIRED' });
        if (route === '/__test/restart') {
          if (restarting) return json(response, 409, { restarting: true });
          restarting = true;
          try {
            await stopApp();
            await startApp();
            restarts++;
            return json(response, 200, { restarted: true, restarts });
          } finally { restarting = false; }
        }
        if (route === '/__test/close') {
          json(response, 200, { closing: true });
          setTimeout(() => { void close(); }, 20);
          return;
        }
        return json(response, 404, { error: 'FIXTURE_ROUTE' });
      }
      if (restarting) return json(response, 503, { error: '本地测试服务正在重启。' });
      const key = `${request.method} ${route}`;
      apiCounts[key] = (apiCounts[key] || 0) + 1;
      const upstreamHost = `127.0.0.1:${app.address().port}`;
      const headers = { ...request.headers, host: upstreamHost };
      if ([`http://${host}`, `http://localhost:${proxy.address().port}`].includes(headers.origin)) headers.origin = `http://${upstreamHost}`;
      const forwarded = http.request({ hostname: '127.0.0.1', port: app.address().port, path: request.url, method: request.method, headers }, incoming => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      });
      forwarded.on('error', () => { if (!response.headersSent) json(response, 502, { error: 'FIXTURE_PROXY_UNAVAILABLE' }); else response.end(); });
      request.on('aborted', () => forwarded.destroy());
      response.on('close', () => { if (!response.writableEnded) forwarded.destroy(); });
      request.pipe(forwarded);
    })().catch(() => { if (!response.headersSent) json(response, 500, { error: 'FIXTURE_FAILURE' }); else response.end(); });
  });
  await listen(proxy, port);
  const url = `http://127.0.0.1:${proxy.address().port}`;
  async function close() {
    if (closed) return;
    closed = true;
    await closeHttp(proxy);
    await stopApp();
    await closeHttp(provider.server);
    if (!keepData) await rm(dir, { recursive: true, force: true });
  }
  const session = signedIn ? await browserSession(app) : null;
  const signIn = (cdp, options) => { if (!session) throw new Error('FIXTURE_NOT_SIGNED_IN'); return putSessionCookie(cdp, url, session, options); };
  const headers = session ? { cookie: session.cookie, 'x-nezuko-token': session.token } : {};
  return { url, token, dir, indexPath, provider, close, session, headers, signIn };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portIndex = process.argv.indexOf('--port');
  const port = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('FIXTURE_INVALID_PORT');
  const fixture = await createMarkdownUiFixture({ port, keepData: process.argv.includes('--keep-data') });
  console.log(JSON.stringify({ fixture: 'markdown-ui', url: fixture.url, token: fixture.token, dir: fixture.dir, keepData: process.argv.includes('--keep-data'), provider: 'local-only' }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void fixture.close(); });
}
