import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { createDrawingMock } from './drawing-mock.mjs';
import { giftOccasion, giftCaption, giftLikes, giftPrompt, seasonFlower, createGiftStore, GIFT_LIMITS } from '../gifts.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';

// 特别的日子她送你一张画（gifts.mjs，接到 application.mjs 和 server.mjs）：你的生日、认识满 100 天、半年、每满一年、她的生日才送，节日和认识满一个月不送；
// 那天第一次用到时在后台画好，一个日子只画一张（重启也不再画），没画成的隔一阵再试一次、最多两次；不能画、开关关着时不画；开场问候把它送出去，
// 回这句问候以后它跟着问候存进历史；相册、我们的回忆里有它；升级时备份 data/gifts.json。全部用假的画画服务和模拟模型，在 test/tmp 下的独立目录里。
const day = (kind, id = kind, label = '') => ({ kind, id, ...(label ? { label } : {}) });

test('which days get a picture: your birthday, hers, 100 days, half a year and every year together; not festivals or the first month', () => {
  assert.deepEqual(giftOccasion([day('festival', 'midautumn'), day('birthday')]), { kind: 'birthday', id: 'birthday', label: '你的生日' });
  assert.deepEqual(giftOccasion([day('her-birthday')]), { kind: 'her-birthday', id: 'her-birthday', label: '她的生日' });
  for (const [id, label] of [['days100', '认识满 100 天'], ['halfyear', '认识满半年'], ['year1', '认识一周年'], ['year3', '认识三周年']]) assert.deepEqual(giftOccasion([day('anniversary', id, label)]), { kind: 'anniversary', id, label });
  assert.equal(giftOccasion([day('anniversary', 'month', '认识满一个月')]), null, 'one month: no picture');
  for (const id of ['midautumn', 'spring', 'christmas']) assert.equal(giftOccasion([day('festival', id)]), null, id);
  assert.equal(giftOccasion([]), null); assert.equal(giftOccasion(null), null);
  assert.equal(giftOccasion([day('anniversary', 'days100', '认识满 100 天'), day('her-birthday'), day('birthday')]).kind, 'birthday', 'one picture a day: your birthday first');
  assert.deepEqual(['birthday', 'her-birthday'].map(kind => giftCaption({ kind })), ['送你的生日礼物', '她生日那天画给你的']);
  assert.equal(giftCaption({ kind: 'anniversary', label: '认识满 100 天' }), '认识满 100 天的礼物');
  assert.deepEqual([3, 5, 6, 8, 9, 10, 11, 12, 1, 2].map(seasonFlower), ['樱花', '樱花', '绣球花', '绣球花', '桂花', '桂花', '红叶', '梅花', '梅花', '梅花']);
});

test('what is drawn: a picture for you, never her, no words in it, her hand or a child’s crayons, and only things you like from the memory', () => {
  const items = [
    { category: 'preference', content: '喜欢草莓蛋糕', updatedAt: 3 }, { category: 'preference', content: '喜欢樱花，不太能吃辣', updatedAt: 2 }, { category: 'preference', content: '喜欢猫', updatedAt: 1 },
    { category: 'preference', content: '喜欢和女朋友小美一起看电影', updatedAt: 9 }, { category: 'preference', content: '喜欢听周杰伦的歌', updatedAt: 8 }, { category: 'preference', content: '喜欢 1998 年的老歌', updatedAt: 7 },
    { category: 'identity', content: '名字叫小葵', updatedAt: 10 }, { category: 'identity', content: '生日是10月14日', updatedAt: 10 },
  ];
  assert.deepEqual(giftLikes(items), ['草莓蛋糕', '樱花'], 'things only, newest first, at most two');
  assert.deepEqual(giftLikes([]), []);
  const human = giftPrompt({ occasion: { kind: 'birthday' }, persona: 'human', month: 10, likes: giftLikes(items) });
  assert.match(human, /插着蜡烛/); assert.match(human, /桂花/); assert.match(human, /画面里还放着：草莓蛋糕、樱花。/); assert.match(human, /水彩/);
  assert.match(human, /画面里没有人物，没有任何文字、字母、数字和签名。$/);
  for (const secret of ['小葵', '10月14日', '生日是', '小美', '女朋友']) assert(!human.includes(secret), secret);
  const demon = giftPrompt({ occasion: { kind: 'anniversary' }, persona: 'demon', month: 1 });
  assert.match(demon, /蜡笔/); assert.match(demon, /梅花/); assert.match(demon, /两只冒着热气的茶杯/); assert.doesNotMatch(demon, /画面里还放着/);
  assert.match(giftPrompt({ occasion: { kind: 'her-birthday' }, month: 4 }), /两份系着丝带的小礼物[^。]*樱花/);
});

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
test('data/gifts.json keeps one entry a day; a finished one needs its picture; nothing unknown is read', async t => {
  const directory = await mkdtemp(path.join(root, 'gifts-store-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'gifts.json'), store = createGiftStore(file), ref = 'upload:' + 'a'.repeat(64) + '.png';
  assert.equal(await store.get('2026-10-14'), null);
  await store.put('2026-10-14', { kind: 'birthday', occasion: 'birthday', label: '你的生日', status: 'drawing', attempts: 1, triedAt: 5, prompt: '画' });
  assert.equal(await store.put('2026-10-14', { status: 'done' }), null, 'done without a picture is refused');
  const done = await store.put('2026-10-14', { status: 'done', ref, at: 9 });
  assert.equal(done.status, 'done'); assert.equal(done.ref, ref); assert.equal(done.attempts, 1); assert.equal(done.prompt, '画');
  await writeFile(file, JSON.stringify({ version: 1, gifts: [...JSON.parse(await readFile(file, 'utf8')).gifts, { date: 'bad', kind: 'birthday', status: 'done', ref }, { date: '2026-10-15', kind: 'festival', status: 'done', ref }, { date: '2026-10-14', kind: 'her-birthday', status: 'failed' }] }));
  assert.deepEqual((await store.list()).map(item => [item.date, item.kind, item.status]), [['2026-10-14', 'birthday', 'done']], 'the first of a day wins; bad ones are skipped');
});

// ---- 接到服务里 ----
async function fixture(t, { at = '2026-10-14T09:00:00', extra = '', drawing = true, memories = [], mode = 'ok' } = {}) {
  const directory = await mkdtemp(path.join(root, 'gifts-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>gifts test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  if (memories.length) await writeFile(path.join(store, 'memory.json'), JSON.stringify({ version: 1, items: memories.map((item, index) => ({ id: 'm' + String(index + 1).padStart(8, '0'), origin: 'manual', source: null, createdAt: 1, updatedAt: 1 + index, ...item })) }));
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  const painter = drawing ? await createDrawingMock() : null; if (painter) painter.control.mode = mode;
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nHER_LIFE=off\nYOUR_WEEK=off\n${extra}`);
  const f = { directory, store, mock, painter, configPath, clock: new Date(at).getTime() };
  f.open = async () => {
    f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads'), now: () => f.clock, ...(painter ? { drawingEndpoint: painter.endpoint } : {}) });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  };
  f.close = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.gifts = async () => { try { return JSON.parse(await readFile(path.join(store, 'gifts.json'), 'utf8')).gifts; } catch { return []; } };
  f.waitGift = async (test = item => item?.status === 'done') => { for (let n = 0; n < 400; n++) { const item = (await f.gifts())[0]; if (test(item)) return item; await delay(25); } throw new Error('no gift: ' + JSON.stringify(await f.gifts())); };
  f.greetingSystem = () => String(mock.greetingRequests.at(-1).payload.input[0].content);
  t.after(async () => { await f.close(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); await painter?.close(); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await f.open();
  return f;
}
const BIRTHDAY = [{ category: 'identity', content: '生日是10月14日' }, { category: 'identity', content: '名字叫小葵' }, { category: 'preference', content: '喜欢草莓蛋糕' }];

test('on your birthday the service draws one picture in the background as it starts; a restart does not draw again; the page can see it once', async t => {
  const f = await fixture(t, { memories: BIRTHDAY });
  const gift = await f.waitGift();
  assert.equal(f.painter.requests.length, 1); assert.equal(gift.kind, 'birthday'); assert.equal(gift.date, '2026-10-14'); assert.equal(gift.attempts, 1); assert.equal(gift.shape, 'square');
  const asked = f.painter.requests[0];
  assert.match(asked.prompt, /草莓蛋糕/); assert.match(asked.prompt, /桂花/); for (const secret of ['小葵', '10月14日', '生日是']) assert(!asked.prompt.includes(secret), secret);
  assert.equal(asked.model, 'Tongyi-MAI/Z-Image-Turbo'); assert.equal(asked.size, '1024x1024');
  assert(gift.ref.startsWith('upload:')); assert((await readdir(path.join(f.store, 'uploads'))).some(name => gift.ref.endsWith(name) || name.includes(gift.ref.slice(7, 30))), 'the picture is in data/uploads');
  // 用量记在“画画”里：这一张（假的画画服务不在价表上，只记张数）。
  const usage = await f.app.usage.report(), drawn = usage.rows.find(row => row.id === 'drawing');
  assert.equal(drawn?.month?.images, 1, JSON.stringify(usage.rows.map(row => [row.id, row.month?.images])));
  // 页面：今天的那张，还没在问候里送出去、没看过；看过以后记下。
  let view = (await f.get('/api/gift')).body;
  assert.deepEqual({ ...view.gift, at: 0 }, { date: '2026-10-14', kind: 'birthday', label: '你的生日', caption: '送你的生日礼物', id: gift.ref.slice(7), shape: 'square', at: 0, greeted: false, seen: false, conversationId: null, messageId: null });
  assert.equal(view.enabled, true); assert.equal(view.supported, true);
  assert.equal((await f.post('/api/gift/seen', { date: '2026-10-14' })).status, 200);
  assert.equal((await f.get('/api/gift')).body.gift.seen, true);
  assert.equal((await f.post('/api/gift/seen', { date: 'nope' })).status, 400); assert.equal((await f.post('/api/gift/seen', { date: '2026-10-15' })).status, 404);
  // 重启：不再画。
  await f.close(); await f.open(); await delay(300); await f.get('/api/connection'); await delay(200);
  assert.equal(f.painter.requests.length, 1, 'one picture a day, also after a restart');
  // 我们的回忆：那天多一条带着这张画的。
  const moments = (await f.get('/api/moments')).body.items.filter(item => item.kind === 'gift');
  assert.equal(moments.length, 1); assert.equal(moments[0].label, '她送你的画'); assert.equal(moments[0].title, '画了一张画送你'); assert.equal(moments[0].image, gift.ref.slice(7)); assert.equal(moments[0].date, '2026-10-14');
  assert.match(moments[0].detail, /^送你的生日礼物：/);
});

test('the greeting gives it: she is asked to say she drew one for you, the picture goes with her words, and stays with them once you reply; the album lists it once', async t => {
  const f = await fixture(t, { memories: BIRTHDAY }), id = randomUUID();
  const gift = await f.waitGift();
  const greeted = (await f.post('/api/greeting', { sessionId: id })).body;
  assert(greeted.greeting, JSON.stringify(greeted)); assert.deepEqual(greeted.greeting.gift, { id: gift.ref.slice(7), caption: '送你的生日礼物', kind: 'birthday', date: '2026-10-14' });
  assert.match(f.greetingSystem(), /今天你画了一张画送给对方（送你的生日礼物，画的是月光下插着蜡烛的小蛋糕），这张画会显示在你这句话的下面。/);
  assert.match(f.greetingSystem(), /今天是特别的日子：用户的生日/, 'the birthday itself still comes first');
  assert(Number.isSafeInteger((await f.gifts())[0].greetedAt)); assert.equal((await f.get('/api/gift')).body.gift.greeted, true, 'no card on the welcome page then');
  // 回这句问候：问候和画一起存进历史。
  const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '谢谢你！', greeting: { id: greeted.greeting.id } }); assert.equal(started.status, 202);
  const view = await f.settle(id, 3), first = view.messages[0];
  assert.equal(first.greeting?.persona, 'human'); assert.deepEqual(first.tools.map(tool => [tool.name, tool.status, tool.refs]), [['draw_picture', 'done', [gift.ref]]]);
  let saved = null; for (let n = 0; n < 100 && !(saved = (await f.gifts())[0]).messageId; n++) await delay(20);
  assert.equal(saved.conversationId, id); assert.equal(saved.messageId, first.id);
  const album = (await f.get('/api/drawings')).body;
  assert.equal(album.total, 1, 'listed once'); assert.equal(album.items[0].id, gift.ref.slice(7)); assert.deepEqual(album.items[0].gift, { kind: 'birthday', caption: '送你的生日礼物' }); assert.equal(album.items[0].conversationId, id);
  // 再打开一次：第二次问候不再送（已经送过了）。
  f.app.application.lastGreetingAt = 0;
  const again = (await f.post('/api/greeting', { sessionId: randomUUID() })).body;
  assert(again.greeting && !again.greeting.gift); assert.doesNotMatch(f.greetingSystem(), /画了一张画送给对方/);
  assert.equal(f.painter.requests.length, 1);
});

test('without the greeting the album still has it, without a conversation to go to', async t => {
  const f = await fixture(t, { memories: BIRTHDAY, extra: 'GREETING=off\n' });
  const gift = await f.waitGift(), album = (await f.get('/api/drawings')).body;
  assert.equal(album.total, 1); assert.equal(album.items[0].conversationId, null); assert.equal(album.items[0].messageId, 'gift_20261014'); assert.equal(album.items[0].gift.caption, '送你的生日礼物');
  assert.equal(album.items[0].id, gift.ref.slice(7));
});

test('a failed drawing is tried once more after a while, and then never again that day; nothing is said', async t => {
  // 启动时那一次就没过审核。
  const f = await fixture(t, { memories: BIRTHDAY, mode: 'moderation' });
  let gift = await f.waitGift(item => item?.status === 'failed');
  assert.equal(gift.attempts, 1); assert.match(gift.error, /审核/);
  await f.get('/api/connection'); await delay(200);
  assert.equal(f.painter.requests.length, 1, 'not again at once');
  f.clock += GIFT_LIMITS.retryMs + 60000; f.painter.control.mode = 'fail';
  await f.get('/api/connection'); gift = await f.waitGift(item => item?.attempts === 2 && item.status === 'failed');
  assert.equal(f.painter.requests.length, 2);
  f.clock += GIFT_LIMITS.retryMs * 3; f.painter.control.mode = 'ok';
  await f.get('/api/connection'); await f.get('/api/gift'); await delay(300);
  assert.equal(f.painter.requests.length, 2, 'two tries a day at most');
  assert.equal((await f.get('/api/gift')).body.gift, null);
  // 不在问候里提。
  const greeted = (await f.post('/api/greeting', { sessionId: randomUUID() })).body;
  assert(greeted.greeting && !greeted.greeting.gift); assert.doesNotMatch(f.greetingSystem(), /画了一张画送给对方/);
});

test('no picture on other days, on festivals, with the switch off, with drawing off, or where nothing can draw', async t => {
  const plain = await fixture(t, { at: '2026-10-13T09:00:00', memories: BIRTHDAY });
  await plain.get('/api/connection'); await delay(300); assert.equal(plain.painter.requests.length, 0, 'the day before');
  const festival = await fixture(t, { at: '2026-09-25T09:00:00' }); await festival.get('/api/connection'); await delay(300);
  assert.equal(festival.painter.requests.length, 0, 'the Mid-Autumn Festival');
  for (const extra of ['GIFTS=off\n', 'IMAGES=off\n']) {
    const off = await fixture(t, { memories: BIRTHDAY, extra }); await off.get('/api/connection'); await off.get('/api/gift'); await delay(300);
    assert.equal(off.painter.requests.length, 0, extra); assert.equal((await off.get('/api/gift')).body.gift, null);
  }
  const relay = await fixture(t, { memories: BIRTHDAY, drawing: false }); await relay.get('/api/connection'); await delay(200);
  const view = (await relay.get('/api/gift')).body; assert.equal(view.supported, false); assert.equal(view.gift, null);
  const connection = (await relay.get('/api/connection')).body; assert.equal(connection.drawingSupported, false); assert.equal(connection.gifts, true);
  // 设置：GIFTS 能在页面上改，config.env 里写 on/off。
  assert.equal((await relay.post('/api/settings', { changes: { GIFTS: 'off' } })).status, 200);
  assert.match(await readFile(relay.configPath, 'utf8'), /^GIFTS=off$/m); assert.equal((await relay.get('/api/connection')).body.gifts, false);
  assert.equal((await relay.post('/api/settings', { changes: { GIFTS: 'maybe' } })).status, 400);
});

test('her birthday and 100 days together are drawn too, in her demon way when she is a demon', async t => {
  const hers = await fixture(t, { at: '2026-12-28T10:00:00', extra: 'PERSONA=demon\n' });
  const gift = await hers.waitGift(); assert.equal(gift.kind, 'her-birthday'); assert.equal(gift.persona, 'demon'); assert.match(hers.painter.requests[0].prompt, /蜡笔/); assert.match(hers.painter.requests[0].prompt, /梅花/);
  // 认识满 100 天：最早那段对话的日子往后数 100 天。
  const anniversary = await fixture(t, { at: '2026-10-14T09:00:00', extra: 'GIFTS=off\n' }), id = randomUUID();
  const started = await anniversary.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '你好' }); assert.equal(started.status, 202); await anniversary.settle(id, 2);
  const first = new Date(); anniversary.clock = new Date(first.getFullYear(), first.getMonth(), first.getDate() + 100, 9).getTime();
  assert.equal((await anniversary.post('/api/settings', { changes: { GIFTS: 'on' } })).status, 200);
  await anniversary.get('/api/connection'); const made = await anniversary.waitGift();
  assert.equal(made.kind, 'anniversary'); assert.equal(made.occasion, 'days100'); assert.equal((await anniversary.get('/api/gift')).body.gift.caption, '认识满 100 天的礼物');
});

test('before an upgrade data/gifts.json is copied as it is, and the manifest names it without its content', async t => {
  const directory = await mkdtemp(path.join(root, 'gifts-backup-'));
  t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const target = path.join(directory, 'desktop'), backupDir = path.join(directory, 'backup');
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  const body = '{"version":1,"gifts":[{"date":"2026-10-14","kind":"birthday","status":"failed","prompt":"synthetic-gift-prompt"}]}\n';
  await writeFile(path.join(target, 'data', 'gifts.json'), body);
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['gifts.json']);
  assert.equal(await readFile(path.join(backupDir, 'gifts.json'), 'utf8'), body);
  assert.equal(JSON.stringify(manifest).includes('synthetic-gift-prompt'), false);
});
