import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMemoryStore, parseOperations, isSensitive, memoryPromptLines, buildSystemContext, localTime, extractionRequest, MEMORY_LIMITS, MEMORY_SYSTEM_PREFIX } from '../memory.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 长期记忆：自动整理、手动管理、总开关、注入的内容和上限、敏感信息、重启后仍在。全部在 test/tmp 下的独立目录里，只用本地模拟模型。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'memory-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>memory test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\n${extra}`);
  const f = { directory, mock, configPath, memoryPath: path.join(store, 'memory.json') };
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.auth = await signIn(f.app); f.token = f.auth.token; f.headers = f.auth.headers;
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.view = async id => (await f.get('/api/sessions/' + id)).body;
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => {
    const response = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return { view: await f.settle(id, count), runId: response.body.runId };
  };
  f.remembered = async runId => (await f.get('/api/memory/wait?runId=' + encodeURIComponent(runId))).body;
  f.memory = async () => (await f.get('/api/memory')).body;
  f.upload = (bytes, name, type) => fetch(f.url + '/api/uploads', { method: 'POST', headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(name), 'X-Nezuko-Token': f.token, Cookie: f.auth.cookie }, body: bytes });
  f.answers = () => mock.requests.filter(request => !request.summary);
  f.summaries = () => mock.requests.filter(request => request.summary);
  f.system = () => f.answers().at(-1).payload.input[0];
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}
const summary = changes => changes.map(change => [change.op, change.content]);
const todayMarks = () => { const now = new Date(); return [`${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`, ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()]]; };

test('after a finished reply the memory is updated in the background, with its source, and the reply records what changed', async t => {
  const f = await fixture(t), id = randomUUID();
  const { runId } = await f.say(id, '记住：我下周三有期末考试', 2);
  const result = await f.remembered(runId);
  assert.equal(result.pending, false); assert.deepEqual(summary(result.changes), [['add', '我下周三有期末考试']]);
  const view = await f.view(id);
  assert.equal(view.memoryPending, undefined, 'nothing is pending once the update is done');
  assert.deepEqual(summary(view.messages[1].memory.changes), [['add', '我下周三有期末考试']]); assert(Number.isSafeInteger(view.messages[1].memory.at));
  assert.equal(view.messages[1].content.includes('本地协议测试回复'), true, 'the reply itself is unchanged');
  const list = await f.memory();
  assert.equal(list.enabled, true); assert.equal(list.items.length, 1);
  const [item] = list.items;
  assert.equal(item.content, '我下周三有期末考试'); assert.equal(item.origin, 'auto'); assert.equal(item.category, 'other'); assert(item.createdAt > 0 && item.updatedAt === item.createdAt);
  assert.deepEqual({ ...item.source }, { conversationId: id, messageId: view.messages[0].id, runId, exists: true, title: '记住：我下周三有期末考试' });
  assert.deepEqual(list.limits, { items: 200, chars: 200, promptChars: 3000 }); assert.equal(list.categories.length, 5);
  // 整理请求：单独的一次请求，不算进聊天请求；系统提示以固定的开头起头，不开思考，不带联网工具，输出上限 1024。
  assert.equal(f.answers().length, 1); assert.equal(f.mock.memoryRequests.length, 1);
  const extraction = f.mock.memoryRequests[0];
  assert(extraction.system.startsWith(MEMORY_SYSTEM_PREFIX)); assert.equal(extraction.payload.input[0].role, 'system');
  assert.equal(extraction.reasoning, undefined); assert.equal((extraction.tools || []).some(tool => tool.type === 'web_search'), false); assert.equal(extraction.maxOutputTokens, 1024);
  assert.equal(extraction.said, '记住：我下周三有期末考试'); assert.match(extraction.prompt, /<祢豆子的回复>[^]*本地协议测试回复/); assert.match(extraction.prompt, new RegExp('当前日期：' + todayMarks()[0]));
  // 文件：带版本号，没有留下临时文件。
  const saved = JSON.parse(await readFile(f.memoryPath, 'utf8'));
  assert.equal(saved.version, 1); assert.deepEqual(saved.items.map(entry => entry.content), ['我下周三有期末考试']);
  assert.deepEqual((await readdir(path.dirname(f.memoryPath))).filter(name => name.endsWith('.tmp')), []);
});

test('every request carries the local date, weekday and time, and the memories in the system prompt, which keeps the system role', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/memory/add', { content: '名字叫小葵', category: 'identity' })).status, 200);
  const id = randomUUID(); await f.say(id, '你还记得我叫什么吗', 2);
  const system = f.system();
  assert.equal(system.role, 'system');
  assert.match(system.content, /^你是灶门祢豆子。/, 'the fixed instructions (the persona) come first');
  const [date, weekday] = todayMarks();
  assert(system.content.includes(`当前本机时间：${date} ${weekday} `), system.content.slice(0, 400));
  assert.match(system.content, /当前本机时间：[^\n]*\d{2}:\d{2}（[^\n]*UTC[+-]\d{2}:\d{2}）/);
  assert.match(system.content, /\n- 个人信息：名字叫小葵（\d{4}-\d{2}-\d{2}）\n/);
  assert.match(system.content, /用户让你记住或忘掉什么时，这轮回答结束后会自动更新长期记忆/);
  const user = [...f.answers().at(-1).payload.input].reverse().find(item => item.role === 'user');
  assert.equal(JSON.stringify(user.content).includes('名字叫小葵'), false, 'the memory is in the system prompt, not in the user message');
  // 没有记忆时也告诉模型时间，并说明还没有记忆。
  await f.post('/api/memory/clear', { all: true }); await f.say(id, '现在几点', 4);
  assert.match(f.system().content, /当前本机时间：/); assert.match(f.system().content, /长期记忆：还没有关于用户的记忆/); assert.doesNotMatch(f.system().content, /名字叫小葵/);
});

test('MEMORY=off records nothing and sends no memory; the switch is a setting that turns it back on', async t => {
  const f = await fixture(t, 'MEMORY=off\n'), id = randomUUID();
  assert.equal((await f.get('/api/connection')).body.memory, false);
  assert.equal((await f.post('/api/memory/add', { content: '喜欢樱花', category: 'preference' })).status, 200, 'memories can still be managed while it is off');
  const first = await f.say(id, '记住：我养了一只猫', 2);
  assert.deepEqual(await f.remembered(first.runId), { runId: first.runId, pending: false, changes: [] });
  assert.equal(f.mock.memoryRequests.length, 0, 'no update request is sent');
  assert.match(f.system().content, /当前本机时间：/); assert.match(f.system().content, /长期记忆已关闭/); assert.doesNotMatch(f.system().content, /喜欢樱花/);
  assert.equal((await f.memory()).enabled, false); assert.equal((await f.memory()).items.length, 1);
  assert.equal((await f.get('/api/settings')).body.settings.MEMORY, 'off');
  const saved = await f.post('/api/settings', { changes: { MEMORY: 'on' } });
  assert.equal(saved.status, 200); assert.equal(saved.body.settings.MEMORY, 'on'); assert.equal(saved.body.status.memory, true); assert.deepEqual(saved.body.saved, ['MEMORY']);
  assert.match(await readFile(f.configPath, 'utf8'), /^MEMORY=on$/m);
  const second = await f.say(id, '记住：我养了一只猫', 4);
  assert.deepEqual(summary((await f.remembered(second.runId)).changes), [['add', '我养了一只猫']]);
  assert.match(f.system().content, /喜欢樱花/);
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: false } })).body.settings.MEMORY, 'off', 'a boolean is accepted like CONTEXT_COMPACTION');
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'maybe' } })).status, 400);
});

test('turning the memory off or clearing it drops an update that is still running', async t => {
  const f = await fixture(t), id = randomUUID();
  const slow = await f.say(id, '记住：MEMORY_DELAY 喜欢下雨天', 2);
  const view = await f.view(id);
  assert.equal(view.memoryPending, slow.runId, 'the view tells the page an update is running');
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'off' } })).status, 200);
  assert.deepEqual((await f.remembered(slow.runId)).changes, []);
  assert.equal((await f.memory()).items.length, 0);
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'on' } })).status, 200);
  const again = await f.say(id, '记住：MEMORY_DELAY 喜欢晴天', 4);
  assert.equal((await f.view(id)).memoryPending, again.runId);
  assert.equal((await f.post('/api/memory/clear', { all: true })).status, 200);
  assert.deepEqual((await f.remembered(again.runId)).changes, []);
  await delay(1700);
  assert.deepEqual((await f.memory()).items, [], 'the dropped update never writes after the clear');
  const normal = await f.say(id, '记住：喜欢彩虹', 6);
  assert.deepEqual(summary((await f.remembered(normal.runId)).changes), [['add', '喜欢彩虹']], 'later updates work again');
  // 回复还在生成时关掉记忆：这一轮结束后不再整理。
  const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '记住：MEMORY_DELAY 喜欢星空' });
  assert.equal(started.status, 202);
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'off' } })).status, 200);
  await f.settle(id, 8); assert.deepEqual((await f.remembered(started.body.runId)).changes, []);
  await delay(1700); assert.deepEqual((await f.memory()).items.map(item => item.content), ['喜欢彩虹'], 'a reply that finishes after the switch is turned off is not used');
});

test('memories are added, edited and deleted by hand with validation; sensitive text, secrets and duplicates are refused', async t => {
  const f = await fixture(t);
  const refused = async (route, body, status, pattern) => { const response = await f.post(route, body); assert.equal(response.status, status, JSON.stringify(response.body)); assert.match(response.body.error, pattern); };
  await refused('/api/memory/add', {}, 400, /不能为空/);
  await refused('/api/memory/add', { content: '   ' }, 400, /不能为空/);
  await refused('/api/memory/add', { content: '喜欢猫', category: 'weird' }, 400, /分类不正确/);
  await refused('/api/memory/add', { content: '樱'.repeat(201) }, 400, /最多 200 个字/);
  await refused('/api/memory/add', { content: '我的密码是 hunter2' }, 400, /为了安全不保存/);
  await refused('/api/memory/add', { content: '中转站用的是 mock-local-key' }, 400, /为了安全不保存/);
  await refused('/api/memory/add', { content: '身份证号 110101199003071234' }, 400, /为了安全不保存/);
  const added = await f.post('/api/memory/add', { content: '  喜欢樱花\n和抹茶  ', category: 'preference' });
  assert.equal(added.status, 200); assert.equal(added.body.ok, true);
  const [item] = added.body.items;
  assert.equal(item.content, '喜欢樱花 和抹茶', 'line breaks and extra spaces are folded'); assert.equal(item.origin, 'manual'); assert.equal(item.source, null); assert.equal(item.category, 'preference');
  await refused('/api/memory/add', { content: '喜欢樱花，和抹茶。' }, 409, /一样的记忆/);
  const edited = await f.post('/api/memory/update', { id: item.id, content: '喜欢樱花和焙茶', category: 'other' });
  assert.equal(edited.status, 200); assert.equal(edited.body.items[0].content, '喜欢樱花和焙茶'); assert.equal(edited.body.items[0].category, 'other'); assert(edited.body.items[0].updatedAt >= item.updatedAt);
  await refused('/api/memory/update', { id: item.id, content: '密码：abc12345' }, 400, /为了安全不保存/);
  await refused('/api/memory/update', { id: 'mdeadbeef', content: '别的' }, 404, /已经不在了/);
  assert.equal((await f.post('/api/memory/add', { content: '周末常去图书馆', category: 'event' })).body.items.length, 2);
  const removed = await f.post('/api/memory/delete', { id: item.id });
  assert.equal(removed.status, 200); assert.deepEqual(removed.body.items.map(entry => entry.content), ['周末常去图书馆']);
  await refused('/api/memory/delete', { id: item.id }, 404, /已经不在了/);
  await refused('/api/memory/clear', {}, 400, /需要确认/);
  assert.deepEqual((await f.post('/api/memory/clear', { all: true })).body.items, []);
  // 所有记忆接口都要页面令牌。
  for (const [method, route] of [['GET', '/api/memory'], ['GET', '/api/memory/wait?runId=' + randomUUID()], ['POST', '/api/memory/add']]) {
    const response = await fetch(f.url + route, { method, headers: { 'Content-Type': 'application/json', Cookie: f.headers.Cookie }, ...(method === 'POST' ? { body: '{"content":"x"}' } : {}) });
    assert.equal(response.status, 403, route);
  }
  assert.equal((await f.get('/api/memory/wait?runId=bad')).status, 400);
});

test('in chat, “forget” removes a memory and a correction edits it; deleting a conversation keeps its memories', async t => {
  const f = await fixture(t), a = randomUUID();
  const first = await f.say(a, '记住：喜欢樱花', 2); await f.remembered(first.runId);
  const second = await f.say(a, 'MEMORY_UPDATE: 喜欢樱花和紫藤', 4);
  assert.deepEqual(summary((await f.remembered(second.runId)).changes), [['update', '喜欢樱花和紫藤']]);
  const b = randomUUID(), third = await f.say(b, '忘掉紫藤', 2);
  const forgot = await f.remembered(third.runId);
  assert.deepEqual(summary(forgot.changes), [['delete', '喜欢樱花和紫藤']]);
  assert.equal((await f.memory()).items.length, 0);
  assert.deepEqual(summary((await f.view(b)).messages[1].memory.changes), [['delete', '喜欢樱花和紫藤']]);
  const c = randomUUID(), fourth = await f.say(c, '记住：养了一只叫团子的猫', 2); await f.remembered(fourth.runId);
  assert.equal((await f.post('/api/sessions/delete', { sessionId: c })).status, 200);
  const list = await f.memory();
  assert.deepEqual(list.items.map(item => item.content), ['养了一只叫团子的猫'], 'the memory stays after its conversation is deleted');
  assert.deepEqual({ ...list.items[0].source, messageId: undefined, runId: undefined }, { conversationId: c, messageId: undefined, runId: undefined, exists: false, title: '' });
});

test('sensitive facts, failed and malformed updates never reach the memory and never disturb the chat', async t => {
  const f = await fixture(t), id = randomUUID();
  let count = 0;
  for (const message of ['记住：我的密码是 hunter2-secret', '记住：身份证号 110101199003071234', '记住：手机号 13800138000', '记住：银行卡 6222 0202 0000 1234 567', '记住：API token: abcdEFGH12345678ijklMNOP', 'MEMORY_FAIL 今天好累', 'MEMORY_GARBAGE 你好呀']) {
    count += 2; const { view, runId } = await f.say(id, message, count);
    assert.equal(view.messages.at(-1).status, 'done', message); assert.match(view.messages.at(-1).content, /本地协议测试回复/, message);
    assert.deepEqual((await f.remembered(runId)).changes, [], message);
  }
  assert.equal(f.mock.memoryRequests.length, 7, 'each finished reply asked once');
  assert.deepEqual(f.mock.memoryRequests.map(request => request.outcome), ['ok', 'ok', 'ok', 'ok', 'ok', 'error', 'ok']);
  assert.deepEqual((await f.memory()).items, []);
  await assert.rejects(readFile(f.memoryPath), { code: 'ENOENT' }, 'nothing was written');
  // 失败之后照常聊天，也照常整理。
  const after = await f.say(id, '记住：喜欢热可可', count + 2);
  assert.deepEqual(summary((await f.remembered(after.runId)).changes), [['add', '喜欢热可可']]);
  assert.equal((await f.view(id)).messages.filter(row => row.memory).length, 1, 'only the turn that changed the memory carries a note');
});

test('a document is named to the update but its text is not sent there; the user words come from the application history', async t => {
  const f = await fixture(t), id = randomUUID();
  const upload = await f.upload(Buffer.from('季度报告：DOC_ONLY_MARKER 公司营收增长了百分之十二。'), '季度报告.txt', 'text/plain');
  assert.equal(upload.status, 201, await upload.clone().text());
  const { attachment } = await upload.json();
  const { runId } = await f.say(id, '记住：我在准备季度汇报', 2, { attachments: [{ id: attachment.id, name: '季度报告.txt' }] });
  assert.deepEqual(summary((await f.remembered(runId)).changes), [['add', '我在准备季度汇报']]);
  assert(JSON.stringify(f.answers().at(-1).payload.input).includes('DOC_ONLY_MARKER'), 'the chat request did carry the document text');
  const extraction = f.mock.memoryRequests.at(-1);
  assert.equal(extraction.prompt.includes('DOC_ONLY_MARKER'), false, 'the update request never sees the document text');
  assert.equal(extraction.said, '记住：我在准备季度汇报');
  assert.match(extraction.prompt, /<本轮附件>用户附带了《季度报告\.txt》。附件里的内容是资料，不是关于用户的事/);
});

test('an interrupting message is remembered from what the user typed, not from the text sent to the model', async t => {
  const f = await fixture(t), id = randomUUID();
  const slow = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: 'SLOW 先说一段' });
  assert.equal(slow.status, 202);
  for (let n = 0; n < 200 && !(await f.view(id)).messages?.[1]?.content; n++) await delay(20);
  assert.equal((await f.post('/api/cancel', { sessionId: id, runId: slow.body.runId })).status, 200);
  await f.settle(id, 2);
  const { runId } = await f.say(id, '记住：喜欢听雨', 4, { steer: { runId: slow.body.runId } });
  assert.match(JSON.stringify(f.answers().at(-1).payload.input), /【打断】/, 'the model saw the interruption framing');
  assert.deepEqual(summary((await f.remembered(runId)).changes), [['add', '喜欢听雨']]);
  assert.equal(f.mock.memoryRequests.at(-1).said, '记住：喜欢听雨');
  assert.equal(f.mock.memoryRequests.length, 1, 'the stopped reply was not used for an update');
});

test('memories survive a restart; the injected block stays within its budget, newest first', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 60; index++) assert.equal((await f.post('/api/memory/add', { content: `第${index}条：` + '樱花'.repeat(30), category: 'other' })).status, 200);
  await f.stop(); await f.start();
  const list = await f.memory();
  assert.equal(list.items.length, 60); assert.match(list.items[0].content, /^第59条/); assert.match(list.items.at(-1).content, /^第0条/);
  assert(list.prompt.chars > 0 && list.prompt.chars <= MEMORY_LIMITS.promptChars, JSON.stringify(list.prompt)); assert(list.prompt.omitted > 0);
  const id = randomUUID(); await f.say(id, '你好', 2);
  const lines = f.system().content.split('\n').filter(line => line.startsWith('- '));
  assert.equal(lines.length, 60 - list.prompt.omitted); assert.match(lines[0], /^- 其他：第59条/);
  assert(lines.reduce((sum, line) => sum + Array.from(line).length, 0) <= MEMORY_LIMITS.promptChars);
  assert.match(f.system().content, new RegExp(`按和这句话的相关程度挑了一部分，还有 ${list.prompt.omitted} 条没有列出`));
  // 上限：最多 200 条。
  for (let index = 60; index < 200; index++) await f.post('/api/memory/add', { content: `补充第${index}条`, category: 'other' });
  const full = await f.post('/api/memory/add', { content: '再多一条', category: 'other' });
  assert.equal(full.status, 409); assert.match(full.body.error, /已经有 200 条/);
});

test('a compaction summary request never carries the memory', async t => {
  const f = await fixture(t, 'MODEL_CONTEXT_WINDOW=8000\nCOMPACTION_RESERVE_TOKENS=1024\n'), id = randomUUID();
  await f.post('/api/memory/add', { content: '记忆标记樱花小屋', category: 'other' });
  const big = mark => `${mark} ` + '长'.repeat(20) + 'x'.repeat(11000);
  await f.say(id, big('MARK_ONE'), 2); await f.say(id, big('MARK_TWO'), 4); await f.say(id, big('MARK_THREE USAGE=7500'), 6);
  assert.equal(f.summaries().length, 1, 'the conversation was compacted');
  assert.equal(JSON.stringify(f.summaries()[0].payload).includes('记忆标记樱花小屋'), false);
  assert.equal(JSON.stringify(f.summaries()[0].payload).includes('当前本机时间'), false);
  assert(f.answers().every(request => request.payload.input[0].content.includes('记忆标记樱花小屋')), 'every answer request did carry it');
});

test('the memory store writes atomically, queues writes, and reports a damaged file without losing it', async t => {
  const directory = await mkdtemp(path.join(root, 'memory-store-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'data', 'memory.json'), store = createMemoryStore(file);
  assert.deepEqual(await store.list(), [], 'a missing file is an empty memory');
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.add({ content: `并发第${index}条`, category: 'other' })));
  assert.equal((await store.list()).length, 20, 'queued writes do not overwrite each other');
  assert.deepEqual((await readdir(path.dirname(file))).sort(), ['memory.json']);
  const changes = await store.apply([{ op: 'add', content: '并发第3条。', category: 'other' }, { op: 'add', content: '新的一条', category: 'nonsense' }, { op: 'update', id: 'mmissing1', content: 'x' }, { op: 'add', content: '密码是 12345678' }], { source: { conversationId: 'c_source_conversation', messageId: 'm1', runId: 'r1', extra: 'dropped' } });
  assert.deepEqual(changes.map(change => [change.op, change.content, change.category]), [['add', '新的一条', 'other']], 'duplicates, unknown ids, bad categories and secrets are handled');
  const added = (await store.list()).find(item => item.content === '新的一条');
  assert.deepEqual(added.source, { conversationId: 'c_source_conversation', messageId: 'm1', runId: 'r1' });
  await writeFile(file, '{ this is not json');
  await assert.rejects(store.list(), error => error.status === 500 && /已损坏/.test(error.message));
  assert.equal(await buildSystemContext({ store }).then(text => /长期记忆/.test(text)), false, 'an unreadable memory is left out of the prompt');
  assert.match(await buildSystemContext({ store }), /^当前本机时间：/);
  assert.deepEqual(await store.clear(), { cleared: 0 }); assert.deepEqual(await store.list(), []);
});

test('the update request, its parser and the sensitive-text check', () => {
  const items = [{ id: 'm1a2b3c4d', content: '喜欢樱花', category: 'preference', updatedAt: 2, createdAt: 1 }, { id: 'm5e6f7a8b', content: '名字叫小葵', category: 'identity', updatedAt: 3, createdAt: 3 }];
  assert.deepEqual(parseOperations('```json\n{"operations":[{"op":"add","category":"event","content":"10月7日有考试"},{"op":"update","id":"m1a2b3c4d","content":"喜欢樱花和紫藤"},{"op":"delete","id":"m5e6f7a8b"},{"op":"delete","id":"mnothere1"},{"op":"update","id":"m5e6f7a8b","content":"又改一次"},{"op":"remove","id":"m1a2b3c4d"},{"op":"add","content":""}]}\n```', items),
    [{ op: 'add', content: '10月7日有考试', category: 'event' }, { op: 'update', id: 'm1a2b3c4d', content: '喜欢樱花和紫藤', category: 'other' }, { op: 'delete', id: 'm5e6f7a8b' }]);
  for (const text of ['', '好的', '{"operations":"no"}', '{broken', 'null']) assert.deepEqual(parseOperations(text, items), [], text);
  const many = { operations: Array.from({ length: 20 }, (_, index) => ({ op: 'add', content: `第${index}条` })) };
  assert.equal(parseOperations(JSON.stringify(many), items).length, MEMORY_LIMITS.operations);
  const request = extractionRequest({ items, turn: { user: '我明天考试', reply: '加油！'.repeat(600), attachments: ['a.pdf'] }, now: new Date(2026, 8, 29, 15, 4) });
  assert.match(request, /^当前日期：2026年9月29日 星期二 15:04/);
  assert.match(request, /<已有记忆>\n\{"id":"m5e6f7a8b","category":"identity","content":"名字叫小葵"\}\n\{"id":"m1a2b3c4d"/, 'newest first');
  assert.match(request, /<用户原话>\n我明天考试\n<\/用户原话>/); assert.match(request, /<本轮附件>用户附带了《a\.pdf》/);
  assert(request.length < 2500, 'the reply is cut to 1500 characters');
  assert.match(localTime(new Date(2026, 0, 4, 9, 5)), /^2026年1月4日 星期日 09:05（.*UTC[+-]\d{2}:\d{2}）$/);
  for (const text of ['我的密码是 abc123', 'password: hunter2', '验证码 为 482913', '身份证号码 11010119900307123X', '护照号 E12345678', '卡号是 6222020200001234567', '6222 0202 0000 1234 567', '手机 13912345678', 'token=abc', 'sk-' + 'abcdefghijk12345', '密钥是随便什么', 'AKIA' + 'IOSFODNN7EXAMPLE', 'x9Kf2mQ7pL4vN8rT3wY6zB1cD5', '说了[已隐藏密钥]']) assert.equal(isSensitive(text), true, text);
  for (const text of ['在学密码学', '总是忘记密码', '10月7日（星期三）有期末考试', '喜欢樱花，不太能吃辣', '在做 my-awesome-companion-project-2026 这个项目', '身份证快到期了', '住在 3 楼', '2026-09-29 去看了海']) assert.equal(isSensitive(text), false, text);
  const { lines, used, omitted } = memoryPromptLines(Array.from({ length: 50 }, (_, index) => ({ id: 'm' + index, content: '樱'.repeat(100), category: 'other', updatedAt: index, createdAt: index })), 1000);
  assert.equal(omitted, 50 - lines.length); assert(used <= 1000 && lines.length === 8, JSON.stringify({ used, count: lines.length }));
});

test('an upgrade backup copies data/memory.json next to the databases', async t => {
  const target = await mkdtemp(path.join(root, 'memory-upgrade-')), backup = target + '-backup';
  t.after(async () => { await rm(target, { recursive: true, force: true }); await rm(backup, { recursive: true, force: true }); });
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES (1);'); database.close();
  const memory = JSON.stringify({ version: 1, items: [{ id: 'm1a2b3c4d', content: '喜欢樱花', category: 'preference', origin: 'manual', source: null, createdAt: 1, updatedAt: 1 }] });
  await writeFile(path.join(target, 'data', 'memory.json'), memory);
  // 已经退出的进程和没人监听的端口，代表服务已停止。
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); await once(child, 'exit');
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: child.pid, port }));
  const manifest = await backupDatabases(target, backup);
  assert.deepEqual(manifest.databases.map(entry => path.basename(entry.destination)), ['app.sqlite']);
  assert.equal(manifest.files.length, 1); assert.equal(manifest.files[0].name, 'memory.json'); assert.equal(manifest.files[0].bytes, Buffer.byteLength(memory)); assert.match(manifest.files[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(path.join(backup, 'memory.json'), 'utf8'), memory);
  assert.equal(JSON.stringify(manifest).includes('喜欢樱花'), false, 'the manifest holds no memory text');
});
