// 模拟模型里的提醒剧本，mock-provider 和 ui-acceptance-fixture 共用。
// 1. 到点时她说的那句话：请求的第一条是以 REMINDER_SYSTEM_PREFIX 开头的系统提示（像识别开场问候那样先认出来），另外记数，按人设回 REMINDER_LINES；
//    record 上记下人设、要提醒的事（prompt）、晚没晚（late）。control 和问候一样：mode 为 ok、fail（回 500）或 hang，delayMs，text 换掉固定的话。
// 2. 聊天里的工具剧本（最后一条用户消息里的关键词）：REMIND_PROBE 先回一个 set_reminder 调用，TODO_PROBE 回 add_todo，DONE_PROBE 回 cancel_or_done，
//    LIST_PROBE 回 list_reminders；收到工具结果后回一句“收到：”加结果的第一行。参数写在消息里：in=分钟（从系统提示里的当前本机时间往后算，默认 30）
//    或 at=ISO 时间、text=内容（默认 带伞）、repeat=重复方式、id=…；没写的不给。
import { REMINDER_SYSTEM_PREFIX } from '../reminders.mjs';
import { personaIn } from './greeting-mock.mjs';

export const REMINDER_LINES = Object.freeze({ human: '到点啦，记得带伞哦。', demon: '（拉拉你的袖子）带伞…！嗯嗯！' });
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isReminderRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(REMINDER_SYSTEM_PREFIX);
}
function stream(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_reminder_${Date.now()}`, messageId = `msg_reminder_${Date.now()}`;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80 } } });
  res.end();
}
export async function answerReminder(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user');
  const persona = personaIn(system) || 'human';
  Object.assign(record, { reminder: true, persona, system, prompt: textOf(user?.content), late: /你晚了/.test(system), model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock reminder failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  stream(res, control.text || REMINDER_LINES[persona]); record.completed = true;
}

// 系统提示里“当前本机时间：2026年9月16日 星期三 15:04（Asia/Shanghai，UTC+08:00）”往后 minutes 分钟，写成带同一个时区的 ISO 时间。
export function laterIso(system, minutes) {
  const match = String(system).match(/当前本机时间：(\d{4})年(\d{1,2})月(\d{1,2})日 \S+ (\d{2}):(\d{2})（[^）]*?UTC([+-]\d{2}):(\d{2})）/);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number), sign = match[6][0] === '-' ? -1 : 1, offset = sign * (Math.abs(Number(match[6])) * 60 + Number(match[7]));
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute + minutes) - 0);
  const pad = value => String(value).padStart(2, '0');
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}T${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:00${sign < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}
// 这条聊天消息要模型调哪个工具、带什么参数；不是工具剧本时是 null。
export function reminderScript(prompt, system) {
  const text = String(prompt || ''), word = key => text.match(new RegExp(`(?:^|\\s)${key}=(\\S+)`))?.[1];
  if (/REMIND_PROBE/.test(text)) {
    const at = word('at') || laterIso(system, Number(word('in') || 30));
    return { name: 'set_reminder', args: { at, text: word('text') || '带伞', ...(word('repeat') ? { repeat: word('repeat') } : {}) } };
  }
  if (/TODO_PROBE/.test(text)) return { name: 'add_todo', args: { text: word('text') || '买猫粮' } };
  if (/DONE_PROBE/.test(text)) return { name: 'cancel_or_done', args: { ...(word('id') ? { id: word('id') } : {}), ...(word('text') ? { text: word('text') } : {}), ...(word('action') ? { action: word('action') } : {}) } };
  if (/LIST_PROBE/.test(text)) return { name: 'list_reminders', args: {} };
  return null;
}
// 按 Responses 的流式格式回一个函数调用（参数分两段流出，再给完整项）。
export function streamToolCall(res, { name, args }, serial) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_tool_${serial}`, json = JSON.stringify(args), cut = Math.ceil(json.length / 2);
  const call = { id: `fc_reminder_${serial}`, call_id: `call_reminder_${serial}`, type: 'function_call', name, arguments: '' };
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: call });
  emit('response.function_call_arguments.delta', { item_id: call.id, output_index: 0, delta: json.slice(0, cut) });
  emit('response.function_call_arguments.delta', { item_id: call.id, output_index: 0, delta: json.slice(cut) });
  emit('response.function_call_arguments.done', { item_id: call.id, output_index: 0, arguments: json });
  const done = { ...call, arguments: json, status: 'completed' };
  emit('response.output_item.done', { output_index: 0, item: done });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [done], usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 } } });
  res.end();
}
// 工具结果的第一行（给人看的那一行）。
export const toolAnswer = output => '收到：' + String(output || '').split('\n')[0].slice(0, 120);
