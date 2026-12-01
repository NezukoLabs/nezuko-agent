// 开场问候：打开一段新的空对话时，祢豆子先说一两句。本地服务按当前的人设（persona.mjs）、本机时间和长期记忆（memory.mjs 的 buildSystemContext）
// 请模型写一句，走执行后端的一次性请求（adapter.complete：不开会话、不联网、不开思考）。这里只放提示词和对输出的整理；
// 频率、暂存和写进历史由 application.mjs 负责。
import { systemPromptFor } from './persona.mjs';

// 问候请求的系统提示以这句开头；模拟模型靠它把问候请求和聊天请求分开，就像识别记忆整理请求那样。
export const GREETING_SYSTEM_PREFIX = '这一次是开场问候';
// intervalMs：整个服务多久最多打一次招呼；timeoutMs：生成最多等多久（实测 ZeoAPI 的首字常要 12–16 秒，15 秒会让近一半问候超时）；
// maxTokens：输出上限；chars：问候最多留多少字；keepMs：生成后等用户回复的最长时间，过了就不再写进历史；items：最多同时暂存几句没回复的问候。
export const GREETING_LIMITS = Object.freeze({ intervalMs: 3 * 60 * 60 * 1000, timeoutMs: 25000, maxTokens: 600, chars: 100, keepMs: 12 * 60 * 60 * 1000, items: 20 });

// 每次随机给一个说起的方向，免得每次都是同一句；记忆里有东西时，更常从记忆说起。上下文里有“最近两天”时，偶尔从那里说起（不是每次；
// 每天第一次打招呼时多半从那里说起，由 application.mjs 按 recent.mjs 的 greetingShare 掷一次）。
// life：今天已经有她自己的小日子（life.mjs）。这时不再请她随口编一件“自己刚才在做的事”，免得和小日子对不上；从小日子说起由 application.mjs 一天掷一次。
const OWN_ANGLE = '你自己刚才在做的一件小事';
const ANGLES = ['现在是什么时候（深夜、清晨、饭点、周末……）', OWN_ANGLE, '看到对方来了的心情', '关心对方今天过得怎么样'];
const MEMORY_ANGLE = '记忆里对方最近的一件事、一个安排或者一个喜好';
// 只是随口聊了几句的（比如对方回了一句“还可以”），没有“后来”可问，轻轻带一句就好，不硬问后来怎么样了。
export const RECENT_ANGLE = '最近两天里你们聊过的一件事（有后续可问的就问问后来怎么样了；只是随口聊了几句的，轻轻带一句就好）';
export function greetingAngle({ memory = false, recent = false, life = false, random = Math.random } = {}) {
  const pool = [...ANGLES.filter(angle => !(life && angle === OWN_ANGLE)), ...(memory ? [MEMORY_ANGLE, MEMORY_ANGLE] : []), ...(recent ? [RECENT_ANGLE] : [])];
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}

// 这一次问候的系统提示和正文。context 是 buildSystemContext 给的本机时间和记忆；recent 是这个服务最近几次说过的问候。
// special 是特别的日子里当天第一次问候的要求（special-days.mjs 的 specialGreetingRule），这时不另给说起的方向；平常是空的，提示和原来一样。
// extra 是另外几条要求：天气（weather.mjs 的 weatherGreetingRule，设了城市才有）、昨晚道过晚安（goodnight.mjs 的 LAST_NIGHT_RULE）；没有时提示和原来一样。
export function greetingRequest({ persona, context = '', recent = [], angle = '', special = '', extra = [] } = {}) {
  const said = recent.filter(text => typeof text === 'string' && text).slice(-3);
  const rules = [
    '打招呼的要求：',
    '1. 只说一两句，加起来不超过六十个字；只输出你要说的话（和括号里的动作），不加引号、标题、名字或任何说明，不用 Markdown；全用中文说，不夹英文单词。',
    '2. 和现在的时间合得上：深夜就催对方早点睡，早上可以说早上好，到了饭点可以问吃饭了没有。',
    '3. 记忆里有对方的名字或想被叫的称呼，就照着叫；记忆里有最近的安排或近况（比如面试、考试、出门），可以自然地问一句结果或近况；已经过去很久、和现在对不上的就别问了。',
    '4. 记忆里没有的事一概不提：不要编造对方的经历，不要装作记得对方说过什么。',
    `5. 每次换个说法，不要总用同一个开头。${angle ? `这次可以从“${angle}”说起。` : ''}`,
    '6. 不问“有什么可以帮你”这类客服式的话。',
    ...(special ? [special] : []),
    ...extra.filter(Boolean),
    ...(said.length ? [`最近几次打招呼说过：${said.map(text => `“${text}”`).join('、')}。这次换个不一样的说法。`] : []),
  ].join('\n');
  const systemPrompt = [
    `${GREETING_SYSTEM_PREFIX}：对方刚打开一段新的对话，还没有开口，你先跟对方打个招呼。下面是你平时的样子和规矩，还有现在的时间和你记得的事，照着它们说。`,
    systemPromptFor(persona), context, rules,
  ].filter(Boolean).join('\n\n');
  return { systemPrompt, prompt: '（对方打开了一段新的对话。）' };
}

// 整理模型的输出：去掉偶尔加上的名字前缀、整句的引号和 Markdown 记号，空行合并；超过 chars 字时在句末截断，找不到句末就不要这句。
const ENDINGS = ['。', '！', '？', '!', '?', '…', '～', '）'];
export function cleanGreeting(raw, { redact = value => String(value ?? '') } = {}) {
  let text = redact(String(raw ?? '')).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  text = text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/^(?:灶门)?(?:祢豆子|开场问候|问候)\s*[:：]\s*/u, '').replace(/^[#>*\-\s]+/u, '');
  if (/^[“"「『][^“”"「」『』]*[”"」』]$/u.test(text)) text = text.slice(1, -1).trim();
  text = text.replace(/[ \t]*\n\s*/g, '\n').trim();
  // 末尾偶尔夹带一小串别的文字系统的字符（快模型偶发，比如“还好吗？- ಕಾಯ”）：汉字、拉丁字母、数字、标点和符号以外的，连同前面的横线去掉。
  text = text.replace(/\s*[-–—]?\s*[^\p{Script=Han}\p{Script=Latin}\p{N}\p{P}\p{S}\s]+$/u, '').trim();
  const chars = Array.from(text);
  if (chars.length > GREETING_LIMITS.chars) {
    const cut = chars.slice(0, GREETING_LIMITS.chars).join(''), end = Math.max(...ENDINGS.map(mark => cut.lastIndexOf(mark)));
    text = end >= 4 ? cut.slice(0, end + 1).trim() : '';
  }
  return text;
}
