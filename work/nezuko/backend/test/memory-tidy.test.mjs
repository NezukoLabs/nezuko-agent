import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { readConfig } from '../config.mjs';
import { signIn } from './auth-helper.mjs';
import { createMemoryStore, selectMemories, termsOf, relevanceOf, buildSystemContext } from '../memory.mjs';
import { createArchiveStore, backupMemory, listBackups, restoreBackup, parseTidy, tidyRequest, TIDY_LIMITS, TIDY_SYSTEM_PREFIX } from '../memory-tidy.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 记忆越用越准：“她记住了”的撤销（改之前的样子、按快照放回）、定期整理（核对、合并、归档、备份和恢复、一天一次）、挑相关的记忆。
// 全部在 test/tmp 下的独立目录里，只用本地模拟模型（memory-mock.mjs 的整理剧本）。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const temp = async t => { const dir = await mkdtemp(path.join(root, 'memory-tidy-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const DAY = 86400000, NOW = Date.parse('2026-10-14T20:00:00');
const item = (id, content, category = 'preference', extra = {}) => ({ id, content, category, origin: 'auto', source: null, createdAt: NOW - 30 * DAY, updatedAt: NOW - 10 * DAY, ...extra });
const seed = async (file, items) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify({ version: 1, items }, null, 2)); };
const fillers = (count, from = 0) => Array.from({ length: count }, (_, i) => item(`m1${String(from + i).padStart(7, '0')}`, `第${from + i}件不相干的小事：周末常去图书馆看书`, 'other', { updatedAt: NOW - i * DAY }));

async function fixture(t) {
  const directory = await mkdtemp(path.join(root, 'memory-tidy-app-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>memory tidy test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\nAUTO_SWITCH_MODEL=off\n`);
  const f = { directory, mock, configPath, memoryPath: path.join(store, 'memory.json') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.service = f.app.application; f.config = () => readConfig(configPath);
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.view = async id => (await f.get('/api/sessions/' + id)).body;
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count) => { const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message }); assert.equal(response.status, 202, JSON.stringify(response.body)); return { view: await f.settle(id, count), runId: response.body.runId }; };
  f.remembered = async runId => (await f.get('/api/memory/wait?runId=' + encodeURIComponent(runId))).body;
  f.tidies = () => mock.memoryRequests.filter(request => request.tidy);
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

// ---- 挑相关的记忆 ----
test('the words of a message: two-character words and English words, without time words, pronouns and everyday words', () => {
  const terms = termsOf('下周三要去杭州面试，有点紧张，想复习 Python 和 SQL');
  for (const word of ['杭州', '面试', '紧张', '复习', 'python', 'sql']) assert(terms.has(word), word);
  for (const word of ['下周', '周三', '有点', '要去']) assert(!terms.has(word), word);
  assert.equal(termsOf('你好呀').size, 0);
  assert.equal(termsOf('我喜欢什么呢').size, 0, 'everyday words do not count');
});
test('how related a memory is: three points for each shared word (up to five), and up to one for being recent', () => {
  const terms = termsOf('团子今天又把杯子打翻了');
  assert.equal(relevanceOf(item('m00000001', '养了一只叫团子的橘猫', 'relation', { updatedAt: NOW }), terms, NOW), 4);
  assert(Math.abs(relevanceOf(item('m00000002', '不太能吃辣', 'preference', { updatedAt: NOW - 30 * DAY }), terms, NOW) - 0.5) < 1e-9);
  const many = termsOf('杭州 面试 紧张 复习 python sql 团子');
  assert.equal(Math.floor(relevanceOf(item('m00000003', '杭州面试紧张复习 python sql 团子', 'event', { updatedAt: NOW - 3000 * DAY }), many, NOW)), 15, 'at most five words count');
});
test('selectMemories: all of them when they fit, newest first; past the limit identity always, then the related ones, then the newest', () => {
  // 放不下一条时还会接着试后面短一些的，所以“团子”这条写得比别的长，没有这句话时它排在最后、也塞不进剩下的字数。
  const items = [item('m00000001', '名字叫小葵', 'identity', { updatedAt: NOW - 200 * DAY }), item('m00000002', '养了一只叫团子的橘猫，每天晚上都要抱着它才睡得着', 'relation', { updatedAt: NOW - 90 * DAY }), ...fillers(40)];
  const all = selectMemories(items.slice(0, 2), { message: '你好', now: NOW });
  assert.equal(all.picked, false); assert.equal(all.omitted, 0); assert.match(all.lines[0], /团子/, 'newest first');
  const picked = selectMemories(items, { message: '团子今天又把杯子打翻了', limit: 600, now: NOW });
  assert.equal(picked.picked, true); assert(picked.used <= 600, String(picked.used)); assert(picked.omitted > 0);
  assert.equal(picked.lines.length + picked.omitted, items.length);
  assert(picked.lines.some(line => line.includes('名字叫小葵')), 'identity is always there, however old');
  assert(picked.lines.some(line => line.includes('团子')), 'the related one is there though it is old');
  assert(picked.lines.some(line => line.includes('第0件')) && !picked.lines.some(line => line.includes('第39件')), 'the rest by how recent');
  const days = picked.lines.map(line => line.match(/（(\d{4}-\d{2}-\d{2})/)[1]);
  assert.deepEqual(days, [...days].sort().reverse(), 'still newest first');
  const plain = selectMemories(items, { limit: 600, now: NOW });
  assert(plain.lines.some(line => line.includes('名字叫小葵')) && !plain.lines.some(line => line.includes('团子')), 'without a message only recency counts');
});
test('the system prompt picks by the message when the memories do not fit, and says so', async () => {
  const items = [item('m00000001', '名字叫小葵', 'identity', { updatedAt: NOW - 200 * DAY }), item('m00000002', '养了一只叫团子的橘猫', 'relation', { updatedAt: NOW - 90 * DAY }), ...fillers(100)];
  const context = await buildSystemContext({ store: { list: async () => items }, now: new Date(NOW), message: '团子今天又把杯子打翻了' });
  assert(context.includes('养了一只叫团子的橘猫') && context.includes('名字叫小葵'));
  assert.match(context, /（记忆比较多，这一轮按和这句话的相关程度挑了一部分，还有 \d+ 条没有列出。）/);
  const greeting = await buildSystemContext({ store: { list: async () => items }, now: new Date(NOW) });
  assert(!greeting.includes('团子') && greeting.includes('名字叫小葵'), 'without a message (the greeting): identity and the newest');
});

// ---- 撤销 ----
test('a change records how the memory was before; revise and restore take a forget or a change back', async t => {
  const dir = await temp(t), file = path.join(dir, 'memory.json');
  await seed(file, [item('m00000001', '喜欢草莓蛋糕'), item('m00000002', '10月9日有面试', 'event', { when: '2026-10-09', followUpOn: '2026-10-10' })]);
  const store = createMemoryStore(file);
  const changes = await store.apply([{ op: 'update', id: 'm00000002', content: '10月12日有面试', category: 'event', when: '2026-10-12', followUpOn: '2026-10-13' }], { at: NOW });
  assert.deepEqual(changes, [{ op: 'update', id: 'm00000002', content: '10月12日有面试', category: 'event', before: { content: '10月9日有面试', category: 'event', when: '2026-10-09', followUpOn: '2026-10-10' } }]);
  // “不对，忘掉”一次修改：内容和日子都回到原来的样子；“撤销”再放回修改后的样子。
  const reverted = await store.revise('m00000002', { content: '10月9日有面试', category: 'event', when: '2026-10-09', followUpOn: '2026-10-10' });
  assert.equal(reverted.item.content, '10月9日有面试'); assert.equal(reverted.item.when, '2026-10-09'); assert.equal(reverted.previous.when, '2026-10-12');
  const back = await store.restore(reverted.previous);
  assert.equal(back.item.content, '10月12日有面试'); assert.equal(back.item.followUpOn, '2026-10-13'); assert.equal(back.previous.content, '10月9日有面试');
  // “不对，忘掉”一条新记下的：删掉；“撤销”按快照放回，标识和时间都不变。
  const removed = await store.remove('m00000001');
  assert.equal((await store.list()).some(entry => entry.id === 'm00000001'), false);
  const again = await store.restore(removed);
  assert.equal(again.previous, null);
  const cake = (await store.list()).find(entry => entry.id === 'm00000001');
  assert.deepEqual([cake.content, cake.createdAt, cake.updatedAt], ['喜欢草莓蛋糕', removed.createdAt, removed.updatedAt]);
  // 和别的记忆一样、不完整、像敏感信息的都不放。
  await assert.rejects(store.restore({ ...removed, id: 'm00000009' }), error => error.status === 409);
  await assert.rejects(store.restore({ content: '没有标识' }), error => error.status === 400);
  await assert.rejects(store.restore({ ...removed, id: 'm00000010', content: '密码是 hunter2abc' }), error => error.status === 400);
  // 日子给 null 就是不要了；update 照旧只回改好的那条。
  const plain = await store.revise('m00000002', { when: null, followUpOn: null });
  assert.equal(plain.item.when, undefined); assert.equal(plain.item.followUpOn, undefined);
  assert.equal((await store.update('m00000002', { content: '10月12日有一场面试' })).content, '10月12日有一场面试');
});

// ---- 定期整理 ----
test('parseTidy takes merges, updates and archives of known memories, and drops what does not fit', () => {
  const items = [item('m00000001', '喜欢樱花'), item('m00000002', '最喜欢樱花'), item('m00000003', '住在杭州', 'identity'), item('m00000004', '10月9日有面试', 'event', { askedAt: NOW - 3 * DAY }), item('m00000005', '名字叫小葵', 'identity'), ...fillers(5)];
  const plan = parseTidy('好的：{"merge":[{"ids":["m00000001","m00000002"],"category":"preference","content":"最喜欢樱花"},{"ids":["m00000005"],"content":"只有一条"},{"ids":["m00000001","m10000000"],"content":"用过了"},{"ids":["m00000003","m99999999"],"content":"不认识"}],"update":[{"id":"m00000003","category":"identity","content":"住在上海（以前住杭州）"},{"id":"m99999999","content":"不认识"},{"id":"m10000001","content":"第1件不相干的小事：周末常去图书馆看书"}],"archive":[{"id":"m00000004","reason":"已经问过"},{"id":"m00000005","reason":"不是近况安排"}]} 就这些。', items);
  assert.deepEqual(plan, { merge: [{ ids: ['m00000001', 'm00000002'], content: '最喜欢樱花', category: 'preference' }], update: [{ id: 'm00000003', content: '住在上海（以前住杭州）', category: 'identity' }], archive: [{ id: 'm00000004', reason: '已经问过' }] });
  assert.equal(parseTidy('{"merge":[],"update":[{"id":"m00000003","content":"住在上海"}],"archive":[]', items).update.length, 1, 'a missing closing brace is tolerated');
  const events = Array.from({ length: 10 }, (_, i) => item(`m2${String(i).padStart(7, '0')}`, `第${i}件事`, 'event'));
  assert.deepEqual(parseTidy(JSON.stringify({ archive: events.map(entry => ({ id: entry.id })) }), events), { merge: [], update: [], archive: [] }, 'touching too many at once: nothing');
  assert.deepEqual(parseTidy('整理好了（这不是 JSON）。', items), { merge: [], update: [], archive: [] });
  const request = tidyRequest([item('m00000004', '10月9日有面试', 'event', { when: '2026-10-09', followUpOn: '2026-10-10', askedAt: NOW }), item('m00000006', '喜欢樱花', 'preference', { origin: 'manual' })], new Date(NOW));
  assert(request.systemPrompt.startsWith(TIDY_SYSTEM_PREFIX));
  assert.match(request.prompt, /"id":"m00000004","category":"event","content":"10月9日有面试","updated":"2026-10-04","when":"2026-10-09","followUpOn":"2026-10-10","asked":"已经问过"/);
  assert.match(request.prompt, /"origin":"用户手动添加"/);
  assert(!/祢豆子是一个|月下小屋|鬼时期|口头禅/.test(request.systemPrompt.replace('祢豆子（一个陪伴型的聊天伙伴）', '')), 'a neutral prompt, without her persona');
});
test('store.tidy merges into the newest one, updates, moves past events to the archive, and skips what changed meanwhile', async t => {
  const dir = await temp(t), file = path.join(dir, 'memory.json'), archive = createArchiveStore(path.join(dir, 'memory-archive.json'));
  await seed(file, [
    item('m00000001', '喜欢樱花', 'preference', { createdAt: NOW - 50 * DAY, updatedAt: NOW - 40 * DAY, source: { conversationId: 'c_old_cherry_000001' } }),
    item('m00000002', '最喜欢樱花', 'preference', { createdAt: NOW - 5 * DAY, updatedAt: NOW - 5 * DAY, source: { conversationId: 'c_new_cherry_000001' } }),
    item('m00000003', '住在杭州', 'identity'), item('m00000004', '10月9日有面试', 'event', { when: '2026-10-09', followUpOn: '2026-10-10', askedAt: NOW - 4 * DAY }),
    item('m00000005', '名字叫小葵', 'identity'), ...fillers(5),
  ]);
  const store = createMemoryStore(file);
  const done = await store.tidy({ merge: [{ ids: ['m00000001', 'm00000002'], content: '最喜欢樱花', category: 'preference' }], update: [{ id: 'm00000003', content: '住在上海', category: 'identity' }], archive: [{ id: 'm00000004', reason: '已经问过' }, { id: 'm00000005' }] }, { archive, at: NOW });
  assert.deepEqual(done.merged, [{ id: 'm00000002', content: '最喜欢樱花', from: ['喜欢樱花', '最喜欢樱花'] }]);
  assert.deepEqual(done.updated, [{ id: 'm00000003', content: '住在上海', before: '住在杭州' }]);
  assert.deepEqual(done.archived.map(entry => entry.id), ['m00000004'], 'only events are archived');
  const list = await store.list(), kept = list.find(entry => entry.id === 'm00000002');
  assert.deepEqual(list.map(entry => entry.id).filter(id => !id.startsWith('m1')).sort(), ['m00000002', 'm00000003', 'm00000005']);
  assert.deepEqual([kept.createdAt, kept.updatedAt, kept.source.conversationId], [NOW - 50 * DAY, NOW, 'c_new_cherry_000001'], 'the newest keeps its id and source, from the earliest time');
  const archived = await archive.list();
  assert.equal(archived.length, 1); assert.deepEqual([archived[0].id, archived[0].reason, archived[0].archivedAt, archived[0].when, archived[0].content], ['m00000004', '已经问过', NOW, '2026-10-09', '10月9日有面试']);
  // 整理期间被删了、内容和别的记忆撞了的跳过；什么都没做时文件不动。
  assert.deepEqual(await store.tidy({ merge: [{ ids: ['m00000001', 'm00000002'], content: '樱花' }], update: [{ id: 'm00000003', content: '名字叫小葵' }], archive: [] }, { archive, at: NOW }), { merged: [], updated: [], archived: [] });
  // 一次拿走太多：整个不做。
  const events = Array.from({ length: 8 }, (_, i) => item(`m3${String(i).padStart(7, '0')}`, `第${i}件过去的事`, 'event'));
  await seed(file, events);
  assert.deepEqual(await store.tidy({ merge: [], update: [], archive: events.map(entry => ({ id: entry.id })) }, { archive, at: NOW, maxShare: 0.6 }), { merged: [], updated: [], archived: [] });
  assert.equal((await store.list()).length, 8); assert.equal((await archive.list()).length, 1);
});
test('backups: the latest five are kept, listed newest first with their counts; restoring one backs up the current memory first', async t => {
  const dir = await temp(t), file = path.join(dir, 'memory.json'), archiveFile = path.join(dir, 'memory-archive.json'), backups = path.join(dir, 'memory-backups');
  const store = createMemoryStore(file), archive = createArchiveStore(archiveFile);
  for (let n = 1; n <= 7; n++) { await seed(file, fillers(n)); await backupMemory({ dir: backups, memoryFile: file, archiveFile, at: NOW + n * 1000 }); }
  const list = await listBackups(backups);
  assert.equal(list.length, TIDY_LIMITS.backups); assert.deepEqual(list.map(entry => entry.count), [7, 6, 5, 4, 3]); assert.equal(list[0].at, NOW + 7000);
  await archive.replace([{ id: 'm00000099', content: '10月9日有面试', category: 'event', archivedAt: NOW }]);
  const name = await backupMemory({ dir: backups, memoryFile: file, archiveFile, at: NOW + 8000 });
  await seed(file, []); await archive.replace([]);
  const saved = await restoreBackup({ dir: backups, name, store, archive, at: NOW + 9000 });
  assert.equal((await store.list()).length, 7); assert.equal((await archive.list())[0].content, '10月9日有面试');
  const after = await listBackups(backups);
  assert.deepEqual([after[0].name, after[0].count], [saved, 0], 'what was there just before is backed up too');
  await assert.rejects(restoreBackup({ dir: backups, name: '../memory', store, archive }), error => error.status === 404);
  await assert.rejects(restoreBackup({ dir: backups, name: '20200101-000000', store, archive }), error => error.status === 404);
  // 同一秒里两份也不重名。
  const first = await backupMemory({ dir: backups, memoryFile: file, archiveFile, at: NOW + 20000 }), second = await backupMemory({ dir: backups, memoryFile: file, archiveFile, at: NOW + 20000 });
  assert.notEqual(first, second);
});

// ---- 应用里 ----
test('a turn that adds or changes a memory reports it (a change with its before); the memory routes forget it and put it back', async t => {
  const f = await fixture(t), id = randomUUID();
  const first = await f.say(id, '记住：喜欢草莓蛋糕', 2);
  const added = (await f.remembered(first.runId)).changes[0];
  assert.deepEqual([added.op, added.content, typeof added.id], ['add', '喜欢草莓蛋糕', 'string']);
  const forgot = await f.post('/api/memory/delete', { id: added.id });
  assert.equal(forgot.status, 200); assert.equal(forgot.body.removed.content, '喜欢草莓蛋糕'); assert.equal(forgot.body.items.length, 0);
  const undone = await f.post('/api/memory/restore', { item: forgot.body.removed });
  assert.equal(undone.status, 200); assert.equal(undone.body.restored.id, added.id); assert.equal(undone.body.previous, null); assert.deepEqual(undone.body.items.map(entry => entry.id), [added.id]);
  const second = await f.say(id, 'MEMORY_UPDATE:喜欢芒果蛋糕', 4);
  const changed = (await f.remembered(second.runId)).changes[0];
  assert.deepEqual([changed.op, changed.content, changed.before], ['update', '喜欢芒果蛋糕', { content: '喜欢草莓蛋糕', category: 'other' }]);
  assert.deepEqual((await f.view(id)).messages[3].memory.changes[0].before, { content: '喜欢草莓蛋糕', category: 'other' }, 'the note under the reply keeps it');
  const reverted = await f.post('/api/memory/update', { id: changed.id, content: changed.before.content, category: changed.before.category, when: null, followUpOn: null });
  assert.equal(reverted.body.previous.content, '喜欢芒果蛋糕'); assert.equal(reverted.body.items[0].content, '喜欢草莓蛋糕');
  const redone = await f.post('/api/memory/restore', { item: reverted.body.previous });
  assert.equal(redone.body.items[0].content, '喜欢芒果蛋糕'); assert.equal(redone.body.previous.content, '喜欢草莓蛋糕');
  assert.equal((await f.post('/api/memory/restore', { item: { content: '没有标识' } })).status, 400);
});
test('the chat picks the memories related to what was just said when they do not all fit', async t => {
  const f = await fixture(t), id = randomUUID();
  await seed(f.memoryPath, [item('m00000001', '名字叫小葵', 'identity', { updatedAt: Date.now() - 200 * DAY }), item('m00000002', '养了一只叫团子的橘猫', 'relation', { updatedAt: Date.now() - 90 * DAY }), ...fillers(100).map(entry => ({ ...entry, updatedAt: Date.now() - (NOW - entry.updatedAt) }))]);
  await f.say(id, '团子今天又把杯子打翻了', 2);
  const system = f.mock.requests.filter(request => !request.summary).at(-1).payload.input[0].content;
  assert(system.includes('养了一只叫团子的橘猫') && system.includes('名字叫小葵'), 'the related one and identity');
  assert.match(system, /按和这句话的相关程度挑了一部分，还有 \d+ 条没有列出/);
  const view = (await f.get('/api/memory')).body;
  assert(view.prompt.omitted > 0 && view.prompt.chars <= 3000, JSON.stringify(view.prompt));
});
test('the daily tidy: a neutral request with the main model, a backup first, merges, updates and archives; once a day; the memory page can restore the backup', async t => {
  const f = await fixture(t), now = Date.now();
  const memories = [
    item('m00000001', '喜欢樱花', 'preference', { updatedAt: now - 20 * DAY }), item('m00000002', '喜欢樱花（重复）', 'preference', { updatedAt: now - 2 * DAY }),
    item('m00000003', '旧：住在上海', 'identity'), item('m00000004', '10月9日有面试', 'event', { when: '2026-10-09', followUpOn: '2026-10-10', askedAt: now - 3 * DAY }),
    ...fillers(10).map(entry => ({ ...entry, updatedAt: now - DAY })),
  ];
  await seed(f.memoryPath, memories);
  const config = await f.config();
  const result = await f.service.tidyMemories({ config });
  assert.equal(result.tidied, true, JSON.stringify(result));
  assert.deepEqual({ ...result.result, backup: typeof result.result.backup }, { merged: 1, updated: 1, archived: 1, before: 14, backup: 'string' });
  const request = f.tidies().at(-1);
  assert(request.system.startsWith(TIDY_SYSTEM_PREFIX)); assert.equal(request.model, 'gpt-6-astra', 'the main model, as set');
  assert(!request.system.includes('月下小屋'), 'not in her persona');
  let view = (await f.get('/api/memory')).body;
  assert.equal(view.items.length, 12); assert(view.items.some(entry => entry.content === '住在上海') && !view.items.some(entry => entry.content.includes('（重复）')));
  assert.deepEqual(view.archive.map(entry => [entry.content, entry.when]), [['10月9日有面试', '2026-10-09']]);
  assert.deepEqual([view.tidy.result.merged, view.tidy.result.updated, view.tidy.result.archived], [1, 1, 1]); assert.equal(view.backups.length, 1); assert.equal(view.backups[0].count, 14);
  // 一天一次。
  assert.equal((await f.service.tidyMemories({ config })).reason, 'today'); assert.equal(f.tidies().length, 1);
  // 恢复到整理之前：现在的记忆先备份一份。
  const restored = await f.post('/api/memory/restore-backup', { name: view.backups[0].name });
  assert.equal(restored.status, 200, JSON.stringify(restored.body)); assert.equal(restored.body.items.length, 14); assert.equal(restored.body.archive.length, 0); assert.equal(restored.body.backups.length, 2);
  assert.equal((await f.post('/api/memory/restore-backup', { name: '../memory' })).status, 404);
  // 清空全部记忆时，归档和备份一起清掉。
  await f.service.tidyMemories({ config, force: true });
  view = (await f.post('/api/memory/clear', { all: true })).body;
  assert.deepEqual([view.items.length, view.archive.length, view.backups.length], [0, 0, 0]);
});
test('the tidy waits until it is quiet after a turn, or comes right after it when there are many memories; too few, a failure or memory off: no tidy', async t => {
  const f = await fixture(t), id = randomUUID(), config = await f.config();
  await seed(f.memoryPath, fillers(5));
  assert.equal((await f.service.tidyMemories({ config })).reason, 'few');
  await seed(f.memoryPath, [item('m00000001', 'TIDY_FAIL'), ...fillers(13)]);
  assert.equal((await f.service.tidyMemories({ config })).reason, 'failed');
  assert.equal((await f.service.tidyMemories({ config })).reason, 'busy', 'not again within an hour of a failure');
  f.service.tidyFailedAt = 0;
  await seed(f.memoryPath, [item('m00000001', '喜欢樱花'), item('m00000002', '喜欢樱花（重复）'), ...fillers(13)]);
  assert.equal((await f.service.tidyMemories({ config: { ...config, memory: false } })).reason, 'off');
  // 安静下来以后：这里把等待改短。
  f.service.tidyIdleMs = 150;
  await f.say(id, '今天好累', 2);
  for (let n = 0; n < 200 && !f.tidies().some(request => request.outcome === 'ok'); n++) await delay(25);
  assert(f.tidies().some(request => request.outcome === 'ok'), 'tidied once it was quiet');
  for (let n = 0; n < 100 && !(await f.get('/api/memory')).body.tidy; n++) await delay(25);
  const done = f.tidies().length;
  await f.say(id, '还在吗', 4); await delay(400);
  assert.equal(f.tidies().length, done, 'once a day');
  // 记忆很多时（soonItems 条以上）不等安静：这一轮说完就整理（换一个服务，今天还没整理过）。
  const g = await fixture(t), other = randomUUID();
  await seed(g.memoryPath, [item('m00000001', '喜欢樱花'), item('m00000002', '喜欢樱花（重复）'), ...fillers(TIDY_LIMITS.soonItems)]);
  await g.say(other, '你好', 2);
  for (let n = 0; n < 200 && !g.tidies().length; n++) await delay(25);
  assert.equal(g.tidies().length, 1, 'tidied right after the turn');
});
