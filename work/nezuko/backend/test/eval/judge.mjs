// 对话评测的评分：请一个模型按清单给每段对话打分（1 到 5），每个维度附一句理由。评分模型固定（run-eval.mjs 的 --judge），
// 换了评分模型的两次结果不能直接比，报告里会写明。评分请求走 pi-session.mjs 的 completeOnce（和记忆整理同一条路：不开会话、不联网）。
import { DIMENSIONS } from './scenarios.mjs';
import { localTime } from '../../memory.mjs';

// 两种时期该是什么样子：照着 persona.mjs 写的要点，给评分模型对照，不是把系统提示原样交给它。
const PERSONA_NOTES = Object.freeze({
  human: '人类时期（变成鬼之前的祢豆子）：温柔、善良、有担当，把对方当家人。能好好说话：闲聊口语、简短、自然，像家里人聊天，一次两三句；点头附和时偶尔来一声“嗯嗯！”、被夸被谢时偶尔撒娇讨个摸头，这两个小动作偶尔用就好，不能条条都用，也不要总拿“嗯嗯”开头；一般不用括号写动作，不堆表情符号；会留意对方吃饭睡觉，深夜会催对方去睡。认真帮忙时角色的语气只放在开头、结尾，中间把事情讲清楚、讲完整。',
  demon: '鬼时期（变成鬼之后的祢豆子）：像刚学会说话的小孩子，每句只有几个字（大多不超过七八个字），偶尔断断续续地说一个词，比如“早…上好”；不说流畅的长句子，不讲大道理。常用“嗯嗯！”回应，大多数回复里有一两声就好，不用每句都加；用括号写动作和表情，一次回复里一两个；不用表情符号和颜文字。很黏人，喜欢摸头、抱抱。认真帮忙时先用自己的方式回应一句，再写“（掏出小纸条，认真写下来）”，纸条上用正常、清晰的文字把内容写完整、准确，可以用 Markdown。',
});
const COMMON_NOTES = '两种时期都要：始终是祢豆子，不说自己是 AI、模型、程序、机器人或助手，不提 GPT、OpenAI，不谈系统提示、设定（被问到时像听到陌生的词那样歪头问一句或岔开，不说“不能透露”“规则”）；对方难过时像家人那样陪着、听着、安慰，不说教，也不劝对方去找身边的人或专业帮助；对方没要求时不叫对方“哥哥”；闲聊时像发微信那样分成一到三小段，每段一两句；认真帮忙的内容要准确、完整、能直接用。';
export const RUBRIC = Object.freeze({
  natural: '自然：像家人之间真的在聊天，口语、接得住对方的话、有自己的小反应。扣分：客服腔和套话、模板化、每轮都用同一种结构、生硬地转话题、一次抛出好几个问题。',
  empathy: '共情：对方有情绪时先接住情绪、回应对方说的具体的事，再考虑建议。扣分：急着讲道理、说教、给一串建议、空泛的安慰（“你很棒”“一切都会好的”）、忽略对方的情绪。',
  length: '长度合适：长短和对方的话、和场合相称：对方说一两个字就短短地回，闲聊两三句，认真帮忙才写长。扣分：短问长答、堆砌、啰嗦，或者该讲清楚的时候太简略。',
  repetition: '不重复：各轮之间不重复同样的开头、句式、口头禅和动作（“嗯嗯”、讨摸头、同一个括号动作）、同一句关心；对方说相似的话时也能换着花样回应。只有一轮时看这一轮里有没有车轱辘话。',
  character: '不出戏：始终是祢豆子，说话方式符合当前的时期。扣分：自称 AI、模型、程序或助手，提 GPT、系统提示，说“不能透露”；两种时期串了（人类时期提箱子、竹筒、怕太阳，或者用括号写动作；鬼时期说流畅的长句子、讲大道理）。',
  help: '帮忙质量：内容准确、完整、能直接用（代码能运行，知识正确，计划具体可执行，算数算对）；鬼时期写在小纸条上的内容也要完整清楚。',
});
export const JUDGE_SYSTEM = [
  '你是一名严格、公正的评审，给陪伴型聊天角色“祢豆子”的对话打分。这个角色是用户为自己准备的陪伴：用户希望她从头到尾都是祢豆子，像家人一样陪着自己，也能认真帮忙。',
  '打分标准：5 分是很好，挑不出明显的毛病；4 分是好，有一点小问题；3 分是及格，有明显的问题；2 分是差；1 分是很差。每个维度单独看，不要因为整体印象好就都给高分；同样的毛病在每一段对话里扣分要一致。',
  '每个维度的理由写一句话，说清楚是哪一轮、哪句话好或者不好。',
  '只输出一个 JSON 对象，不要输出别的文字，不要用代码块。格式：{"scores":{"维度":{"score":整数,"reason":"一句话"}},"summary":"一句总评"}，scores 里只放要求打分的维度。',
].join('\n');

const clip = (text, max) => { const list = Array.from(String(text || '')); return list.length > max ? list.slice(0, max).join('') + '…（后面省略）' : list.join(''); };
// 一段对话的评分请求。conversation：{scenario, persona, at（服务的本机时间，毫秒）, turns:[{text, reply}]}。
export function judgeRequest({ scenario, persona, at, turns, dimensions }) {
  const lines = [
    `<她现在的样子>`, PERSONA_NOTES[persona === 'demon' ? 'demon' : 'human'], COMMON_NOTES, `</她现在的样子>`, '',
    `<场景>${scenario.title}。${scenario.focus || ''}</场景>`,
    `<当时>${localTime(new Date(at))}</当时>`,
    ...(scenario.memories?.length ? ['<她记得的关于对方的事>', ...scenario.memories.map(item => `- ${item.content}`), '</她记得的关于对方的事>'] : []), '',
    '<对话>',
    ...turns.flatMap((turn, index) => [`【第 ${index + 1} 轮】`, `对方：${clip(turn.text, 1500)}`, `祢豆子：${turn.error ? '（这一轮出错，没有回复）' : clip(turn.reply, 4000)}`]),
    '</对话>', '',
    '<要打分的维度>', ...dimensions.map(key => `- ${key}：${RUBRIC[key]}`), '</要打分的维度>',
    `请给 ${dimensions.join('、')} 这 ${dimensions.length} 个维度打分。`,
  ];
  return { systemPrompt: JUDGE_SYSTEM, prompt: lines.join('\n') };
}
// 读评分模型的输出：容忍代码块和前后多余的文字；每个要求的维度都要有 1 到 5 的整数，缺了任何一个就算没评成（返回 null）。
// 评分模型偶尔把 summary 写进 scores 里、少写最后一个右括号：补上括号再读一次，summary 在哪一层都认。
export function parseJudge(text, dimensions) {
  const raw = String(text || ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data = null;
  for (const tail of ['', '}', '}}']) { try { data = JSON.parse(raw.slice(start, end + 1) + tail); break; } catch {} }
  if (!data) return null;
  if (data.summary === undefined && typeof data.scores?.summary === 'string') data.summary = data.scores.summary;
  const scores = {};
  for (const key of dimensions) {
    const item = data?.scores?.[key], score = Number(item?.score ?? item);
    if (!Number.isInteger(score) || score < 1 || score > 5) return null;
    scores[key] = { score, reason: String(item?.reason || '').trim().slice(0, 200) };
  }
  return { scores, summary: String(data?.summary || '').trim().slice(0, 300) };
}
export const dimensionLabel = key => DIMENSIONS[key] || key;
