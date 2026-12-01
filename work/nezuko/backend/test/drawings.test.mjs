import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { seedDrawings, attachDrawing } from './drawing-seed.mjs';
import { DRAWING_VIEW } from '../application.mjs';

// 小本子第五页“她画的画”（GET /api/drawings）：从应用历史里列出画好的画，从新到旧、一页一页；画失败的、图片文件已经不在的、
// 删掉的对话里的都不列；每张带着日子、那段对话和那条回复、画的时候的描述（截短）。不调用模型。全部在 test/tmp 下的独立目录里。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const at = (date, time = '20:30') => new Date(`${date}T${time}:00`).getTime();

async function fixture(t) {
  const directory = await mkdtemp(path.join(root, 'drawings-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>drawings test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\n`);
  const f = { directory, mock };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async (route, headers = f.headers) => { const response = await fetch(f.url + route, { headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  // 真的聊一轮（本地模拟模型），回那段对话。
  f.say = async message => { const id = randomUUID(); assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message })).status, 202); for (let n = 0; n < 600; n++) { const view = (await f.get('/api/sessions/' + id)).body; if (!view.busy && view.messages?.length === 2 && view.messages[1].status === 'done') return view; await delay(25); } throw new Error('the run did not settle'); };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('her drawings come from the history, newest first, each with its day, conversation, reply and a short description; failed, missing and deleted ones are left out', async t => {
  const f = await fixture(t);
  const long = '一只橘猫蜷在月光下的木屋门口的长凳上睡着了，屋檐下挂着风铃，远处的山坡上开满了白色的小花，水彩画风，温柔安静，夜空里有几颗星星';
  const seeded = await seedDrawings(f.app, [
    { title: '画一只猫', at: at('2026-10-01', '10:00'), prompt: '睡着的橘猫', shape: 'square' },
    { title: '失败的那次', at: at('2026-10-02', '11:00'), prompt: '不该画的东西', status: 'error' },
    { title: '文件丢了', at: at('2026-10-03', '12:00'), prompt: '丢了的画', missing: true },
    { title: '两张画', at: at('2026-10-04', '13:00'), prompt: '春天的樱花树', group: 'pair', shape: 'portrait' },
    { title: '两张画', at: at('2026-10-04', '13:00'), prompt: long, group: 'pair', shape: 'landscape' },
  ]);
  // 真的聊过的一轮里画的一张（这段对话等一下要删掉）。
  const talk = await f.say('画一座海边的灯塔吧');
  await attachDrawing(f.app, { messageId: talk.messages[1].id, at: at('2026-10-05', '14:00'), prompt: '海边的灯塔', hue: 11 });
  const before = f.mock.requests.length;
  let view = (await f.get('/api/drawings')).body;
  assert.equal(view.total, 4, 'the failed one and the one whose file is gone are not listed');
  assert.deepEqual(view.items.map(item => item.prompt.slice(0, 6)), ['海边的灯塔', long.slice(0, 6), '春天的樱花树', '睡着的橘猫'], 'newest first; in one reply the one drawn later comes first');
  const [lighthouse, second, first, cat] = view.items;
  assert.equal(second.messageId, first.messageId, 'two drawings in one reply'); assert.equal(second.conversationId, seeded[3].conversationId);
  assert.deepEqual({ ...cat, at: undefined }, { id: seeded[0].id, date: '2026-10-01', at: undefined, conversationId: seeded[0].conversationId, messageId: seeded[0].messageId, title: '画一只猫', prompt: '睡着的橘猫', shape: 'square' });
  assert.equal(Array.from(second.prompt).length, DRAWING_VIEW.promptChars); assert(second.prompt.endsWith('…'), 'a long description is cut short');
  assert.equal(second.shape, 'landscape'); assert.equal(view.next, null);
  // 图片照常能取（和消息里的图片同一个地址）。
  const image = await fetch(f.url + '/api/uploads/' + cat.id, { headers: { cookie: f.headers.Cookie } });
  assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/png');
  // 一页一页：before 是上一页最后一张的位置。
  const page1 = (await f.get('/api/drawings?limit=3')).body, page2 = (await f.get('/api/drawings?limit=3&before=' + encodeURIComponent(page1.next))).body;
  assert.deepEqual(page1.items.map(item => item.id), view.items.slice(0, 3).map(item => item.id)); assert.match(page1.next, /^\d+:m_seed_draw_[a-f0-9]{8}:\d+$/);
  assert.deepEqual(page2.items.map(item => item.id), [cat.id]); assert.equal(page2.next, null);
  assert.deepEqual((await f.get('/api/drawings?limit=2&before=' + encodeURIComponent(page1.next))).body.items.map(item => item.id), [cat.id]);
  for (const query of ['limit=0', 'limit=61', 'limit=abc', 'before=garbage', 'before=1:2']) assert.equal((await f.get('/api/drawings?' + query)).status, 400, query);
  assert.equal((await f.get('/api/drawings', {})).status, 401, 'it needs a login');
  // 删掉那段对话：它的画跟着没了。
  assert.equal((await f.post('/api/sessions/delete', { sessionId: lighthouse.conversationId })).status, 200);
  view = (await f.get('/api/drawings')).body;
  assert.equal(view.total, 3); assert(!view.items.some(item => item.id === lighthouse.id));
  assert.equal(f.mock.requests.length, before, 'no model request for any of this');
});

test('a description cut off in the tool record is still read; a reply without drawings, or with a drawing still being made, adds nothing', async t => {
  const f = await fixture(t), store = f.app.application.store;
  const [made] = await seedDrawings(f.app, [{ title: '截断', at: at('2026-10-06'), prompt: 'x' }]);
  const row = store.sql('SELECT content_json FROM messages WHERE id=?').get(made.messageId), blocks = JSON.parse(row.content_json);
  const call = blocks.find(block => block.type === 'tool_call');
  call.data.args = '{"prompt":"\\u6708\\u5149\\u4e0b\\u7684\\u5c0f\\u6728\\u5c4b\\uff0c\\u5c4b\\u6a90';
  store.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify(blocks), made.messageId);
  assert.equal((await f.get('/api/drawings')).body.items[0].prompt, '月光下的小木屋，屋檐');
  call.data.status = 'running'; store.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify(blocks), made.messageId);
  assert.equal((await f.get('/api/drawings')).body.total, 0, 'still being drawn');
  assert.deepEqual(store.drawings(), []);
});
