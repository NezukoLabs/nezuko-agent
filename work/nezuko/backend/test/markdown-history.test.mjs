import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMarkdownProvider } from './markdown-provider.mjs';

const testRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp');
const expected = [
  '### 联网检索\n\n依据 **官',
  '方资料** [普通链',
  '接](https://example.org/guide) 与 另一来源 汇总。\n\n',
  '> 引用编号只对应本轮实际返回的来源。\n\n',
  '| 来源 | 说明 |\n| --- | --- |\n| 官方资料 | 检索摘要 |\n',
].join('');

test('Markdown search stores raw text, citations and stable message IDs across a Node restart', async t => {
  await mkdir(testRoot, { recursive: true });
  const dir = await mkdtemp(path.join(testRoot, 'markdown-history-'));
  const configPath = path.join(dir, 'config.env');
  const indexPath = path.join(dir, 'index.html');
  const provider = createMarkdownProvider({ delayMs: 20 });
  let app = null;

  async function stopApp() {
    if (!app?.listening) return;
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
    await app.historyClosed;
    app = null;
  }
  t.after(async () => {
    await stopApp();
    if (provider.server.listening) {
      provider.server.closeAllConnections();
      await new Promise(resolve => provider.server.close(resolve));
    }
    assert(path.resolve(dir).startsWith(path.resolve(testRoot) + path.sep));
    await rm(dir, { recursive: true, force: true });
  });

  await new Promise(resolve => provider.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath,
    `API_BASE_URL=http://127.0.0.1:${provider.server.address().port}/v1\n` +
    'API_KEY=mock-markdown-only-key\nAPI_MODEL=mock-markdown-model\nREQUEST_TIMEOUT_SECONDS=20\n');
  await writeFile(indexPath, '<title>Isolated Markdown history test</title>');

  async function startApp() {
    app = createNezukoServer({ configPath, indexPath });
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
    await app.ready;
    const baseUrl = `http://127.0.0.1:${app.address().port}`;
    const session = await signIn(app);
    const headers = session.headers;
    return { baseUrl, headers };
  }
  let client = await startApp();
  const conversationId = randomUUID();
  const start = await fetch(`${client.baseUrl}/api/runs`, {
    method: 'POST', headers: client.headers,
    body: JSON.stringify({ sessionId: conversationId, requestId: randomUUID(), message: 'MARKDOWN_SEARCH 请联网核实展示', searchEnabled: true }),
  });
  assert.equal(start.status, 202);
  const run = await start.json();
  let first;
  for (let attempt = 0; attempt < 160; attempt++) {
    const response = await fetch(`${client.baseUrl}/api/sessions/${conversationId}`, { headers: client.headers });
    assert.equal(response.status, 200);
    first = await response.json();
    if (first.messages.at(-1)?.status === 'done') break;
    await delay(25);
  }
  const message = first.messages.at(-1);
  assert.equal(message.status, 'done');
  assert.equal(message.role, 'assistant');
  assert.equal(message.runId, run.runId);
  assert.equal(message.content, expected);
  assert.equal(message.search.status, 'completed');
  assert.equal(message.search.sources.length, 2);
  assert.equal(message.search.citations.length, 2);
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0].usingSearch, true);

  // Read the physical application database through a second SQLite connection,
  // while the service still holds its own connection and WAL is active.
  const database = new DatabaseSync(path.join(dir, 'data', 'app.sqlite'), { readOnly: true });
  try {
    const row = database.prepare('SELECT id,run_id,text,content_json FROM messages WHERE id=?').get(message.id);
    assert.equal(row.id, message.id);
    assert.equal(row.run_id, run.runId);
    assert.equal(row.text, expected);
    const blocks = JSON.parse(row.content_json);
    assert.equal(blocks.find(block => block.type === 'text')?.text, expected);
    assert.equal(blocks.find(block => block.type === 'web_search')?.data.sources.length, 2);
    assert.equal(blocks.find(block => block.type === 'web_search')?.data.citations.length, 2);
  } finally { database.close(); }

  await stopApp();
  client = await startApp();
  const restoredResponse = await fetch(`${client.baseUrl}/api/sessions/${conversationId}`, { headers: client.headers });
  assert.equal(restoredResponse.status, 200);
  const restored = await restoredResponse.json();
  const oldMessage = restored.messages.at(-1);
  assert.equal(oldMessage.id, message.id);
  assert.equal(oldMessage.runId, run.runId);
  assert.equal(oldMessage.content, expected);
  assert.deepEqual(oldMessage.search, message.search);
  assert.equal(provider.requests.length, 1, 'opening saved history must not request the model again');
});
