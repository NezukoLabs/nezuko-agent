import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createNezukoServer } from '../server.mjs';
import { signIn } from './auth-helper.mjs';
import { readConfig, publicConfig, PROVIDERS } from '../config.mjs';
import { validateChanges, settingsView, SETTINGS } from '../settings.mjs';
import { createVoiceService, speechKey, voiceParam, speechText, audioKind, voiceError, humInput, VOICE_LIMITS, SLOW_SPEED, PRESET_VOICES, HUM_STYLE } from '../voice.mjs';
import { costOf, priceOf, PRICES, PURPOSES, SPEECH_PRICE_DATE } from '../usage.mjs';
import { createSiliconMock, MOCK_SPEECH } from './siliconflow-mock.mjs';

// 她的声音（voice.mjs）：配置和设置的新项、缓存的键、交给接口的写法、服务里念一段话（第一次请求、再听走缓存不花钱、还在合成时边收边给）、
// 用量按字节记、字数和同时请求的上限、报错的说法、自己的音色（列出、用录音做、删掉）、缓存满了先删最久没听的、清空缓存。
// 全部在 test/tmp 下的独立目录里，只用本地模拟的硅基流动（API_PROVIDER=siliconflow 把本机地址当成硅基流动）；桌面的数据不碰。
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp'); await mkdir(root, { recursive: true });
const MODEL = 'FunAudioLLM/CosyVoice2-0.5B';
const scratch = async (t, prefix) => { const directory = await mkdtemp(path.join(root, prefix)); t.after(async () => { assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }); return directory; };
const near = (actual, expected, label) => assert(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} ≠ ${expected}`);

async function fixture(t, extra = 'VOICE=on\n') {
  const directory = await mkdtemp(path.join(root, 'voice-')), configPath = path.join(directory, 'config.env'), indexPath = path.join(directory, 'index.html'), store = path.join(directory, 'store');
  await mkdir(store, { recursive: true }); await writeFile(indexPath, '<!doctype html><title>voice test</title>');
  await writeFile(path.join(store, 'onboarding.json'), JSON.stringify({ version: 1, status: 'skipped', at: 1 }));
  const mock = createSiliconMock(); await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  await writeFile(configPath, `API_BASE_URL=http://127.0.0.1:${mock.server.address().port}/v1\nAPI_PROVIDER=siliconflow\nAPI_KEY=${mock.key}\nREQUEST_TIMEOUT_SECONDS=20\nMEMORY=off\nGREETING=off\nHER_LIFE=off\nRECENT_DAYS=off\nYOUR_WEEK=off\nDIARY=off\n${extra}`);
  const f = { directory, store, mock, configPath, cache: path.join(store, 'voice-cache') };
  f.app = createNezukoServer({ configPath, indexPath, dbPath: path.join(store, 'history.sqlite'), appDbPath: path.join(store, 'app.sqlite'), uploadsDir: path.join(store, 'uploads') });
  await new Promise(resolve => f.app.listen(0, '127.0.0.1', resolve)); await f.app.ready;
  f.url = `http://127.0.0.1:${f.app.address().port}`; f.session = await signIn(f.app); f.headers = f.session.headers;
  f.get = async route => { const response = await fetch(f.url + route, { headers: f.headers }); return { status: response.status, body: await response.json() }; };
  f.post = async (route, body) => { const response = await fetch(f.url + route, { method: 'POST', headers: f.headers, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  f.speak = body => f.post('/api/voice/speak', { persona: 'human', ...body });
  // 页面的 <audio> 取声音：只带 cookie，不带令牌。
  f.audio = async url => { const response = await fetch(f.url + url, { headers: { Cookie: f.session.cookie } }); return { status: response.status, type: response.headers.get('content-type'), length: response.headers.get('content-length'), bytes: Buffer.from(await response.arrayBuffer()) }; };
  f.settings = async changes => { const result = await f.post('/api/settings', { changes }); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };
  t.after(async () => { if (f.app.listening) { f.app.closeAllConnections(); await new Promise(resolve => f.app.close(resolve)); await f.app.historyClosed; } mock.server.closeAllConnections(); await new Promise(resolve => mock.server.close(resolve)); assert(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return f;
}

test('config: the voice is off by default, reads its settings with fallbacks, and only SiliconFlow has a voice service', async t => {
  const directory = await scratch(t, 'voice-config-'), file = path.join(directory, 'config.env');
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\n');
  const silicon = await readConfig(file);
  assert.equal(silicon.voice, false); assert.equal(silicon.voiceAuto, 'chat'); assert.equal(silicon.voiceModel, MODEL); assert.equal(silicon.voiceHuman, 'claire'); assert.equal(silicon.voiceDemon, 'diana');
  assert.equal(silicon.voiceSpeed, 1); assert.equal(silicon.voiceVolume, 80); assert.equal(silicon.voiceSupported, true);
  const status = publicConfig(silicon); assert.equal(status.voice, false); assert.equal(status.voiceAuto, 'chat'); assert.equal(status.voiceVolume, 80); assert.equal(status.voiceSupported, true);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nVOICE=on\nVOICE_AUTO=all\nVOICE_MODEL=fnlp/MOSS-TTSD-v0.5\nVOICE_HUMAN=anna\nVOICE_DEMON=speech:mine:abc:1\nVOICE_SPEED=1.25\nVOICE_VOLUME=55\n');
  const set = await readConfig(file);
  assert.deepEqual([set.voice, set.voiceAuto, set.voiceModel, set.voiceHuman, set.voiceDemon, set.voiceSpeed, set.voiceVolume], [true, 'all', 'fnlp/MOSS-TTSD-v0.5', 'anna', 'speech:mine:abc:1', 1.25, 55]);
  await writeFile(file, 'API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nVOICE=yes\nVOICE_AUTO=sometimes\nVOICE_HUMAN=Claire!\nVOICE_DEMON=\nVOICE_SPEED=3\nVOICE_VOLUME=120\n');
  const wrong = await readConfig(file);
  assert.deepEqual([wrong.voice, wrong.voiceAuto, wrong.voiceHuman, wrong.voiceDemon, wrong.voiceSpeed, wrong.voiceVolume], [false, 'chat', 'claire', 'diana', 1, 80], 'anything unreadable falls back to the defaults');
  await writeFile(file, 'API_BASE_URL=https://relay.example/v1\nAPI_KEY=sk-relay-test-key\nVOICE=on\n');
  const relay = await readConfig(file);
  assert.equal(relay.voiceSupported, false); assert.equal(relay.voiceModel, ''); assert.equal(PROVIDERS.zeoapi.voice, false); assert.equal(publicConfig(relay).voiceSupported, false);
});

test('settings: the voice keys are validated, written as config.env text and shown to the page', async () => {
  for (const key of ['VOICE', 'VOICE_AUTO', 'VOICE_MODEL', 'VOICE_HUMAN', 'VOICE_DEMON', 'VOICE_SPEED', 'VOICE_VOLUME']) assert(SETTINGS[key], key);
  assert.deepEqual(validateChanges({ VOICE: true, VOICE_AUTO: 'ALL', VOICE_HUMAN: 'bella', VOICE_DEMON: 'speech:mine:abc:1', VOICE_SPEED: 0.85, VOICE_VOLUME: '40', VOICE_MODEL: MODEL }, null),
    { VOICE: 'on', VOICE_AUTO: 'all', VOICE_HUMAN: 'bella', VOICE_DEMON: 'speech:mine:abc:1', VOICE_SPEED: '0.85', VOICE_VOLUME: '40', VOICE_MODEL: MODEL });
  assert.deepEqual(validateChanges({ VOICE_SPEED: '1.50' }, null), { VOICE_SPEED: '1.5' });
  assert.deepEqual(validateChanges({ VOICE_SPEED: '2' }, null), { VOICE_SPEED: '2' });
  for (const speed of ['0.4', '2.01', '1.234', 'fast', '', '-1']) assert.throws(() => validateChanges({ VOICE_SPEED: speed }, null), /语速需要是 0\.5 到 2 之间的数/, speed);
  for (const voice of ['', 'Claire', '克莱尔', 'speech:', 'speech:a b', 'x'.repeat(40)]) assert.throws(() => validateChanges({ VOICE_HUMAN: voice }, null), /人类时期的音色需要是预置音色的名字/, voice);
  assert.throws(() => validateChanges({ VOICE_AUTO: 'sometimes' }, null), /自动念出来只能是 off、chat、all 之一/);
  assert.throws(() => validateChanges({ VOICE_VOLUME: 101 }, null), /音量需要是 0 到 100 之间的整数/);
  const view = settingsView({ ...await readConfigFrom('API_BASE_URL=https://api.siliconflow.cn/v1\nAPI_KEY=sk-silicon-test-key\nVOICE=on\nVOICE_SPEED=0.9\n') });
  assert.equal(view.settings.VOICE, 'on'); assert.equal(view.settings.VOICE_AUTO, 'chat'); assert.equal(view.settings.VOICE_SPEED, 0.9); assert.equal(view.settings.VOICE_VOLUME, 80);
  assert.equal(view.settings.VOICE_HUMAN, 'claire'); assert.equal(view.settings.VOICE_MODEL, MODEL); assert.equal(view.provider.voice, true);
  assert.deepEqual(view.limits.VOICE_SPEED, { min: 0.5, max: 2 }); assert.deepEqual(view.limits.VOICE_VOLUME, { min: 0, max: 100 }); assert.deepEqual(view.limits.VOICE_AUTO, { values: ['off', 'chat', 'all'] });
});
async function readConfigFrom(text) {
  const directory = await mkdtemp(path.join(root, 'voice-view-')), file = path.join(directory, 'config.env');
  try { await writeFile(file, text); return await readConfig(file); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('the request is written the way the real service took it on 2026-10-09; one cache key per model, voice, speed and text', () => {
  assert.equal(voiceParam(MODEL, 'claire'), `${MODEL}:claire`);
  assert.equal(voiceParam(MODEL, 'speech:mine:abc:1'), 'speech:mine:abc:1', 'a voice made from a recording goes as it is');
  const base = { model: MODEL, voice: 'claire', speed: 1, text: '今天也辛苦啦。' }, key = speechKey(base);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(speechKey({ ...base, speed: 1.0000001 }), key, 'the speed counts to two decimals');
  for (const change of [{ model: 'fnlp/MOSS-TTSD-v0.5' }, { voice: 'diana' }, { speed: 0.85 }, { text: '今天也辛苦啦！' }]) assert.notEqual(speechKey({ ...base, ...change }), key, JSON.stringify(change));
  assert.equal(speechText('  嗯嗯！\n\n今天\t也辛苦啦。 '), '嗯嗯！ 今天 也辛苦啦。');
  assert.equal(speechText('a' + String.fromCharCode(0x2028) + 'b' + String.fromCharCode(7) + 'c'), 'a b c', 'line separators and control characters become spaces');
  assert.throws(() => speechText('   '), /没有要念的文字/); assert.throws(() => speechText(42), /要念的文字不对/);
  assert.equal(speechText('字'.repeat(VOICE_LIMITS.maxChars)).length, VOICE_LIMITS.maxChars);
  assert.throws(() => speechText('字'.repeat(VOICE_LIMITS.maxChars + 1)), /一次最多念 300 个字/);
  assert.equal(audioKind('audio/mpeg', Buffer.from('ID3')), 'mp3'); assert.equal(audioKind('audio/wav', Buffer.alloc(4)), 'wav'); assert.equal(audioKind('application/octet-stream', Buffer.from('RIFF....WAVE')), 'wav');
  assert.equal(audioKind('', Buffer.from('OggS')), 'ogg'); assert.equal(audioKind('', Buffer.from([0xff, 0xf3, 0x00])), 'mp3');
  assert.equal(PRESET_VOICES.length, 8); assert.equal(PRESET_VOICES[0].id, 'claire'); assert.equal(PRESET_VOICES[1].id, 'diana'); assert.equal(SLOW_SPEED, 0.85);
  // 语音的价钱：合成每千字节 0.05 元，识别免费；只有接硅基流动时估钱。
  assert.equal(SPEECH_PRICE_DATE, '2026-10-09'); assert.deepEqual({ ...PRICES[MODEL] }, { kilobyte: 0.05 }); assert.deepEqual({ ...PRICES['FunAudioLLM/SenseVoiceSmall'] }, { second: 0 });
  near(costOf(priceOf('siliconflow', MODEL), { bytes: 79 }), 0.00395, 'the 33-character line measured on 2026-10-09'); assert.equal(priceOf('zeoapi', MODEL), null);
  assert.equal(PURPOSES.speech, '她说话'); assert.equal(PURPOSES.listen, '语音输入');
  // 报错：认得出的说清楚，密钥去掉。
  const config = { provider: 'siliconflow', providerName: '硅基流动', apiKey: 'sk-voice-test-key' };
  assert.equal(voiceError(new Error('400 20015 voice uri not found'), config), '这个音色用不了了（可能被删掉了），请在设置“她”这一页的“声音”里换一个音色。');
  assert.match(voiceError(new Error('400 20012 Model does not exist. Please check it carefully.'), config), /找不到这个接口或模型/);
  assert.match(voiceError(new Error('403 30011 Please complete real-name authentication first.'), config, { upload: true }), /实名认证/);
  assert(!voiceError(new Error('500 boom sk-voice-test-key'), config).includes('sk-voice-test-key'));
});

test('speaking: off by default except for the audition, then one request that streams to the page, and the second time from the cache for free', async t => {
  const f = await fixture(t, '');
  let refused = await f.speak({ text: '今天也辛苦啦。' });
  assert.equal(refused.status, 409); assert.equal(refused.body.code, 'VOICE_OFF'); assert.equal(f.mock.speech.length, 0, 'nothing was asked while the voice is off');
  const preview = await f.speak({ text: '你好，我是祢豆子。', preview: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.body)); assert.equal(f.mock.speech.length, 1, 'the audition in Settings works with the voice off');
  await f.settings({ VOICE: 'on' });
  const first = await f.speak({ text: '今天也辛苦啦。' });
  assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.cached, false); assert.match(first.body.url, /^\/api\/voice\/audio\/[a-f0-9]{64}\.mp3$/);
  const sent = f.mock.speech.at(-1);
  assert.deepEqual(sent.payload, { model: MODEL, input: '今天也辛苦啦。', voice: `${MODEL}:claire`, response_format: 'mp3', sample_rate: 32000, stream: true, speed: 1, gain: 0 });
  assert.equal(sent.authorization, `Bearer ${f.mock.key}`, 'the key is used only towards the model service');
  const heard = await f.audio(first.body.url);
  assert.equal(heard.status, 200); assert.equal(heard.type, 'audio/mpeg'); assert(heard.bytes.equals(MOCK_SPEECH), 'the page gets the whole voice');
  // 写进缓存以后：同一段话再要一次不再请求，直接给文件（带长度）。
  for (let n = 0; n < 50 && !(await readdir(f.cache).catch(() => [])).some(name => name.endsWith('.mp3') && name.startsWith(first.body.key)); n++) await delay(20);
  const before = f.mock.speech.length, again = await f.speak({ text: '今天也辛苦啦。' });
  assert.equal(again.status, 200); assert.equal(again.body.cached, true); assert.equal(again.body.url, first.body.url); assert.equal(f.mock.speech.length, before, 'listening again costs nothing');
  const file = await f.audio(again.body.url); assert(file.bytes.equals(MOCK_SPEECH)); assert.equal(Number(file.length), MOCK_SPEECH.length);
  // 鬼时期用她的音色，慢一点（晚安）在语速上乘 0.85，换了语速是另一段声音。
  await f.speak({ text: '嗯嗯！', persona: 'demon' }); assert.equal(f.mock.speech.at(-1).payload.voice, `${MODEL}:diana`);
  await f.speak({ text: '晚安，好好睡一觉吧。', slow: true }); assert.equal(f.mock.speech.at(-1).payload.speed, 0.85);
  await f.settings({ VOICE_SPEED: '1.2', VOICE_HUMAN: 'anna' });
  const faster = await f.speak({ text: '今天也辛苦啦。' });
  assert.equal(faster.body.cached, false); assert.equal(f.mock.speech.at(-1).payload.speed, 1.2); assert.equal(f.mock.speech.at(-1).payload.voice, `${MODEL}:anna`);
  await f.speak({ text: '试听一下。', voice: 'david', preview: true }); assert.equal(f.mock.speech.at(-1).payload.voice, `${MODEL}:david`, 'the audition may name any voice');
  // 只有“嗯嗯！”这类声音的一段（hum）：CosyVoice 前面写上怎么哼；别的模型原样。
  await f.speak({ text: '嗯嗯！', persona: 'demon', hum: true });
  assert.equal(f.mock.speech.at(-1).payload.input, `${HUM_STYLE}<|endofprompt|>嗯嗯！`); assert.equal(humInput('fnlp/MOSS-TTSD-v0.5', '嗯嗯！'), '嗯嗯！');
  const humAgain = await f.speak({ text: '嗯嗯！', persona: 'demon', hum: true });
  assert.notEqual(humAgain.body.url, (await f.speak({ text: '嗯嗯！', persona: 'demon' })).body.url, 'the hummed one is another voice than the plain one');
  assert.equal((await f.speak({ text: '嗯', voice: 'Not A Voice' })).status, 400);
  // 用量：每次真的请求记一次，按文字的字节数算钱；从缓存放的不记。
  const report = await f.app.usage.report(), row = report.rows.find(item => item.id === 'speech');
  assert.equal(row.today.requests, f.mock.speech.length); assert.equal(row.today.priced, true);
  const bytes = f.mock.speech.reduce((sum, item) => sum + Buffer.byteLength(item.payload.input, 'utf8'), 0);
  assert.equal(row.today.bytes, bytes); near(row.today.cost, Math.round(bytes * 0.05 / 1000 * 1e6) / 1e6, 'cost');
  assert(report.models.some(item => item.model === MODEL && item.bytes === bytes));
  // 地址只能用 cookie 取（<audio> 带不了令牌），没登录不行，不认识的哈希 404。
  assert.equal((await fetch(f.url + first.body.url)).status, 401);
  assert.equal((await f.audio('/api/voice/audio/' + 'a'.repeat(64) + '.mp3')).status, 404);
});

test('a voice still being made is streamed to the page as it comes; the page gets its address once the first piece is there', async t => {
  const f = await fixture(t);
  f.mock.control.speechDelayMs = 400;
  const started = Date.now(), answer = await f.speak({ text: '从前，山脚下有一间小木屋。' }), waited = Date.now() - started;
  assert.equal(answer.status, 200); assert(waited >= 350, `the address comes with the first piece of voice (${waited} ms)`);
  const heard = await f.audio(answer.body.url);
  assert(heard.bytes.equals(MOCK_SPEECH), 'all of it, though only part had come when the page asked');
  // 同一段话同时要两次：只请求一次。
  f.mock.control.speechDelayMs = 300;
  const before = f.mock.speech.length;
  const [one, two] = await Promise.all([f.speak({ text: '月亮晚安。' }), f.speak({ text: '月亮晚安。' })]);
  assert.equal(one.body.url, two.body.url); assert.equal(f.mock.speech.length, before + 1, 'the same words are asked for once');
});

test('limits: at most 300 characters a time, two requests at once and a short queue; errors are said plainly without the key', async t => {
  const f = await fixture(t);
  assert.equal((await f.speak({ text: '字'.repeat(301) })).status, 400);
  f.mock.control.speechDelayMs = 600;
  const many = await Promise.all(Array.from({ length: 10 }, (_, n) => f.speak({ text: `第 ${n + 1} 句。` })));
  const busy = many.filter(item => item.status === 429);
  assert.equal(busy.length, 10 - VOICE_LIMITS.concurrent - VOICE_LIMITS.waiting, many.map(item => item.status).join(','));
  assert(busy.every(item => item.body.code === 'VOICE_BUSY' && /太多了/.test(item.body.error)));
  assert(f.app.voice.stats().running <= VOICE_LIMITS.concurrent);
  f.mock.control.speechDelayMs = 0;
  f.mock.control.speechFail = 403;
  let failed = await f.speak({ text: '额度不够的时候。' });
  assert.equal(failed.status, 502); assert.match(failed.body.error, /^硅基流动额度不足/); assert(!JSON.stringify(failed.body).includes(f.mock.key));
  f.mock.control.speechFail = 0; f.mock.control.missing.add(MODEL);
  failed = await f.speak({ text: '模型不在的时候。' });
  assert.equal(failed.status, 502); assert.match(failed.body.error, /找不到这个接口或模型/);
  f.mock.control.missing.clear();
  const usage = (await f.app.usage.report()).rows.find(item => item.id === 'speech').today;
  assert.equal(usage.noUsage, 0, 'refused requests are counted but cost nothing'); assert(usage.requests >= 2);
  // 接的不是硅基流动：没有语音接口，说清楚。
  await writeFile(f.configPath, (await readFile(f.configPath, 'utf8')).replace('API_PROVIDER=siliconflow', 'API_PROVIDER=zeoapi'));
  const relay = await f.speak({ text: '中转站。' });
  assert.equal(relay.status, 409); assert.equal(relay.body.code, 'VOICE_UNSUPPORTED'); assert.match(relay.body.error, /现在接的中转站没有语音接口，换成硅基流动以后她才能说话/);
  assert.equal((await f.get('/api/connection')).body.voiceSupported, false);
  assert.equal((await f.get('/api/voice/voices')).body.custom.length, 0);
});

test('her voices: the presets, the ones made from your recordings (listed, made and deleted at the model service), and the model list', async t => {
  const f = await fixture(t);
  let voices = (await f.get('/api/voice/voices')).body;
  assert.deepEqual(voices.presets.map(item => item.id), PRESET_VOICES.map(item => item.id)); assert.deepEqual(voices.custom, []);
  const recording = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(2000, 7)]);
  const upload = async (name, text, bytes = recording, type = 'audio/mpeg') => {
    const response = await fetch(f.url + '/api/voice/voices/add', { method: 'POST', headers: { Cookie: f.session.cookie, 'X-Nezuko-Token': f.session.token, 'Content-Type': type, 'X-Voice-Name': encodeURIComponent(name), 'X-Voice-Text': encodeURIComponent(text) }, body: bytes });
    return { status: response.status, body: await response.json() };
  };
  const made = await upload('my-voice', '今天天气真好，我们出去走走吧。');
  assert.equal(made.status, 201, JSON.stringify(made.body)); assert.match(made.body.uri, /^speech:my-voice:/); assert.equal(made.body.custom.length, 1);
  const sent = f.mock.voiceUploads.at(-1);
  assert.deepEqual([sent.model, sent.customName, sent.text, sent.fileType, sent.fileBytes], [MODEL, 'my-voice', '今天天气真好，我们出去走走吧。', 'audio/mpeg', recording.length]);
  voices = (await f.get('/api/voice/voices')).body;
  assert.deepEqual(voices.custom, [{ uri: made.body.uri, name: 'my-voice', model: MODEL }]);
  await f.settings({ VOICE_DEMON: made.body.uri });
  await f.speak({ text: '嗯嗯！', persona: 'demon' }); assert.equal(f.mock.speech.at(-1).payload.voice, made.body.uri);
  assert.equal((await upload('我的声音', '你好')).status, 400, 'the name is letters, digits, _ and -');
  assert.equal((await upload('ok', '')).status, 400, 'the words of the recording are needed');
  assert.equal((await upload('ok', '你好', Buffer.from('hello'), 'text/plain')).status, 415);
  f.mock.control.voiceForbidden = true;
  const forbidden = await upload('later', '你好呀。');
  assert.equal(forbidden.status, 502); assert.match(forbidden.body.error, /实名认证/);
  f.mock.control.voiceForbidden = false;
  const removed = await f.post('/api/voice/voices/delete', { uri: made.body.uri });
  assert.equal(removed.status, 200, JSON.stringify(removed.body)); assert.deepEqual(removed.body.custom, []); assert.equal(f.mock.voices.length, 0);
  assert.equal((await f.post('/api/voice/voices/delete', { uri: 'claire' })).status, 400);
  const models = (await f.get('/api/models')).body;
  assert.deepEqual(models.speech, ['fnlp/MOSS-TTSD-v0.5', MODEL]); assert(f.mock.modelQueries.includes('?type=audio&sub_type=text-to-speech'));
});

test('the cache: shown in Settings, cleared on request, and when full the voices not heard for longest go first', async t => {
  const directory = await scratch(t, 'voice-cache-'), cacheDir = path.join(directory, 'voice-cache');
  let clock = 1_800_000_000_000; const records = [];
  const fakeFetch = async (url, init) => {
    const text = JSON.parse(init.body).input, body = Buffer.alloc(1000, text.length);
    return new Response(body, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  };
  const service = createVoiceService({ cacheDir, fetchImpl: fakeFetch, now: () => clock, cacheBytes: 3500, usage: { record: entry => records.push(entry) } });
  const config = { provider: 'siliconflow', providerName: '硅基流动', voiceSupported: true, voiceModel: MODEL, voiceHuman: 'claire', voiceDemon: 'diana', voiceSpeed: 1, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' };
  const speak = async text => { const result = await service.speak(config, { text }); for (let n = 0; n < 50 && service.stats().jobs; n++) await delay(10); clock += 1000; return result; };
  const a = await speak('一'), b = await speak('二二'), c = await speak('三三三');
  assert.deepEqual(await service.cacheInfo(), { files: 3, bytes: 3000, limit: 3500 });
  assert.equal((await service.speak(config, { text: '一' })).cached, true, 'heard again: now the newest'); clock += 1000;
  await speak('四四四四');
  const names = (await readdir(cacheDir)).sort();
  assert(!names.some(name => name.startsWith(b.key)), 'the one not heard for longest was dropped first');
  assert(names.some(name => name.startsWith(a.key)) && names.some(name => name.startsWith(c.key)), 'the rest stay');
  const info = await service.cacheInfo(); assert(info.bytes <= 3500, JSON.stringify(info));
  assert.equal(records.length, 4, 'four voices made, the replay is not counted'); assert(records.every(entry => entry.purpose === 'speech' && entry.billed === true));
  // 重新开服务（新的 service）也认得目录里的缓存。
  const reopened = createVoiceService({ cacheDir, fetchImpl: async () => { throw new Error('should not be asked'); }, now: () => clock });
  assert.equal((await reopened.speak(config, { text: '三三三' })).cached, true);
  const cleared = await reopened.clearCache();
  assert.equal(cleared.removed, 3); assert.equal(cleared.freed, 3000); assert.equal(cleared.files, 0); assert.equal(cleared.bytes, 0);
  assert.deepEqual((await readdir(cacheDir)).filter(name => !name.startsWith('.')), []);
  // 设置页的接口：缓存多大，清空。
  const f = await fixture(t);
  await f.speak({ text: '缓存里放一段。' });
  for (let n = 0; n < 50 && (await f.get('/api/voice/cache')).body.files < 1; n++) await delay(20);
  assert.equal((await f.get('/api/voice/cache')).body.files, 1);
  const clear = await f.post('/api/voice/cache/clear', {});
  assert.equal(clear.status, 200); assert.equal(clear.body.removed, 1); assert.equal(clear.body.files, 0);
});
