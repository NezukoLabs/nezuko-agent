// 打电话的后端：打电话时语音识别用的模型（CALL_INPUT_MODEL，硅基流动默认 Qwen/Qwen3-ASR-1.7B，2026-10-10 测速以后定的）、
// /api/voice/listen?for=call 用它、按住说话照旧用 VOICE_INPUT_MODEL；/api/runs 带着 call 时这一轮的系统上下文多一行“在打电话”（CALL_NOTE）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig, publicConfig, PROVIDERS } from '../config.mjs';
import { validateChanges, settingsView, SETTINGS } from '../settings.mjs';
import { CALL_NOTE } from '../application.mjs';
import { createSiliconMock } from './siliconflow-mock.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const LISTEN = 'FunAudioLLM/SenseVoiceSmall', CALL = 'Qwen/Qwen3-ASR-1.7B';
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(3000, 7)]);

async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'call-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>call test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nAUTO_SWITCH_MODEL=off\nREQUEST_TIMEOUT_SECONDS=20\nMEMORY=off\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\nVOICE=on\n${extra}`);
  const f = { directory, store, mock };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.session = await signIn(f.app); f.headers = f.session.headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.listen = async route => { const response = await fetch(f.url + route, { method: 'POST', headers: { Cookie: f.session.cookie, 'X-Nezuko-Token': f.session.token, 'Content-Type': 'audio/wav' }, body: WAV }); return { status: response.status, body: await response.json() }; };
  // 发一轮、等它说完；回这一轮发给模型的请求。
  f.say = async (sessionId, message, extraBody = {}) => {
    const before = f.mock.requests.length;
    assert.equal((await f.post('/api/runs', { sessionId, requestId: randomUUID(), message, ...extraBody })).status, 202);
    for (let n = 0; n < 600; n++) { const view = (await f.get('/api/sessions/' + sessionId)).body; if (!view.busy && view.messages?.at(-1)?.status === 'done') break; await delay(25); }
    return f.mock.requests.slice(before).find(request => !request.summary);
  };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  return f;
}

test('the call model: Qwen3-ASR on SiliconFlow by default, CALL_INPUT_MODEL to change it, nothing on a relay; in Settings next to the voice input model', async t => {
  const directory = await mkdtemp(path.join(root, 'call-config-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.env');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\n');
  const silicon = await readConfig(file);
  assert.equal(PROVIDERS.siliconflow.callModel, CALL); assert.equal(silicon.callInputModel, CALL); assert.equal(silicon.voiceInputModel, LISTEN, 'push-to-talk keeps its own model');
  assert.equal(publicConfig(silicon).callSupported, true);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nCALL_INPUT_MODEL=XingChenAGI/XingChenASR-V3.2\n');
  assert.equal((await readConfig(file)).callInputModel, 'XingChenAGI/XingChenASR-V3.2');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nCALL_INPUT_MODEL=not a model\n');
  assert.equal((await readConfig(file)).callInputModel, CALL, 'a wrong value falls back to the default');
  await writeFile(file, 'API_BASE_URL=https://relay.example/v1\nAPI_KEY=sk-relay-test-key\n');
  const relay = await readConfig(file); assert.equal(relay.callInputModel, ''); assert.equal(publicConfig(relay).callSupported, false);
  assert(SETTINGS.CALL_INPUT_MODEL);
  assert.deepEqual(validateChanges({ CALL_INPUT_MODEL: 'FunAudioLLM/SenseVoiceSmall' }, null), { CALL_INPUT_MODEL: 'FunAudioLLM/SenseVoiceSmall' });
  assert.equal(settingsView(silicon).settings.CALL_INPUT_MODEL, CALL);
});

test('what you say on the phone is recognized with the call model, push-to-talk with its own; both off when voice input is off', async t => {
  const f = await fixture(t);
  assert.equal((await f.get('/api/connection')).body.callSupported, true);
  const called = await f.listen('/api/voice/listen?for=call');
  assert.equal(called.status, 200, JSON.stringify(called.body)); assert.equal(f.mock.transcriptions.at(-1).model, CALL);
  const held = await f.listen('/api/voice/listen');
  assert.equal(held.status, 200); assert.equal(f.mock.transcriptions.at(-1).model, LISTEN);
  const off = await fixture(t, 'VOICE_INPUT=off\n');
  const refused = await off.listen('/api/voice/listen?for=call');
  assert.equal(refused.status, 409); assert.equal(refused.body.code, 'LISTEN_OFF'); assert.equal(off.mock.transcriptions.length, 0);
});

test('a turn sent on the phone tells her so in the system context; an ordinary turn does not', async t => {
  const f = await fixture(t), id = randomUUID();
  assert.match(CALL_NOTE, /打电话/); assert.match(CALL_NOTE, /我写在聊天里给你/);
  const phoned = await f.say(id, '我回来啦', { call: true });
  assert(JSON.stringify(phoned.payload.messages).includes(CALL_NOTE), 'the call line is in the request');
  const typed = await f.say(id, '那我打字说');
  assert(!JSON.stringify(typed.payload.messages.slice(0, 1)).includes(CALL_NOTE), 'a typed turn has no call line');
  // 聊天记录照旧：两条都是普通的消息。
  const view = (await f.get('/api/sessions/' + id)).body;
  assert.deepEqual(view.messages.filter(row => row.role === 'user').map(row => row.content), ['我回来啦', '那我打字说']);
});
