import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig, publicConfig, PROVIDERS } from '../config.mjs';
import { validateChanges, settingsView, SETTINGS } from '../settings.mjs';
import { listenText, LISTEN_LIMITS } from '../voice.mjs';
import { priceOf } from '../usage.mjs';
import { createSiliconMock } from './siliconflow-mock.mjs';

// 语音输入（按住说话，voice.mjs 的 listen）：配置和设置的新项、认出来的字去掉标记、服务里一段录音只在内存里交给语音识别（multipart 的 model 和 file）、
// 用量按秒记（免费）、关着和不支持时说清楚、太大和不是录音的不收、出错的说法、录音不存盘、模型列表里的语音识别模型。
// 全部在 test/tmp 下的独立目录里，只用本地模拟的硅基流动；桌面的数据不碰。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const LISTEN = 'FunAudioLLM/SenseVoiceSmall';
const RECORDING = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(3000, 9)]);

async function fixture(t, extra = '') {
  const directory = await mkdtemp(path.join(root, 'listen-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>listen test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nREQUEST_TIMEOUT_SECONDS=20\nMEMORY=off\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\n${extra}`);
  const f = { directory, store, mock, configPath };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.session = await signIn(f.app); f.headers = f.session.headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.listen = async (bytes = RECORDING, type = 'audio/webm;codecs=opus') => {
    const response = await fetch(f.url + '/api/voice/listen', { method: 'POST', headers: { Cookie: f.session.cookie, 'X-Nezuko-Token': f.session.token, 'Content-Type': type }, body: bytes });
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return f;
}
const filesUnder = async directory => (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => path.relative(directory, path.join(entry.parentPath ?? entry.path, entry.name)));

test('config and settings: voice input is on by default, sends nothing by itself, uses SenseVoiceSmall; only SiliconFlow can listen', async t => {
  const directory = await mkdtemp(path.join(root, 'listen-config-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.env');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\n');
  const silicon = await readConfig(file);
  assert.deepEqual([silicon.voiceInput, silicon.voiceInputSend, silicon.voiceInputModel], [true, false, LISTEN]); assert.equal(PROVIDERS.siliconflow.listenModel, LISTEN);
  const status = publicConfig(silicon); assert.equal(status.voiceInput, true); assert.equal(status.voiceInputSend, false); assert.equal(status.voiceInputSupported, true);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nVOICE_INPUT=off\nVOICE_INPUT_SEND=on\nVOICE_INPUT_MODEL=Qwen/Qwen3-ASR-1.7B\n');
  const set = await readConfig(file); assert.deepEqual([set.voiceInput, set.voiceInputSend, set.voiceInputModel], [false, true, 'Qwen/Qwen3-ASR-1.7B']);
  await writeFile(file, 'API_BASE_URL=https://relay.example/v1\nAPI_KEY=sk-relay-test-key\n');
  const relay = await readConfig(file); assert.equal(relay.voiceInputModel, ''); assert.equal(publicConfig(relay).voiceInputSupported, false);
  for (const key of ['VOICE_INPUT', 'VOICE_INPUT_SEND', 'VOICE_INPUT_MODEL']) assert(SETTINGS[key], key);
  assert.deepEqual(validateChanges({ VOICE_INPUT: false, VOICE_INPUT_SEND: true, VOICE_INPUT_MODEL: 'XingChenAGI/XingChenASR-V3.2' }, null), { VOICE_INPUT: 'off', VOICE_INPUT_SEND: 'on', VOICE_INPUT_MODEL: 'XingChenAGI/XingChenASR-V3.2' });
  assert.throws(() => validateChanges({ VOICE_INPUT_SEND: 'maybe' }, null), /说完直接发送只能是 on、off 之一/);
  const view = settingsView(silicon); assert.equal(view.settings.VOICE_INPUT, 'on'); assert.equal(view.settings.VOICE_INPUT_SEND, 'off'); assert.equal(view.settings.VOICE_INPUT_MODEL, LISTEN);
});

test('what was heard: emotion and event marks, language tags and emoji go; nothing but punctuation is nothing', () => {
  assert.equal(listenText('嗯嗯，今天也辛苦了，哼晚饭吃了吗？要好好吃饭哦。😊'), '嗯嗯，今天也辛苦了，哼晚饭吃了吗？要好好吃饭哦。', 'SenseVoice on 2026-10-09: the emotion as an emoji at the end');
  assert.equal(listenText('<|zh|><|HAPPY|><|Speech|><|withitn|>今天天气真好。'), '今天天气真好。');
  assert.equal(listenText('🎼 明天 见 👏'), '明天 见');
  assert.equal(listenText('。😊'), ''); assert.equal(listenText(''), ''); assert.equal(listenText(null), ''); assert.equal(listenText('  \n '), '');
  assert.equal(listenText('I love it! 你呢？'), 'I love it! 你呢？');
  assert.equal(LISTEN_LIMITS.concurrent, 2); assert.equal(LISTEN_LIMITS.maxBytes, 4 * 1024 * 1024);
  // The free recognizer sometimes queues (31 s seen on 2026-10-09) and the recording is not kept, so it waits a full minute.
  assert.ok(LISTEN_LIMITS.timeoutMs >= 60000, LISTEN_LIMITS.timeoutMs);
  assert.deepEqual({ ...priceOf('siliconflow', LISTEN) }, { second: 0 });
});

test('listening: the recording goes to the speech service in memory only and the clean text comes back; counted in seconds, free', async t => {
  const f = await fixture(t);
  const connection = (await f.get('/api/connection')).body; assert.equal(connection.voiceInput, true); assert.equal(connection.voiceInputSupported, true); assert.equal(connection.voiceInputSend, false);
  const heard = await f.listen();
  assert.equal(heard.status, 200, JSON.stringify(heard.body));
  assert.deepEqual(heard.body, { text: '嗯嗯，今天也辛苦了，晚饭吃了吗？', seconds: 6 });
  const sent = f.mock.transcriptions.at(-1);
  assert.deepEqual([sent.model, sent.fileType, sent.fileName, sent.fileBytes, sent.authorization], [LISTEN, 'audio/webm', 'voice.webm', RECORDING.length, `Bearer ${f.mock.key}`]);
  // 只有标记、什么字都没有：回空的字，页面说没听清。
  f.mock.control.transcript = '<|nospeech|>😊';
  assert.deepEqual((await f.listen()).body, { text: '', seconds: 6 });
  // 用量：语音输入，按秒，免费；录音不存盘（数据目录里没有多出录音）。
  const row = (await f.app.usage.report()).rows.find(item => item.id === 'listen').today;
  assert.equal(row.requests, 2); assert.equal(row.seconds, 12); assert.equal(row.cost, 0); assert.equal(row.priced, true);
  const files = await filesUnder(f.store);
  assert(!files.some(name => /\.(webm|ogg|wav|mp3|m4a|mp4)$/i.test(name)) && !files.some(name => name.startsWith('uploads')) && !files.some(name => name.startsWith('voice-cache')), files.join(', '));
  // 模型列表里有语音识别的模型。
  const models = (await f.get('/api/models')).body; assert.deepEqual(models.listen, ['Qwen/Qwen3-ASR-1.7B', 'XingChenAGI/XingChenASR-V3.2', LISTEN]);
});

test('refused plainly: switched off, a relay, too long, not a recording, empty, and the speech service failing', async t => {
  const f = await fixture(t);
  assert.equal((await f.listen(RECORDING, 'text/plain')).status, 415);
  assert.equal((await f.listen(Buffer.alloc(0))).status, 400);
  const big = await f.listen(Buffer.alloc(LISTEN_LIMITS.maxBytes + 1));
  assert.equal(big.status, 413); assert.match(big.body.error, /一次最多说 60 秒/);
  f.mock.control.transcriptFail = 503;
  const failed = await f.listen();
  assert.equal(failed.status, 502); assert.equal(failed.body.code, 'LISTEN_FAILED'); assert(!JSON.stringify(failed.body).includes(f.mock.key));
  f.mock.control.transcriptFail = 0;
  const before = f.mock.transcriptions.length;
  await writeFile(f.configPath, (await readFile(f.configPath, 'utf8')) + 'VOICE_INPUT=off\n');
  const off = await f.listen();
  assert.equal(off.status, 409); assert.equal(off.body.code, 'LISTEN_OFF'); assert.match(off.body.error, /语音输入关着/);
  await writeFile(f.configPath, (await readFile(f.configPath, 'utf8')).replace('VOICE_INPUT=off\n', '').replace('API_PROVIDER=siliconflow', 'API_PROVIDER=zeoapi'));
  const relay = await f.listen();
  assert.equal(relay.status, 409); assert.equal(relay.body.code, 'VOICE_UNSUPPORTED'); assert.match(relay.body.error, /现在接的中转站没有语音接口，换成硅基流动以后才能听你说话/);
  assert.equal((await f.get('/api/connection')).body.voiceInputSupported, false);
  assert.equal(f.mock.transcriptions.length, before, 'nothing was sent while switched off or on a relay');
  const usage = (await f.app.usage.report()).rows.find(item => item.id === 'listen').today;
  assert.equal(usage.requests, 1); assert.equal(usage.seconds, 0, 'the failed one costs nothing');
});
