import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn, connection } from './auth-helper.mjs';
import { readConfig } from '../config.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 长对话的上下文处理：用 8000 的小窗口和模拟模型报告的用量触发 Pi 的压缩；全部在 test/tmp 下的独立目录里。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const SMALL = 'MODEL_CONTEXT_WINDOW=8000\nCOMPACTION_RESERVE_TOKENS=1024\n';
async function fixture(t, extra = SMALL) {
  const directory = await mkdtemp(path.join(root, 'context-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>context test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\n${extra}`);
  const f = { directory, mock, configPath };
  f.start = async () => {
    f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(directory, 'store', 'history.sqlite'), appDbPath: path.join(directory, 'store', 'app.sqlite'), uploadsDir: path.join(directory, 'store', 'uploads') });
    await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready; f.store = f.app.application.store;
    f.url = `http://127.0.0.1:${f.app.address().port}`; f.headers = (await signIn(f.app)).headers; f.status = await connection(f.url, f.headers);
  };
  f.stop = async () => { if (f.app?.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } };
  f.restart = async () => { await f.stop(); await f.start(); };
  f.view = async id => (await fetch(f.url + '/api/sessions/' + id, { headers: f.headers })).json();
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.post = body => fetch(f.url + '/api/runs', { method: 'POST', headers: f.headers, body: JSON.stringify(body) });
  f.say = async (id, message, count) => { const response = await f.post({ sessionId: id, requestId: randomUUID(), message }); assert.equal(response.status, 202, await response.clone().text()); return f.settle(id, count); };
  f.summaries = () => mock.requests.filter(request => request.summary);
  f.answers = () => mock.requests.filter(request => !request.summary);
  t.after(async () => { await f.stop(); mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  await f.start(); return f;
}
const big = (mark, extra = '') => `${mark} ${extra} ` + '长'.repeat(20) + 'x'.repeat(11000);

test('the context settings are read from config.env with ranges, clamps and a fingerprint', async t => {
  const directory = await mkdtemp(path.join(root, 'context-config-')), file = path.join(directory, 'config.env');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const read = async text => { await writeFile(file, 'API_KEY=mock-local-key\n' + text); return readConfig(file); };
  const defaults = await read('');
  assert.deepEqual([defaults.contextWindow, defaults.compaction, defaults.compactionReserveTokens, defaults.compactionKeepRecentTokens], [131072, true, 16384, 20000]);
  const custom = await read('MODEL_CONTEXT_WINDOW=200000\nCONTEXT_COMPACTION=off\nCOMPACTION_RESERVE_TOKENS=30000\nCOMPACTION_KEEP_RECENT_TOKENS=40000\n');
  assert.deepEqual([custom.contextWindow, custom.compaction, custom.compactionReserveTokens, custom.compactionKeepRecentTokens], [200000, false, 30000, 40000]);
  const outOfRange = await read('MODEL_CONTEXT_WINDOW=100\nCONTEXT_COMPACTION=maybe\nCOMPACTION_RESERVE_TOKENS=abc\nCOMPACTION_KEEP_RECENT_TOKENS=999999\n');
  assert.deepEqual([outOfRange.contextWindow, outOfRange.compaction, outOfRange.compactionReserveTokens, outOfRange.compactionKeepRecentTokens], [131072, true, 16384, 20000]);
  const clamped = await read('MODEL_CONTEXT_WINDOW=8000\nCOMPACTION_RESERVE_TOKENS=6000\nCOMPACTION_KEEP_RECENT_TOKENS=6000\n');
  assert.deepEqual([clamped.compactionReserveTokens, clamped.compactionKeepRecentTokens], [4000, 2000], 'the reserve is at most half the window and the kept tail at most half of the rest');
  assert.notEqual((await read('MODEL_CONTEXT_WINDOW=64000\n')).fingerprint, defaults.fingerprint, 'a new window reconfigures the open Pi client');
  assert.notEqual((await read('CONTEXT_COMPACTION=off\n')).fingerprint, defaults.fingerprint);
});

test('a long conversation is summarised in Chinese for the model while the page keeps every message', async t => {
  const f = await fixture(t), id = randomUUID();
  assert.equal(f.status.contextWindow, 8000); assert.equal(f.status.compaction, true);
  await f.say(id, big('MARK_ONE'), 2); await f.say(id, big('MARK_TWO'), 4);
  let data = await f.view(id);
  assert.equal(f.summaries().length, 0, 'nothing is summarised while the context is small');
  assert.equal(data.context.window, 8000); assert.equal(data.context.threshold, 6976); assert.equal(data.context.compactions, 0); // 模拟模型报告的用量很小，估算以最近一次回复的用量为准。
  assert(data.context.tokens > 0 && data.context.percent >= 0, JSON.stringify(data.context));
  // 第三轮的回复报告 7500 的用量，超过 8000 - 1024：这一轮结束时 Pi 压缩较早的对话。
  const requestId = randomUUID(); assert.equal((await f.post({ sessionId: id, requestId, message: big('MARK_THREE', 'USAGE=7500') })).status, 202);
  data = await f.settle(id, 6);
  assert.equal(data.messages.at(-1).status, 'done'); assert.match(data.messages.at(-1).content, /本地协议测试回复/);
  assert.equal(f.summaries().length, 1);
  const summary = f.summaries()[0].payload;
  assert.match(JSON.stringify(summary.input), /请用中文撰写这份摘要/); assert.equal(summary.reasoning, undefined); assert.equal((summary.tools || []).length, 0, 'a summary request carries no tools');
  assert.deepEqual({ reason: data.messages.at(-1).compaction.reason, count: data.messages.at(-1).compaction.count }, { reason: 'threshold', count: 1 });
  assert(Number.isSafeInteger(data.messages.at(-1).compaction.tokensBefore)); assert.equal(data.messages[1].compaction, undefined);
  assert.equal(data.context.compactions, 1);
  // 同一请求重放：结果末端是压缩条目，也要按已完成处理。
  assert.equal((await f.post({ sessionId: id, requestId, message: big('MARK_THREE', 'USAGE=7500') })).status, 202);
  assert.deepEqual((await f.view(id)).messages.map(row => row.id), data.messages.map(row => row.id));
  // 下一轮：模型看到的是摘要和最近的消息，最早那一轮不再发送；页面仍有全部 8 条。
  const next = await f.say(id, '第四个问题', 8);
  assert.equal(f.summaries().length, 1, 'the stale usage kept in the summary tail does not cause a second summary');
  assert.equal(next.messages[7].compaction, undefined);
  const request = JSON.stringify(f.answers().at(-1).payload.input);
  assert.match(request, /compacted into the following summary/); assert.match(request, /【摘要】/); assert.doesNotMatch(request, /MARK_ONE/); assert.match(request, /第四个问题/);
  assert.deepEqual(next.messages.filter(row => row.role === 'user').map(row => row.content.split(' ')[0]), ['MARK_ONE', 'MARK_TWO', 'MARK_THREE', '第四个问题']);
  assert.equal(next.context.compactions, 1); assert(next.context.tokens < 6976, 'after the summary the context is below the threshold: ' + next.context.tokens);
  // 重启后标记和全部消息都在，对账不带回任何多余的行。
  await f.restart(); const restored = await f.view(id);
  assert.deepEqual(restored.messages.map(row => row.id), next.messages.map(row => row.id)); assert.equal(restored.messages[5].compaction.reason, 'threshold');
  assert.equal(restored.context.compactions, next.context.compactions);
});

test('a failed threshold summary is declined and the answer still arrives', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.say(id, big('SUMMARY_FAIL 第一轮'), 2); await f.say(id, big('第二轮'), 4);
  const data = await f.say(id, big('第三轮', 'USAGE=7500'), 6);
  assert(f.summaries().length >= 1, 'the summary was attempted');
  assert.equal(data.messages.at(-1).status, 'done'); assert.match(data.messages.at(-1).content, /本地协议测试回复/); assert.equal(data.messages.at(-1).compaction, undefined);
  assert.equal(data.context.compactions, 0);
  const next = await f.say(id, '第四轮', 8); assert.equal(next.messages.at(-1).status, 'done', 'later turns keep working');
});

test('a context overflow from the relay is recovered by one summary and one retry, even with automatic compaction off', async t => {
  const f = await fixture(t, SMALL + 'CONTEXT_COMPACTION=off\n'), id = randomUUID();
  await f.say(id, '第一轮', 2);
  const data = await f.say(id, 'OVERFLOW_ONCE 第二轮', 4);
  assert.equal(data.messages.length, 4, 'the failed attempt is not a separate message');
  assert.equal(data.messages.at(-1).status, 'done'); assert.match(data.messages.at(-1).content, /本地协议测试回复/); assert.equal(data.messages.at(-1).note, '');
  assert.equal(data.messages.at(-1).compaction.reason, 'overflow');
  assert.deepEqual(f.mock.requests.slice(-3).map(request => request.overflow ? 'overflow' : request.summary ? 'summary' : 'answer'), ['overflow', 'summary', 'answer']);
  await f.restart(); const restored = await f.view(id);
  assert.deepEqual(restored.messages.map(row => row.id), data.messages.map(row => row.id), 'a restart does not import the failed attempt');
  assert.equal(restored.context.compactions, 1);
});

test('a context that still overflows after the summary fails with a Chinese explanation', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.say(id, '第一轮', 2);
  const data = await f.say(id, 'OVERFLOW_ALWAYS 第二轮', 4);
  assert.equal(data.messages.at(-1).status, 'error');
  assert.match(data.messages.at(-1).note, /自动压缩较早的对话后仍然放不下/); assert.doesNotMatch(JSON.stringify(data.messages), /exceeds the context window/);
  await f.restart(); const restored = await f.view(id);
  assert.equal(restored.messages.length, 4); assert.doesNotMatch(JSON.stringify(restored.messages), /exceeds the context window/);
});

test('with CONTEXT_COMPACTION=off a large usage does not trigger a summary', async t => {
  const f = await fixture(t, SMALL + 'CONTEXT_COMPACTION=off\n'), id = randomUUID();
  await f.say(id, big('一'), 2); await f.say(id, big('二'), 4); const full = await f.say(id, big('三', 'USAGE=7500'), 6);
  assert(full.context.percent >= 90, 'the usage shows how full the window is: ' + full.context.percent);
  const data = await f.say(id, '四', 8);
  assert.equal(f.summaries().length, 0); assert.equal(data.context.compaction, false); assert.equal(data.context.compactions, 0);
});

test('the live reply is not blanked when Pi compacts at the end of the turn', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.say(id, big('一'), 2); await f.say(id, big('二'), 4);
  const controller = new AbortController(), texts = [];
  // 空闲对话的事件流会立刻结束，所以先发出这一轮再订阅。
  assert.equal((await f.post({ sessionId: id, requestId: randomUUID(), message: big('三', 'USAGE=7500') })).status, 202);
  const response = await fetch(f.url + '/api/sessions/' + id + '/events', { headers: f.headers, signal: controller.signal });
  const reading = (async () => {
    const decoder = new TextDecoder(); let buffer = '';
    try { for await (const chunk of response.body) { buffer += decoder.decode(chunk, { stream: true }); let cut; while ((cut = buffer.indexOf('\n\n')) >= 0) { const frame = buffer.slice(0, cut); buffer = buffer.slice(cut + 2); const type = frame.match(/^event: (.+)$/m)?.[1], data = frame.match(/^data: (.+)$/m)?.[1]; if (type === 'snapshot') { const view = JSON.parse(data); if (view.messages.length === 6) texts.push(view.messages[5].content); } } } } catch {}
  })();
  await f.settle(id, 6); await delay(200); controller.abort(); await reading;
  assert.equal(f.summaries().length, 1, 'the turn ended with a compaction');
  const first = texts.findIndex(text => text.length > 0);
  assert(first >= 0, 'the reply was streamed: ' + JSON.stringify(texts)); assert.deepEqual(texts.slice(first).filter(text => !text), [], 'no empty reply in a snapshot after the reply started');
});

test('in a Chinese conversation the kept tail is sized in real tokens, so the oldest message is really summarised', async t => {
  const f = await fixture(t), id = randomUUID();
  const chinese = (mark, extra = '') => `${mark} ${extra} ` + '月下小屋的樱花开了风吹过竹林'.repeat(215);
  await f.say(id, '请记住：我的猫叫小橘，今年3岁。', 2);
  await f.say(id, chinese('第二段'), 4); await f.say(id, chinese('第三段', 'USAGE=7500'), 6);
  const summaries = f.summaries();
  assert.equal(summaries.length, 1, 'the turn above the threshold was compacted');
  assert.match(JSON.stringify(summaries[0].payload.input), /我的猫叫小橘/, 'the oldest message went into the summary instead of being kept word for word');
  const data = await f.view(id);
  assert.equal(data.messages[5].compaction.reason, 'threshold');
  assert(data.context.tokens > 3000, 'the usage shown after the summary counts Chinese realistically: ' + data.context.tokens);
});

test('when nothing old can be summarised, the threshold compaction is skipped without a summary request', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.say(id, '短消息', 2);
  const data = await f.say(id, 'USAGE=7500 还是短消息', 4);
  assert.equal(f.summaries().length, 0); assert.equal(data.messages[3].status, 'done'); assert.equal(data.messages[3].compaction, undefined);
});
