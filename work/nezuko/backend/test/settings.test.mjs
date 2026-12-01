import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn, connection } from './auth-helper.mjs';
import { readConfig } from '../config.mjs';
import { applyUpdates, validateChanges, replaceFile } from '../settings.mjs';
import { createMockProvider } from './mock-provider.mjs';

// 页面里的设置：改写 config.env 的规则、校验，以及通过服务保存后的效果。全部在 test/tmp 下的独立目录里。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const current = { baseUrl: 'https://relay.example/v1', model: 'gpt-6-astra', modelOptions: ['gpt-6-astra'] };
const refused = (changes, pattern, base = current) => assert.throws(() => validateChanges(changes, base), error => error.status === 400 && pattern.test(error.message), JSON.stringify(changes));

test('the config.env rewrite keeps BOM, line endings, comments, unknown keys and order', () => {
  const raw = '﻿# 我的配置\r\nAPI_BASE_URL=https://relay.example/v1\r\nAPI_MODEL=old\r\n\r\n# 自己加的\r\nMY_NOTE=keep me\r\nAPI_MODEL=older-duplicate\r\n';
  const next = applyUpdates(raw, { API_MODEL: 'new-model', MAX_OUTPUT_TOKENS: '4096' });
  assert.equal(next, '﻿# 我的配置\r\nAPI_BASE_URL=https://relay.example/v1\r\nAPI_MODEL=old\r\n\r\n# 自己加的\r\nMY_NOTE=keep me\r\nAPI_MODEL=new-model\r\nMAX_OUTPUT_TOKENS=4096\r\n', 'only the effective (last) line is replaced; a new key is appended');
  assert.deepEqual(parseEnv(next.slice(1)), { API_BASE_URL: 'https://relay.example/v1', API_MODEL: 'new-model', MY_NOTE: 'keep me', MAX_OUTPUT_TOKENS: '4096' });
  assert.equal(applyUpdates('A=1\nexport API_KEY=old', { API_KEY: 'sk-new-key-123' }), 'A=1\nAPI_KEY=sk-new-key-123\n', 'LF files stay LF and an export prefix is understood');
  assert.match(applyUpdates('', { API_MODEL: 'x-model' }), /^API_MODEL=x-model\r?\n$/);
});

test('changes are validated strictly', () => {
  assert.deepEqual(validateChanges({ MAX_OUTPUT_TOKENS: '4096', CONTEXT_COMPACTION: false, THINKING_LEVEL: 'HIGH', MODEL_CONTEXT_WINDOW: 200000 }, current), { MAX_OUTPUT_TOKENS: '4096', CONTEXT_COMPACTION: 'off', THINKING_LEVEL: 'high', MODEL_CONTEXT_WINDOW: '200000' });
  refused({}, /没有要保存的改动/); refused(null, /格式不正确/); refused([], /格式不正确/);
  refused({ PORT: 5000 }, /端口和协议只能/); refused({ API_PROTOCOL: 'x' }, /端口和协议只能/); refused({ SOMETHING_ELSE: 1 }, /不认识的设置项/);
  refused({ MAX_OUTPUT_TOKENS: 10 }, /单次回复上限需要是 64 到 32768/); refused({ MODEL_CONTEXT_WINDOW: 1.5 }, /整数/); refused({ REQUEST_TIMEOUT_SECONDS: '60\n' }, /不能包含换行/);
  refused({ CONTEXT_COMPACTION: 'maybe' }, /on、off/); refused({ THINKING_LEVEL: 'max' }, /low、medium、high/);
  refused({ API_MODEL: 'bad model' }, /模型名/); refused({ API_MODEL: '' }, /模型名/); refused({ API_MODEL: 'a#b' }, /模型名/);
  refused({ API_MODEL_OPTIONS: Array.from({ length: 13 }, (_, i) => `m${i}`) }, /最多 12 个/); refused({ API_MODEL_OPTIONS: 'ok,bad model' }, /无效的模型名/);
  assert.deepEqual(validateChanges({ API_MODEL_OPTIONS: ' a , b ,a,' }, current), { API_MODEL_OPTIONS: 'a,b' });
  for (const key of ['', 'short', 'has space key', 'has#hash-key', 'quote"key-123', '中文的密钥内容很长']) refused({ API_KEY: key, API_BASE_URL: 'https://relay.example/v1' }, /API Key/);
  refused({ API_BASE_URL: 'ftp://relay.example/v1' }, /http 或 https/); refused({ API_BASE_URL: 'https://user:pw@relay.example/v1' }, /账号密码/); refused({ API_BASE_URL: 'https://relay.example/v1/responses' }, /不要包含 \/responses/);
  // 换中转站主机必须带新密钥；同一主机换路径不用。当前配置读不出来时，改地址一律要带密钥。
  refused({ API_BASE_URL: 'https://other.example/v1' }, /需要同时填写这个中转站的 API Key/);
  assert.deepEqual(validateChanges({ API_BASE_URL: 'https://relay.example/api/v1/' }, current), { API_BASE_URL: 'https://relay.example/api/v1' });
  assert.deepEqual(validateChanges({ API_BASE_URL: 'https://other.example/v1', API_KEY: 'sk-other-relay-key' }, current), { API_BASE_URL: 'https://other.example/v1', API_KEY: 'sk-other-relay-key' });
  refused({ API_BASE_URL: 'https://relay.example/v1' }, /需要同时填写/, null);
  // 换模型时新旧两个都记进常用模型，最多保留最近 12 个。
  assert.deepEqual(validateChanges({ API_MODEL: 'deep-model' }, current), { API_MODEL: 'deep-model', API_MODEL_OPTIONS: 'gpt-6-astra,deep-model' });
  assert.equal(validateChanges({ API_MODEL: 'm12' }, { ...current, modelOptions: Array.from({ length: 12 }, (_, i) => `m${i}`) }).API_MODEL_OPTIONS.split(',').length, 12);
  assert.deepEqual(validateChanges({ API_MODEL: 'x-model', API_MODEL_OPTIONS: 'only-this' }, current), { API_MODEL: 'x-model', API_MODEL_OPTIONS: 'only-this' });
});

async function service(t, initial) {
  const directory = await mkdtemp(path.join(root, 'settings-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html');
  await writeFile(indexPath, '<!doctype html><title>settings test</title>');
  const mock = createMockProvider(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${mock.server.address().port}/v1`;
  await writeFile(configPath, initial(base));
  const f = { directory, configPath, mock, base };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(directory, 'store', 'history.sqlite'), appDbPath: path.join(directory, 'store', 'app.sqlite'), uploadsDir: path.join(directory, 'store', 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.auth = await signIn(f.app); f.token = f.auth.token; f.headers = f.auth.headers;
  f.get = () => fetch(f.url + '/api/settings', { headers: f.headers });
  f.save = (changes, headers = f.headers) => fetch(f.url + '/api/settings', { method: 'POST', headers, body: JSON.stringify({ changes }) });
  f.file = () => readFile(configPath, 'utf8');
  f.view = async id => (await fetch(f.url + '/api/sessions/' + id, { headers: f.headers })).json();
  f.say = async (id, message, count) => { assert.equal((await fetch(f.url + '/api/runs', { method: 'POST', headers: f.headers, body: JSON.stringify({ sessionId: id, requestId: randomUUID(), message }) })).status, 202); for (let n = 0; n < 400; n++) { const data = await f.view(id); if (!data.busy && data.messages?.length === count && data.messages.at(-1).status === 'done') return data; await delay(25); } throw new Error('run did not settle'); };
  t.after(async () => { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('the settings routes need a login and the page token, never return the key, and a saved model is used by the next message', async t => {
  const f = await service(t, base => `﻿# 用户自己的注释\r\nAPI_BASE_URL=${base}\r\nAPI_KEY=mock-local-key\r\nAPI_MODEL=gpt-6-astra\r\nAUTO_SWITCH_MODEL=off\r\nREQUEST_TIMEOUT_SECONDS=20\r\nMY_OWN_SETTING=keep\r\n`);
  assert.equal((await fetch(f.url + '/api/settings')).status, 401);
  assert.equal((await fetch(f.url + '/api/settings', { headers: { Cookie: f.headers.Cookie } })).status, 403);
  assert.equal((await f.save({ API_MODEL: 'x-model' }, { 'Content-Type': 'application/json', Cookie: f.headers.Cookie })).status, 403);
  assert.equal((await f.save({ API_MODEL: 'x-model' }, { ...f.headers, Origin: 'https://evil.example' })).status, 403);
  const read = await (await f.get()).json();
  assert.equal(read.settings.API_MODEL, 'gpt-6-astra'); assert.equal(read.settings.REQUEST_TIMEOUT_SECONDS, 20); assert.equal(read.settings.MODEL_CONTEXT_WINDOW, 131072); assert.equal(read.apiKeySet, true);
  assert.deepEqual(read.readOnly, { PORT: 4319, API_PROTOCOL: 'openai-responses' }); assert.deepEqual(read.limits.MAX_OUTPUT_TOKENS, { min: 64, max: 32768 });
  assert.doesNotMatch(JSON.stringify(read), /mock-local-key/, 'the key never leaves the local service');
  const id = randomUUID(); await f.say(id, '第一问', 2);
  const saved = await f.save({ API_MODEL: 'deep-model', THINKING_LEVEL: 'high' });
  assert.equal(saved.status, 200, await saved.clone().text());
  const body = await saved.json();
  assert.equal(body.settings.API_MODEL, 'deep-model'); assert.deepEqual(body.settings.API_MODEL_OPTIONS, ['gpt-6-astra', 'deep-model']); assert.equal(body.status.model, 'deep-model'); assert.doesNotMatch(JSON.stringify(body), /mock-local-key/);
  const file = await f.file();
  assert(file.startsWith('﻿# 用户自己的注释\r\n'), 'BOM and the first comment stay'); assert.match(file, /\r\nMY_OWN_SETTING=keep\r\n/); assert.doesNotMatch(file.replace(/\r\n/g, ''), /\n/, 'CRLF is kept');
  assert.match(file, /\r\nAPI_MODEL=deep-model\r\n/); assert.match(file, /THINKING_LEVEL=high\r\n/); assert.match(file, /API_MODEL_OPTIONS=gpt-6-astra,deep-model\r\n/);
  assert.equal((await connection(f.url, f.headers)).model, 'deep-model');
  // 下一条消息用新模型，还在同一段对话里继续。
  const next = await f.say(id, '换了模型继续问', 4);
  assert.equal(f.mock.requests.at(-1).payload.model, 'deep-model'); assert.equal(next.messages.length, 4);
  assert.deepEqual((await readdir(f.directory)).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left behind');
});

test('a refused save leaves config.env byte for byte unchanged; a new relay needs its own key, which is written but never read back', async t => {
  const f = await service(t, base => `API_BASE_URL=${base}\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\n`);
  const before = await f.file();
  for (const changes of [{ MAX_OUTPUT_TOKENS: 5 }, { PORT: 9999 }, { API_MODEL: 'bad model' }, { API_BASE_URL: 'https://other.example/v1' }, { API_KEY: 'x' }, { UNKNOWN: 1 }]) {
    const response = await f.save(changes); assert.equal(response.status, 400, JSON.stringify(changes)); assert.match((await response.json()).error, /./);
    assert.equal(await f.file(), before, JSON.stringify(changes));
  }
  assert.equal((await fetch(f.url + '/api/settings', { method: 'POST', headers: f.headers, body: '{"changes":' })).status, 400);
  const moved = await f.save({ API_BASE_URL: 'https://other.example/v1', API_KEY: 'sk-other-relay-key-2' });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.doesNotMatch(JSON.stringify(await moved.json()), /sk-other-relay-key-2/);
  assert.match(await f.file(), /^API_BASE_URL=https:\/\/other\.example\/v1\nAPI_KEY=sk-other-relay-key-2\nAPI_MODEL=gpt-6-astra\n$/);
  assert.doesNotMatch(JSON.stringify(await (await f.get()).json()), /sk-other-relay-key-2/);
  assert.equal((await readConfig(f.configPath)).apiKey, 'sk-other-relay-key-2');
});

test('saves from several requests at once are serialised and leave one valid file', async t => {
  const f = await service(t, base => `API_BASE_URL=${base}\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\n`);
  const values = [1000, 2000, 3000, 4000, 5000];
  const responses = await Promise.all(values.map(value => f.save({ MAX_OUTPUT_TOKENS: value })));
  assert.deepEqual(responses.map(response => response.status), values.map(() => 200));
  const config = await readConfig(f.configPath);
  assert(values.includes(config.maxOutputTokens)); assert.equal((await f.file()).match(/MAX_OUTPUT_TOKENS=/g).length, 1);
  assert.deepEqual((await readdir(f.directory)).filter(name => name.endsWith('.tmp')), []);
});

test('PERSONA picks the portrait and the way Nezuko talks: human by default, only human or demon, saved like the other settings', async t => {
  assert.deepEqual(validateChanges({ PERSONA: ' Demon ' }, current), { PERSONA: 'demon' }); refused({ PERSONA: 'ghost' }, /祢豆子的状态只能是 human、demon 之一/);
  const f = await service(t, base => `API_BASE_URL=${base}\nAPI_KEY=mock-local-key\nAPI_MODEL=gpt-6-astra\nREQUEST_TIMEOUT_SECONDS=20\n`);
  const read = async () => (await (await f.get()).json()).settings.PERSONA;
  assert.equal(await read(), 'human', 'no PERSONA line means the human Nezuko');
  const id = randomUUID(); await f.say(id, '你好', 2);
  const instructions = () => String(f.mock.requests.at(-1).payload.input[0].content).split('\n\n当前本机时间')[0];
  const before = instructions();
  assert.match(before, /变成鬼之前的祢豆子/);
  const saved = await f.save({ PERSONA: 'demon' });
  assert.equal(saved.status, 200, await saved.clone().text()); const body = await saved.json();
  assert.equal(body.settings.PERSONA, 'demon'); assert.deepEqual(body.saved, ['PERSONA']); assert.match(await f.file(), /^PERSONA=demon$/m);
  const file = await f.file(), refusal = await f.save({ PERSONA: 'ghost' });
  assert.equal(refusal.status, 400); assert.equal(await f.file(), file, 'a refused value leaves config.env as it was');
  await f.say(id, '再聊一句', 4);
  assert.notEqual(instructions(), before, 'the next message is told about the other Nezuko'); assert.match(instructions(), /变成鬼之后的祢豆子/);
  // 文件里手写错了按默认的人类时期。
  await writeFile(f.configPath, file.replace(/^PERSONA=.*$/m, 'PERSONA=ghost'));
  assert.equal((await readConfig(f.configPath)).persona, 'human'); assert.equal(await read(), 'human');
});

test('relay errors are explained by whole status codes, not by digits inside request ids', async () => {
  const { cleanError } = await import('../config.mjs');
  assert.match(cleanError(new Error('zeoapi API error (503): {"code":"model_not_found","message":"No available channel for model no-such-model under group codex (request id: 20260928081521765087074vzVWOYth)"}')), /找不到这个接口或模型/);
  assert.match(cleanError(new Error('429 Too Many Requests')), /额度不足或请求过于频繁/); assert.match(cleanError(new Error('Error: 404 Not Found')), /找不到这个接口或模型/);
  assert.match(cleanError(new Error('403 Forbidden')), /拒绝访问/); assert.match(cleanError(new Error('401 Invalid API key')), /未接受 API Key/);
  assert.equal(cleanError(new Error('upstream hiccup (request id: 2026401429404403)')), 'upstream hiccup (request id: 2026401429404403)', 'digits inside a request id are not status codes');
});

test('replacing a file waits and tries again while Windows keeps it busy, and gives up on anything else', async () => {
  const busy = code => Object.assign(new Error('busy'), { code });
  // EPERM、EACCES、EBUSY：等一下再试，成了就好。
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const calls = [];
    await replaceFile('a.tmp', 'a.json', { move: async (from, to) => { calls.push([from, to]); if (calls.length < 3) throw busy(code); } });
    assert.deepEqual(calls, [['a.tmp', 'a.json'], ['a.tmp', 'a.json'], ['a.tmp', 'a.json']], code);
  }
  // 一直被占着：试满次数就放弃，交出最后的错误。
  let tries = 0;
  await assert.rejects(replaceFile('b.tmp', 'b.json', { tries: 4, move: async () => { tries++; throw busy('EPERM'); } }), error => error.code === 'EPERM');
  assert.equal(tries, 4);
  // 别的错误（比如临时文件不见了）不再试。
  tries = 0;
  await assert.rejects(replaceFile('c.tmp', 'c.json', { move: async () => { tries++; throw busy('ENOENT'); } }), error => error.code === 'ENOENT');
  assert.equal(tries, 1);
  // 真的文件：替换掉原来的内容，临时文件没了。
  const directory = await mkdtemp(path.join(root, 'replace-')), file = path.join(directory, 'data.json'), temp = path.join(directory, '.data.json.tmp');
  try {
    await writeFile(file, 'old'); await writeFile(temp, 'new');
    await replaceFile(temp, file);
    assert.equal(await readFile(file, 'utf8'), 'new'); assert.deepEqual(await readdir(directory), ['data.json']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
