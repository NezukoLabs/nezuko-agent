// 画画：对方请她画点什么时，祢豆子用硅基流动的生图接口（POST {接口地址}/images/generations）画一张，存进上传文件（data/uploads，按内容哈希命名），
// 回复上方显示这张画，点开是页内大图。只有硅基流动有这个接口（config.drawing，见 config.mjs）；画画用的模型是 IMAGE_MODEL（默认 Tongyi-MAI/Z-Image-Turbo）。
// 一张画要花钱：工具不重放（replay 'never'），一轮最多画 DRAWING_LIMITS.perTurn 张。接口给的是临时链接（一小时左右过期），拿到马上下载存好；
// 下载那个链接时不带密钥（密钥只发给接口地址）；文件只收 PNG、JPEG、WebP，按文件头认（接口给的 Content-Type 是 application/octet-stream），最大 20 MB。
// 这里放请求、下载、给模型的工具和报错的说法；工具拿到的画画服务（一轮一个，记着画了几张）由 application.mjs 的 drawingService 给。
import { Type, StringEnum } from '@earendil-works/pi-ai';
import { cleanError } from './config.mjs';
import { createRedactor } from './secrets.mjs';

// perTurn：一轮最多画几张；promptChars：画面描述最多多少字；timeoutMs：等接口画完最多多久；downloadMs：下载最多多久；maxBytes：图片最大多少字节。
export const DRAWING_LIMITS = Object.freeze({ perTurn: 2, promptChars: 800, timeoutMs: 120000, downloadMs: 60000, maxBytes: 20 * 1024 * 1024 });
export const DRAWING_TOOL = 'draw_picture';
export const SHAPES = Object.freeze(['square', 'portrait', 'landscape']);
// 画幅对应的尺寸。Qwen-Image 系列只认自己的几档；Kolors 认 1024x1024、768x1024 这类；Z-Image 尺寸随意（宽要大于 256），用和 Kolors 一样的一套。
const SIZES = Object.freeze({
  qwen: Object.freeze({ square: '1328x1328', portrait: '928x1664', landscape: '1664x928' }),
  other: Object.freeze({ square: '1024x1024', portrait: '768x1024', landscape: '1024x768' }),
});
export const sizeFor = (model, shape) => (/qwen-image/i.test(String(model)) ? SIZES.qwen : SIZES.other)[SHAPES.includes(shape) ? shape : 'square'];

// 按文件头认图片格式，不认的返回 null。
export function imageTypeOf(bytes) {
  const head = bytes.subarray(0, 12);
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// 画画失败时给模型和页面的说法：内容没过审核、参数不对单独说，其余按聊天的报错规则（config.mjs 的 cleanError）。
export function drawingError(error, config = {}) {
  const text = createRedactor([config.apiKey])(String(error?.message || error || ''));
  if (/sensitive|moderat|inappropriate|unsafe|violat|nsfw|content.{0,20}(policy|filter|risk)|审核|违规|敏感|不安全/i.test(text)) return '这张画没能画出来：内容没通过硅基流动的审核，换个说法或者换个画面试试。';
  if (error?.name === 'TimeoutError' || /aborted due to timeout/i.test(text)) return '画得太久了，这次没等到，稍后再试试。';
  if (/\b20015\b|\b400\b.{0,40}(size|width|height|image_size|steps|guidance)/i.test(text)) return `画画的参数没被接受（${text.replace(/^\d{3}\s*/, '').slice(0, 120)}），可以在设置的“模型和服务”里换一个画画用的模型。`;
  return cleanError(new Error(text), config);
}

// 下载接口给的临时链接：只去 https（测试里接口本身是 http 时也允许 http），不带密钥，边收边数字节，超过上限就停。
async function download(url, config, { fetchImpl, signal }) {
  let target; try { target = new URL(url); } catch { throw new Error('画画接口给回的图片地址无效。'); }
  const local = new URL(config.baseUrl).protocol === 'http:';
  if (target.protocol !== 'https:' && !(local && target.protocol === 'http:') || target.username || target.password) throw new Error('画画接口给回的图片地址无效。');
  const timeout = AbortSignal.timeout(DRAWING_LIMITS.downloadMs), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetchImpl(target.href, { signal: combined, redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`下载画好的图片失败（${response.status}）。`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > DRAWING_LIMITS.maxBytes) throw new Error('画好的图片太大了，没有保存。');
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength; if (size > DRAWING_LIMITS.maxBytes) throw new Error('画好的图片太大了，没有保存。');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// 画一张并存进上传文件。prompt：画面描述；shape：画幅。返回 {id, mimeType, size, model, shape, seed}；id 就是上传文件的标识（upload:<id>）。
// 失败时抛出的说明已经是中文、去掉了密钥。fetchImpl 只有测试会换；signal 是这一轮的停止。onGenerated 在接口画好、给回图片链接时调用一次
// （这时这一张已经计费了，后面下载失败也一样），记用量用（usage.mjs）。
export async function drawPicture(config, { prompt, shape } = {}, { uploads, fetchImpl = globalThis.fetch, signal, onGenerated = null } = {}) {
  const text = Array.from(String(prompt ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()).slice(0, DRAWING_LIMITS.promptChars).join('');
  if (!text) throw new Error('还没说要画什么。');
  if (!config?.drawing || !config.imageModel) throw new Error('画画现在用不了：设置里的“画画”关着，或者现在接的模型服务不能画。');
  if (!uploads) throw new Error('画好的图片没有地方保存。');
  const picked = SHAPES.includes(shape) ? shape : 'square', timeout = AbortSignal.timeout(DRAWING_LIMITS.timeoutMs), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    // 一次一张（batch_size 已在 2026-09-30 下线，不再发）；画上默认带硅基流动的“AI 生成”水印，按规定保留。
    const response = await fetchImpl(`${config.baseUrl}/images/generations`, { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: config.imageModel, prompt: text, image_size: sizeFor(config.imageModel, picked) }), signal: combined });
    let body = null; try { body = await response.json(); } catch {}
    if (!response.ok) throw new Error(`${response.status} ${body?.code ?? ''} ${body?.message || body?.error?.message || ''}`.trim());
    const url = body?.images?.[0]?.url || body?.data?.[0]?.url;
    if (typeof url !== 'string') throw new Error('画画接口没有给回图片。');
    try { onGenerated?.(); } catch {}
    const bytes = await download(url, config, { fetchImpl, signal });
    const mimeType = imageTypeOf(bytes); if (!mimeType) throw new Error('画画接口给回的不是图片。');
    const saved = await uploads.save({ bytes, mimeType, name: `祢豆子的画.${mimeType.split('/')[1].replace('jpeg', 'jpg')}` });
    return { id: saved.id, mimeType: saved.mimeType, size: saved.size, model: config.imageModel, shape: picked, seed: Number.isSafeInteger(body?.seed) ? body.seed : null };
  } catch (error) {
    if (signal?.aborted) throw new Error('已停止画画。');
    throw new Error(drawingError(error, config));
  }
}

// 给模型的工具（Pi 的 AgentTool，参数用 TypeBox）。feature 'drawing' 让 Pi 适配器只在 config.drawing 为 true 时给（optIn：没写这个开关的配置一律不给）。
// 工具在 toolContext.drawing 里拿到这一轮的画画服务，没有时说明现在画不了。结果的文字给模型；画好的图放在 details.refs（upload:<id>），页面把它显示在回复上方。
export function drawingTools() {
  return [{
    name: DRAWING_TOOL, label: '画画', feature: 'drawing', optIn: true, replay: 'never',
    description: '画一张画给对方看。对方说“画一张……”“给我画……”“想看看……是什么样子”，或者明确请你画点什么时才用；闲聊里对方没请你画就不要画。prompt 把画面写具体：主体、样子、动作、场景、光线、画风（比如动漫插画、水彩、写实照片）。不画真实存在的人（名人、对方本人）的样子，不画血腥、色情的内容。一次画一张；画好后这张画会直接显示给对方，你用自己的口吻说一两句就好，不用复述画面，也不要提链接或文件名。',
    parameters: Type.Object({
      prompt: Type.String({ description: `画面描述，中文或英文都行，写具体一些，最多 ${DRAWING_LIMITS.promptChars} 个字。` }),
      shape: Type.Optional(StringEnum(['square', 'portrait', 'landscape'], { description: '画幅：square 方形（默认）、portrait 竖幅（人物、手机壁纸）、landscape 横幅（风景）。' })),
    }),
    execute: async (toolCallId, params, onUpdate, toolContext) => {
      const service = toolContext?.drawing;
      if (!service) throw new Error('画画现在用不了：设置里的“画画”关着，或者现在接的模型服务不能画。照实告诉对方就好。');
      onUpdate?.({ content: [{ type: 'text', text: '正在画…' }], details: {} });
      const picture = await service.draw(params || {});
      return { content: [{ type: 'text', text: '画好了，这张画已经显示给对方了。\n（用你自己的口吻简短说一两句就好，不用复述画面，也不要提链接或文件名。）' }], details: { refs: [`upload:${picture.id}`], picture: { id: picture.id, model: picture.model, shape: picture.shape } } };
    },
  }];
}
