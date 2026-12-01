import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig } from '../config.mjs';
import { validateChanges, settingsView } from '../settings.mjs';
import { recentImagesOnly, goneImageText, IMAGE_LIMITS, realisticTokens, IMAGE_TOKENS } from '../pi-session.mjs';
import { estimateTokens } from '@earendil-works/pi-agent-core';
import { forgetUnavailable } from '../routing.mjs';
import { forgetModelQuirks } from '../pi-session.mjs';
import { createSiliconMock } from './siliconflow-mock.mjs';

// 图片：页面给大图片另传一份给模型看的小图（app.js 的 smallImageOf，浏览器验收 image-downscale 里看），本地服务交给模型的是小图，
// 消息里记着两份的对应关系；最近几条用户消息里的图片照发，更早的换成一句话（pi-session.mjs 的 recentImagesOnly）。
// 全部在 test/tmp 下的独立目录里，只用本地模拟的硅基流动。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MAIN = 'Pro/moonshotai/Kimi-K2.6', FAST = 'Qwen/Qwen3.6-35B-A3B';
// 一张 w×h 的 PNG（每个像素颜色不同，内容各不一样，哈希也就不同）。
function png(width, height, seed = 1) {
  const stride = width * 3 + 1, raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) { raw[y * stride] = 0; for (let x = 0; x < width; x++) { const o = y * stride + 1 + x * 3; raw[o] = (x * seed) & 255; raw[o + 1] = (y * 7 + seed) & 255; raw[o + 2] = (x + y + seed * 31) & 255; } }
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buffer => { let c = 0xffffffff; for (const byte of buffer) c = table[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const length = Buffer.alloc(4); length.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const check = Buffer.alloc(4); check.writeUInt32BE(crc(body)); return Buffer.concat([length, body, check]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const user = (text, images = []) => ({ role: 'user', content: [{ type: 'text', text }, ...images.map(name => ({ type: 'image', data: 'AAAA', mimeType: 'image/png', ...(name ? { name } : {}) }))] });
const reply = text => ({ role: 'assistant', content: [{ type: 'text', text }] });

test('only the images of the last few user messages are sent; older ones become one sentence with their name', () => {
  assert.equal(IMAGE_LIMITS.turns, 4);
  const messages = [{ role: 'system', content: '系统提示' }, user('看看这张', ['猫.jpg']), reply('好可爱'), user('还有这张', [null, '狗.png']), reply('也可爱'), user('第三条'), reply('嗯'), user('第四条'), reply('嗯'), user('第五条', ['兔.webp'])];
  const kept = messages.slice(0, 8); assert.equal(recentImagesOnly(kept, 4), kept, 'four user messages: nothing changes, the very same array comes back');
  const trimmed = recentImagesOnly(messages, 4);
  assert.notEqual(trimmed, messages); assert.equal(trimmed.length, messages.length, 'one message for one message: the usage index still lines up');
  assert.deepEqual(trimmed[1].content, [{ type: 'text', text: '看看这张' }, { type: 'text', text: goneImageText('猫.jpg') }]);
  assert.equal(goneImageText('猫.jpg'), '（这里发过一张图片《猫.jpg》，现在看不到了，需要的话请对方再发一次。）');
  assert.deepEqual(trimmed[3], messages[3], 'the second user message is the oldest of the last four: its images stay');
  assert.equal(trimmed[9], messages[9]);
  assert.deepEqual(recentImagesOnly(messages, 1).filter(message => message.role === 'user').map(message => message.content.filter(block => block.type === 'image').length), [0, 0, 0, 0, 1], 'one: only this message');
  assert.equal(recentImagesOnly(messages, 1)[3].content[1].text, goneImageText(''), 'an image from before this version has no name');
  assert.deepEqual(recentImagesOnly(messages, 0), recentImagesOnly(messages, 4), 'nonsense falls back to the default');
  assert.equal(recentImagesOnly(null, 4), null);
  // 上下文用量的估算：Pi 每张图按 1200 token，这里补到实测的约 2000；换成那句话以后就只算字。
  assert.equal(IMAGE_TOKENS, 2000);
  assert.equal(realisticTokens(user('看看这张', [null])) - realisticTokens(user('看看这张')), 2000, 'an image without a name: exactly the estimate');
  assert.equal(realisticTokens(trimmed[1]), estimateTokens(trimmed[1]) + Math.ceil(Array.from(JSON.stringify(trimmed[1].content)).filter(char => /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(char)).length * 0.95));
});

async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'images-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>images test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nAPI_MODEL=${MAIN}\nFAST_MODEL=${FAST}\nREQUEST_TIMEOUT_SECONDS=20\nMEMORY=off\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\n${extra}`);
  const f = { directory, store, mock, configPath, uploads: path.join(store, 'uploads') };
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: f.uploads });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.session = await signIn(f.app); f.headers = f.session.headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body)); return { meta: started.body, view: await f.settle(id, count) }; };
  f.upload = async (bytes, name) => { const response = await fetch(f.url + '/api/uploads', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent(name), Cookie: f.session.cookie, 'X-Nezuko-Token': f.session.token }, body: bytes }); const body = await response.json(); assert.equal(response.status, 201, JSON.stringify(body)); return body.attachment; };
  // 最近一次聊天请求里交给模型的图片（data URL 的 base64 部分）和“现在看不到了”的那句话。
  f.sent = () => { const text = JSON.stringify(mock.answers().at(-1).payload.messages); return { images: [...text.matchAll(/data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)/g)].map(match => match[1]), gone: [...text.matchAll(/这里发过一张图片(《[^》]*》)?/g)].map(match => match[1] || '') }; };
  t.after(async () => { forgetUnavailable(); forgetModelQuirks(); await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await f.start(); return f;
}

test('the model gets the small copy; the message keeps the original with the small one beside it; retry and regenerate send the small one again', async t => {
  const f = await fixture(t), id = randomUUID();
  const original = await f.upload(png(64, 48, 3), '手机照片.png'), small = await f.upload(png(16, 12, 5), '手机照片（给模型的小图）.png');
  const first = await f.say(id, '这张照片里是什么？', 2, { attachments: [{ id: original.id, name: '手机照片.png', modelId: small.id }] });
  assert.deepEqual(f.sent().images, [png(16, 12, 5).toString('base64')], 'the model gets the small copy');
  const block = first.view.messages[0].structuredContent.find(item => item.type === 'attachment');
  assert.deepEqual(block, { type: 'attachment', ref: `upload:${original.id}`, name: '手机照片.png', mimeType: 'image/png', modelRef: `upload:${small.id}` }, 'the message shows the original and remembers the small one');
  // 重新生成：页面从消息的附件块里取附件（带着小图），本地服务照样交小图。
  await f.say(id, '这张照片里是什么？', 2, { attachments: [{ id: original.id, name: '手机照片.png', modelId: small.id }], replace: { messageId: first.view.messages[0].id } });
  assert.deepEqual(f.sent().images, [png(16, 12, 5).toString('base64')]);
  // 以前的消息没有小图：照旧交原图。
  await f.say(id, '再看这张', 4, { attachments: [{ id: original.id, name: '手机照片.png' }] });
  assert.equal(f.sent().images.at(-1), png(64, 48, 3).toString('base64'));
  // 小图的文件不在了：不报错，交原图。
  await rm(path.join(f.uploads, small.id));
  await f.say(id, '还是这张', 6, { attachments: [{ id: original.id, name: '手机照片.png', modelId: small.id }] });
  assert.equal(f.sent().images.at(-1), png(64, 48, 3).toString('base64'));
  // 小图只能是图片，标识要像样；不然整条消息不收。
  const document = (await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '坏的', attachments: [{ id: original.id, name: 'x.png', modelId: 'b'.repeat(64) + '.pdf' }] }));
  assert.equal(document.status, 400); assert.match(document.body.error, /附件列表无效/);
  assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '坏的', attachments: [{ id: original.id, name: 'x.png', modelId: '../config.env' }] })).status, 400);
});

test('older images are replaced by a sentence after IMAGE_HISTORY_TURNS user messages, with their name; deleting the conversation removes both copies', async t => {
  const f = await fixture(t), id = randomUUID();
  const original = await f.upload(png(40, 30, 9), '樱花.png'), small = await f.upload(png(20, 15, 11), '樱花（给模型的小图）.png');
  await f.say(id, '看看樱花', 2, { attachments: [{ id: original.id, name: '樱花.png', modelId: small.id }] });
  for (const [index, text] of ['第二条', '第三条', '第四条'].entries()) { await f.say(id, text, 4 + index * 2); assert.equal(f.sent().images.length, 1, `${text}: the image is still sent`); }
  await f.say(id, '第五条', 10);
  assert.deepEqual(f.sent(), { images: [], gone: ['《樱花.png》'] }, 'the fifth user message: the old image is one sentence with its name (Pi keeps the name on the image block)');
  // 改成 6：下一条消息起，最近 6 条里的图片照发。
  assert.equal((await f.post('/api/settings', { changes: { IMAGE_HISTORY_TURNS: 6 } })).status, 200);
  await f.say(id, '第六条', 12);
  assert.equal(f.sent().images.length, 1, 'six user messages: the image is back');
  // 删掉对话：原图和小图都删掉。
  assert.equal((await f.post('/api/sessions/delete', { sessionId: id })).body.uploadsRemoved, 2);
  assert.deepEqual(await readdir(f.uploads), []);
});

test('IMAGE_HISTORY_TURNS is read from config.env (1 to 20, default 4) and saved from the settings page', async t => {
  const directory = await mkdtemp(path.join(root, 'images-config-')), file = path.join(directory, 'config.env');
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\n');
  const plain = await readConfig(file); assert.equal(plain.imageTurns, 4); assert.equal(settingsView(plain).settings.IMAGE_HISTORY_TURNS, 4);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nIMAGE_HISTORY_TURNS=8\n');
  assert.equal((await readConfig(file)).imageTurns, 8);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nIMAGE_HISTORY_TURNS=0\n');
  assert.equal((await readConfig(file)).imageTurns, 4, 'out of range: the default');
  assert.deepEqual(validateChanges({ IMAGE_HISTORY_TURNS: 2 }, plain), { IMAGE_HISTORY_TURNS: '2' });
  assert.throws(() => validateChanges({ IMAGE_HISTORY_TURNS: 21 }, plain), /图片发给模型的条数需要是 1 到 20 之间的整数/);
});
