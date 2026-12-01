import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Type } from '@earendil-works/pi-ai';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { createMockProvider } from './mock-provider.mjs';
import { createZeoSearch } from '../search.mjs';

// 工具事件进历史：用一个只在测试里存在的假工具，配合会发起 function_call 的模拟模型，走真实的 Pi 执行链。
const parent = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.resolve(parent, 'tmp'); await mkdir(tmpRoot, { recursive: true });
const dir = await mkdtemp(path.join(tmpRoot, 'tools-'));
const configPath = path.join(dir, 'config.env'), indexPath = path.join(dir, 'index.html');
await writeFile(indexPath, '<!doctype html><title>tool events test</title>');
const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
// 提醒和待办关着：这里只看测试用的 echo_probe 一个工具（提醒的四个工具见 reminders.test.mjs）。
await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=10\nREMINDERS=off\n`);
const calls = [];
const echoProbe = {
  name: 'echo_probe', label: '回声探针', description: 'Test-only tool that echoes its input.',
  parameters: Type.Object({ text: Type.String() }),
  async execute(toolCallId, params, onUpdate) {
    calls.push({ toolCallId, params });
    onUpdate?.({ content: [{ type: 'text', text: '处理中 1/2' }], details: {} });
    await delay(30);
    if (params.text === 'FAIL') throw new Error('探针故意失败');
    return { content: [{ type: 'text', text: `收到：${params.text}` }], details: { refs: [`upload:${'b'.repeat(64)}.png`, 'ignored://x'.slice(0, 0) || 'C:\\jobs\\demo\\report.md'] } };
  },
};
let app = createNezukoServer({ configPath, indexPath, tools: [echoProbe] });
await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
const base = () => `http://127.0.0.1:${app.address().port}`;
// 当前这个服务的登录请求头（cookie 和令牌）；服务重启以后要重新登录。
const token = async () => (await signIn(app)).headers;
const view = async (id, t) => (await fetch(`${base()}/api/sessions/${id}`, { headers: t })).json();
async function settle(id, t) { for (let n = 0; n < 300; n++) { const data = await view(id, t); if (!data.busy && data.messages.length >= 2 && ['done', 'error', 'stopped', 'interrupted', 'truncated'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); }
async function stopApp() { app.closeAllConnections(); await new Promise(r => app.close(r)); await app.historyClosed; }
test.after(async () => { await stopApp(); mock.server.closeAllConnections(); await new Promise(r => mock.server.close(r)); if (path.resolve(dir).startsWith(tmpRoot + path.sep)) await rm(dir, { recursive: true, force: true }); });

test('a tool call runs through Pi, is recorded in the reply with args, progress, result and refs, and survives restart', async () => {
  const t = await token(), sessionId = randomUUID();
  const accepted = await fetch(`${base()}/api/runs`, { method: 'POST', headers: t, body: JSON.stringify({ sessionId, message: 'TOOL_PROBE 请调用工具' }) });
  assert.equal(accepted.status, 202);
  const done = await settle(sessionId, t);
  assert.equal(mock.requests.length, 2, 'one model call to request the tool, one to answer with its output');
  assert.deepEqual(mock.requests[0].payload.tools.map(tool => [tool.type, tool.name]), [['function', 'echo_probe']]);
  assert(mock.requests[1].payload.input.some(item => item.type === 'function_call_output' && String(item.output).includes('收到：探针')));
  assert.deepEqual(calls.map(call => call.params), [{ text: '探针' }]);
  const withTool = done.messages.find(message => message.role === 'assistant' && Array.isArray(message.tools));
  assert.ok(withTool, 'an assistant message carries the tool call');
  const [call] = withTool.tools;
  assert.equal(call.name, 'echo_probe'); assert.equal(call.label, '回声探针'); assert.equal(call.status, 'done');
  assert.equal(call.args, '{"text":"探针"}'); assert.equal(call.progress, '处理中 1/2'); assert.equal(call.result, '收到：探针');
  assert.deepEqual(call.refs, [`upload:${'b'.repeat(64)}.png`, 'C:\\jobs\\demo\\report.md']);
  assert.ok(call.startedAt <= call.endedAt);
  const answer = done.messages.filter(message => message.role === 'assistant').map(message => message.content).join('\n');
  assert.match(answer, /工具返回：收到：探针/);
  assert.equal(done.messages.at(-1).status, 'done');
  // Restart: the block lives in app.sqlite, not in Pi's transcript.
  await stopApp();
  app = createNezukoServer({ configPath, indexPath, tools: [echoProbe] }); await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
  const restored = await view(sessionId, await token());
  const again = restored.messages.find(message => message.role === 'assistant' && Array.isArray(message.tools));
  assert.equal(again?.tools[0]?.result, '收到：探针');
  assert.match(restored.messages.filter(m => m.role === 'assistant').map(m => m.content).join('\n'), /工具返回：收到：探针/);
});

test('a failing tool is recorded as an error with its message, and the run still finishes with the model answer', async () => {
  const t = await token(), sessionId = randomUUID();
  // The mock always calls echo_probe with 探针; make the tool fail through a second probe tool instead.
  const failing = { ...echoProbe, name: 'echo_probe', async execute(id, params, onUpdate) { return echoProbe.execute(id, { text: 'FAIL' }, onUpdate); } };
  await stopApp();
  app = createNezukoServer({ configPath, indexPath, tools: [failing] }); await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); await app.ready;
  const t2 = await token();
  const accepted = await fetch(`${base()}/api/runs`, { method: 'POST', headers: t2, body: JSON.stringify({ sessionId, message: 'TOOL_PROBE 再来一次' }) });
  assert.equal(accepted.status, 202);
  const done = await settle(sessionId, t2);
  const withTool = done.messages.find(message => message.role === 'assistant' && Array.isArray(message.tools));
  assert.equal(withTool.tools[0].status, 'error');
  assert.match(withTool.tools[0].error, /探针故意失败/);
  assert.equal(withTool.tools[0].result, undefined);
  assert.equal(done.messages.at(-1).status, 'done');
  void t;
});

test('web search stays an extra tool beside the model function tools', () => {
  const search = createZeoSearch({ config: { maxOutputTokens: 8192, searchMaxOutputTokens: 2048, searchTimeoutMs: 1000, searchConnectTimeoutMs: 1000 }, enabled: true, query: '联网核实', signal: new AbortController().signal, onUpdate: async () => {} });
  const payload = search.preparePayload({ tools: [{ type: 'function', name: 'echo_probe' }, { type: 'web_search_preview' }], input: [] });
  assert.deepEqual(payload.tools.map(tool => tool.type), ['function', 'web_search']);
  const disabled = createZeoSearch({ config: {}, enabled: false, query: 'x', signal: new AbortController().signal, onUpdate: async () => {} }).preparePayload({ tools: [{ type: 'function', name: 'echo_probe' }], input: [] });
  assert.deepEqual(disabled.tools.map(tool => tool.type), ['function']);
  assert.notEqual(disabled.tool_choice, 'none');
});

test('a search the user asked for forces a tool call only until a tool result came back in this turn', () => {
  const search = createZeoSearch({ config: { maxOutputTokens: 8192, searchMaxOutputTokens: 2048 }, enabled: true, query: '请联网核实明天的天气，再提醒我带伞', signal: new AbortController().signal, onUpdate: async () => {} });
  const tools = [{ type: 'function', name: 'set_reminder' }], user = { role: 'user', content: '请联网核实明天的天气，再提醒我带伞' };
  const first = search.preparePayload({ tools, input: [{ role: 'system', content: 's' }, user] });
  assert.deepEqual(first.tools.map(tool => tool.type), ['function', 'web_search']); assert.equal(first.tool_choice, 'required');
  const after = search.preparePayload({ tools, input: [{ role: 'system', content: 's' }, user, { type: 'function_call', call_id: 'c1', name: 'set_reminder', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: '设好了' }] });
  assert.equal(after.tool_choice, 'auto', 'after the reminder was set the model may answer');
  const nextTurn = search.preparePayload({ tools, input: [{ role: 'system', content: 's' }, user, { type: 'function_call_output', call_id: 'c1', output: '设好了' }, { role: 'assistant', content: '好' }, { role: 'user', content: '请联网核实一下' }] });
  assert.equal(nextTurn.tool_choice, 'required', 'a tool result of an earlier turn does not count');
});

// 联网开着时设提醒：第一次回应只调了函数工具，Pi 执行后带着结果再请求一次，回答在那一次里。只有这种情况能多请求一次；
// 回答收到以后不再请求。来源和搜索调用在整轮里累计，回答的文字和引用是最后一次的。
test('with search on, a step that only called a function tool is followed by the answer in one more request, and no more after it', async () => {
  const sse = events => events.map((event, index) => 'data: ' + JSON.stringify({ sequence_number: index, ...event }) + '\n\n').join('');
  const reply = text => [{ type: 'response.output_text.delta', delta: text }, { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text, annotations: [] }] }] } }];
  const call = { type: 'function_call', call_id: 'c1', name: 'set_reminder', arguments: '{"at":"2026-10-07T15:06:00+08:00","text":"看锅"}' };
  const read = async response => { const reader = response.body.getReader(), decoder = new TextDecoder(); let text = ''; for (;;) { const { done, value } = await reader.read(); if (done) return text; text += decoder.decode(value, { stream: true }); } };
  const session = (query, bodies) => {
    const sent = [], search = createZeoSearch({ config: { baseUrl: 'http://relay.test/v1', maxOutputTokens: 8192, searchMaxOutputTokens: 2048 }, enabled: true, query, signal: new AbortController().signal, onUpdate: async () => {},
      fetchImpl: async () => { sent.push(1); return new Response(sse(bodies.shift()), { status: 200, headers: { 'content-type': 'text/event-stream' } }); } });
    return { sent, search, ask: async () => read(await search.fetch('http://relay.test/v1/responses', { method: 'POST', body: '{}' })) };
  };
  // 没搜：设提醒一步，回答一步，状态是“没用上联网”。
  const plain = session('两分钟后提醒我看锅', [[{ type: 'response.created', response: {} }, { type: 'response.completed', response: { output: [call] } }], [{ type: 'response.created', response: {} }, ...reply('设好啦，两分钟后叫你看锅。')]]);
  assert.match(await plain.ask(), /function_call/); assert.equal(plain.search.state.status, 'enabled'); assert.equal(plain.search.state.error, '');
  assert.match(await plain.ask(), /设好啦/); assert.equal(plain.search.state.status, 'not_used'); assert.equal(plain.search.state.error, '');
  await assert.rejects(plain.ask(), /本轮联网请求次数已达上限/); assert.equal(plain.sent.length, 2);
  // 先搜了天气、同时设提醒，再回答：来源留着，状态是“已联网”。
  const searched = { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { query: '明天天气', sources: [{ url: 'https://weather.example/tomorrow', title: '明天的天气' }] } };
  const both = session('请联网查一下明天的天气，下雨的话提醒我带伞', [[{ type: 'response.created', response: {} }, { type: 'response.completed', response: { output: [searched, call] } }], [{ type: 'response.created', response: {} }, ...reply('明天有雨，已经提醒你带伞啦。')]]);
  await both.ask(); assert.equal(both.search.state.occurred, true); assert.equal(both.search.state.sources.length, 1);
  await both.ask(); assert.equal(both.search.state.status, 'completed'); assert.equal(both.search.state.sources.length, 1); assert.equal(both.search.state.error, '');
  // 只有回答、没有工具：和以前一样只请求一次。
  const once = session('你好', [[{ type: 'response.created', response: {} }, ...reply('你好呀。')]]);
  await once.ask(); assert.equal(once.search.state.status, 'not_used'); await assert.rejects(once.ask(), /本轮联网请求次数已达上限/); assert.equal(once.sent.length, 1);
});
