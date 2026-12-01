import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { systemPromptFor } from '../persona.mjs';
import { DIARY_SYSTEM_PREFIX, DIARY_LIMITS, dayDigest, diaryRequest, diaryMemories, cleanDiary, isDiaryDate, dayRange, localDateOf, diaryDateText } from '../diary.mjs';
import { backupDatabases, APP_ID } from '../upgrade.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { DIARIES } from './diary-mock.mjs';

// 她的小本子里的日记：只给有对话的日子写、同一天不重复写、开关关着不发请求、输入截断、删掉和重写、生成失败不影响聊天、
// 人设和生成时间记在每一篇里、diary.json 的写法、升级备份带上它。全部在 test/tmp 下的独立目录里，只用本地模拟模型。
// 前几天的对话：先照常聊天，再把这段对话的消息时间往前挪几天（只改测试库）；“今天”仍是本机的今天。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const DAY = 86400000, daysAgo = days => localDateOf(Date.now() - days * DAY);
async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'diary-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await writeFile(indexPath, '<!doctype html><title>diary test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nGREETING=off\n${extra}`);
  const f = { directory, mock, configPath, diaryFile: path.join(store, 'diary.json') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers;
  f.get = async (route, headers = f.headers) => { const response = await fetch(f.url + route, { headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.say = async (id, message, count) => {
    assert.equal((await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message })).status, 202);
    for (let n = 0; n < 600; n++) { const view = (await f.get('/api/sessions/' + id)).body; if (!view.busy && view.messages?.length === count && view.messages.at(-1).status === 'done') return view; await delay(25); }
    throw new Error('the run did not settle');
  };
  // 一段新的对话，聊 turns 轮，再把它挪到 days 天前。
  f.talk = async (days, ...turns) => { const id = randomUUID(); for (const [index, message] of turns.entries()) await f.say(id, message, (index + 1) * 2); f.app.application.store.db.prepare('UPDATE messages SET created_at=created_at-? WHERE conversation_id=?').run(days * DAY, id); return id; };
  f.diary = async () => (await f.get('/api/diary')).body;
  f.fill = async scope => f.post('/api/diary/fill', { scope });
  f.settle = async () => { for (let n = 0; n < 600; n++) { const view = await f.diary(); if (!view.pending.length) return view; await delay(25); } throw new Error('the diary is still being written'); };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('only days with a conversation get an entry, one each; today waits until it is over', async t => {
  const f = await fixture(t);
  await f.talk(2, 'DIARY_ONE 今天面试过了，好开心');
  await f.talk(4, '帮我想一个故事的开头');
  await f.talk(4, '晚上吃了火锅');
  await f.say(randomUUID(), '今天的事，今天先不写', 2);
  let view = await f.diary();
  assert.equal(view.enabled, true); assert.equal(view.today, localDateOf(Date.now())); assert.deepEqual(view.entries, []); assert.deepEqual(view.pending, []);
  // 打开页面后空闲时只看昨天：昨天没有对话，什么都不写。
  assert.deepEqual((await f.fill('yesterday')).body.pending, []); assert.equal(f.mock.diaryRequests.length, 0);
  // 打开小本子时补最近 7 天：两天有对话（其中一天有两段），各写一篇，新的先写；今天不写。
  const filled = await f.fill('week');
  assert.equal(filled.status, 200); assert.deepEqual(filled.body.pending, [daysAgo(2), daysAgo(4)]);
  view = await f.settle();
  assert.deepEqual(view.entries.map(entry => entry.date), [daysAgo(2), daysAgo(4)]);
  assert.equal(f.mock.diaryRequests.length, 2, 'one request per day');
  for (const entry of view.entries) { assert.equal(entry.text, DIARIES.human); assert.equal(entry.persona, 'human'); assert(entry.createdAt > Date.now() - 60000 && entry.createdAt <= Date.now()); }
  // 再打开一次：都写过了，不再请求。
  assert.deepEqual((await f.fill('week')).body.pending, []); await f.settle(); assert.equal(f.mock.diaryRequests.length, 2);
  // 一天的两段对话在同一篇里；请求的样子：系统提示、这一天的对话要点、没有思考和联网、输出上限。
  const four = f.mock.diaryRequests.find(request => request.date === daysAgo(4));
  assert(four.system.startsWith(DIARY_SYSTEM_PREFIX + '：')); assert(four.system.includes(systemPromptFor('human'))); assert(four.system.includes(diaryDateText(daysAgo(4)) + '这一天结束了'));
  assert.match(four.prompt, /对方：帮我想一个故事的开头/); assert.match(four.prompt, /对方：晚上吃了火锅/); assert.doesNotMatch(four.prompt, /面试/);
  assert.equal(four.reasoning, undefined); assert.equal((four.tools || []).length, 0); assert.equal(four.maxOutputTokens, DIARY_LIMITS.maxTokens);
  // diary.json：版本、按日期排、每篇记着日期、人设、内容和生成时间；没有留下临时文件。
  const saved = JSON.parse(await readFile(f.diaryFile, 'utf8'));
  assert.equal(saved.version, 1); assert.deepEqual(saved.entries.map(entry => entry.date), [daysAgo(4), daysAgo(2)]); assert.deepEqual(saved.deleted, []); assert.equal(saved.clearedBefore, '');
  assert.deepEqual(Object.keys(saved.entries[0]).sort(), ['createdAt', 'date', 'persona', 'text']);
  assert.deepEqual((await readdir(path.dirname(f.diaryFile))).filter(name => name.endsWith('.tmp')), []);
  // 接口要登录和页面令牌；补写的范围只认 yesterday 和 week。
  assert.equal((await f.get('/api/diary', {})).status, 401);
  assert.equal((await f.get('/api/diary', { Cookie: f.headers.Cookie })).status, 403);
  assert.equal((await f.fill('month')).status, 400);
});

test('yesterday is written when the page is idle; memories go along only while memory is on', async t => {
  const f = await fixture(t, 'PERSONA=demon\n');
  assert.equal((await f.post('/api/memory/add', { content: '名字叫小葵', category: 'identity' })).status, 200);
  await f.talk(1, '我今天去看了樱花');
  assert.deepEqual((await f.fill('yesterday')).body.pending, [daysAgo(1)]);
  const view = await f.settle();
  assert.equal(view.entries[0].date, daysAgo(1)); assert.equal(view.entries[0].persona, 'demon'); assert.equal(view.entries[0].text, DIARIES.demon);
  const [request] = f.mock.diaryRequests;
  assert.equal(request.persona, 'demon'); assert.match(request.system, /鬼时期的祢豆子，写得像刚学会写字的小孩子/); assert.match(request.system, /不要猜对方是男是女/);
  assert.match(request.prompt, /<关于对方的记忆>/); assert.match(request.prompt, /- 名字叫小葵/); assert.match(request.prompt, /对方：我今天去看了樱花/);
  // 记忆关着：不带记忆。
  assert.equal((await f.post('/api/settings', { changes: { MEMORY: 'off' } })).status, 200);
  assert.equal((await f.post('/api/diary/rewrite', { date: daysAgo(1) })).status, 200); await f.settle();
  assert.doesNotMatch(f.mock.diaryRequests.at(-1).prompt, /关于对方的记忆|小葵/);
});

test('with the diary off nothing is written or requested; the entries stay and can be cleared, and cleared days are not refilled', async t => {
  const f = await fixture(t);
  await f.talk(2, '周末去爬山了'); await f.talk(3, '在学吉他');
  await f.fill('week'); await f.settle(); assert.equal(f.mock.diaryRequests.length, 2);
  const saved = await f.post('/api/settings', { changes: { DIARY: 'off' } });
  assert.equal(saved.status, 200); assert.equal(saved.body.settings.DIARY, 'off'); assert.equal(saved.body.status.diary, false);
  assert.equal((await f.get('/api/connection')).body.diary, false); assert.match(await readFile(f.configPath, 'utf8'), /^DIARY=off$/m);
  await f.talk(1, '昨天的事');
  assert.deepEqual((await f.fill('yesterday')).body.pending, []); assert.deepEqual((await f.fill('week')).body.pending, []);
  const rewrite = await f.post('/api/diary/rewrite', { date: daysAgo(2) });
  assert.equal(rewrite.status, 409); assert.match(rewrite.body.error, /日记关着/);
  await delay(100); assert.equal(f.mock.diaryRequests.length, 2, 'no request while off');
  let view = await f.diary(); assert.equal(view.enabled, false); assert.equal(view.entries.length, 2, 'the entries stay');
  assert.equal((await f.post('/api/diary/clear', {})).status, 400, 'clearing needs all:true');
  view = (await f.post('/api/diary/clear', { all: true })).body;
  assert.deepEqual(view.entries, []); assert.equal(JSON.parse(await readFile(f.diaryFile, 'utf8')).clearedBefore, localDateOf(Date.now()));
  // 再打开：清空那天之前的日子不再自动补写。
  assert.equal((await f.post('/api/settings', { changes: { DIARY: true } })).body.settings.DIARY, 'on', 'a boolean is accepted like MEMORY');
  assert.deepEqual((await f.fill('week')).body.pending, []); await delay(100); assert.equal(f.mock.diaryRequests.length, 2);
  // 设置项只认 on 和 off。
  const refused = await f.post('/api/settings', { changes: { DIARY: 'sometimes' } });
  assert.equal(refused.status, 400); assert.match(refused.body.error, /小本子的日记只能是 on、off 之一/);
});

test('an entry can be deleted, and is not written again by itself; she can rewrite one', async t => {
  const f = await fixture(t);
  await f.talk(1, '今天一起写了一首小诗'); await f.talk(2, '在准备搬家');
  await f.fill('week'); let view = await f.settle(); assert.equal(view.entries.length, 2);
  const deleted = await f.post('/api/diary/delete', { date: daysAgo(2) });
  assert.equal(deleted.status, 200); assert.deepEqual(deleted.body.entries.map(entry => entry.date), [daysAgo(1)]);
  assert.deepEqual(JSON.parse(await readFile(f.diaryFile, 'utf8')).deleted, [daysAgo(2)]);
  assert.deepEqual((await f.fill('week')).body.pending, [], 'a deleted day is not refilled'); assert.equal(f.mock.diaryRequests.length, 2);
  assert.equal((await f.post('/api/diary/delete', { date: daysAgo(2) })).status, 404);
  assert.equal((await f.post('/api/diary/delete', { date: '2026-02-30' })).status, 400);
  // 重写：新写的一篇换掉旧的，生成时间也换了；写好之前旧的还在。
  const before = view.entries.find(entry => entry.date === daysAgo(1));
  f.mock.diary.text = '今天和你一起写了一首小诗，读起来暖暖的。'; f.mock.diary.delayMs = 300;
  const rewriting = await f.post('/api/diary/rewrite', { date: daysAgo(1) });
  assert.equal(rewriting.status, 200); assert.deepEqual(rewriting.body.pending, [daysAgo(1)]); assert.equal(rewriting.body.entries[0].text, DIARIES.human, 'the old entry stays while she rewrites');
  view = await f.settle();
  const after = view.entries.find(entry => entry.date === daysAgo(1));
  assert.equal(after.text, '今天和你一起写了一首小诗，读起来暖暖的。'); assert(after.createdAt >= before.createdAt);
  // 重写也能把删掉的那天写回来；没有对话的日子写不了。
  assert.equal((await f.post('/api/diary/rewrite', { date: daysAgo(2) })).status, 200); view = await f.settle();
  assert.deepEqual(view.entries.map(entry => entry.date), [daysAgo(1), daysAgo(2)]); assert.deepEqual(JSON.parse(await readFile(f.diaryFile, 'utf8')).deleted, []);
  const empty = await f.post('/api/diary/rewrite', { date: daysAgo(5) });
  assert.equal(empty.status, 404); assert.match(empty.body.error, /这一天没有对话/);
  assert.equal((await f.post('/api/diary/rewrite', { date: 'yesterday' })).status, 400);
  // 今天（和以后）的要等那一天过完。
  await f.talk(0, '今天还没过完');
  const early = await f.post('/api/diary/rewrite', { date: daysAgo(0) });
  assert.equal(early.status, 400); assert.match(early.body.error, /今天的日记要等今天过完/);
  assert.equal((await f.post('/api/diary/rewrite', { date: daysAgo(-3) })).status, 400);
  assert.equal(f.mock.diaryRequests.length, 4);
});

test('a failed or stuck entry leaves the chat alone; switching the diary off gives up what is waiting', async t => {
  const f = await fixture(t);
  await f.talk(1, 'DIARY 失败的一天'); await f.talk(2, '另一天');
  f.mock.diary.mode = 'fail';
  await f.fill('week'); let view = await f.settle();
  assert.deepEqual(view.entries, []); assert.deepEqual(view.failed, [daysAgo(1), daysAgo(2)], 'the days that were not written are told');
  // 聊天照常。
  const chat = await f.say(randomUUID(), '日记没写成也能聊天', 2);
  assert.equal(chat.messages[1].status, 'done');
  // 模型迟迟不回时关掉日记：排着的放弃，正在写的那一篇的请求也断开，什么都不写。
  f.mock.diary.mode = 'hang';
  await f.fill('week');
  for (let n = 0; n < 200 && f.mock.diaryRequests.length < 3; n++) await delay(25);
  assert.equal((await f.post('/api/settings', { changes: { DIARY: 'off' } })).status, 200);
  for (let n = 0; n < 200 && !f.mock.diaryRequests.at(-1).closed; n++) await delay(25);
  assert.equal(f.mock.diaryRequests.at(-1).closed, true, 'the request in progress was aborted');
  view = await f.settle();
  assert.deepEqual(view.entries, []); assert.equal(f.mock.diaryRequests.length, 3, 'the second day was never asked');
  // 再打开、模型正常：写成了，没写成的名单也清掉。
  f.mock.diary.mode = 'ok'; await f.post('/api/settings', { changes: { DIARY: 'on' } });
  await f.fill('week'); view = await f.settle();
  assert.deepEqual(view.entries.map(entry => entry.date), [daysAgo(1), daysAgo(2)]); assert.deepEqual(view.failed, []);
});

test('the day is summed up within 6000 characters, and what the model writes is cleaned', () => {
  const rows = [];
  for (let n = 0; n < 40; n++) rows.push({ conversationId: 'c1', title: '长长的一天', role: 'user', text: `第${n}句：` + '话'.repeat(400) }, { conversationId: 'c1', title: '长长的一天', role: 'assistant', text: '好的。'.repeat(100) });
  rows.push({ conversationId: 'c2', title: '另一段', role: 'user', text: '晚安' }, { conversationId: 'c2', title: '另一段', role: 'assistant', text: '' });
  const digest = dayDigest(rows);
  assert(digest.length <= DIARY_LIMITS.inputChars + 40, String(digest.length));
  assert.match(digest, /^【长长的一天】\n对方：第0句：话+…\n祢豆子：[好的。]+…\n/u);
  assert.match(digest, /（这一天还有 \d+ 条对话没有列出。）$/);
  assert(digest.split('\n').filter(line => line.startsWith('对方：')).every(line => Array.from(line).length <= 3 + 301), 'each line of hers and yours is clipped');
  assert.equal(dayDigest([{ conversationId: 'c', title: '短', role: 'user', text: '你好\n\n  呀' }]), '【短】\n对方：你好 呀');
  assert.equal(dayDigest([]), '');
  // 记忆最多 800 字，最近更新的在前。
  const memories = diaryMemories(Array.from({ length: 20 }, (_, n) => ({ content: `记忆${n}`.padEnd(90, '。'), updatedAt: n })));
  assert(memories.length <= DIARY_LIMITS.memoryChars); assert(memories.startsWith('- 记忆19'));
  // 请求：人类时期好好写；没有记忆时不放记忆那一段。
  const request = diaryRequest({ persona: 'human', date: '2026-09-29', digest: '【测试】\n对方：你好' });
  assert(request.systemPrompt.startsWith(DIARY_SYSTEM_PREFIX + '：2026年9月29日 星期二这一天结束了')); assert.match(request.systemPrompt, /人类时期的祢豆子，像平时那样好好写/);
  assert.match(request.systemPrompt, /对话里没有的事、没有说过的细节、对方没说出来的心情，一概不写/);
  // 真实模型验证后补的几条：打算和问意见不写成决定了，不用“他”“她”指代对方，不抄代码和报错；鬼时期更短。
  assert.match(request.systemPrompt, /对方只是打算、只是问你的意见、还没做的事，不要写成已经做了或已经决定了/);
  assert.match(request.systemPrompt, /指代对方时不用“他”“她”，也不用把对方算在里面的“他们”“她们”/); assert.match(request.systemPrompt, /不要抄代码、变量名、报错原文和文档内容/);
  assert.doesNotMatch(request.systemPrompt, /不超过四十个字/);
  assert.match(diaryRequest({ persona: 'demon', date: '2026-09-29', digest: '【测试】\n对方：你好' }).systemPrompt, /一两句，加起来不超过四十个字，每句只有几个字/);
  assert.doesNotMatch(request.prompt, /关于对方的记忆/); assert.match(request.prompt, /<这一天的对话>（2026年9月29日 星期二，只用来写日记）\n【测试】\n对方：你好\n<\/这一天的对话>/);
  // 整理输出。
  assert.equal(cleanDiary('“今天和你聊了很多。”'), '今天和你聊了很多。');
  assert.equal(cleanDiary('日记：今天一起看了樱花。'), '今天一起看了樱花。');
  assert.equal(cleanDiary('2026年9月29日 星期二\n今天，一起聊天。嗯嗯！'), '今天，一起聊天。嗯嗯！');
  assert.equal(cleanDiary('2026年9月29日我们一起散步了。'), '2026年9月29日我们一起散步了。', 'a date inside the sentence stays');
  assert.equal(cleanDiary('**今天**很开心。'), '今天很开心。');
  const long = cleanDiary('今天我们聊了很多很多的事情。'.repeat(12));
  assert(Array.from(long).length <= DIARY_LIMITS.chars && long.endsWith('。'), long);
  assert.equal(cleanDiary('啊'.repeat(200)), ''); assert.equal(cleanDiary('  '), '');
  assert.equal(cleanDiary('密钥 sk-secret-value-123', { redact: text => text.replace('sk-secret-value-123', '[已隐藏密钥]') }), '密钥 [已隐藏密钥]');
  // 日期。
  assert.equal(isDiaryDate('2026-09-29'), true); for (const bad of ['2026-02-30', '2026-9-29', 'yesterday', null, 20260929]) assert.equal(isDiaryDate(bad), false, String(bad));
  const [from, to] = dayRange('2026-09-29'); assert.equal(localDateOf(from), '2026-09-29'); assert.equal(localDateOf(to), '2026-09-30'); assert.equal(localDateOf(to - 1), '2026-09-29');
});

test('a broken diary file is reported, can be cleared, and the upgrade backup copies the diary with the memory', async t => {
  const f = await fixture(t);
  await mkdir(path.dirname(f.diaryFile), { recursive: true }); await writeFile(f.diaryFile, '{broken');
  const broken = await f.get('/api/diary');
  assert.equal(broken.status, 500); assert.match(broken.body.error, /diary\.json 已损坏/);
  assert.deepEqual((await f.post('/api/diary/clear', { all: true })).body.entries, []);
  assert.deepEqual(JSON.parse(await readFile(f.diaryFile, 'utf8')).entries, []);
  // 升级前的备份：data/memory.json 和 data/diary.json 都原样复制，清单里只有名字、大小和哈希。
  const target = path.join(f.directory, 'desktop'), backupDir = path.join(f.directory, 'backup');
  await mkdir(path.join(target, 'data'), { recursive: true }); await mkdir(path.join(target, '.runtime'), { recursive: true });
  const database = new DatabaseSync(path.join(target, 'data', 'app.sqlite')); database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)'); database.close();
  await writeFile(path.join(target, 'data', 'memory.json'), '{"version":1,"items":[]}\n');
  await writeFile(path.join(target, 'data', 'diary.json'), '{"version":1,"entries":[{"date":"2026-09-29","persona":"human","text":"synthetic-diary-entry","createdAt":1}],"deleted":[],"clearedBefore":""}\n');
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }); await once(gone, 'exit');
  await writeFile(path.join(target, '.runtime', 'instance.json'), JSON.stringify({ app: APP_ID, pid: gone.pid, port }));
  const manifest = await backupDatabases(target, backupDir);
  assert.deepEqual(manifest.files.map(file => file.name), ['memory.json', 'diary.json']);
  assert.equal(await readFile(path.join(backupDir, 'diary.json'), 'utf8'), await readFile(path.join(target, 'data', 'diary.json'), 'utf8'));
  assert.equal(manifest.files[1].sha256.length, 64); assert.equal(JSON.stringify(manifest).includes('synthetic-diary-entry'), false);
});
