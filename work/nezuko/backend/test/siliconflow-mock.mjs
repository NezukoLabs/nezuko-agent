import http from 'node:http';
import { deflateSync } from 'node:zlib';

// 本地模拟的硅基流动：Chat Completions（流式 SSE）、生图接口、生图给的临时下载链接、模型列表。报错的写法照 2026-10-08 实测的真接口：
// 模型不存在 400 {code:20012}，参数不对 400 {code:20015}，不是视觉模型 400 {code:20041}，密钥不对 401 {code:30014,"Token is invalid."}。
// 聊天按最后一条用户消息里的关键词决定剧本：
//   DRAW_PROBE：请求里有 draw_picture、这一轮还没有工具结果时先调一次 draw_picture，收到结果后回“画好啦”；DRAW_THRICE 连着调三次（每次一张）。
//   SAY_SECRET：回复里回吐密钥片段（看包装层隐去密钥）。
//   请求里 enable_thinking 为 true 时先流一段 reasoning_content，再流正文。
// control.missing 里的模型回“模型不存在”；control.rejectSwitch 里的模型收到 enable_thinking 时回“不支持这个参数”；control.textOnly 里的模型收到图片时回“不是视觉模型”；
// control.limited 里的模型回 429（限流），control.busy 里的回 503（“50508 System is too busy now”）；control.eos 为 true 时正常说完也用 finish_reason "eos"（硅基流动文档里列着这个值）；control.badKey 为 true 时一律回 401。
// 生图：prompt 里有 SENSITIVE 时回 400（内容审核），否则给本服务上的临时链接（Content-Type 是 application/octet-stream，和真接口一样）。
// 被拒绝的请求记在 rejected 里，不算进 requests。
// 用量：最后一块报 prompt_tokens（control.promptTokens，默认 120）和 completion_tokens；control.cached 不为 0 时再报 prompt_tokens_details.cached_tokens。
// 查余额的 GET /v1/user/info 和真接口一样已经停用（2026-08-14 起回 410，code 20092）；问过几次记在 userInfo 里，应用不该去问。
// 语音（2026-10-09 实测的真接口的写法）：POST /v1/audio/speech 流式回 audio/mpeg（MOCK_SPEECH 分三块，第一块前等 control.speechDelayMs），
// 每次记在 speech 里；control.speechFail 是要回的错误状态（400 回“参数不对”，403 回余额不足）；control.missing 里的模型回“模型不存在”。
// 自己的音色：GET /v1/audio/voice/list 回 {result:[…]}（文档写 results，真接口回 result），POST /v1/uploads/audio/voice（multipart：model、customName、
// text、file）给一个 speech: 地址，control.voiceForbidden 时回 403（没实名认证），POST /v1/audio/voice/deletions 按 uri 删掉；上传记在 voiceUploads 里。
// 模型列表 type=audio&sub_type=text-to-speech 回两个语音合成模型，sub_type=speech-to-text 回三个语音识别模型。
// 语音识别 POST /v1/audio/transcriptions（multipart：model、file）照真接口回 {text, language, usage:{type:'duration', seconds}}，text 默认带 SenseVoice 的表情
// （control.transcript 换掉），每次记在 transcriptions 里（模型、文件类型、字节数）；control.transcriptFail 是要回的错误状态。
export const MOCK_SPEECH = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(61, 0x11), Buffer.alloc(900, 0x22), Buffer.alloc(900, 0x33)]);
export const MOCK_PNG = (() => {
  const w = 4, h = 4, raw = Buffer.alloc((w * 3 + 1) * h, 0xcc); for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
})();
const SUMMARY_PREFIX = 'You are a context summarization assistant';
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const textOf = content => typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map(part => part?.text || '').join('');
const hasImage = messages => messages.some(message => Array.isArray(message?.content) && message.content.some(part => part?.type === 'image_url'));

export function createSiliconMock({ key = 'sf-mock-local-key' } = {}) {
  const requests = [], rejected = [], images = [], downloads = [], modelQueries = [], userInfo = [], speech = [], voiceUploads = [], voices = [], transcriptions = [];
  const control = { missing: new Set(), rejectSwitch: new Set(), textOnly: new Set(), limited: new Set(), busy: new Set(), eos: false, badKey: false, promptTokens: 120, cached: 0, speechDelayMs: 0, speechFail: 0, voiceForbidden: false, transcript: '嗯嗯，今天也辛苦了，晚饭吃了吗？😊', transcriptFail: 0 };
  let port = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    if (req.method === 'GET' && url.pathname === '/files/drawing.png') { downloads.push({ authorization: req.headers.authorization || null }); res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': MOCK_PNG.length }); return res.end(MOCK_PNG); }
    if (control.badKey || req.headers.authorization !== `Bearer ${key}`) { rejected.push({ path: url.pathname, reason: 'key' }); return json(res, 401, { code: 30014, data: null, message: 'Token is invalid.' }); }
    if (req.method === 'GET' && url.pathname === '/v1/user/info') {
      userInfo.push(req.headers.authorization || null);
      return json(res, 410, { code: 20092, message: 'This endpoint is deprecated and is no longer available.', data: null });
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      modelQueries.push(url.search);
      const type = url.searchParams.get('type'), sub = url.searchParams.get('sub_type');
      const ids = type === 'image' ? ['Tongyi-MAI/Z-Image-Turbo', 'Qwen/Qwen-Image', 'Qwen/Qwen-Image-Edit-2509'] : type === 'audio' && sub === 'text-to-speech' ? ['fnlp/MOSS-TTSD-v0.5', 'FunAudioLLM/CosyVoice2-0.5B']
        : type === 'audio' && sub === 'speech-to-text' ? ['Qwen/Qwen3-ASR-1.7B', 'XingChenAGI/XingChenASR-V3.2', 'FunAudioLLM/SenseVoiceSmall'] : ['Qwen/Qwen3.6-35B-A3B', 'Pro/moonshotai/Kimi-K2.6', 'zai-org/GLM-5.3'];
      return json(res, 200, { object: 'list', data: ids.map(id => ({ id, object: 'model', created: 0, owned_by: '' })) });
    }
    if (req.method === 'GET' && url.pathname === '/v1/audio/voice/list') return json(res, 200, { result: voices.map(item => ({ ...item })) });
    if (req.method === 'POST' && url.pathname === '/v1/audio/transcriptions') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const form = await new Request('http://mock/listen', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: Buffer.concat(chunks) }).formData();
      const file = form.get('file'), record = { model: form.get('model'), fileType: file?.type || '', fileName: file?.name || '', fileBytes: file ? (await file.arrayBuffer()).byteLength : 0, authorization: req.headers.authorization };
      transcriptions.push(record);
      if (control.missing.has(record.model)) return json(res, 400, { code: 20012, message: 'Model does not exist. Please check it carefully.', data: null });
      if (control.transcriptFail) return json(res, control.transcriptFail, { code: 50505, message: 'Model service overloaded. Please try again later.', data: null });
      return json(res, 200, { text: control.transcript, language: 'Chinese', usage: { type: 'duration', seconds: 6 } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/audio/voice') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const form = await new Request('http://mock/upload', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: Buffer.concat(chunks) }).formData();
      const file = form.get('file'), record = { model: form.get('model'), customName: form.get('customName'), text: form.get('text'), fileType: file?.type || '', fileBytes: file ? (await file.arrayBuffer()).byteLength : 0, authorization: req.headers.authorization };
      voiceUploads.push(record);
      if (control.voiceForbidden) return json(res, 403, { code: 30011, message: 'Please complete real-name authentication first.', data: null });
      const uri = `speech:${record.customName}:mockuser:${voiceUploads.length}`;
      voices.push({ model: record.model, customName: record.customName, text: record.text, uri });
      return json(res, 200, { uri });
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    let payload; try { payload = JSON.parse(raw || '{}'); } catch { return json(res, 400, { code: 20015, message: 'Invalid JSON', data: null }); }
    if (url.pathname === '/v1/images/generations') {
      const record = { payload }; images.push(record);
      if (control.missing.has(payload.model)) return json(res, 400, { code: 20012, message: 'Model does not exist. Please check it carefully.', data: null });
      if (String(payload.prompt).includes('SENSITIVE')) return json(res, 400, { code: 20064, message: 'The request contains sensitive content and was rejected.', data: null });
      const link = `http://127.0.0.1:${port}/files/drawing.png?X-Amz-Signature=mock`;
      return json(res, 200, { images: [{ url: link }], timings: { inference: 0.01 }, seed: 1234, shared_id: '0', data: [{ url: link }], created: 1 });
    }
    if (url.pathname === '/v1/audio/speech') {
      const record = { payload, authorization: req.headers.authorization }; speech.push(record);
      if (control.missing.has(payload.model)) return json(res, 400, { code: 20012, message: 'Model does not exist. Please check it carefully.', data: null });
      if (control.speechFail === 403) return json(res, 403, { code: 30001, message: 'Sorry, your account balance is insufficient', data: null });
      if (control.speechFail) return json(res, control.speechFail, { code: 20015, message: 'The parameter is invalid. Please check again.', data: null });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-cache' });
      if (control.speechDelayMs) await new Promise(resolve => setTimeout(resolve, control.speechDelayMs));
      const third = Math.ceil(MOCK_SPEECH.length / 3);
      for (let at = 0; at < MOCK_SPEECH.length; at += third) { res.write(MOCK_SPEECH.subarray(at, at + third)); await new Promise(resolve => setTimeout(resolve, 15)); }
      return res.end();
    }
    if (url.pathname === '/v1/audio/voice/deletions') {
      const at = voices.findIndex(item => item.uri === payload.uri);
      if (at < 0) return json(res, 400, { code: 20015, message: 'voice uri not found', data: null });
      voices.splice(at, 1); return json(res, 200, 'success');
    }
    if (url.pathname !== '/v1/chat/completions') return json(res, 404, { code: 404, message: 'not found', data: null });
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    if (control.missing.has(payload.model)) { rejected.push({ model: payload.model, reason: 'missing' }); return json(res, 400, { code: 20012, message: 'Model does not exist. Please check it carefully.', data: null }); }
    if (control.limited.has(payload.model)) { rejected.push({ model: payload.model, reason: 'limited' }); return json(res, 429, { message: 'Request was rejected due to rate limiting. If you want more, please contact contact@siliconflow.cn. Details:TPM limit reached.', data: null }); }
    if (control.busy.has(payload.model)) { rejected.push({ model: payload.model, reason: 'busy' }); return json(res, 503, { message: '50508 System is too busy now. Please try again later.', code: 50508 }); }
    if (control.rejectSwitch.has(payload.model) && 'enable_thinking' in payload) { rejected.push({ model: payload.model, reason: 'switch' }); return json(res, 400, { code: 20015, message: 'Value error, current model does not support parameter `enable_thinking`.', data: null }); }
    if (control.textOnly.has(payload.model) && hasImage(messages)) { rejected.push({ model: payload.model, reason: 'vision' }); return json(res, 400, { code: 20041, message: 'The model is not a VLM (Vision Language Model). Please use text-only prompts.', data: null }); }
    const summary = textOf(messages[0]?.content).startsWith(SUMMARY_PREFIX);
    const record = { url: req.url, authorization: req.headers.authorization, payload, summary }; requests.push(record);
    const lastUser = messages.map(message => message?.role).lastIndexOf('user'), userText = textOf(messages[lastUser]?.content);
    const toolResults = messages.slice(lastUser + 1).filter(message => message?.role === 'tool');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders();
    const id = `mock-${requests.length}`, emit = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: payload.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const finish = (reason, completion) => { emit({}, reason); res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: payload.model, choices: [], usage: { prompt_tokens: control.promptTokens, completion_tokens: completion, total_tokens: control.promptTokens + completion, ...(control.cached ? { prompt_tokens_details: { cached_tokens: control.cached } } : {}) } })}\n\n`); res.end('data: [DONE]\n\n'); };
    const drawing = (payload.tools || []).some(tool => tool?.function?.name === 'draw_picture');
    const wanted = summary ? 0 : userText.includes('DRAW_THRICE') ? 3 : userText.includes('DRAW_PROBE') ? 1 : 0;
    if (drawing && toolResults.length < wanted) {
      record.toolCall = 'draw_picture';
      emit({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_mock_${requests.length}`, type: 'function', function: { name: 'draw_picture', arguments: '' } }] });
      emit({ tool_calls: [{ index: 0, function: { arguments: `{"prompt":"${userText.includes('SENSITIVE') ? 'SENSITIVE ' : ''}月光下的小木屋，` } }] });
      emit({ tool_calls: [{ index: 0, function: { arguments: '动漫插画","shape":"landscape"}' } }] });
      return finish('tool_calls', 20);
    }
    if (payload.enable_thinking === true && !summary) { record.thought = true; emit({ role: 'assistant', reasoning_content: '先想一想：' }); emit({ reasoning_content: '用户的问题需要仔细分析。' }); }
    const reply = summary ? '【摘要】此前聊了天。' : toolResults.length ? `画好啦（${toolResults.map(message => textOf(message.content).split('\n')[0]).join('；')}）` : userText.includes('SAY_SECRET') ? `密钥是 ${key.slice(0, 6)}` : `你好呀，我是祢豆子（${payload.model}）。`;
    emit({ role: 'assistant', content: reply.slice(0, 4) }); emit({ content: reply.slice(4) });
    finish(control.eos ? 'eos' : 'stop', 12);
  });
  server.on('listening', () => { port = server.address().port; });
  return { server, key, requests, rejected, images, downloads, modelQueries, userInfo, speech, voiceUploads, voices, transcriptions, control, answers: () => requests.filter(request => !request.summary) };
}
