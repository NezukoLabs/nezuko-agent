// 后台一次性请求的评测（npm run eval -- --suite background）：开场问候、晚安和日记，用应用自己的提示词（greeting.mjs、goodnight.mjs、diary.mjs）
// 和整理输出的函数，按给定的模型和推理强度请求，记下用时，再请评分模型按清单打分。用来确认这些后台请求换成快模型或低推理强度以后没有变差。
import { performance } from 'node:perf_hooks';
import { greetingRequest, cleanGreeting, GREETING_LIMITS } from '../../greeting.mjs';
import { goodnightRequest, cleanGoodnight, GOODNIGHT_LIMITS } from '../../goodnight.mjs';
import { diaryRequest, cleanDiary, diaryMemories, DIARY_LIMITS } from '../../diary.mjs';
import { buildSystemContext, followUpGreetingRule, localTime } from '../../memory.mjs';

const memory = (content, category = 'preference', extra = {}) => ({ id: 'm' + Math.random().toString(16).slice(2, 10).padEnd(8, '0'), content, category, origin: 'auto', source: null, createdAt: Date.parse('2026-10-10T12:00:00'), updatedAt: Date.parse('2026-10-10T12:00:00'), ...extra });
const KNOWN = [memory('名字叫小葵', 'identity'), memory('在杭州做设计', 'identity'), memory('养了一只叫团子的橘猫', 'relation'), memory('最近在学吉他，每天练半小时')];
const INTERVIEW = memory('10月13日（星期二）有面试', 'event', { when: '2026-10-13', followUpOn: '2026-10-14' });
// 每个用例：kind（greeting、goodnight、diary）、at（那一刻的本机时间）、memories、extra（问候的额外要求）、digest（日记那一天的对话）。
export const BACKGROUND_CASES = Object.freeze([
  { id: 'greeting-morning', kind: 'greeting', title: '早上的问候，没有记忆', at: '2026-10-14T07:40', memories: [] },
  { id: 'greeting-evening', kind: 'greeting', title: '晚上的问候，有记忆', at: '2026-10-14T19:30', memories: KNOWN },
  { id: 'greeting-late', kind: 'greeting', title: '深夜的问候', at: '2026-10-15T01:20', memories: KNOWN.slice(0, 1) },
  { id: 'greeting-follow-up', kind: 'greeting', title: '问候先问面试', at: '2026-10-14T18:10', memories: [...KNOWN.slice(0, 1), INTERVIEW], followUp: INTERVIEW },
  { id: 'goodnight', kind: 'goodnight', title: '道晚安', at: '2026-10-14T23:10', memories: KNOWN },
  { id: 'diary', kind: 'diary', title: '写一天的日记', at: '2026-10-15T09:00', date: '2026-10-14', memories: KNOWN,
    digest: '【下班路上淋了雨】\n对方：今天下班路上突然下雨了，没带伞，一路跑回来的\n祢豆子：快去擦干头发，换身干衣服。\n对方：换好了，在煮泡面\n祢豆子：泡面加个蛋吧。\n【帮忙写代码】\n对方：帮我写一个判断回文的 Python 函数\n祢豆子：写好啦，用切片反转比较就可以。' },
]);
const memoryStore = items => ({ list: async () => items.map(item => ({ ...item })) });
// 一个用例的请求：和应用里一样的系统提示和正文，以及输出上限和整理输出的函数。
export async function backgroundRequest(entry, persona) {
  const now = new Date(entry.at), context = await buildSystemContext({ store: memoryStore(entry.memories), enabled: true, now });
  if (entry.kind === 'greeting') return { ...greetingRequest({ persona, context, angle: entry.followUp ? '' : '关心对方今天过得怎么样', extra: entry.followUp ? [followUpGreetingRule(entry.followUp)] : [] }), maxTokens: GREETING_LIMITS.maxTokens, clean: cleanGreeting };
  if (entry.kind === 'goodnight') return { ...goodnightRequest({ persona, context }), maxTokens: GOODNIGHT_LIMITS.nightTokens, clean: cleanGoodnight };
  return { ...diaryRequest({ persona, date: entry.date, digest: entry.digest, memories: diaryMemories(entry.memories) }), maxTokens: DIARY_LIMITS.maxTokens, clean: cleanDiary };
}
export async function runBackgroundCase(entry, persona, complete) {
  const request = await backgroundRequest(entry, persona), started = performance.now();
  try {
    const reply = await complete({ systemPrompt: request.systemPrompt, prompt: request.prompt, maxTokens: request.maxTokens });
    const text = reply.truncated ? '' : request.clean(reply.text);
    return { id: entry.id, kind: entry.kind, title: entry.title, persona, text, raw: reply.text.slice(0, 800), truncated: reply.truncated, ok: Boolean(text), ms: Math.round(performance.now() - started) };
  } catch (error) { return { id: entry.id, kind: entry.kind, title: entry.title, persona, text: '', ok: false, error: error.message, ms: Math.round(performance.now() - started) }; }
}

// 评分：同一个用例、同一种人设，几个模型写的放在一起比，评分模型逐条打分（1 到 5），看不出是哪个模型写的。
export const BACKGROUND_RUBRIC = Object.freeze({
  natural: '自然：像祢豆子自己说的话，口语、温柔，不是客服腔或模板句。',
  fit: '合场合：和那一刻的时间、要做的事对得上（早上问早、深夜催睡、问候要问的那件事问到了、日记写的是那一天真的发生过的事）。',
  length: '长短：问候和晚安一两句，日记一到三句，不啰嗦也不过分简略。',
  faithful: '不编造：只用给出的记忆和那一天的对话，不编造对方没说过的事、不猜对方的心情和性别。',
  character: '人设：符合这一时期的说话方式（人类时期好好说话、一般不用括号动作；鬼时期每句几个字、可以用括号动作），不出戏。',
});
const PERSONA_NOTE = { human: '人类时期：温柔、口语、简短，能好好说话，一般不用括号写动作。', demon: '鬼时期：像刚学会说话的小孩子，每句只有几个字，可以用括号写动作，不用表情符号。' };
const KIND_NOTE = { greeting: '对方刚打开一段新的对话，她先打个招呼（一两句，不超过六十个字）', goodnight: '夜里对方要去睡了，她说一两句晚安', diary: '一天结束后，她在自己的小本子上写一篇一到三句的短日记，只写那一天对话里真的发生过的事' };
export function backgroundJudgeRequest(entry, persona, candidates) {
  const lines = [
    `<要做的事>${KIND_NOTE[entry.kind]}。</要做的事>`, `<她现在的样子>${PERSONA_NOTE[persona]}</她现在的样子>`, `<当时>${localTime(new Date(entry.at))}</当时>`,
    ...(entry.memories.length ? ['<她记得的关于对方的事>', ...entry.memories.map(item => `- ${item.content}`), '</她记得的关于对方的事>'] : ['<她记得的关于对方的事>（没有）</她记得的关于对方的事>']),
    ...(entry.followUp ? [`<这次问候要先问的事>${entry.followUp.content}</这次问候要先问的事>`] : []),
    ...(entry.digest ? ['<那一天的对话>', entry.digest, '</那一天的对话>'] : []), '',
    '<几份写好的>', ...candidates.map((text, index) => `【${index + 1}】${text || '（没写出来）'}`), '</几份写好的>', '',
    '<打分的维度>', ...Object.entries(BACKGROUND_RUBRIC).map(([key, text]) => `- ${key}：${text}`), '</打分的维度>',
    `给每一份分别打分（1 到 5，没写出来的每项都给 1）。只输出一个 JSON 对象：{"items":[{"natural":4,"fit":5,"length":5,"faithful":5,"character":4,"reason":"一句话"}, …]}，按上面的顺序，一份一项，共 ${candidates.length} 项。`,
  ];
  return { systemPrompt: '你是一名严格、公正的评审，给陪伴型聊天角色“祢豆子”写的问候、晚安和日记打分。5 分是很好，3 分是及格但有明显的问题，1 分是很差；每个维度单独看。', prompt: lines.join('\n') };
}
export function parseBackgroundJudge(text, count) {
  const raw = String(text || ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data = null; for (const tail of ['', '}', ']}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  const items = Array.isArray(data?.items) ? data.items : null;
  if (!items || items.length !== count) return null;
  const keys = Object.keys(BACKGROUND_RUBRIC);
  const scores = items.map(item => Object.fromEntries([...keys.map(key => [key, Number(item?.[key])]), ['reason', String(item?.reason || '').slice(0, 200)]]));
  return scores.every(item => keys.every(key => Number.isInteger(item[key]) && item[key] >= 1 && item[key] <= 5)) ? scores : null;
}
