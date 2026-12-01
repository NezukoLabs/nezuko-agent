// 模拟模型里第一次见面最后那句话的剧本，mock-provider 和 ui-acceptance-fixture 共用。
// 请求的第一条是以 ONBOARDING_SYSTEM_PREFIX 开头的系统提示（像识别开场问候那样先认出来），另外记数，不算进聊天请求。
// 按系统提示里的人设回 ONBOARDING_LINES 里的话；系统提示里写着名字时（名字……是“小葵”），话里带上这个名字。
// record 上记下人设、名字、系统提示和请求参数。control（调用方可以随时改）：mode 为 ok、fail（回 500）或 hang，delayMs，text 换掉固定的话。
import { ONBOARDING_SYSTEM_PREFIX } from '../onboarding.mjs';
import { personaIn } from './greeting-mock.mjs';

export const ONBOARDING_LINES = Object.freeze({ human: name => `${name ? name + '，' : ''}很高兴认识你！以后我就在这里陪着你。`, demon: name => `（开心地拉拉你的袖子）${name ? name + '…！' : ''}嗯嗯！一起！` });
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isOnboardingRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(ONBOARDING_SYSTEM_PREFIX);
}
export const nameIn = system => system.match(/名字（或者希望你这么叫）是“([^”]+)”/)?.[1] || '';
export async function answerOnboarding(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), persona = personaIn(system) || 'human', name = nameIn(system);
  const text = control.text || ONBOARDING_LINES[persona](name);
  Object.assign(record, { onboarding: true, persona, name, told: system.match(/刚才对方告诉你：[^\n]*|刚才对方没有告诉你什么[^\n]*/)?.[0] || '', system, model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock onboarding failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_onboarding_${Date.now()}`, messageId = `msg_onboarding_${Date.now()}`;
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
