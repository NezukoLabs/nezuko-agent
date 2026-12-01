// 她的声音（语音合成）：她要念的话由本地服务交给模型服务的语音合成（POST {接口地址}/audio/speech），带着密钥去请求，密钥不出本地服务；页面拿到的
// 是一个本机的地址（/api/voice/audio/<哈希>.<扩展名>），交给 <audio> 边收边放。念过的按（模型、音色、语速、文字）的哈希存在 data/voice-cache 里，
// 再听一次直接从这里放，不再请求、不花钱；缓存超过上限时先删最久没听的。用录音做音色、列出和删掉自己做的音色也在这里。
// 2026-10-09 在硅基流动上实测（架构说明的“她开口说话”）：FunAudioLLM/CosyVoice2-0.5B，voice 写“模型名:音色名”（8 个预置音色）或者用录音做的音色
// （speech:…）；stream:true 时边合成边分块回 audio/mpeg（32 kHz 单声道 128 kbps），第一块约 0.5 秒到；一段长的只有开头一小句先到、其余合成完才一起来，
// 所以页面按句子分开要（motion-engine.js 的 speechPlan）。按输入文字的 UTF-8 字节数计费（usage.mjs 的 PRICES），从缓存里放的不算钱、不记用量。
// 语音输入（listen）：页面录下的一段话只在内存里交给模型服务的语音识别（POST {接口地址}/audio/transcriptions，multipart 的 model 和 file），转成文字就丢掉，
// 本机不存。2026-10-09 实测浏览器录的 webm/opus 直接收；6 个识别模型都免费，回 {text, usage:{type:'duration', seconds}}，SenseVoice 还会把情绪、事件
// 写成句尾的表情（listenText 去掉）。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanError, MODEL_ID, VOICE_ID } from './config.mjs';
import { replaceFile } from './settings.mjs';

// maxChars：一次最多合成多少字（页面按句子分，一段一般不到 90 字）；concurrent：同时最多几个合成请求，waiting：再排队的最多几个；
// timeoutMs：一个合成请求最多多久；firstMs：页面要地址时最多等第一块声音多久；audioBytes：一段声音最大多少字节；cacheBytes：缓存上限，超过时先删
// 最久没听的，删到九成；keepMs：合成好了却没写进缓存（磁盘出问题）时在内存里留多久；voiceBytes：做音色的录音最大多少字节。
export const VOICE_LIMITS = Object.freeze({ maxChars: 300, concurrent: 2, waiting: 6, timeoutMs: 30000, firstMs: 15000, audioBytes: 8 * 1024 * 1024, cacheBytes: 200 * 1024 * 1024, keepMs: 120000, voiceBytes: 10 * 1024 * 1024 });
// 晚安和睡前故事念得慢一点：在设置的语速上再乘这个数。
export const SLOW_SPEED = 0.85;
// 只有“嗯嗯！”这类声音的一段（页面标 hum）：CosyVoice 单念“嗯嗯！”只出来 0.1 秒的一下（2026-10-09 实测，识别也听不出字），前面用 <|endofprompt|>
// 写一句怎么念，就哼出两声鼻音（识别成“うんうん”，这句话本身不念出来）。这句话也按字节计费，同一段声音之后走缓存。只对 CosyVoice 这样写。
export const HUM_STYLE = '用可爱、轻快的鼻音轻轻哼出来。';
export const humInput = (model, text) => /cosyvoice/i.test(String(model)) ? `${HUM_STYLE}<|endofprompt|>${text}` : text;
// CosyVoice2 的 8 个预置音色（硅基流动文档，2026-10-09 实测 claire、diana 能用）。默认人类时期 claire（温柔女声），鬼时期 diana（欢快女声）。
export const PRESET_VOICES = Object.freeze([
  { id: 'claire', label: '温柔女声' }, { id: 'diana', label: '欢快女声' }, { id: 'anna', label: '沉稳女声' }, { id: 'bella', label: '激情女声' },
  { id: 'alex', label: '沉稳男声' }, { id: 'benjamin', label: '低沉男声' }, { id: 'charles', label: '磁性男声' }, { id: 'david', label: '欢快男声' },
].map(Object.freeze));
const AUDIO_TYPES = Object.freeze({ mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg' });
const problem = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
// 语音输入：一段录音最大 maxBytes（页面最多录 60 秒，webm/opus 约 0.3 MB，WAV 也不到 2 MB）；同时最多 concurrent 段；一段最多等 timeoutMs
// （免费的识别有时要排队，2026-10-09 实测一般 1–7 秒，慢的 21 秒、31 秒；录音不留着，超时就得再说一遍，所以多等一会儿）。
export const LISTEN_LIMITS = Object.freeze({ maxBytes: 4 * 1024 * 1024, concurrent: 2, timeoutMs: 60000 });
// 认出来的字：去掉情绪、事件、语种这些标记（<|HAPPY|>、<|zh|> 这样的，和 SenseVoice 写在句尾的表情 😊 🎼 😀 这些），合并空白；只剩标点时当作没认出字。
export function listenText(value) {
  const text = String(value ?? '').replace(/<\|[^|<>]{0,40}\|>/g, '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]/gu, '').replace(/\s+/g, ' ').trim();
  return text.replace(/[\p{P}\p{S}\s]/gu, '') ? text : '';
}

// 写给接口的 voice：预置音色前面要带模型名（FunAudioLLM/CosyVoice2-0.5B:claire），用录音做的音色（speech:…）原样。
export const voiceParam = (model, voice) => String(voice).startsWith('speech:') ? String(voice) : `${model}:${voice}`;
// 缓存的键：模型、音色、语速（两位小数）和文字一样，就是同一段声音。音量在页面上调，不算在里面。
export function speechKey({ model, voice, speed, text }) {
  return createHash('sha256').update(JSON.stringify([String(model), voiceParam(model, voice), Number(speed).toFixed(2), String(text)])).digest('hex');
}
// 交给合成的文字：页面已经清理过（只有她说出口的话），这里再去掉控制字符、合并空白；空的、太长的不收。
export function speechText(value) {
  if (typeof value !== 'string') throw problem(400, '要念的文字不对。');
  const text = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!text) throw problem(400, '没有要念的文字。');
  if (Array.from(text).length > VOICE_LIMITS.maxChars) throw problem(400, `一次最多念 ${VOICE_LIMITS.maxChars} 个字。`);
  return text;
}
// 声音的格式：先看接口给的 Content-Type，不认识再看开头几个字节（ID3 或帧头是 MP3，RIFF 是 WAV，OggS 是 Ogg）。都认不出时按 MP3。
export function audioKind(contentType, head) {
  const type = String(contentType || '').toLowerCase(), bytes = Buffer.from(head || []);
  if (/mpeg|mp3/.test(type)) return 'mp3';
  if (/wav|wave/.test(type)) return 'wav';
  if (/ogg|opus/.test(type)) return 'ogg';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF') return 'wav';
  if (bytes.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg';
  return 'mp3';
}
// 接口的报错（{code, message}、{error:{message}} 或者纯文字）取出说明，交给 voiceError。
async function failure(response) {
  const raw = await response.text().catch(() => '');
  let message = raw.slice(0, 300); try { const body = JSON.parse(raw); message = [body?.code, body?.message || body?.error?.message || ''].filter(Boolean).join(' ') || message; } catch {}
  return new Error(`${response.status} ${message}`.trim());
}
// 给页面的说明：认得出的说清楚（音色不对、要实名认证），其余按 config.mjs 的 cleanError（密钥不对、额度不够、连不上……），密钥都去掉。
export function voiceError(error, config = {}, { upload = false } = {}) {
  const text = String(error?.message || error || '');
  if (/\b(400|404)\b/.test(text) && /voice|uri|音色/i.test(text) && !/model/i.test(text)) return '这个音色用不了了（可能被删掉了），请在设置“她”这一页的“声音”里换一个音色。';
  if (upload && /\b403\b|real.?name|实名/i.test(text)) return '用录音做音色要先在硅基流动完成实名认证，认证以后再试一次。';
  return cleanError(error, config);
}

// cacheDir：data/voice-cache。usage：用量（usage.mjs）。endpoint：只有测试会给（把语音接口换成假的服务，这时不看模型服务有没有语音接口）；
// 启动入口不传，也没有配置项能改它。cacheBytes 也只有测试会换（看满了先删最久没听的）。
export function createVoiceService({ cacheDir, usage = null, fetchImpl = globalThis.fetch, now = () => Date.now(), endpoint = '', cacheBytes = VOICE_LIMITS.cacheBytes } = {}) {
  const jobs = new Map(), waiting = [];
  let running = 0, index = null, loading = null, listening = 0;
  const baseOf = config => endpoint || config.baseUrl;
  const supported = config => Boolean(config && (endpoint || config.voiceSupported === true) && MODEL_ID.test(String(config.voiceModel || '')));
  const listenSupported = config => Boolean(config && (endpoint || config.voiceSupported === true) && MODEL_ID.test(String(config.voiceInputModel || '')));
  const auth = config => ({ Authorization: `Bearer ${config.apiKey}` });
  function unsupported(config, what = '她才能说话') {
    if (config?.missing?.includes('API_KEY')) return problem(409, `还没有填 API Key，填好以后${what}。`, 'VOICE_UNSUPPORTED');
    return problem(409, `现在接的${config?.providerName || '模型服务'}没有语音接口，换成硅基流动以后${what}。`, 'VOICE_UNSUPPORTED');
  }

  // ---- 缓存：键 → {ext, size, used}，第一次用到时从目录读出来；used 是最近一次听的时刻（写进文件的修改时间，重启以后也认得）。----
  async function load() {
    if (index) return index;
    loading ||= (async () => {
      const found = new Map(); let names = [];
      try { names = await readdir(cacheDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      for (const name of names) {
        const match = /^([a-f0-9]{64})\.(mp3|wav|ogg)$/.exec(name); if (!match) continue;
        try { const info = await stat(path.join(cacheDir, name)); found.set(match[1], { ext: match[2], size: info.size, used: info.mtimeMs }); } catch {}
      }
      index = found; return found;
    })().finally(() => { loading = null; });
    return loading;
  }
  const fileOf = (key, ext) => path.join(cacheDir, `${key}.${ext}`);
  async function cached(key) {
    const item = (await load()).get(key); if (!item) return null;
    try { await stat(fileOf(key, item.ext)); } catch { index.delete(key); return null; }
    item.used = now(); const at = new Date(item.used); await utimes(fileOf(key, item.ext), at, at).catch(() => {});
    return item;
  }
  async function trim() {
    const items = await load(), limit = cacheBytes;
    let total = [...items.values()].reduce((sum, item) => sum + item.size, 0);
    if (total <= limit) return;
    for (const [key, item] of [...items].sort((a, b) => a[1].used - b[1].used)) {
      if (total <= limit * 0.9) break;
      if (jobs.has(key)) continue;
      try { await rm(fileOf(key, item.ext), { force: true }); } catch { continue; }
      items.delete(key); total -= item.size;
    }
  }
  async function save(job) {
    await mkdir(cacheDir, { recursive: true });
    const temp = path.join(cacheDir, `.${job.key}.${randomUUID()}.tmp`);
    try { await writeFile(temp, Buffer.concat(job.chunks), { flag: 'wx' }); await replaceFile(temp, fileOf(job.key, job.ext)); }
    catch (error) { await rm(temp, { force: true }).catch(() => {}); throw error; }
    (await load()).set(job.key, { ext: job.ext, size: job.size, used: now() });
    await trim().catch(() => {});
  }

  // ---- 合成：同一段话只请求一次（还在合成的接着用），同时最多 concurrent 个，排队的最多 waiting 个。----
  function pump() {
    while (running < VOICE_LIMITS.concurrent && waiting.length) {
      const task = waiting.shift(); running++;
      void task().finally(() => { running--; pump(); });
    }
  }
  function startJob(config, request) {
    if (waiting.length >= VOICE_LIMITS.waiting) throw problem(429, '她一下子要念的话太多了，等一会儿再试。', 'VOICE_BUSY');
    let firstDone; const first = new Promise(resolve => { firstDone = resolve; });
    const job = { key: request.key, ext: '', type: '', chunks: [], size: 0, done: false, error: '', listeners: new Set(), first, firstDone };
    job.notify = () => { for (const listener of [...job.listeners]) listener(); };
    jobs.set(job.key, job);
    waiting.push(() => run(job, config, request)); pump();
    return job;
  }
  async function run(job, config, { model, voice, speed, text }) {
    // 用量在知道收不收钱的时候记一次：接口收下了（回了 200）就按文字的字节数算钱；被拒绝、连不上的只记次数。
    let recorded = false;
    const record = billed => {
      if (recorded) return; recorded = true;
      try { usage?.record({ purpose: 'speech', provider: config.provider, model, bytes: billed ? Buffer.byteLength(text, 'utf8') : 0, billed }); } catch {}
    };
    try {
      const response = await fetchImpl(`${baseOf(config)}/audio/speech`, {
        method: 'POST', headers: { ...auth(config), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: text, voice: voiceParam(model, voice), response_format: 'mp3', sample_rate: 32000, stream: true, speed, gain: 0 }),
        signal: AbortSignal.timeout(VOICE_LIMITS.timeoutMs),
      });
      if (!response.ok) { record(false); throw await failure(response); }
      record(true);
      if (!response.body) throw new Error('模型服务没有回声音。');
      for await (const piece of response.body) {
        const chunk = Buffer.from(piece); if (!chunk.length) continue;
        if (!job.ext) { job.ext = audioKind(response.headers.get('content-type'), chunk); job.type = AUDIO_TYPES[job.ext]; }
        job.chunks.push(chunk); job.size += chunk.length;
        if (job.size > VOICE_LIMITS.audioBytes) throw new Error('这段声音太长了。');
        job.firstDone(); job.notify();
      }
      if (!job.size) throw new Error('模型服务没有回声音。');
      job.done = true; job.notify();
      try { await save(job); } catch { setTimeout(() => { if (jobs.get(job.key) === job) jobs.delete(job.key); }, VOICE_LIMITS.keepMs).unref?.(); return; }
      jobs.delete(job.key);
    } catch (error) {
      record(false); job.error = voiceError(error, config); jobs.delete(job.key); job.notify();
    } finally {
      job.firstDone();
    }
  }

  return {
    supported, listenSupported,
    // 语音输入：{audio（字节）, type（录音的类型）} 交给语音识别，回 {text, seconds}（text 去掉了标记；没认出字时是空的）。录音只在内存里，转完就丢掉。
    async listen(config, { audio, type = 'audio/webm' } = {}) {
      if (!listenSupported(config)) throw unsupported(config, '才能听你说话');
      const kind = String(type || '').toLowerCase().split(';')[0].trim();
      if (!/^audio\/[a-z0-9.+-]+$/.test(kind)) throw problem(415, '只收录音（audio/webm 这些）。');
      if (!Buffer.isBuffer(audio) || !audio.length) throw problem(400, '没有收到录音。');
      if (audio.length > LISTEN_LIMITS.maxBytes) throw problem(413, '这段录音太长了，一次最多说 60 秒。');
      if (listening >= LISTEN_LIMITS.concurrent) throw problem(429, '她一下子听不过来，等一会儿再说一次。', 'LISTEN_BUSY');
      listening++;
      const model = config.voiceInputModel;
      const record = (billed, seconds = 0) => { try { usage?.record({ purpose: 'listen', provider: config.provider, model, seconds: billed ? Math.max(1, Math.ceil(seconds)) : 0, billed }); } catch {} };
      try {
        const form = new FormData();
        form.append('model', model); form.append('file', new Blob([audio], { type: kind }), `voice.${kind.split('/')[1].replace(/^x-/, '').replace('mpeg', 'mp3')}`);
        let response;
        try { response = await fetchImpl(`${baseOf(config)}/audio/transcriptions`, { method: 'POST', headers: auth(config), body: form, signal: AbortSignal.timeout(LISTEN_LIMITS.timeoutMs) }); }
        catch (error) { record(false); throw problem(502, voiceError(error, config), 'LISTEN_FAILED'); }
        if (!response.ok) { record(false); throw problem(502, voiceError(await failure(response), config), 'LISTEN_FAILED'); }
        const body = await response.json().catch(() => ({}));
        const seconds = Number(body?.usage?.seconds) > 0 ? Number(body.usage.seconds) : Number(body?.duration) > 0 ? Number(body.duration) : 0;
        record(true, seconds);
        return { text: listenText(body?.text), seconds: Math.round(seconds * 10) / 10 };
      } finally { listening--; }
    },
    // 念一段话：{text, persona, voice?, slow?, hum?}。回 {key, ext, url, cached}：缓存里有就直接回；没有就开始合成，等到第一块声音再回（这样出错时能说清楚）。
    async speak(config, { text, persona = 'human', voice = null, slow = false, hum = false } = {}) {
      if (!supported(config)) throw unsupported(config);
      const model = config.voiceModel, spoken = hum ? humInput(model, speechText(text)) : speechText(text);
      const chosen = voice === null || voice === undefined || voice === '' ? (persona === 'demon' ? config.voiceDemon : config.voiceHuman) : String(voice);
      if (!VOICE_ID.test(chosen)) throw problem(400, '音色不对，请在设置“她”这一页的“声音”里重新选一个。');
      const speed = Math.round(Math.min(4, Math.max(0.25, (Number(config.voiceSpeed) || 1) * (slow ? SLOW_SPEED : 1))) * 100) / 100;
      const key = speechKey({ model, voice: chosen, speed, text: spoken });
      const hit = await cached(key);
      if (hit) return { key, ext: hit.ext, url: `/api/voice/audio/${key}.${hit.ext}`, cached: true };
      const job = jobs.get(key) || startJob(config, { key, model, voice: chosen, speed, text: spoken });
      let timer; const late = new Promise(resolve => { timer = setTimeout(resolve, VOICE_LIMITS.firstMs, 'late'); });
      const outcome = await Promise.race([job.first, late]); clearTimeout(timer);
      if (job.error) throw problem(502, job.error, 'VOICE_FAILED');
      if (outcome === 'late' && !job.size) throw problem(504, '她的声音来得太慢了，这次先不念了。', 'VOICE_SLOW');
      return { key, ext: job.ext, url: `/api/voice/audio/${key}.${job.ext}`, cached: false };
    },
    // 页面来取声音：缓存里的文件，或者还在合成的那一段（边收边给）。都没有时 null。
    async open(key, ext) {
      const job = jobs.get(key);
      if (job && job.ext === ext && !job.error) return { job, type: job.type };
      const item = (await load()).get(key);
      if (!item || item.ext !== ext) return null;
      try { const info = await stat(fileOf(key, ext)); return { file: fileOf(key, ext), size: info.size, type: AUDIO_TYPES[ext] }; }
      catch { index.delete(key); return null; }
    },
    // 把还在合成的那一段边收边写给页面：先写已经到了的，之后到一块写一块；合成断了就断开（页面的 <audio> 会报错）。
    pipe(job, res) {
      res.writeHead(200, { 'Content-Type': job.type, 'Cache-Control': 'no-store' });
      let sent = 0;
      const cleanup = () => job.listeners.delete(flush);
      function flush() {
        if (res.destroyed || res.writableEnded) return cleanup();
        while (sent < job.chunks.length) res.write(job.chunks[sent++]);
        if (job.error) { cleanup(); res.destroy(); }
        else if (job.done) { cleanup(); res.end(); }
      }
      job.listeners.add(flush); res.on('close', cleanup); flush();
    },
    // 预置的音色和自己用录音做的音色（问模型服务；文档写的是 results，2026-10-09 实测回的是 result，两种都认）。问不到时只给预置的，加一句说明。
    async voices(config) {
      const presets = PRESET_VOICES.map(item => ({ ...item }));
      if (!supported(config)) return { presets, custom: [], error: unsupported(config).message };
      try {
        const response = await fetchImpl(`${baseOf(config)}/audio/voice/list`, { headers: auth(config), signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw await failure(response);
        const body = await response.json().catch(() => ({})), list = Array.isArray(body?.result) ? body.result : Array.isArray(body?.results) ? body.results : [];
        const custom = list.filter(item => VOICE_ID.test(String(item?.uri || '')) && String(item.uri).startsWith('speech:')).slice(0, 50)
          .map(item => ({ uri: String(item.uri), name: String(item.customName || item.uri.split(':')[1] || '我的音色').slice(0, 40), model: String(item.model || '') }));
        return { presets, custom };
      } catch (error) { return { presets, custom: [], error: voiceError(error, config) }; }
    },
    // 用一段录音做一个音色：{audio（字节）, type, name（字母、数字、_ 和 -）, text（录音里说的话）}。录音只交给模型服务，本机不存。
    async addVoice(config, { audio, type = 'audio/mpeg', name, text }) {
      if (!supported(config)) throw unsupported(config);
      const label = String(name ?? '').trim(), words = String(text ?? '').replace(/\s+/g, ' ').trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(label)) throw problem(400, '音色的名字只能用字母、数字、_ 和 -，最多 32 个。');
      if (!words || Array.from(words).length > 200) throw problem(400, '请写上录音里说的话（最多 200 个字），要和录音一字不差。');
      if (!Buffer.isBuffer(audio) || !audio.length) throw problem(400, '没有收到录音。');
      if (audio.length > VOICE_LIMITS.voiceBytes) throw problem(413, `录音超过 ${VOICE_LIMITS.voiceBytes / 1048576} MB 了，请用 30 秒以内的一段。`);
      const kind = String(type || '').toLowerCase().split(';')[0].trim();
      if (!/^audio\/[a-z0-9.+-]+$/.test(kind)) throw problem(415, '只收录音文件（mp3、wav、m4a、webm 这些）。');
      const form = new FormData();
      form.append('model', config.voiceModel); form.append('customName', label); form.append('text', words);
      form.append('file', new Blob([audio], { type: kind }), `voice.${kind.split('/')[1].replace(/^x-/, '').replace('mpeg', 'mp3')}`);
      let response;
      try { response = await fetchImpl(`${baseOf(config)}/uploads/audio/voice`, { method: 'POST', headers: auth(config), body: form, signal: AbortSignal.timeout(60000) }); }
      catch (error) { throw problem(502, voiceError(error, config, { upload: true })); }
      if (!response.ok) throw problem(response.status === 401 ? 401 : 502, voiceError(await failure(response), config, { upload: true }));
      const body = await response.json().catch(() => ({})), uri = String(body?.uri || '');
      if (!uri.startsWith('speech:') || !VOICE_ID.test(uri)) throw problem(502, '模型服务没有给回音色的地址，请稍后再试。');
      return { uri, name: label };
    },
    async removeVoice(config, uri) {
      if (!supported(config)) throw unsupported(config);
      if (typeof uri !== 'string' || !uri.startsWith('speech:') || !VOICE_ID.test(uri)) throw problem(400, '音色的地址不对。');
      let response;
      try { response = await fetchImpl(`${baseOf(config)}/audio/voice/deletions`, { method: 'POST', headers: { ...auth(config), 'Content-Type': 'application/json' }, body: JSON.stringify({ uri }), signal: AbortSignal.timeout(15000) }); }
      catch (error) { throw problem(502, voiceError(error, config)); }
      if (!response.ok) throw problem(502, voiceError(await failure(response), config));
      return { removed: uri };
    },
    // 缓存有多少（设置里“清空声音缓存”旁边写着）和清空（还在合成的不动）。
    async cacheInfo() {
      const items = await load();
      return { files: items.size, bytes: [...items.values()].reduce((sum, item) => sum + item.size, 0), limit: cacheBytes };
    },
    async clearCache() {
      const items = await load(); let removed = 0, freed = 0;
      for (const [key, item] of [...items]) {
        try { await rm(fileOf(key, item.ext), { force: true }); } catch { continue; }
        items.delete(key); removed++; freed += item.size;
      }
      return { removed, freed, ...(await this.cacheInfo()) };
    },
    // 测试用：还在合成的有几段、排队的有几段。
    stats: () => ({ jobs: jobs.size, running, waiting: waiting.length }),
  };
}
