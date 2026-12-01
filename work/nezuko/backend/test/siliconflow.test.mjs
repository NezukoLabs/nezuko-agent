import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig, cleanError, publicConfig, PROVIDERS } from '../config.mjs';
import { forgetUnavailable } from '../routing.mjs';
import { forgetModelQuirks, THINKING_BUDGETS } from '../pi-session.mjs';
import { systemPromptFor } from '../persona.mjs';
import { drawPicture, drawingError, sizeFor, imageTypeOf } from '../drawing.mjs';
import { createUploadStore } from '../uploads.mjs';
import { validateChanges, settingsView } from '../settings.mjs';
import { createSiliconMock, MOCK_PNG } from './siliconflow-mock.mjs';

// 接硅基流动（Chat Completions）以后：配置按接口地址认模型服务；请求的写法（system 角色、max_tokens、思考开关、不带联网）；深度思考的思考过程；
// 找不到快模型、不认思考开关、不是视觉模型时的重发；画画工具从调用到存进上传文件、显示在回复上；设置页换服务商和模型列表。
// 全部在 test/tmp 下的独立目录里，只用本地模拟的硅基流动（API_PROVIDER=siliconflow 把本机地址当成硅基流动）。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MAIN = 'Pro/moonshotai/Kimi-K2.6', FAST = 'Qwen/Qwen3.6-35B-A3B';
const scratch = async (t, prefix) => { const directory = await mkdtemp(path.join(root, prefix)); t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }); return directory; };

async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'silicon-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>silicon test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nAPI_MODEL=${MAIN}\nFAST_MODEL=${FAST}\nREQUEST_TIMEOUT_SECONDS=20\nMEMORY=off\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\n${extra}`);
  const f = { directory, store, mock, configPath, uploads: path.join(store, 'uploads') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: f.uploads });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.session = await signIn(f.app); f.headers = f.session.headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.settle = async (id, count) => { for (let n = 0; n < 600; n++) { const data = (await f.get('/api/sessions/' + id)).body; if (!data.busy && data.messages?.length === count && ['done', 'error', 'truncated', 'stopped'].includes(data.messages.at(-1)?.status)) return data; await delay(25); } throw new Error('run did not settle'); };
  f.say = async (id, message, count, extra = {}) => { const started = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message, ...extra }); assert.equal(started.status, 202, JSON.stringify(started.body)); return { meta: started.body, view: await f.settle(id, count) }; };
  f.upload = async bytes => { const response = await fetch(f.url + '/api/uploads', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('图.png'), Cookie: f.session.cookie, 'X-Nezuko-Token': f.session.token }, body: bytes }); const body = await response.json(); assert.equal(response.status, 201, JSON.stringify(body)); return body.attachment; };
  f.answers = () => mock.answers();
  t.after(async () => { forgetUnavailable(); forgetModelQuirks(); if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return f;
}

test('config: the SiliconFlow address means Chat Completions, its default models and drawing, and no web search; the relay is unchanged', async t => {
  const directory = await scratch(t, 'silicon-config-'), file = path.join(directory, 'config.env');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1/\nAPI_KEY=sk-silicon-test-key\n');
  const silicon = await readConfig(file);
  assert.equal(silicon.baseUrl, 'https://api.siliconflow.cn/v1'); assert.equal(silicon.provider, 'siliconflow'); assert.equal(silicon.protocol, 'openai-completions'); assert.equal(silicon.providerName, '硅基流动');
  assert.equal(silicon.model, PROVIDERS.siliconflow.model); assert.equal(silicon.fastModel, PROVIDERS.siliconflow.fastModel); assert.equal(silicon.imageModel, 'Tongyi-MAI/Z-Image-Turbo');
  assert.equal(silicon.webSearch, false); assert.equal(silicon.images, true); assert.equal(silicon.drawing, true); assert.equal(silicon.providerForced, false); assert.equal(silicon.contextWindow, 65536, 'a smaller default window on SiliconFlow');
  const status = publicConfig(silicon); assert.equal(status.provider, 'siliconflow'); assert.equal(status.webSearch, false); assert.equal(status.drawing, true); assert(!JSON.stringify(status).includes('sk-silicon-test-key'));
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.com/v1\nAPI_KEY=sk-silicon-test-key\nIMAGES=off\nIMAGE_MODEL=Qwen/Qwen-Image\n');
  const off = await readConfig(file); assert.equal(off.provider, 'siliconflow'); assert.equal(off.images, false); assert.equal(off.drawing, false); assert.equal(off.imageModel, 'Qwen/Qwen-Image');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_PROTOCOL=openai-responses\nAPI_KEY=sk-silicon-test-key\n');
  await assert.rejects(readConfig(file), /硅基流动走 Chat Completions：请把 config\.env 里的 API_PROTOCOL 改成 openai-completions/);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1/chat/completions\nAPI_KEY=sk-silicon-test-key\n');
  await assert.rejects(readConfig(file), /不要包含 \/chat\/completions/);
  await writeFile(file, 'API_BASE_URL=https://relay.example/v1\nAPI_PROTOCOL=openai-responses\nAPI_KEY=sk-relay-test-key\n');
  const relay = await readConfig(file);
  assert.equal(relay.provider, 'zeoapi'); assert.equal(relay.protocol, 'openai-responses'); assert.equal(relay.model, 'gpt-6-astra'); assert.equal(relay.webSearch, true); assert.equal(relay.drawing, false); assert.equal(relay.contextWindow, 131072);
  await writeFile(file, 'API_BASE_URL=https://relay.example/v1\nAPI_PROTOCOL=openai-completions\nAPI_KEY=sk-relay-test-key\n');
  await assert.rejects(readConfig(file), /只有硅基流动的地址走 openai-completions/);
  await writeFile(file, 'API_BASE_URL=http://127.0.0.1:9/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=sk-relay-test-key\n');
  const forced = await readConfig(file); assert.equal(forced.provider, 'siliconflow'); assert.equal(forced.providerForced, true);
  await writeFile(file, 'API_BASE_URL=http://127.0.0.1:9/v1\nAPI_PROVIDER=openai\nAPI_KEY=sk-relay-test-key\n');
  await assert.rejects(readConfig(file), /API_PROVIDER 只能写 siliconflow 或 zeoapi/);
});

test('errors name SiliconFlow and keep the words the page sorts by; the relay wording is unchanged', () => {
  const silicon = { provider: 'siliconflow', providerName: '硅基流动', apiKey: 'sk-silicon-test-key' };
  assert.equal(cleanError(new Error('401 Token is invalid.'), silicon), '硅基流动未接受 API Key，请在设置的“模型和服务”里重新填写（或检查 config.env 中的密钥）。');
  assert.equal(cleanError(new Error('Token is invalid.'), silicon), '硅基流动未接受 API Key，请在设置的“模型和服务”里重新填写（或检查 config.env 中的密钥）。');
  assert.match(cleanError(new Error('403 Sorry, your account balance is insufficient'), silicon), /^硅基流动额度不足/);
  assert.match(cleanError(new Error('403 Forbidden'), silicon), /^硅基流动拒绝访问：这个模型可能要先在硅基流动完成实名认证/);
  assert.equal(cleanError(new Error('400 Model does not exist. Please check it carefully.'), silicon), '硅基流动找不到这个接口或模型，请在设置的“模型和服务”里核对接口地址和模型名。');
  assert.match(cleanError(new Error('400 {"code":20041,"message":"The model is not a VLM (Vision Language Model). Please use text-only prompts."}'), silicon), /这个模型看不了图片/);
  assert.equal(cleanError(new Error('fetch failed'), silicon), '无法连接模型接口，请检查网络与硅基流动的地址。');
  assert.equal(cleanError(new Error('401 Invalid API key'), {}), '中转站未接受 API Key，请在设置的“模型和服务”里重新填写（或检查 config.env 中的密钥）。');
  assert.equal(cleanError(new Error('403 forbidden'), {}), '中转站拒绝访问，请确认该密钥有此模型的权限。');
  assert.equal(cleanError(new Error('fetch failed'), {}), '无法连接模型接口，请检查网络与中转站地址。');
});

test('the persona says there is no web search on SiliconFlow and mentions drawing only where it exists; the default prompt is unchanged', () => {
  const plain = systemPromptFor('human'), searchless = systemPromptFor('human', { search: false }), drawing = systemPromptFor('human', { search: false, drawing: true }), closed = systemPromptFor('demon', { search: false, drawing: false });
  assert.match(plain, /只有这一轮给了 web_search 工具时才能联网/); assert.doesNotMatch(plain, /draw_picture|画画现在关着/);
  assert.doesNotMatch(searchless, /只有这一轮给了 web_search 工具时才能联网|打开输入框下方的“联网搜索”/); assert.match(searchless, /现在接的模型服务没有联网搜索，你没法上网查/);
  assert.match(drawing, /7\. 你会画画：对方想看一张画、请你画点什么时，用 draw_picture 画给对方看/); assert.match(closed, /7\. 画画现在关着，你没法画画/);
  for (const prompt of [plain, searchless, drawing, closed]) assert.match(prompt, /6\. 默认用中文。/);
});

test('a chat turn speaks Chat Completions: system role, max_tokens, thinking switched off, no web search fields; the reply records the fast model', async t => {
  const f = await fixture(t), id = randomUUID();
  const status = (await f.get('/api/connection')).body;
  assert.equal(status.provider, 'siliconflow'); assert.equal(status.protocol, 'openai-completions'); assert.equal(status.webSearch, false); assert.equal(status.drawing, true);
  const { view } = await f.say(id, '今天下班路上下雨了', 2);
  const request = f.answers().at(-1), payload = request.payload;
  assert.equal(request.url, '/v1/chat/completions'); assert.equal(request.authorization, `Bearer ${f.mock.key}`);
  assert.equal(payload.model, FAST); assert.equal(payload.stream, true); assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(payload.messages[0].role, 'system'); assert.match(payload.messages[0].content, /现在接的模型服务没有联网搜索/); assert.match(payload.messages[0].content, /7\. 你会画画/);
  assert.equal(payload.max_tokens, 8192); assert.equal(payload.enable_thinking, false);
  for (const field of ['max_completion_tokens', 'store', 'reasoning_effort', 'reasoning', 'thinking_budget', 'include', 'tool_choice']) assert(!(field in payload), `${field} is not sent`);
  assert(!JSON.stringify(payload).includes('web_search'));
  assert.deepEqual(payload.tools.map(tool => tool.function.name).sort(), ['add_todo', 'cancel_or_done', 'draw_picture', 'list_reminders', 'set_reminder']);
  assert(payload.tools.every(tool => tool.type === 'function' && !('strict' in tool.function)), 'no strict field');
  const reply = view.messages[1]; assert.equal(reply.status, 'done'); assert.equal(reply.content, `你好呀，我是祢豆子（${FAST}）。`); assert.equal(reply.model, FAST);
  const search = await f.post('/api/runs', { sessionId: id, requestId: randomUUID(), message: '帮我查一下今天的新闻', searchEnabled: true });
  assert.equal(search.status, 400); assert.match(search.body.error, /现在接的硅基流动没有联网搜索，请关闭联网后重试/);
});

test('deep thinking asks for enable_thinking with a budget, adds the budget to max_tokens, and keeps the reasoning on the reply', async t => {
  const f = await fixture(t), id = randomUUID();
  const { view } = await f.say(id, '需要深想的问题', 2, { thinking: true });
  const payload = f.answers().at(-1).payload;
  assert.equal(payload.model, MAIN, 'deep thinking goes to the main model');
  assert.equal(payload.enable_thinking, true); assert.equal(payload.thinking_budget, THINKING_BUDGETS.medium); assert.equal(payload.max_tokens, 8192 + THINKING_BUDGETS.medium);
  const reply = view.messages[1];
  assert.equal(reply.thinking.text, '先想一想：用户的问题需要仔细分析。'); assert.doesNotMatch(reply.content, /先想一想/);
  await f.say(id, '那换个话题吧', 4);
  const after = f.answers().at(-1).payload;
  assert.equal(after.enable_thinking, false); assert(!('thinking_budget' in after));
  assert(!JSON.stringify(after.messages).includes('先想一想'), 'earlier reasoning is not replayed');
});

test('retries: a missing fast model falls back to the main model, a refused thinking switch is dropped for good, a text-only model gets the images replaced', async t => {
  const f = await fixture(t), id = randomUUID();
  f.mock.control.missing.add(FAST);
  const first = await f.say(id, '早上好', 2);
  assert.equal(first.view.messages[1].model, MAIN); assert.deepEqual(f.mock.rejected.map(item => [item.model, item.reason]), [[FAST, 'missing']]);
  await f.say(id, '嗯嗯', 4); assert.equal(f.answers().at(-1).payload.model, MAIN, 'the missing fast model is skipped for a while');
  f.mock.control.rejectSwitch.add(MAIN);
  const refused = await f.say(id, '再聊一句', 6);
  assert.equal(refused.view.messages[5].status, 'done'); assert(!('enable_thinking' in f.answers().at(-1).payload), 'sent again without the switch');
  const rejectedBefore = f.mock.rejected.length;
  await f.say(id, '还在吗', 8); assert(!('enable_thinking' in f.answers().at(-1).payload)); assert.equal(f.mock.rejected.length, rejectedBefore, 'not refused a second time');
  f.mock.control.textOnly.add(MAIN);
  const attachment = await f.upload(MOCK_PNG);
  const seen = await f.say(id, '这张图里是什么？', 10, { attachments: [{ id: attachment.id, name: attachment.name }] });
  assert.equal(seen.view.messages[9].status, 'done');
  const text = JSON.stringify(f.answers().at(-1).payload.messages);
  assert(!text.includes('image_url'), 'the retry carries no image'); assert.match(text, /image omitted: model does not support images/);
  assert.deepEqual(f.mock.rejected.at(-1), { model: MAIN, reason: 'vision' });
});

test('a reply that ends with finish_reason "eos" counts as finished; a rate-limited fast model hands this turn to the main model for a minute', async t => {
  const f = await fixture(t), id = randomUUID();
  f.mock.control.eos = true;
  const eos = await f.say(id, '晚上好', 2);
  assert.equal(eos.view.messages[1].status, 'done'); assert.equal(eos.view.messages[1].content, `你好呀，我是祢豆子（${FAST}）。`); assert.equal(eos.view.messages[1].note || '', '');
  f.mock.control.eos = false; f.mock.control.limited.add(FAST);
  const limited = await f.say(id, '在吗', 4);
  assert.equal(limited.view.messages[3].status, 'done'); assert.equal(limited.view.messages[3].model, MAIN);
  assert.deepEqual(f.mock.rejected.map(item => [item.model, item.reason]), [[FAST, 'limited']]);
  f.mock.control.limited.clear();
  await f.say(id, '嗯', 6); assert.equal(f.answers().at(-1).payload.model, MAIN, 'the fast model rests for a while');
  // 快模型那边太忙（503“50508 System is too busy now”，2026-10-12 实测遇到过）：一样改用主模型回答，不给对方报错。
  forgetUnavailable(); f.mock.control.busy.add(FAST);
  const busy = await f.say(id, '还在吗', 8);
  assert.equal(busy.view.messages[7].status, 'done'); assert.equal(busy.view.messages[7].model, MAIN);
  assert.deepEqual(f.mock.rejected.map(item => [item.model, item.reason]), [[FAST, 'limited'], [FAST, 'busy']]);
  assert.equal(cleanError(new Error('503 {"message":"50508 System is too busy now. Please try again later.","code":50508}'), { provider: PROVIDERS.siliconflow.id, providerName: '硅基流动' }), '硅基流动这会儿太忙了，请稍后重试。', 'busy everywhere: a plain sentence, not the raw English');
});

test('drawing: the tool calls the image API, downloads the picture without the key, saves it as an upload and shows it on the reply', async t => {
  const f = await fixture(t), id = randomUUID();
  // 用了工具的一轮是三条：对方的话、调工具的那一步、她最后的回答。
  const { view } = await f.say(id, 'DRAW_PROBE 画一张月下的小木屋给我看', 3);
  assert.equal(f.mock.images.length, 1);
  const asked = f.mock.images[0].payload;
  assert.deepEqual(asked, { model: 'Tongyi-MAI/Z-Image-Turbo', prompt: '月光下的小木屋，动漫插画', image_size: sizeFor('Tongyi-MAI/Z-Image-Turbo', 'landscape') }, 'one picture a call: batch_size is gone from the API');
  assert.deepEqual(f.mock.downloads, [{ authorization: null }], 'the temporary link is fetched without the key');
  const [call] = view.messages[1].tools;
  assert.equal(call.name, 'draw_picture'); assert.equal(call.label, '画画'); assert.equal(call.status, 'done');
  assert.equal(call.refs.length, 1); const ref = call.refs[0]; assert.match(ref, /^upload:[a-f0-9]{64}\.png$/);
  assert.deepEqual(await readdir(f.uploads), [ref.slice(7)]); assert.deepEqual(await readFile(path.join(f.uploads, ref.slice(7))), MOCK_PNG);
  const served = await fetch(f.url + '/api/uploads/' + ref.slice(7), { headers: { Cookie: f.session.cookie } });
  assert.equal(served.status, 200); assert.equal(served.headers.get('content-type'), 'image/png');
  assert.match(view.messages[2].content, /^画好啦（画好了，这张画已经显示给对方了。）/);
  assert(!JSON.stringify(f.answers().at(-1).payload).includes(ref.slice(7)), 'the model hears that it is shown, not the file name');
});

test('drawing: at most two pictures a turn; a refused prompt says so; switched off, the tool is not offered and the persona says it is off', async t => {
  const f = await fixture(t), id = randomUUID();
  // 三次工具调用各是一步，加上最后的回答：这一轮一共五条。
  const thrice = await f.say(id, 'DRAW_THRICE 画三张', 5);
  const calls = thrice.view.messages.flatMap(message => message.tools || []);
  assert.deepEqual(calls.map(call => call.status), ['done', 'done', 'error']); assert.match(calls[2].error, /这一轮已经画了 2 张了/);
  assert.equal(f.mock.images.length, 2);
  const flagged = await f.say(id, 'DRAW_PROBE SENSITIVE', 8);
  const [refused] = flagged.view.messages[6].tools;
  assert.equal(refused.status, 'error'); assert.match(refused.error, /内容没通过硅基流动的审核/); assert.equal(f.mock.images.length, 3);
  assert.equal((await f.post('/api/settings', { changes: { IMAGES: 'off' } })).status, 200);
  await f.say(id, 'DRAW_PROBE 再画一张', 10);
  const payload = f.answers().at(-1).payload;
  assert(!payload.tools.some(tool => tool.function.name === 'draw_picture')); assert.match(payload.messages[0].content, /7\. 画画现在关着/);
  assert.equal(f.mock.images.length, 3, 'no new picture after switching it off');
  assert.equal(f.answers().at(-1).toolCall, undefined);
  assert.equal((await f.get('/api/connection')).body.drawing, false);
});

test('drawPicture refuses unsafe links and non-images, maps a moderation refusal, and never leaks the key', async t => {
  const directory = await scratch(t, 'silicon-draw-'), uploads = createUploadStore(path.join(directory, 'uploads'));
  const config = { baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk-silicon-secret-123456', drawing: true, imageModel: 'Kwai-Kolors/Kolors', provider: 'siliconflow', providerName: '硅基流动' };
  const calls = [], reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchWith = (generate, download) => async (url, init = {}) => { calls.push({ url: String(url), auth: init.headers?.Authorization || null }); return String(url).endsWith('/images/generations') ? generate(JSON.parse(init.body)) : download(); };
  const picture = await drawPicture(config, { prompt: '樱花', shape: 'portrait' }, { uploads, fetchImpl: fetchWith(() => reply(200, { images: [{ url: 'https://s3.siliconflow.cn/temporary/x.png?sig=1' }], seed: 7 }), () => new Response(MOCK_PNG, { headers: { 'Content-Type': 'application/octet-stream' } })) });
  assert.match(picture.id, /^[a-f0-9]{64}\.png$/); assert.equal(picture.shape, 'portrait'); assert.equal(picture.seed, 7);
  assert.deepEqual(calls.map(call => call.auth), ['Bearer sk-silicon-secret-123456', null]);
  assert.equal(sizeFor('Kwai-Kolors/Kolors', 'portrait'), '768x1024'); assert.equal(sizeFor('Qwen/Qwen-Image', 'square'), '1328x1328'); assert.equal(sizeFor('Tongyi-MAI/Z-Image-Turbo', 'whatever'), '1024x1024');
  assert.equal(imageTypeOf(MOCK_PNG), 'image/png'); assert.equal(imageTypeOf(Buffer.from('<html>')), null);
  await assert.rejects(drawPicture(config, { prompt: '樱花' }, { uploads, fetchImpl: fetchWith(() => reply(200, { images: [{ url: 'http://evil.example/x.png' }] }), () => new Response(MOCK_PNG)) }), /图片地址无效/);
  await assert.rejects(drawPicture(config, { prompt: '樱花' }, { uploads, fetchImpl: fetchWith(() => reply(200, { images: [{ url: 'https://s3.siliconflow.cn/x' }] }), () => new Response('<html>not a picture</html>')) }), /给回的不是图片/);
  await assert.rejects(drawPicture(config, { prompt: '樱花' }, { uploads, fetchImpl: fetchWith(() => reply(400, { code: 20064, message: 'The request contains sensitive content and was rejected.' }), () => null) }), /内容没通过硅基流动的审核/);
  await assert.rejects(drawPicture(config, { prompt: '樱花' }, { uploads, fetchImpl: fetchWith(() => reply(401, { code: 30014, message: 'Token is invalid. sk-silicon-secret-123456' }), () => null) }), error => /硅基流动未接受 API Key/.test(error.message) && !error.message.includes('sk-silicon-secret'));
  await assert.rejects(drawPicture(config, { prompt: '   ' }, { uploads, fetchImpl: fetchWith(() => null, () => null) }), /还没说要画什么/);
  await assert.rejects(drawPicture({ ...config, drawing: false }, { prompt: '樱花' }, { uploads }), /画画现在用不了/);
  assert.match(drawingError(new Error('400 20015 width should be greater than 256'), config), /画画的参数没被接受（20015 width should be greater than 256）/);
});

test('settings: switching to SiliconFlow needs its key and brings its models; the page gets the live model list without the key', async t => {
  const relay = { baseUrl: 'https://www.zeoapi.com/v1', provider: 'zeoapi', model: 'gpt-5.6-sol', modelOptions: ['gpt-5.6-sol', 'gpt-5.6-terra'] };
  assert.throws(() => validateChanges({ API_BASE_URL: 'https://api.siliconflow.cn/v1' }, relay), /更换中转站地址时，需要同时填写这个中转站的 API Key/);
  assert.deepEqual(validateChanges({ API_BASE_URL: 'https://api.siliconflow.cn/v1', API_KEY: 'sk-silicon-test-key' }, relay), { API_BASE_URL: 'https://api.siliconflow.cn/v1', API_KEY: 'sk-silicon-test-key', API_PROTOCOL: 'openai-completions', API_MODEL: PROVIDERS.siliconflow.model, FAST_MODEL: PROVIDERS.siliconflow.fastModel, API_MODEL_OPTIONS: `${PROVIDERS.siliconflow.model},${PROVIDERS.siliconflow.fastModel}`, IMAGE_MODEL: 'Tongyi-MAI/Z-Image-Turbo', MODEL_CONTEXT_WINDOW: '65536' });
  assert.deepEqual(validateChanges({ API_BASE_URL: 'https://api.siliconflow.cn/v1', API_KEY: 'sk-silicon-test-key', API_MODEL: 'Qwen/Qwen3.5-122B-A10B' }, relay).API_MODEL, 'Qwen/Qwen3.5-122B-A10B', 'a model given with the switch is kept');
  assert.deepEqual(validateChanges({ API_BASE_URL: 'https://relay.example/v2', API_KEY: 'sk-other-relay-key' }, relay), { API_BASE_URL: 'https://relay.example/v2', API_KEY: 'sk-other-relay-key' }, 'relay to relay keeps the models');
  assert.deepEqual(validateChanges({ IMAGES: false, IMAGE_MODEL: 'Qwen/Qwen-Image' }, relay), { IMAGES: 'off', IMAGE_MODEL: 'Qwen/Qwen-Image' });
  assert.throws(() => validateChanges({ API_BASE_URL: 'https://api.siliconflow.cn/v1/chat/completions', API_KEY: 'sk-silicon-test-key' }, relay), /不要包含 \/chat\/completions/);

  const directory = await scratch(t, 'silicon-settings-'), file = path.join(directory, 'config.env');
  await writeFile(file, '# 我的配置\nAPI_BASE_URL=https://www.zeoapi.com/v1\nAPI_PROTOCOL=openai-responses\nAPI_MODEL=gpt-5.6-sol\nAPI_KEY=sk-relay-old-key-1\nMODEL_CONTEXT_WINDOW=500000\n');
  const before = await readConfig(file); assert.equal(before.provider, 'zeoapi');
  const view = settingsView(before); assert.deepEqual(view.provider, { id: 'zeoapi', name: '中转站', webSearch: true, drawing: false, voice: false }); assert.equal(view.settings.IMAGES, 'on');

  const f = await fixture(t);
  const listed = await f.get('/api/models');
  assert.equal(listed.status, 200); assert.equal(listed.body.provider, 'siliconflow');
  assert.deepEqual(listed.body.chat, [{ id: 'Qwen/Qwen3.6-35B-A3B', vision: true }, { id: 'Pro/moonshotai/Kimi-K2.6', vision: true }, { id: 'zai-org/GLM-5.3', vision: false }]);
  assert.deepEqual(listed.body.image, ['Tongyi-MAI/Z-Image-Turbo', 'Qwen/Qwen-Image'], 'edit models need a picture first and are left out');
  assert.deepEqual(listed.body.speech, ['fnlp/MOSS-TTSD-v0.5', 'FunAudioLLM/CosyVoice2-0.5B'], 'and the speech models for her voice');
  assert.deepEqual(listed.body.listen, ['Qwen/Qwen3-ASR-1.7B', 'XingChenAGI/XingChenASR-V3.2', 'FunAudioLLM/SenseVoiceSmall'], 'and the speech recognition models for voice input');
  assert.deepEqual(f.mock.modelQueries.sort(), ['?type=audio&sub_type=speech-to-text', '?type=audio&sub_type=text-to-speech', '?type=image', '?type=text&sub_type=chat']);
  await f.get('/api/models'); assert.equal(f.mock.modelQueries.length, 4, 'remembered for a few minutes');
  await f.get('/api/models?refresh=1'); assert.equal(f.mock.modelQueries.length, 8, 'refresh asks again');
  assert(!JSON.stringify(listed.body).includes(f.mock.key));
  f.mock.control.badKey = true;
  const refused = await f.get('/api/models?refresh=1');
  assert.deepEqual(refused.body.chat, []); assert.match(refused.body.error, /硅基流动未接受 API Key/);
  const settings = (await f.get('/api/settings')).body;
  assert.equal(settings.readOnly.API_PROTOCOL, 'openai-completions'); assert.equal(settings.provider.id, 'siliconflow'); assert.equal(settings.settings.IMAGE_MODEL, 'Tongyi-MAI/Z-Image-Turbo');
  const saved = await f.post('/api/settings', { changes: { API_BASE_URL: 'http://127.0.0.1:9/v1' } });
  assert.equal(saved.status, 400, 'a new host still needs its key'); assert.match(saved.body.error, /需要同时填写/);
  const moved = await f.post('/api/settings', { changes: { API_BASE_URL: 'http://127.0.0.1:9/v1', API_KEY: 'sk-proxy-key-123' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body)); assert.equal(moved.body.settings.API_MODEL, MAIN, 'API_PROVIDER pins the provider: the models stay');
  assert.doesNotMatch(await readFile(f.configPath, 'utf8'), /API_PROTOCOL/);
});
