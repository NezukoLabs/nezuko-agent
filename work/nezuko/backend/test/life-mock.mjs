// 模拟模型里“她自己的小日子”的剧本（life.mjs），mock-provider、ui-acceptance-fixture、markdown-provider 和 search-provider 共用。
// 生成请求的第一条是以 LIFE_SYSTEM_PREFIX 开头的系统提示，要先于聊天关键词识别（记忆里也可能出现关键词），就像识别开场问候的请求那样。
// 识别出来的请求另外记数，不算进聊天请求。按系统提示里的人设回固定的两件小事：人类时期 LIFE_ITEMS.human，鬼时期 LIFE_ITEMS.demon，每件一行。
// record 上记下人设、请求里写的季节、时间段、天气、最近几天写过的小日子和有没有带记忆，供测试核对。
// control（调用方可以随时改）：mode 为 ok、fail（回 500）或 hang（一直不回，直到对方超时断开）；delayMs 是回答前等多久；text 换掉固定的回答。
import { LIFE_SYSTEM_PREFIX } from '../life.mjs';
import { personaIn } from './greeting-mock.mjs';

export const LIFE_ITEMS = Object.freeze({ human: ['院子里的绣球开了', '试着做了糖渍梅子，有点酸'], demon: ['在箱子里打了个盹', '追着一只白蝴蝶跑了好远'] });
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';
export function isLifeRequest(payload) {
  const first = Array.isArray(payload?.input) ? payload.input[0] : null;
  return first?.role === 'system' && textOf(first.content).startsWith(LIFE_SYSTEM_PREFIX);
}
// 请求里写的“现在是10月中旬，秋天，晚上 20:30，今天的天气是小雨，15℃ 到 19℃”拆开；最近几天写过的是正文里“- 10月13日 星期二：……”那几行。
export function lifeAsked(system, prompt) {
  const now = system.match(/现在是(\d+月[上中下]旬，[春夏秋冬]天)，(凌晨|早上|上午|中午|下午|傍晚|晚上) (\d{2}:\d{2})(?:，今天的天气是([^。\n]*?))?。/);
  return { season: now?.[1] || '', part: now?.[2] || '', clock: now?.[3] || '', weather: now?.[4] || '', recent: [...String(prompt || '').matchAll(/^- (\d+月\d+日 星期.)：(.+)$/gm)].map(match => ({ date: match[1], items: match[2] })), memories: /<关于对方的记忆>/.test(prompt) };
}
export async function answerLife(res, payload, record = {}, control = {}) {
  const system = textOf(payload.input?.[0]?.content), user = [...(payload.input || [])].reverse().find(item => item?.role === 'user'), prompt = textOf(user?.content);
  const persona = personaIn(system) || 'human', text = control.text || LIFE_ITEMS[persona].join('\n');
  Object.assign(record, { life: true, persona, ...lifeAsked(system, prompt), system, prompt, model: String(payload.model || ''), reasoning: payload.reasoning, tools: payload.tools, maxOutputTokens: payload.max_output_tokens, outcome: control.mode || 'ok', completed: false, closed: false });
  res.on('close', () => { record.closed = true; });
  if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'mock life failure', type: 'server_error' } })); }
  if (control.mode === 'hang') return;
  if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders?.();
  let sequence = 0; const emit = (type, extra) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...extra })}\n\n`);
  const id = `resp_life_${Date.now()}`, messageId = `msg_life_${Date.now()}`;
  emit('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit('response.content_part.added', { item_id: messageId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  emit('response.output_text.delta', { item_id: messageId, output_index: 0, content_index: 0, delta: text });
  const item = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  emit('response.output_text.done', { item_id: messageId, output_index: 0, content_index: 0, text });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 90, output_tokens: 20, total_tokens: 110 } } });
  record.completed = true; res.end();
}
