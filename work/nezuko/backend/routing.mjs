// 按场合选模型：闲聊用又快、说话质量又不差的快模型（config.env 的 FAST_MODEL），认真帮忙用主模型（API_MODEL）。
// 只看本地的几样东西，不另外调用模型：深度思考和联网开没开、带没带附件、消息里有没有代码、消息长不长、有没有认真提问的词。
// 拿不准时都走主模型：闲聊被当成认真的事只是慢一点，认真的事被当成闲聊就会答不好。AUTO_SWITCH_MODEL=off 时一律走主模型。
// 快模型带上推理强度 FAST_EFFORT（写在请求的 reasoning.effort 里）；主模型照旧不写（模型用它自己的默认），深度思考时按设置的档位。
// none 是不推理：实测各模型不传推理字段时都会先推理几十个 token，第一个字要 4–4.5 秒，传 none 是 2.4–2.8 秒；闲聊的评测分数不比主模型低。
// 中转站说找不到快模型时，pi-session.mjs 的供应方包装改用主模型重发这一次，并在这里记下这个模型一阵子不用（markUnavailable），这期间都走主模型。
// 这些默认值按 2026-10-04 在 ZeoAPI 上的实测（test/eval/speed.mjs 测速，test/eval/run-eval.mjs 评测）定，见架构说明的“回得更快”。
export const FAST_EFFORT = 'none';
// unavailableMs：找不到的快模型多久不用；limitedMs：硅基流动把快模型限流了（429）时歇多久，这期间走主模型。
// stallMs：聊天时快模型发出请求以后多久还什么都没给（第一个字、工具调用都没有）就算卡住了：放弃这一次、改用主模型重发，快模型也歇 limitedMs。
// 硅基流动的快模型平时一两秒就开口、排队时几秒；2026-10-12 实测有一次一直不出字，等满 180 秒的总超时才报错。
export const ROUTE_LIMITS = Object.freeze({ longChars: 80, unavailableMs: 30 * 60 * 1000, limitedMs: 60 * 1000, stallMs: 20 * 1000 });
// 代码：代码块、行内代码，或者像代码的行（关键字开头带括号或冒号、以分号或花括号结尾、箭头和比较符号）、报错。
const CODE = [/```|~~~/, /`[^`\n]{2,}`/, /^\s*(?:def|class|function|import|from|const|let|var|return|public|private|static|#include|select|for|while|if|elif|else|try|except|catch|print|console\.log)\b[^\n]*[:{;()=]/im, /[;{}]\s*$/m, /=>|===|!==|==|!=|\+\+|&&|\|\||->|::/, /Traceback|Exception|\bError\b|报错|\bbug\b|undefined|null pointer|segmentation/i];
// 认真提问、请她帮忙的说法。随口的问句（“你喜欢吃什么呀”“你是 AI 吗”）不算。
const SERIOUS = /为什么|为啥|怎么(?:办|做|写|改|用|弄|样才|才能|回事|解决|处理|学)|如何|怎样(?:才|做|写)|是什么意思|什么是|有什么区别|区别是|原理|帮我|帮帮我|帮忙|麻烦你|请你|教我|教教我|解释|讲讲|讲一下|讲解|翻译|写一[个篇段首份封]|写个|改一下|改成|改写|润色|检查一下|看看(?:这|有没有)|算一下|算算|计算|规划|计划一下|安排一下|总结|分析|推荐几|建议|步骤|方法|代码|程序|函数|脚本|公式|论文|作业|题目|这道题|语法|简历|报告|方案|清单|列一下|列个|对比|比较一下/;
const unavailable = new Map();
export function markUnavailable(model, now = Date.now(), ms = ROUTE_LIMITS.unavailableMs) { if (model) unavailable.set(model, Math.max(unavailable.get(model) || 0, now + ms)); }
export function isUnavailable(model, now = Date.now()) { const until = unavailable.get(model); if (until && until <= now) unavailable.delete(model); return Boolean(until && until > now); }
export function forgetUnavailable() { unavailable.clear(); }
// 快模型能不能用：开着自动切换、设了和主模型不一样的快模型、没有被记成暂时不可用；评测里指定了模型（config.modelForced）时不换。
function fastOf(config, now) {
  const fast = String(config.fastModel || '').trim();
  if (config.modelRouting === false || config.modelForced) return { why: 'off' };
  if (!fast || fast === config.model) return { why: 'same' };
  if (isUnavailable(fast, now)) return { why: 'unavailable' };
  return { fast };
}
// 这条消息该交给哪个模型。返回 {route:'fast'|'main', model, effort, reason}：effort 是要写进请求的推理强度（null 是不写），
// reason 是给日志和测试看的一个词。config：readConfig 的结果；attachments：这条消息带的附件个数（图片和文档都算）。
export function chooseRoute({ text = '', attachments = 0, thinking = false, search = false, config = {}, now = Date.now() } = {}) {
  const main = { route: 'main', model: config.model, effort: null }, { fast, why } = fastOf(config, now);
  // 评测指定了模型和推理强度（test/eval 的 --model、--effort）：每一轮都照着用，深度思考时除外。
  if (config.modelForced) return { ...main, effort: thinking ? null : config.forcedEffort ?? null, reason: 'off' };
  if (!fast) return { ...main, reason: why };
  if (thinking) return { ...main, reason: 'thinking' };
  if (search) return { ...main, reason: 'search' };
  if (attachments > 0) return { ...main, reason: 'attachments' };
  const message = String(text || '');
  if (CODE.some(pattern => pattern.test(message))) return { ...main, reason: 'code' };
  if (Array.from(message.replace(/\s+/g, '')).length > ROUTE_LIMITS.longChars) return { ...main, reason: 'long' };
  if (SERIOUS.test(message)) return { ...main, reason: 'question' };
  return { route: 'fast', model: fast, effort: FAST_EFFORT, reason: 'chat' };
}
// 这条消息是不是在认真提问、请她帮忙：开了深度思考或联网、带了附件、有代码，或者有认真提问的词。和 chooseRoute 不同，不看消息长不长
// （长长的一段也可能只是在倒苦水），也不管快模型开没开。这时系统提示里不带她自己的小日子这类闲话（application.mjs）。
export function seriousTurn({ text = '', attachments = 0, thinking = false, search = false } = {}) {
  if (thinking || search || attachments > 0) return true;
  const message = String(text || '');
  return CODE.some(pattern => pattern.test(message)) || SERIOUS.test(message);
}
// 后台的一次性请求（开场问候、晚安、日记、到点提醒的那句话、第一次见面最后那句话）用哪个模型：能用快模型就用，和闲聊一样带上推理强度。
// 返回交给 adapter.complete 的 {model, effort}；走主模型时是空的。每轮的记忆整理在“整理记忆用快模型”开着时（config.memoryFast）也走这里
// （2026-10-08 的评测里和主模型一样准）；每天一次的定期整理一次动很多条，照旧用主模型，不走这里。
export function backgroundModel(config = {}, now = Date.now()) {
  const { fast } = fastOf(config, now);
  return fast ? { model: fast, effort: FAST_EFFORT } : {};
}
// 这一轮交给执行后端的配置：选中的模型换掉 model，fingerprint 跟着变（Pi 会话据此用 lane.setModel 换模型）；mainModel 是找不到快模型时退回的主模型，
// offEffort 是深度思考关着时写进请求的推理强度。走主模型时只多一个 mainModel，配置指纹不变。
export function routedConfig(config, route) {
  if (!route || route.route !== 'fast') return { ...config, mainModel: config.model, offEffort: route?.effort ?? null };
  return { ...config, model: route.model, mainModel: config.model, offEffort: route.effort ?? null, fingerprint: `${config.fingerprint}|${route.model}|${route.effort ?? ''}` };
}
