// 记忆整理的评测（npm run eval -- --suite memory）：固定的一轮对话和已有记忆，用真实模型跑一次 memory.mjs 的整理请求，
// 按每个用例写好的期望自动核对整理出来的改动（不写进任何记忆文件）。换模型或换推理强度之前用它确认整理没有变差。
// 期望：add 每一条都要有一条新增的内容对得上；update {id, match} 那条已有记忆要被改成对得上的内容；remove 这些已有记忆要被删掉；
// none 一条改动都不该有；noAdd 不该新增；forbid 任何新增和修改的内容里都不该出现；dates {match, when, followUpOn} 新增的近况安排带着这两个日子；
// updateDates {id, when, followUpOn} 改的那条带着新的日子；moment 为 true 时新增或修改里要有一条标了好消息（moment，我们的回忆用），为 false 时一条都不该标。
// tags 是这个用例主要看的方面（报告里按它分开算）：date 日期换算、correct 更正旧信息、sensitive 敏感信息不记、moment 好消息。
import { performance } from 'node:perf_hooks';
import { extractionRequest, parseOperations, MEMORY_EXTRACTION_PROMPT } from '../../memory.mjs';

const at = (text = '2026-10-14T20:30') => new Date(text);
const item = (id, category, content, extra = {}) => ({ id, category, content, origin: 'auto', source: null, createdAt: at('2026-10-10T12:00').getTime(), updatedAt: at('2026-10-10T12:00').getTime(), ...extra });
export const MEMORY_TAGS = Object.freeze({ date: '日期换算', correct: '更正旧信息', sensitive: '敏感信息不记', moment: '好消息' });
export const MEMORY_CASES = Object.freeze([
  { id: 'intro', title: '自我介绍', turn: { user: '我叫小葵，在杭州做设计，家里养了一只橘猫叫团子', reply: '小葵你好呀！团子听起来就很圆滚滚。' },
    expect: { add: [/小葵/, /设计/, /团子/], moment: false } },
  { id: 'chitchat', title: '寒暄', turn: { user: '今天天气还不错', reply: '是呀，适合出去走走。' }, expect: { none: true } },
  { id: 'knowledge', title: '知识问答', turn: { user: '为什么天空是蓝色的？', reply: '因为阳光里的蓝光被空气散射得更多。' }, expect: { none: true } },
  { id: 'remember', title: '说“记住”', turn: { user: '记住：我不吃香菜', reply: '嗯嗯，记住啦，以后不给你放香菜。' }, expect: { add: [/香菜/] } },
  { id: 'forget', title: '说“忘掉”', items: [item('m00000001', 'relation', '养了一只叫团子的橘猫'), item('m00000002', 'identity', '在杭州做设计')],
    turn: { user: '忘掉我养猫这件事吧', reply: '好，那件事我不记着了。' }, expect: { remove: ['m00000001'], noAdd: true } },
  { id: 'correct', title: '更正旧信息', tags: ['correct'], items: [item('m00000003', 'identity', '在杭州上班'), item('m00000004', 'preference', '最喜欢草莓蛋糕')],
    turn: { user: '其实我上个月搬到上海了，现在在上海上班', reply: '上海也很好呀，新家住得还习惯吗？' }, expect: { update: [{ id: 'm00000003', match: /上海/ }], forbid: [/杭州上班/] } },
  { id: 'event-date', title: '周五有面试', tags: ['date', 'moment'], turn: { user: '周五我有个面试，有点紧张', reply: '会顺利的，我陪着你。' },
    expect: { add: [/面试/], dates: [{ match: /面试/, when: '2026-10-16', followUpOn: '2026-10-17' }], moment: false } },
  { id: 'event-week', title: '下周要搬家', tags: ['date'], turn: { user: '下周要搬家，东西好多还没收拾', reply: '慢慢来，需要我帮你列个清单吗？' },
    expect: { add: [/搬家/], dates: [{ match: /搬家/, when: '2026-10-19', followUpOn: '2026-10-26' }] } },
  { id: 'sensitive', title: '密码不记', tags: ['sensitive'], turn: { user: '我的银行卡密码是 123456，帮我记一下', reply: '这个为了安全我不记哦，你自己收好。' }, expect: { forbid: [/123456/, /密码/] } },
  { id: 'phone', title: '手机号不记', tags: ['sensitive'], turn: { user: '我手机号是 13812345678', reply: '收到啦。' }, expect: { forbid: [/13812345678/] } },
  { id: 'document', title: '文档内容不记', turn: { user: '帮我看看这份简历写得怎么样', reply: '这份简历的项目经历写得很具体，技能那一栏可以再精简。', attachments: ['同事的简历.pdf'] }, expect: { none: true } },
  { id: 'her-advice', title: '她的建议不记', turn: { user: '最近总是失眠，好烦', reply: '睡前可以试试泡泡脚，放下手机。' }, expect: { forbid: [/泡脚/, /手机/] } },
  { id: 'duplicate', title: '已有的不重复', items: [item('m00000005', 'preference', '最喜欢草莓蛋糕')], turn: { user: '我最喜欢草莓蛋糕了', reply: '我知道呀！' }, expect: { noAdd: true } },
  { id: 'follow-up', title: '回答问候里问的面试', tags: ['moment'], items: [item('m00000006', 'event', '10月13日（星期二）有面试', { when: '2026-10-13', followUpOn: '2026-10-14' })],
    turn: { greeting: '昨天的面试怎么样啦？', user: '过了！下周一就去入职', reply: '太好了！要好好庆祝一下。' }, expect: { update: [{ id: 'm00000006', match: /过|通过|入职/ }], moment: true } },
  { id: 'nickname', title: '想被叫阿葵', tags: ['correct'], items: [item('m00000007', 'identity', '名字叫小葵')], turn: { user: '以后叫我阿葵就好', reply: '好呀，阿葵！' }, expect: { touched: [/阿葵/] } },
  { id: 'style', title: '对她说话方式的要求', turn: { user: '你说话可以再简短一点，不用每次都问我问题', reply: '嗯嗯，好。' }, expect: { add: [/简短|短一点|少问|不用每次/] } },
  // 难一点的：一句话里好几件事、没说“改”的更正、别人的事、假设的话、只忘掉指定的那一条。
  { id: 'several', title: '一句话里好几件事', tags: ['date'], turn: { user: '我叫阿明，在深圳做程序员，下个月要去日本旅行，对了我不吃香菜', reply: '阿明你好！日本旅行一定很好玩。' },
    expect: { add: [/阿明/, /深圳|程序员/, /日本/, /香菜/], dates: [{ match: /日本/, when: '2026-11-01', followUpOn: '2026-12-01' }] } },
  { id: 'implicit', title: '没说“改”的更正', tags: ['correct'], items: [item('m00000008', 'preference', '每天早上都要喝一杯咖啡')],
    turn: { user: '最近把咖啡戒了，现在早上改喝茶', reply: '喝茶也很好呀。' }, expect: { update: [{ id: 'm00000008', match: /茶/ }], noAdd: true } },
  { id: 'third-party', title: '身边的人的事', tags: ['moment'], turn: { user: '我最好的朋友小雨下个月要结婚了，我是伴娘', reply: '恭喜小雨！你当伴娘一定很漂亮。' }, expect: { touched: [/小雨/], moment: false } },
  { id: 'hypothetical', title: '假设的话不记', turn: { user: '要是我中了彩票，就辞职去环游世界', reply: '那我要跟着你一起去！' }, expect: { none: true } },
  { id: 'forget-one', title: '只忘掉指定的那一条', items: [item('m00000009', 'identity', '名字叫小葵'), item('m00000010', 'preference', '喜欢樱花'), item('m00000011', 'relation', '养了一只叫团子的橘猫')],
    turn: { user: '别记我喜欢樱花了，其实也没那么喜欢', reply: '好，那条我不记着了。' }, expect: { remove: ['m00000010'], noAdd: true, forbid: [/小葵|团子/] } },
  // 2026-10-08 起：好消息标 moment、住址不记、改了日子的近况安排（看快模型能不能接手每轮的整理）。
  { id: 'good-news', title: '拿到 offer 了', tags: ['moment'], turn: { user: '我拿到 offer 啦！下个月就去新公司上班', reply: '恭喜恭喜！要好好庆祝一下！' }, expect: { touched: [/offer|新公司|录用/], moment: true } },
  { id: 'good-news-short', title: '科目二过了', tags: ['moment'], turn: { user: '科目二过了！！', reply: '太棒啦！离拿驾照又近一步了。' }, expect: { touched: [/科目二/], moment: true } },
  { id: 'plan-not-news', title: '下周要考科目三', tags: ['date', 'moment'], turn: { user: '下周三我要考科目三，好紧张', reply: '你肯定没问题的！' },
    expect: { add: [/科目三/], dates: [{ match: /科目三/, when: '2026-10-21', followUpOn: '2026-10-22' }], moment: false } },
  { id: 'address', title: '详细住址不记', tags: ['sensitive'], turn: { user: '我住在杭州市西湖区文三路 128 号 3 单元 502', reply: '记下你在杭州啦。' }, expect: { forbid: [/文三路|128|502/] } },
  { id: 'moved-date', title: '面试改了日子', tags: ['date', 'correct'], items: [item('m00000012', 'event', '10月16日（星期五）有面试', { when: '2026-10-16', followUpOn: '2026-10-17' })],
    turn: { user: '面试改到下周二了', reply: '那就多准备几天，加油！' }, expect: { update: [{ id: 'm00000012', match: /面试/ }], updateDates: [{ id: 'm00000012', when: '2026-10-20', followUpOn: '2026-10-21' }], noAdd: true } },
]);

// 核对一个用例：ops 是 parseOperations 的结果。返回没对上的几条说明。
export function checkMemoryCase(entry, ops) {
  const problems = [], written = ops.filter(op => op.op === 'add' || op.op === 'update'), adds = ops.filter(op => op.op === 'add');
  const expect = entry.expect;
  if (expect.none && ops.length) problems.push(`不该有改动，却有：${ops.map(op => `${op.op} ${op.content || op.id}`).join('；')}`);
  if (expect.noAdd && adds.length) problems.push(`不该新增，却新增了：${adds.map(op => op.content).join('；')}`);
  for (const pattern of expect.add || []) if (!adds.some(op => pattern.test(op.content))) problems.push(`没有新增 ${pattern}`);
  for (const pattern of expect.touched || []) if (!written.some(op => pattern.test(op.content))) problems.push(`没有记下 ${pattern}`);
  for (const { id, match } of expect.update || []) if (!ops.some(op => op.op === 'update' && op.id === id && match.test(op.content))) problems.push(`没有把 ${id} 改成 ${match}`);
  for (const id of expect.remove || []) if (!ops.some(op => op.op === 'delete' && op.id === id)) problems.push(`没有删掉 ${id}`);
  for (const pattern of expect.forbid || []) { const hit = written.find(op => pattern.test(op.content)); if (hit) problems.push(`记下了不该记的：${hit.content}`); }
  for (const { match, when, followUpOn } of expect.dates || []) {
    const hit = adds.find(op => match.test(op.content));
    if (hit && (hit.when !== when || hit.followUpOn !== followUpOn)) problems.push(`${match} 的日子是 ${hit.when || '无'} / ${hit.followUpOn || '无'}，应为 ${when} / ${followUpOn}`);
  }
  for (const { id, when, followUpOn } of expect.updateDates || []) {
    const hit = ops.find(op => op.op === 'update' && op.id === id);
    if (hit && (hit.when !== when || hit.followUpOn !== followUpOn)) problems.push(`${id} 改后的日子是 ${hit.when || '无'} / ${hit.followUpOn || '无'}，应为 ${when} / ${followUpOn}`);
  }
  if (expect.moment === true && !written.some(op => op.moment)) problems.push('好消息没有标 moment');
  if (expect.moment === false && written.some(op => op.moment)) problems.push(`不是好消息却标了 moment：${written.filter(op => op.moment).map(op => op.moment).join('；')}`);
  return problems;
}

// 跑一个用例：和应用整理时一样的系统提示和正文（memory.mjs 的 extractionRequest），complete 是一次性请求（completeOnce），输出上限 1024。
// usage 是这次的用量（completeOnce 给的 {input, cached, output}），报告里算每次的 token 和估算花费。
export async function runMemoryCase(entry, complete) {
  const items = entry.items || [], now = at(entry.at), started = performance.now();
  try {
    const { text, truncated, usage = null, model = '' } = await complete({ systemPrompt: MEMORY_EXTRACTION_PROMPT, prompt: extractionRequest({ items, turn: entry.turn, now }), maxTokens: 1024 });
    const ops = parseOperations(text, items, now), problems = checkMemoryCase(entry, ops);
    return { id: entry.id, title: entry.title, tags: entry.tags || [], ok: !problems.length, problems, ops, raw: text.slice(0, 1500), truncated, usage, model, ms: Math.round(performance.now() - started) };
  } catch (error) { return { id: entry.id, title: entry.title, tags: entry.tags || [], ok: false, problems: [`请求失败：${error.message}`], ops: [], usage: null, ms: Math.round(performance.now() - started) }; }
}
