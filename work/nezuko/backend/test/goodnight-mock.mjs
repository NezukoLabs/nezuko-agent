// 模拟模型里的晚安和睡前故事剧本，mock-provider 和 ui-acceptance-fixture 共用。
// 这两种请求的第一条是以 GOODNIGHT_SYSTEM_PREFIX 或 STORY_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（记忆里也可能出现关键词），
// 就像识别开场问候的请求那样。识别出来的请求另外记数，不算进聊天请求。按系统提示里的人设回固定的内容：晚安是 GOODNIGHTS，故事是 STORIES；
// 它们和 goodnight.mjs 里本地准备的句子都不一样，测试据此分辨是模型说的还是本地的。
// control（调用方可以随时改）：mode 为 ok、fail（回 500）或 hang（一直不回，直到对方超时断开）；delayMs 是回答前等多久；text 换掉固定的内容。
import { GOODNIGHT_SYSTEM_PREFIX, STORY_SYSTEM_PREFIX } from '../goodnight.mjs';
import { personaIn } from './greeting-mock.mjs';

export const GOODNIGHTS = Object.freeze({ human: '晚安，今天辛苦啦。被子盖好，做个好梦。', demon: '（揉揉眼睛）嗯…晚安。' });
export const STORIES = Object.freeze({
  human: '从前，山脚下有一间小木屋，屋里住着一只爱数星星的小猫。每天晚上，它都趴在窗台上，一颗一颗地数。有一天，它数着数着，星星好像也在数它。小猫笑了，把尾巴卷起来，枕着月光睡着了。窗外的风轻轻的，小木屋暖暖的。晚安。',
  demon: '（掏出小纸条，轻轻念给你听）\n小猫，困了。\n它趴在窗台上，看星星。\n一颗，两颗，三颗。\n星星眨眨眼，小猫也眨眨眼。\n风轻轻的，月亮圆圆的。\n小猫的眼睛，慢慢闭上了。\n（帮你盖好被子）嗯嗯，晚安。',
});
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
// 'goodnight'、'story'，或者不是这两种请求时的 null。
export function goodnightKind(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  if (first?.role !== 'system') return null;
  const system = textOf(first.content);
  return system.startsWith(GOODNIGHT_SYSTEM_PREFIX) ? 'goodnight' : system.startsWith(STORY_SYSTEM_PREFIX) ? 'story' : null;
}
// 按 Responses 的流式格式回答；record 上记下种类、人设、系统提示、正文和请求参数，供测试核对。
export async function answerGoodnight(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user');
  const kind = goodnightKind(payload) || 'goodnight', persona = personaIn(system) || 'human', text = control.text || (kind === 'story' ? STORIES : GOODNIGHTS)[persona];
  Object.assign(record, { kind, persona, system, prompt: textOf(user?.content), model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock goodnight failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_${kind}_${Date.now()}`, messageId = `msg_${kind}_${Date.now()}`;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 70, output_tokens: kind === 'story' ? 160 : 20, total_tokens: kind === 'story' ? 230 : 90 } } });
  record.completed = true; res.end();
}
