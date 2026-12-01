// 模拟模型里的长期记忆整理剧本，mock-provider、markdown-provider、search-provider 和 ui-acceptance-fixture 共用。
// 整理请求的第一条是以 MEMORY_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（已有记忆和回复里也可能出现关键词），
// 就像识别压缩摘要请求那样。识别出来的请求另外记数，不算进聊天请求。剧本只看请求里的“用户原话”：
//   记住…              新增一条，内容是“记住”后面的话（最多 60 字）
//   忘掉…              删除内容包含“忘掉”后面那个词的已有记忆
//   MEMORY_UPDATE:…    把第一条已有记忆改成冒号后面的话
//   EVENT:内容 when=… follow=…   新增一条近况安排；when、follow（followUpOn）原样交出去，可以是“周五”这样的说法，由 parseOperations 换算
//   EVENT_MOVE:内容 when=… follow=…   把第一条已有的近况安排改成这样（换了日子）
//   GOOD_NEWS:内容 moment=…   新增一条近况安排，并标上值得纪念的好消息（我们的回忆用）
//   MEMORY_FAIL        回 500；MEMORY_GARBAGE 回一段不是 JSON 的文字；MEMORY_DELAY 等 1.5 秒再回
//   其他               {"operations":[]}
// 定期整理（memory-tidy.mjs）的请求也以 MEMORY_SYSTEM_PREFIX 开头，系统提示里写着“这一次是定期整理”，剧本看<全部记忆>里的每一条：
//   内容以“（重复）”结尾的，和去掉这几个字后一模一样的那条合并；内容以“旧：”开头的，改成去掉“旧：”的样子；标着“已经问过”的近况安排归档；
//   有一条内容含 TIDY_GARBAGE 时回一段不是 JSON 的文字，含 TIDY_FAIL 时回 500。record.tidy 标出这是整理请求。
import { MEMORY_SYSTEM_PREFIX } from '../memory.mjs';

const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isMemoryRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(MEMORY_SYSTEM_PREFIX);
}
const section = (text, name) => text.match(new RegExp(`<${name}>\\n?([\\s\\S]*?)\\n?</${name}>`))?.[1] ?? '';
export const isTidyRequest = payload => textOf(payload?.input?.[0]?.content).includes('这一次是定期整理');
function tidyScript(text) {
  const known = section(text, '全部记忆').split('\n').flatMap(line => { try { const item = JSON.parse(line); return item?.id ? [item] : []; } catch { return []; } });
  if (known.some(item => String(item.content).includes('TIDY_FAIL'))) return { status: 500, said: '', known, tidy: true };
  if (known.some(item => String(item.content).includes('TIDY_GARBAGE'))) return { text: '整理好了（这不是 JSON）。', said: '', known, tidy: true };
  const merge = [], update = [], archive = [];
  for (const item of known) {
    const content = String(item.content);
    if (content.endsWith('（重复）')) { const base = known.find(other => other.content === content.slice(0, -4)); if (base) merge.push({ ids: [base.id, item.id], category: base.category, content: base.content }); }
    else if (content.startsWith('旧：')) update.push({ id: item.id, category: item.category, content: content.slice(2) });
    else if (item.category === 'event' && item.asked) archive.push({ id: item.id, reason: '已经问过了' });
  }
  return { text: JSON.stringify({ merge, update, archive }), said: '', known, tidy: true };
}
export function memoryScript(payload) {
  const user = [...(payload.input || [])].reverse().find(item => item?.role === 'user'), text = textOf(user?.content);
  if (isTidyRequest(payload)) return tidyScript(text);
  const said = section(text, '用户原话');
  const known = section(text, '已有记忆').split('\n').flatMap(line => { try { const item = JSON.parse(line); return item?.id ? [item] : []; } catch { return []; } });
  if (said.includes('MEMORY_FAIL')) return { status: 500, said, known };
  if (said.includes('MEMORY_GARBAGE')) return { text: '好的，我记下来了（这不是 JSON）。', said, known };
  const operations = [];
  const remember = said.match(/记住[\s:：，,、]*([^\n]+)/);
  if (remember) operations.push({ op: 'add', category: 'other', content: Array.from(remember[1].trim()).slice(0, 60).join('') });
  const forget = said.match(/忘掉[\s:：，,、]*([^\s，。,.!！?？]+)/);
  if (forget) for (const item of known) if (String(item.content).includes(forget[1])) operations.push({ op: 'delete', id: item.id });
  const update = said.match(/MEMORY_UPDATE[:：]\s*([^\n]+)/);
  if (update && known[0]) operations.push({ op: 'update', id: known[0].id, category: known[0].category, content: update[1].trim() });
  const dates = (when, follow) => ({ ...(when ? { when } : {}), ...(follow ? { followUpOn: follow } : {}) });
  const event = said.match(/EVENT[:：]\s*(\S+)(?:\s+when=(\S+))?(?:\s+follow=(\S+))?/);
  if (event) operations.push({ op: 'add', category: 'event', content: event[1], ...dates(event[2], event[3]) });
  const move = said.match(/EVENT_MOVE[:：]\s*(\S+)(?:\s+when=(\S+))?(?:\s+follow=(\S+))?/), moved = known.find(item => item.category === 'event');
  if (move && moved) operations.push({ op: 'update', id: moved.id, category: 'event', content: move[1], ...dates(move[2], move[3]) });
  const good = said.match(/GOOD_NEWS[:：]\s*(\S+)(?:\s+moment=(\S+))?/);
  if (good) operations.push({ op: 'add', category: 'event', content: good[1], ...(good[2] ? { moment: good[2] } : {}) });
  return { text: JSON.stringify({ operations }), delay: said.includes('MEMORY_DELAY') ? 1500 : 0, said, known };
}
// 按 Responses 的流式格式回答整理请求；record 上记下剧本结果、原话和请求正文，供测试核对。
export async function answerMemory(res, payload, record = {}) {
  const script = memoryScript(payload), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user');
  Object.assign(record, { memory: true, tidy: script.tidy === true, outcome: script.status ? 'error' : 'ok', said: script.said, prompt: textOf(user?.content), system: textOf(payload.input?.[0]?.content), model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, completed: false });
  if (script.status) { res.writeHead(script.status, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock memory failure', type: 'server_error' } })); }
  if (script.delay) await new Promise(resolve => setTimeout(resolve, script.delay));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_memory_${Date.now()}`, messageId = `msg_memory_${Date.now()}`, text = script.text;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 } } });
  record.completed = true; res.end();
}
