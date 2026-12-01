// 模拟模型里“上一段对话的摘要”的剧本（最近两天，recent.mjs），mock-provider 和 ui-acceptance-fixture 共用。
// 摘要请求的第一条是以 RECENT_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（被摘要的对话里也可能有关键词），就像识别记忆整理请求那样。
// 识别出来的请求另外记数，不算进聊天请求；回一段固定的摘要 RECENT_SUMMARY。control：mode 为 ok、fail（回 500）或 hang（一直不回），delayMs 是回答前等多久。
import { RECENT_SYSTEM_PREFIX } from '../recent.mjs';

export const RECENT_SUMMARY = '对方下班路上淋了雨，换好衣服煮了泡面，说最近加班很累。';
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isRecentRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(RECENT_SYSTEM_PREFIX);
}
export async function answerRecent(res, payload, record = {}, control = {}) {
  const user = [...(payload.input || [])].reverse().find(item => item?.role === 'user');
  Object.assign(record, { recent: true, system: textOf(payload.input?.[0]?.content), prompt: textOf(user?.content), model: String(payload.model || ''), reasoning: payload.reasoning, maxOutputTokens: payload.max_output_tokens, completed: false });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock summary failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_recent_${Date.now()}`, messageId = `msg_recent_${Date.now()}`, text = control.text || RECENT_SUMMARY;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 80, output_tokens: 30, total_tokens: 110 } } });
  record.completed = true; res.end();
}
