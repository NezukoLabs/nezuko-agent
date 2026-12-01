// 模拟模型里的写日记剧本，mock-provider 和 ui-acceptance-fixture 共用。
// 写日记请求的第一条是以 DIARY_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（这一天的对话里也可能出现关键词），
// 就像识别记忆整理请求那样。识别出来的请求另外记数，不算进聊天请求。按系统提示里的人设回固定的日记：鬼时期 DIARIES.demon，
// 人类时期 DIARIES.human；record 上记下是哪一天（系统提示里的“2026年9月29日 星期二这一天结束了”）。
// control（调用方可以随时改）：mode 为 ok、fail（回 500）或 hang（一直不回，直到对方超时断开）；delayMs 是回答前等多久；text 换掉固定的日记。
import { DIARY_SYSTEM_PREFIX } from '../diary.mjs';
import { personaIn } from './greeting-mock.mjs';

export const DIARIES = Object.freeze({ human: '今天和你聊了很多，我听得很开心。', demon: '今天，一起聊天。嗯嗯！（画了一个笑脸）' });
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isDiaryRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(DIARY_SYSTEM_PREFIX);
}
const dayIn = system => { const match = system.match(/(\d{4})年(\d{1,2})月(\d{1,2})日 星期.这一天结束了/); return match ? `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}` : ''; };
export async function answerDiary(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user');
  const persona = personaIn(system) || 'human', text = control.text || DIARIES[persona];
  Object.assign(record, { diary: true, persona, date: dayIn(system), system, prompt: textOf(user?.content), model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock diary failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_diary_${Date.now()}`, messageId = `msg_diary_${Date.now()}`;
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
