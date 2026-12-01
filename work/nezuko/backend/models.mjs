// 设置页的模型列表：按当前的接口地址和密钥问模型服务有哪些模型（GET {接口地址}/models），给设置页的模型名输入框做候选，选了就能用，不用手抄名字。
// 硅基流动按类型分开问：对话模型（type=text&sub_type=chat）、画画模型（type=image，去掉要先给一张图才能用的 Edit 模型）、语音合成模型
// （type=audio&sub_type=text-to-speech）和语音识别模型（type=audio&sub_type=speech-to-text；这两份问不到时只是没有候选）；中转站只问一次，全当对话模型。
// 结果按接口地址和密钥在内存里记 MODEL_LIST_LIMITS.ttlMs；密钥只发给接口地址，不出现在结果和报错里。
import { createHash } from 'node:crypto';
import { cleanError, MODEL_ID, PROVIDERS } from './config.mjs';

export const MODEL_LIST_LIMITS = Object.freeze({ ttlMs: 5 * 60000, timeoutMs: 10000, max: 300 });
// 能看图的模型：2026-10-08 在硅基流动上实测过能看图、会用工具的几个系列（Qwen3.5 以后、Qwen3-VL、Kimi-K2.5 以后）。设置页在这些后面标“能看图”；
// 没标的不一定不能，只是没测过。GLM-5.x、DeepSeek-V4 这些实测是纯文字模型。
const VISION = /^(?:Pro\/)?Qwen\/Qwen3\.[5-9]|^(?:Pro\/)?Qwen\/Qwen3-VL-|^(?:Pro\/)?moonshotai\/Kimi-K2\.[5-9]/i;
export const visionHint = id => VISION.test(String(id));

export function createModelCatalog({ fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const cache = new Map();
  async function ids(config, query) {
    const response = await fetchImpl(`${config.baseUrl}/models${query}`, { headers: { Authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(MODEL_LIST_LIMITS.timeoutMs) });
    let body = null; try { body = await response.json(); } catch {}
    if (!response.ok) throw new Error(`${response.status} ${body?.message || body?.error?.message || ''}`.trim());
    return [...new Set((Array.isArray(body?.data) ? body.data : []).map(item => String(item?.id ?? '')).filter(id => MODEL_ID.test(id)))].slice(0, MODEL_LIST_LIMITS.max);
  }
  return {
    // 返回 {provider, providerName, chat:[{id, vision}], image:[id], speech:[id], listen:[id], error?}。refresh 为 true 时不用记下的。
    async list(config, { refresh = false } = {}) {
      const base = { provider: config.provider, providerName: config.providerName, chat: [], image: [], speech: [], listen: [] };
      if (config.missing?.includes('API_KEY')) return { ...base, error: '还没有填 API Key，填好保存后就能看到模型列表。' };
      const key = createHash('sha256').update(JSON.stringify([config.baseUrl, config.apiKey])).digest('hex'), hit = cache.get(key);
      if (hit && !refresh && now() - hit.at < MODEL_LIST_LIMITS.ttlMs) return hit.value;
      try {
        const silicon = config.provider === PROVIDERS.siliconflow.id;
        const [chat, image, speech, listen] = silicon ? await Promise.all([ids(config, '?type=text&sub_type=chat'), ids(config, '?type=image'), ids(config, '?type=audio&sub_type=text-to-speech').catch(() => []), ids(config, '?type=audio&sub_type=speech-to-text').catch(() => [])]) : [await ids(config, ''), [], [], []];
        const value = { ...base, chat: chat.map(id => ({ id, vision: silicon && visionHint(id) })), image: image.filter(id => !/edit/i.test(id)), speech, listen };
        cache.set(key, { at: now(), value }); return value;
      } catch (error) { return { ...base, error: cleanError(error, config) }; }
    },
  };
}
