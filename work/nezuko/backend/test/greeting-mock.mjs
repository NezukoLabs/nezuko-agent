// 模拟模型里的开场问候剧本，mock-provider、ui-acceptance-fixture、markdown-provider 和 search-provider 共用。
// 问候请求的第一条是以 GREETING_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（记忆里也可能出现关键词），就像识别记忆整理请求那样。
// 识别出来的请求另外记数，不算进聊天请求。按系统提示里的人设回固定的问候：鬼时期 GREETINGS.demon，人类时期 GREETINGS.human；
// 特别的日子里也回同一句（哪天跑测试结果都一样），说的是哪些日子记在 record.special 里。
// 要求里有“这次打招呼先自然地问一句这件事后来怎么样了：……”（主动跟进）时，回 followUpGreeting(人设, 那件事)，那件事记在 record.followUp 里。
// 要求里有“这次打招呼可以从你今天的一件小事说起：……”（她自己的小日子）时，回 lifeGreeting(人设, 那件小事)，那件小事记在 record.life 里；
// 上下文里“你今天的小日子”那一行记在 record.lifeLine 里。
// control（调用方可以随时改）：mode 为 ok、fail（回 500）或 hang（一直不回，直到对方超时断开）；delayMs 是回答前等多久；text 换掉固定的问候。
import { GREETING_SYSTEM_PREFIX } from '../greeting.mjs';

export const GREETINGS = Object.freeze({ human: '你来啦，今天也辛苦了。', demon: '（从箱子里探出头）嗯嗯！' });
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isGreetingRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(GREETING_SYSTEM_PREFIX);
}
// 系统提示里是哪一套人设（聊天请求和问候请求都能用）。
export const personaIn = system => /变成鬼之后的祢豆子/.test(system) ? 'demon' : /变成鬼之前的祢豆子/.test(system) ? 'human' : null;
// 特别的日子里当天第一次问候的要求（“今天是特别的日子：中秋节。……”）说的是哪些日子；平常的问候是空的。回的问候不变，测试看这一项。
export const specialIn = system => system.match(/今天是特别的日子：([^。\n]*)。/)?.[1] || '';
// 主动跟进时要问的那件事（memory.mjs 的 followUpGreetingRule），和问这件事的问候。
export const followUpIn = system => system.match(/这次打招呼先自然地问一句这件事后来怎么样了：(.+?)。像朋友那样随口一问/)?.[1] || '';
export const followUpGreeting = (persona, thing) => persona === 'demon' ? `（歪头）${thing}…怎么样？` : `你来啦！${thing}，后来怎么样啦？`;
// 从她自己的小日子说起时（life.mjs 的 lifeGreetingRule）要说的那件小事，和说这件事的问候。
export const lifeIn = system => system.match(/这次打招呼可以从你今天的一件小事说起：(.+?)。轻轻带一句就好/)?.[1] || '';
export const lifeGreeting = (persona, thing) => persona === 'demon' ? `（拉拉你的袖子）${thing}…嗯嗯！` : `你来啦！今天${thing}呢。你今天过得怎么样？`;
// 按 Responses 的流式格式回答问候请求；record 上记下人设、特别的日子、系统提示、正文和请求参数，供测试核对。
export async function answerGreeting(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user');
  const persona = personaIn(system) || 'human', followUp = followUpIn(system), life = lifeIn(system), text = control.text || (followUp ? followUpGreeting(persona, followUp) : life ? lifeGreeting(persona, life) : GREETINGS[persona]);
  Object.assign(record, { greeting: true, persona, special: specialIn(system), followUp, life, lifeLine: system.match(/你今天的小日子：[^\n]*/)?.[0] || '', system, prompt: textOf(user?.content), model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock greeting failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_greeting_${Date.now()}`, messageId = `msg_greeting_${Date.now()}`;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80 } } });
  record.completed = true; res.end();
}
