// 模拟模型里“最近一周的你”的剧本（week.mjs），mock-provider 和 ui-acceptance-fixture 共用。
// 整理请求的第一条是以 WEEK_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（记录里也可能出现关键词），就像识别小日子的请求那样。
// 识别出来的请求另外记数，不算进聊天请求。固定回 WEEK_TEXT；record 上记下请求里的记录、日记和近况，供测试核对。
// control（调用方可以随时改）：mode 为 ok、fail（回 500）或 hang（一直不回，直到对方超时断开）；delayMs 是回答前等多久；text 换掉固定的回答。
import { WEEK_SYSTEM_PREFIX } from '../week.mjs';

export const WEEK_TEXT = '这几天有 3 个晚上聊到凌晨一点以后，周三说工作很累。';
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isWeekRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(WEEK_SYSTEM_PREFIX);
}
// 请求正文里 <记录>、<这几天祢豆子写的日记>、<记忆里对方最近的事> 三段，每行一条。
const section = (prompt, name) => { const match = String(prompt || '').match(new RegExp(`<${name}>\\n([\\s\\S]*?)\\n</${name}>`)); return match ? match[1].split('\n').map(line => line.replace(/^- /, '')) : []; };
export const weekAsked = prompt => ({ facts: section(prompt, '记录'), diary: section(prompt, '这几天祢豆子写的日记'), recent: section(prompt, '记忆里对方最近的事') });
export async function answerWeek(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user'), prompt = textOf(user?.content);
  const text = control.text || WEEK_TEXT;
  Object.assign(record, { week: true, ...weekAsked(prompt), system, prompt, model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock week failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_week_${Date.now()}`, messageId = `msg_week_${Date.now()}`;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 } } });
  record.completed = true; res.end();
}
