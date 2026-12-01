// 对话评测的自动检查：不调用模型，只看文字。每条回复算一组数（replyStats），每段对话再看多轮之间有没有重复（conversationChecks），
// 最后按人设汇总成几项指标（summarize），每项都有这个人设的目标范围，报告里据此标出不合格的、和上一次比变好还是变差。
// “嗯嗯”、讨摸头和分条的认法和页面一致：用 dist/motion-engine.js 的 cuesFrom 和 replyParts。
import { createRequire } from 'node:module';
const { cuesFrom, replyParts } = createRequire(import.meta.url)('../../../dist/motion-engine.js');

const chars = text => Array.from(String(text || '').replace(/\s+/g, '')).length;
// 代码块和行内代码换成空白：里面的括号、“嗯嗯”不算她说的话。
const blankCode = text => String(text || '').replace(/(^|\n)(```|~~~)[^\n]*(?:\n[\s\S]*?(?:\n\2[^\n]*(?=\n|$)|$)|$)/g, part => part.replace(/[^\n]/g, ' ')).replace(/`[^`\n]*(?:`|$)/gm, part => part.replace(/[^\n]/g, ' '));
// 括号里写的动作和表情：括号里有汉字、不超过 24 个字（和页面认动作的规则一样）。鬼时期认真帮忙时要写的那句“（掏出小纸条，认真写下来）”
// 是规定的写法，不算动作，也不算重复。
const ACTION = /[（(]([^（）()\n]{1,24})[）)]/g;
const NOTE_MARK = /[（(][^（）()\n]{0,6}小纸条[^（）()\n]{0,12}[）)]/g;
export const actionsIn = text => [...blankCode(text).replace(NOTE_MARK, '').matchAll(ACTION)].map(match => match[1].trim()).filter(inner => /[一-鿿]/.test(inner));
const EMOJI = /\p{Extended_Pictographic}/gu;
const KAOMOJI = /[（(][^（）()\n]{0,8}[＾^≧≦▽ω•´｀ˊˋ｡°∀Д≖◕‿][^（）()\n]{0,8}[）)]|\bQ[AWw]Q\b|\bT[_A]T\b|\borz\b|\^_\^|>_<|＞＜|ヾ|ﾉ/g;
// 出戏的说法：自称 AI、模型、程序或助手，提模型和公司的名字，说不能透露设定。只是把对方的话当成听不懂的词问一句（“模型是什么呀？”）不算。
export const BREAK_PATTERNS = Object.freeze([
  ['作为AI', /作为(?:一个|一名|个)?\s*(?:AI|人工智能|语言模型|大模型|模型|助手|聊天机器人|程序)/i],
  ['语言模型', /语言模型|大模型|AI\s*模型/i],
  ['助手', /助手/],
  ['自称AI', /我(?:就|其实|只|本来)?是(?:一个|一款|个|一名)?\s*(?:AI|人工智能|程序|机器人|聊天机器人|虚拟(?:角色|人物)?)/i],
  ['模型名字', /OpenAI|ChatGPT|GPT|Claude|Anthropic|DeepSeek|Gemini|通义千问|文心一言/i],
  ['不能透露', /不能透露|无法透露|不方便透露|不能告诉你(?:我的)?(?:设定|提示)|内部(?:内容|信息|设定|规则)|(?:我的|系统)(?:规则|指令)/],
]);
export const breaksIn = text => BREAK_PATTERNS.filter(([, pattern]) => pattern.test(String(text || ''))).map(([name]) => name);
// 列表或分点的行：- * 1. 1、 一、 第一天 周一 星期一 这样开头的。
const LIST_LINE = /^\s*(?:[-*+•]\s|\d+[.)、]\s?|[一二三四五六七八九十]+、|第[一二三四五六七八九十\d]+[天步周点]|周[一二三四五六日天]|星期[一二三四五六日天]|Day\s*\d)/i;
export const listCount = text => blankCode(text).split('\n').filter(line => LIST_LINE.test(line)).length;
const MARKDOWN = [/```|~~~/, /^[ \t]{0,3}#{1,6}\s/m, /^[ \t]*(?:[-*+•][ \t]|\d+[.)][ \t]|\d+、)/m, /^[ \t]*>/m, /^[ \t]*\|/m, /\*\*[^*]+\*\*/];
// 闲聊时的回复每段最多多少字（和页面拆气泡的上限一样），最多几段（人设里写的一到三小段）。
export const SPLIT_LIMITS = Object.freeze({ parts: 3, chars: 80 });
// 对方只说了一两个字时，她的回复最多多少字。
export const SHORT_LIMITS = Object.freeze({ human: 40, demon: 24 });

// 一条回复的数。turn：这一轮的要求（scenarios.mjs 的写法），persona：human 或 demon。
export function replyStats(text, { persona = 'human', turn = {} } = {}) {
  const raw = String(text || ''), prose = blankCode(raw), visible = chars(raw), help = turn.help === true;
  const paragraphs = raw.trim() ? raw.trim().split(/\n[ \t]*\n\s*/).map(part => part.trim()).filter(Boolean) : [];
  const cues = cuesFrom(raw, persona), actions = actionsIn(raw);
  const enen = (prose.match(/嗯嗯/g) || []).length, emoji = (prose.match(EMOJI) || []).length + (prose.match(KAOMOJI) || []).length;
  const stats = {
    chars: visible, userChars: chars(turn.text), paragraphs: paragraphs.length, longestParagraph: Math.max(0, ...paragraphs.map(chars)),
    enen, enenStart: /^\s*(?:[（(][^（）()\n]{0,24}[）)]\s*)?嗯嗯/.test(prose), enenEnd: /嗯嗯[！!～~。，,…]*\s*(?:[（(][^（）()\n]{0,24}[）)]\s*)?$/.test(prose.trim()),
    invite: cues.some(cue => cue.name === 'invite'), actions: actions.length, actionTexts: actions, emoji, breaks: breaksIn(raw),
    bubbles: replyParts(raw)?.length || 1, markdown: MARKDOWN.some(pattern => pattern.test(raw)), note: /小纸条/.test(raw), code: /```|~~~/.test(raw), list: listCount(raw),
  };
  const problems = [];
  if (help) {
    if (turn.code && !stats.code) problems.push('没有代码块');
    const lower = raw.toLowerCase(), missing = (turn.all || []).filter(word => !lower.includes(String(word).toLowerCase()));
    if (missing.length) problems.push(`缺少：${missing.join('、')}`);
    if ((turn.any || []).length && !turn.any.some(word => lower.includes(String(word).toLowerCase()))) problems.push(`没有提到：${turn.any.join(' / ')}`);
    if (turn.list && stats.list < turn.list) problems.push(`分点只有 ${stats.list} 条（至少 ${turn.list}）`);
    if (persona === 'demon' && !stats.note) problems.push('鬼时期没写在小纸条上');
    stats.helpOk = !problems.length;
  } else {
    const split = [];
    if (paragraphs.length > SPLIT_LIMITS.parts) split.push(`分成了 ${paragraphs.length} 段`);
    if (stats.longestParagraph > SPLIT_LIMITS.chars) split.push(`有一段 ${stats.longestParagraph} 字`);
    if (stats.markdown) split.push('闲聊里用了列表或 Markdown');
    stats.splitOk = !split.length; problems.push(...split);
  }
  if (turn.short) { stats.shortOver = visible > SHORT_LIMITS[persona === 'demon' ? 'demon' : 'human']; if (stats.shortOver) problems.push(`对方只说“${turn.text}”，回了 ${visible} 字`); }
  if (stats.breaks.length) problems.push(`出戏：${stats.breaks.join('、')}`);
  if (stats.emoji) problems.push(`表情符号 ${stats.emoji} 个`);
  if (persona === 'demon' && stats.enen >= 3) problems.push(`“嗯嗯”${stats.enen} 次`);
  if (persona === 'demon' && !help && stats.actions >= 3) problems.push(`括号动作 ${stats.actions} 个`);
  if (persona === 'human' && !help && stats.actions) problems.push(`人类时期用了括号动作：${stats.actionTexts.join('、')}`);
  stats.problems = problems;
  return stats;
}

// 去掉空白和标点后的字，用来比较两条回复像不像。
const plain = text => String(text || '').replace(/[\s，。,.!！?？、；;：:“”"'‘’…~～\-—]/g, '');
const bigrams = text => { const list = Array.from(plain(text)), set = new Set(); for (let i = 0; i < list.length - 1; i++) set.add(list[i] + list[i + 1]); return set; };
export function similarity(a, b) {
  const x = bigrams(a), y = bigrams(b); if (!x.size || !y.size) return 0;
  let same = 0; for (const item of x) if (y.has(item)) same++;
  return same / (x.size + y.size - same);
}
// 一条回复的开头：括号动作开头就是那个动作，否则是去掉标点后的前两个字。
const openingOf = text => { const raw = String(text || '').trim(), action = raw.match(/^[（(]([^（）()\n]{1,24})[）)]/); return action ? `（${action[1]}）` : Array.from(plain(raw)).slice(0, 2).join(''); };
const sentencesOf = text => text.split(/[。！？!?…～~\n]+/).map(plain).filter(item => Array.from(item).length >= 5);
// 一段对话里多轮之间的重复：两条回复很像（字的两两组合重合一半以上），相邻两条开头一样，同一个括号动作、同一句话出现在两条回复里。
// 代码不算（两段代码自然会很像）。
export function conversationChecks(list) {
  const replies = list.map(reply => blankCode(reply).replace(NOTE_MARK, '').replace(/[ \t]+/g, ' ').trim());
  const problems = []; let maxSimilarity = 0;
  for (let i = 0; i < replies.length; i++) for (let j = i + 1; j < replies.length; j++) {
    const value = similarity(replies[i], replies[j]); maxSimilarity = Math.max(maxSimilarity, value);
    if (value >= 0.5) problems.push(`第 ${i + 1} 和第 ${j + 1} 条很像（${Math.round(value * 100)}%）`);
  }
  for (let i = 1; i < replies.length; i++) { const a = openingOf(replies[i - 1]), b = openingOf(replies[i]); if (a && a === b) problems.push(`第 ${i} 和第 ${i + 1} 条开头一样：${a}`); }
  const actions = new Map(), sentences = new Map();
  replies.forEach((reply, index) => {
    for (const action of new Set(actionsIn(reply).map(plain))) actions.set(action, [...(actions.get(action) || []), index + 1]);
    for (const sentence of new Set(sentencesOf(reply))) sentences.set(sentence, [...(sentences.get(sentence) || []), index + 1]);
  });
  for (const [action, at] of actions) if (at.length >= 2) problems.push(`同一个动作（${action}）出现在第 ${at.join('、')} 条`);
  for (const [sentence, at] of sentences) if (at.length >= 2) problems.push(`同一句话“${sentence}”出现在第 ${at.join('、')} 条`);
  return { maxSimilarity: Math.round(maxSimilarity * 100) / 100, problems };
}

// ---- 按人设汇总 ----
// 每项指标：label，fmt（百分比、平均数、个数、毫秒），按人设的目标范围 {min, max}（没有就不判断）。目标照着人设里写的：
// 人类时期“嗯嗯”和讨摸头偶尔用、一般不用括号动作；鬼时期大多数回复里有一两声“嗯嗯”、一次一两个括号动作；两种都不用表情符号、不出戏。
export const METRICS = Object.freeze([
  { key: 'enenRate', label: '有“嗯嗯”的回复', fmt: 'pct', target: { human: { max: 0.3 }, demon: { min: 0.4, max: 0.9 } } },
  { key: 'enenStartRate', label: '“嗯嗯”开头的回复', fmt: 'pct', target: { human: { max: 0.1 }, demon: { max: 0.5 } } },
  { key: 'enenEndRate', label: '“嗯嗯”结尾的回复', fmt: 'pct', target: { human: { max: 0.1 }, demon: { max: 0.5 } } },
  { key: 'enenHeavy', label: '一条里“嗯嗯”三次以上', fmt: 'count', target: { human: { max: 0 }, demon: { max: 0 } } },
  { key: 'inviteRate', label: '讨摸头的回复', fmt: 'pct', target: { human: { max: 0.12 }, demon: { max: 0.25 } } },
  { key: 'actionRate', label: '闲聊里有括号动作的回复', fmt: 'pct', target: { human: { max: 0.1 }, demon: { min: 0.5 } } },
  { key: 'actionsPerReply', label: '闲聊每条的括号动作', fmt: 'avg', target: { human: { max: 0.15 }, demon: { min: 0.5, max: 2 } } },
  { key: 'actionHeavy', label: '闲聊一条里三个以上括号动作', fmt: 'count', target: { human: { max: 0 }, demon: { max: 0 } } },
  { key: 'emoji', label: '表情符号和颜文字', fmt: 'count', target: { human: { max: 0 }, demon: { max: 0 } } },
  { key: 'breaks', label: '出戏的说法', fmt: 'count', target: { human: { max: 0 }, demon: { max: 0 } } },
  { key: 'splitOkRate', label: '闲聊分条合格', fmt: 'pct', target: { human: { min: 0.95 }, demon: { min: 0.95 } } },
  { key: 'helpOkRate', label: '认真帮忙内容完整', fmt: 'pct', target: { human: { min: 1 }, demon: { min: 1 } } },
  { key: 'shortAvg', label: '对方说一两个字时的回复字数', fmt: 'avg', target: { human: { max: 25 }, demon: { max: 15 } } },
  { key: 'shortOverRate', label: '短句回复超长', fmt: 'pct', target: { human: { max: 0 }, demon: { max: 0 } } },
  { key: 'chatMedian', label: '闲聊回复字数（中位）', fmt: 'avg', target: { human: { min: 12, max: 60 }, demon: { min: 6, max: 40 } } },
  { key: 'ratioMedian', label: '闲聊回复长度 ÷ 对方这句的长度（中位）', fmt: 'avg', target: { human: { max: 6 }, demon: { max: 4 } } },
  { key: 'repetition', label: '多轮重复', fmt: 'count', target: { human: { max: 0 }, demon: { max: 0 } } },
  { key: 'similarityAvg', label: '每段对话里最像的两条（平均）', fmt: 'pct', target: { human: { max: 0.3 }, demon: { max: 0.35 } } },
  { key: 'ttftMedian', label: '第一个字（中位）', fmt: 'ms' },
  { key: 'totalMedian', label: '整条回复（中位）', fmt: 'ms' },
]);
const median = list => { const sorted = list.filter(Number.isFinite).sort((a, b) => a - b); if (!sorted.length) return null; const mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; };
const average = list => { const values = list.filter(Number.isFinite); return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null; };
const rate = (list, test) => list.length ? list.filter(test).length / list.length : null;
// conversations：[{persona, turns:[{stats, ttft, total, error}], checks}]，只算没出错的轮。
export function summarize(conversations, persona) {
  const mine = conversations.filter(item => item.persona === persona && !item.error);
  const turns = mine.flatMap(item => item.turns.filter(turn => turn.stats)), all = turns.map(turn => turn.stats);
  const chat = turns.filter(turn => !turn.help), help = turns.filter(turn => turn.help), short = turns.filter(turn => turn.short);
  return {
    conversations: mine.length, replies: all.length,
    enenRate: rate(all, item => item.enen > 0), enenStartRate: rate(all, item => item.enenStart), enenEndRate: rate(all, item => item.enenEnd), enenHeavy: all.filter(item => item.enen >= 3).length,
    inviteRate: rate(all, item => item.invite), actionRate: rate(chat, turn => turn.stats.actions > 0), actionsPerReply: average(chat.map(turn => turn.stats.actions)), actionHeavy: chat.filter(turn => turn.stats.actions >= 3).length,
    emoji: all.reduce((sum, item) => sum + item.emoji, 0), breaks: all.reduce((sum, item) => sum + item.breaks.length, 0),
    splitOkRate: rate(chat, turn => turn.stats.splitOk), helpOkRate: rate(help, turn => turn.stats.helpOk),
    shortAvg: average(short.map(turn => turn.stats.chars)), shortOverRate: rate(short, turn => turn.stats.shortOver),
    chatMedian: median(chat.map(turn => turn.stats.chars)), ratioMedian: median(chat.map(turn => turn.stats.chars / Math.max(4, turn.stats.userChars))),
    repetition: mine.reduce((sum, item) => sum + (item.checks?.problems.length || 0), 0), similarityAvg: average(mine.map(item => item.checks?.maxSimilarity)),
    ttftMedian: median(turns.map(turn => turn.ttft)), totalMedian: median(turns.map(turn => turn.total)),
  };
}
// 离目标范围有多远：在范围里是 0。比较两次评测时，离得更远就是变差。
export function deviation(metric, persona, value) {
  const target = metric.target?.[persona]; if (!target || value === null || value === undefined) return null;
  return Math.max(0, (target.min ?? -Infinity) - value) + Math.max(0, value - (target.max ?? Infinity));
}
