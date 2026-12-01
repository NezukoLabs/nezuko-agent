import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 上传、附件进历史、图片进模型请求：全部用本地模拟模型和 test/tmp 下的独立目录。
const parent = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.resolve(parent, 'tmp'); await mkdir(tmpRoot, { recursive: true });
const dir = await mkdtemp(path.join(tmpRoot, 'uploads-'));
const configPath = path.join(dir, 'config.env'), indexPath = path.join(dir, 'index.html');
await writeFile(indexPath, '<!doctype html><title>uploads test</title>');
const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=10\n`);
const app = createNezukoServer({ configPath, indexPath }); await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
const url = `http://127.0.0.1:${app.address().port}`;
const session = await signIn(app);
const token = session.token, cookie = session.cookie, headers = session.headers;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const GLB = Buffer.concat([Buffer.from('glTF', 'latin1'), Buffer.from([2, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]);
const upload = (bytes, type, name, extra = {}) => fetch(`${url}/api/uploads`, { method: 'POST', headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(name), 'X-Nezuko-Token': token, Cookie: cookie, ...extra }, body: bytes });
const view = async id => (await fetch(`${url}/api/sessions/${id}`, { headers })).json();
async function settle(id) { for (let n = 0; n < 200; n++) { const data = await view(id); if (!data.busy && data.messages.at(-1)?.status === 'done') return data; await delay(25); } throw new Error('run did not settle'); }
test.after(async () => { app.closeAllConnections(); mock.server.closeAllConnections(); await Promise.all([new Promise(r => app.close(r)), new Promise(r => mock.server.close(r))]); await app.historyClosed; if (path.resolve(dir).startsWith(tmpRoot + path.sep)) await rm(dir, { recursive: true, force: true }); });

test('uploads require a login and the session token, an allowed type and matching magic bytes, and are stored once by content hash', async () => {
  assert.equal((await fetch(`${url}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).status, 401);
  assert.equal((await fetch(`${url}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'image/png', Cookie: cookie }, body: PNG })).status, 403);
  // 文本文件现在按文档收（见 documents.test.mjs）；不认识的扩展名仍然拒绝。
  assert.equal((await upload(Buffer.from('hello'), 'application/octet-stream', 'note.exe')).status, 415);
  assert.equal((await upload(Buffer.from('not really a png'), 'image/png', 'fake.png')).status, 415);
  assert.equal((await upload(Buffer.alloc(0), 'image/png', 'empty.png')).status, 400);
  // Oversized: a declared Content-Length is refused before any byte is read; a chunked body is cut off at the limit.
  const oversized = (headers, writer) => new Promise((resolve, reject) => { const req = http.request(url + '/api/uploads', { method: 'POST', headers: { 'content-type': 'image/png', 'x-nezuko-token': token, cookie, ...headers } }, res => { resolve(res.statusCode); req.destroy(); }); req.on('error', reject); writer(req); });
  const big = Buffer.concat([PNG, Buffer.alloc(21 * 1024 * 1024)]);
  assert.equal(await oversized({ 'content-length': String(big.length) }, req => { req.end(big); }), 413);
  assert.equal(await oversized({ 'transfer-encoding': 'chunked' }, req => { req.end(big); }), 413);
  const first = await upload(PNG, 'image/png; charset=binary', '../我的 图片:1.png');
  assert.equal(first.status, 201);
  const { attachment } = await first.json();
  assert.equal(attachment.id, createHash('sha256').update(PNG).digest('hex') + '.png');
  assert.equal(attachment.mimeType, 'image/png'); assert.equal(attachment.size, PNG.length); assert.equal(attachment.name, '.._我的 图片_1.png');
  const again = await (await upload(PNG, 'image/png', 'copy.png')).json();
  assert.equal(again.attachment.id, attachment.id);
  assert.deepEqual((await readdir(path.join(dir, 'data', 'uploads'))), [attachment.id]);
  // Serving: the same-origin session cookie is enough (an <img> cannot send headers); without it 401; unknown id is 404.
  const served = await fetch(`${url}/api/uploads/${attachment.id}`, { headers: { Cookie: cookie } });
  assert.equal(served.status, 200); assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.compare(Buffer.from(await served.arrayBuffer()), PNG), 0);
  assert.equal((await fetch(`${url}/api/uploads/${attachment.id}`)).status, 401);
  assert.equal((await fetch(`${url}/api/uploads/${attachment.id}?t=${token}`)).status, 401, 'the old query token no longer opens files');
  assert.equal((await fetch(`${url}/api/uploads/${'0'.repeat(64)}.png`, { headers: { Cookie: cookie } })).status, 404);
});

test('a run with an image attachment stores a reference in history, sends the image to the model, and keeps the reference after native reconciliation', async () => {
  const { attachment } = await (await upload(PNG, 'image/png', '参考图.png')).json();
  const sessionId = randomUUID(), requestId = randomUUID();
  const body = { sessionId, requestId, message: '这张图里是什么？', attachments: [{ id: attachment.id, name: attachment.name }] };
  const accepted = await fetch(`${url}/api/runs`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(accepted.status, 202);
  const done = await settle(sessionId);
  const user = done.messages[0];
  assert.equal(user.content, '这张图里是什么？');
  assert.deepEqual(user.structuredContent.filter(block => block.type === 'attachment'), [{ type: 'attachment', ref: `upload:${attachment.id}`, name: '参考图.png', mimeType: 'image/png' }]);
  assert(!JSON.stringify(done).includes(PNG.toString('base64')), 'history never carries base64 image data');
  const request = mock.requests.at(-1).payload;
  const last = [...request.input].reverse().find(item => item.role === 'user');
  const parts = Array.isArray(last.content) ? last.content : [];
  assert.deepEqual(parts.map(part => part.type), ['input_text', 'input_image']);
  assert.equal(parts[0].text, '这张图里是什么？');
  assert.equal(parts[1].image_url, `data:image/png;base64,${PNG.toString('base64')}`);
  // Idempotent retry with the same attachments replays; different attachments are a different request.
  const replay = await (await fetch(`${url}/api/runs`, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  assert.equal(replay.replayed, true);
  const conflict = await fetch(`${url}/api/runs`, { method: 'POST', headers, body: JSON.stringify({ ...body, attachments: [] }) });
  assert.equal(conflict.status, 409);
  assert.equal(mock.requests.length, 1, 'no extra model calls');
  // Restart the application: the attachment reference survives reload from SQLite.
  app.closeAllConnections(); await new Promise(r => app.close(r)); await app.historyClosed;
  const reopened = createNezukoServer({ configPath, indexPath }); await new Promise(resolve => reopened.listen(0, '127.0.0.1', resolve)); await reopened.ready;
  try {
    const session2 = await signIn(reopened);
    const restored = await (await fetch(`http://127.0.0.1:${reopened.address().port}/api/sessions/${sessionId}`, { headers: session2.headers })).json();
    assert.equal(restored.messages[0].structuredContent.find(block => block.type === 'attachment')?.ref, `upload:${attachment.id}`);
  } finally { reopened.closeAllConnections(); await new Promise(r => reopened.close(r)); await reopened.historyClosed; }
  // Bring the shared app back for the remaining tests.
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
});

test('attachment-only messages get a default text; GLB files are described to the model in text and never sent as images', async () => {
  const fresh = createNezukoServer({ configPath, indexPath }); await new Promise(resolve => fresh.listen(0, '127.0.0.1', resolve)); await fresh.ready;
  try {
    const base = `http://127.0.0.1:${fresh.address().port}`;
    const s = await signIn(fresh);
    const h = s.headers;
    const glb = await (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'model/gltf-binary', 'X-File-Name': encodeURIComponent('crab.glb'), 'X-Nezuko-Token': s.token, Cookie: s.cookie }, body: GLB })).json();
    assert.equal(glb.attachment.mimeType, 'model/gltf-binary');
    const sessionId = randomUUID();
    assert.equal((await fetch(`${base}/api/runs`, { method: 'POST', headers: h, body: JSON.stringify({ sessionId, message: '   ' }) })).status, 400);
    assert.equal((await fetch(`${base}/api/runs`, { method: 'POST', headers: h, body: JSON.stringify({ sessionId, message: 'x', attachments: [{ id: '0'.repeat(64) + '.glb' }] }) })).status, 404);
    assert.equal((await fetch(`${base}/api/runs`, { method: 'POST', headers: h, body: JSON.stringify({ sessionId, message: 'x', attachments: [{ id: 'bad' }] }) })).status, 400);
    const accepted = await fetch(`${base}/api/runs`, { method: 'POST', headers: h, body: JSON.stringify({ sessionId, message: '', attachments: [{ id: glb.attachment.id, name: 'crab.glb' }] }) });
    assert.equal(accepted.status, 202);
    let data; for (let n = 0; n < 200; n++) { data = await (await fetch(`${base}/api/sessions/${sessionId}`, { headers: h })).json(); if (!data.busy && data.messages.at(-1)?.status === 'done') break; await delay(25); }
    assert.equal(data.messages[0].content, '请查看附件。\n\n附件：crab.glb（model/gltf-binary，已保存为附件，可供工具读取）');
    assert.equal(data.messages[0].structuredContent.find(block => block.type === 'attachment')?.name, 'crab.glb');
    const payload = mock.requests.at(-1).payload, last = [...payload.input].reverse().find(item => item.role === 'user');
    const text = typeof last.content === 'string' ? last.content : last.content.map(part => part.text || '').join('');
    assert.match(text, /请查看附件。[\s\S]*附件：crab\.glb（model\/gltf-binary/);
    assert(!JSON.stringify(payload).includes('input_image'));
  } finally { fresh.closeAllConnections(); await new Promise(r => fresh.close(r)); await fresh.historyClosed; }
});
