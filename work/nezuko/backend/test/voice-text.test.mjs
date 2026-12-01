import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// 她念什么（dist/motion-engine.js 的 speechPlan，纯函数）：只念她说出口的话，括号里的动作、代码、链接、引用编号、Markdown 记号和表情都不念；
// 认真帮忙的长回复只念开头那句她自己的话；鬼时期只念“嗯嗯！”这类声音，小纸条一个字都不念；晚安和睡前故事（whole）整段念。
// 怎么分段：第一句单独一段（太短的带上下一句），之后每个气泡里的句子凑成不超过 SPEAK_CHUNK 字的一段；一边生成一边念时，已经能念的那几段以后不会再变。
const { speechPlan, speechText, SPEAK_FIRST, SPEAK_CHUNK, SPEAK_LIMIT, replyParts } = createRequire(import.meta.url)('../../dist/motion-engine.js');
const texts = (text, persona = 'human', options = {}) => speechPlan(text, persona, { done: true, ...options }).chunks.map(chunk => chunk.text);
const ready = plan => { const out = []; for (const chunk of plan.chunks) { if (!chunk.ready) break; out.push(chunk.text); } return out; };

test('human chat: only what she says out loud, a chunk per bubble, the first sentence on its own', () => {
  const split = '好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。\n\n（摸摸你的头）早点休息哦。';
  assert.deepEqual(replyParts(split), ['好呀，我在呢。', '今天也辛苦啦，要好好吃饭。', '（摸摸你的头）早点休息哦。'], 'the same reply shows as three bubbles');
  assert.deepEqual(texts(split), ['好呀，我在呢。', '今天也辛苦啦，要好好吃饭。', '早点休息哦。'], 'her action in brackets is not read; a chunk never spans two bubbles');
  assert.equal(speechPlan(split, 'human', { done: true }).serious, false);
  // 第一句太短（嗯嗯！）时带上下一句；同一个气泡里的句子凑在一起。
  assert.deepEqual(texts('嗯嗯！今天也辛苦啦。晚饭吃了吗？要好好吃饭哦。'), ['嗯嗯！今天也辛苦啦。', '晚饭吃了吗？要好好吃饭哦。']);
  assert.deepEqual(texts('今天也辛苦啦。晚饭吃了吗？要好好吃饭哦。'), ['今天也辛苦啦。', '晚饭吃了吗？要好好吃饭哦。'], 'the first sentence alone, so her voice starts early');
  assert.deepEqual(texts('那…摸摸头嘛。'), ['那…摸摸头嘛。'], 'an ellipsis inside a sentence does not end it');
  // Markdown、链接、地址、引用编号、表情、颜文字的符号都不念；链接的字留着；波浪号在字中间是一个停顿。
  assert.deepEqual(texts('**好呀**，看看[这个链接](https://example.com/a)吧 😊～今天[1]真开心！https://example.com ✨'), ['好呀，看看这个链接吧，今天真开心！']);
  assert.deepEqual(texts('<b>嗯嗯</b>！这是 `code` 吗？'), ['嗯嗯！这是吗？'], 'HTML tags and inline code go (inline code makes it real help: opening line only)');
  assert.deepEqual(texts('哈哈，被你发现啦(｡•̀ᴗ-)✧'), ['哈哈，被你发现啦'], 'a kaomoji in brackets goes with the brackets');
  assert.deepEqual(texts('I love it. 你也是吗？'), ['I love it.你也是吗？'], 'spaces stay only between Latin words');
  assert.deepEqual(texts('（轻轻点头）'), [], 'only an action: nothing to read');
  assert.equal(speechText('嗯嗯！今天也辛苦啦。晚饭吃了吗？'), '嗯嗯！今天也辛苦啦。晚饭吃了吗？');
});

test('human help: code, lists, steps, headings, tables, quotes and long explanations are read up to her opening line only', () => {
  const cases = [
    ['好的，我来帮你写。\n\n```js\nconsole.log("嗯嗯");\n```\n\n试试看吧。', ['好的，我来帮你写。']],
    ['好呀，我们一起想想。\n\n1. 先列出要做的事\n2. 再排个顺序', ['好呀，我们一起想想。']],
    ['嗯嗯！下面是步骤：\n- 第一步\n- 第二步', ['嗯嗯！下面是步骤：']],
    ['## 明天的计划\n上午学习', []],
    ['好的。\n\n| 时间 | 事情 |\n| --- | --- |\n| 8:00 | 起床 |', ['好的。']],
    ['你说得对。\n\n> 引用的一段话', ['你说得对。']],
  ];
  for (const [text, expected] of cases) {
    const plan = speechPlan(text, 'human', { done: true });
    assert.equal(plan.serious, true, text); assert.deepEqual(plan.chunks.map(chunk => chunk.text), expected, text);
  }
  const long = '这个问题我来解释一下。' + '天空看起来是蓝色的，是因为阳光穿过大气层的时候，波长比较短的蓝光更容易被空气里的分子散射开来，'.repeat(3) + '所以我们抬头看到的天空大多是蓝色的。';
  const plan = speechPlan(long, 'human', { done: true });
  assert.equal(plan.serious, true, 'a long explanation is real help too'); assert.deepEqual(plan.chunks.map(chunk => chunk.text), ['这个问题我来解释一下。']);
  // 很长的一句话（没有句号）在逗号处切开，每段不超过 SPEAK_CHUNK；只有晚安这种整段念（whole）时才会念到。
  const story = '从前有一座山，' + '山里住着一只会唱歌的小鸟，'.repeat(10) + '它每天晚上都给月亮唱歌。';
  const pieces = texts(story, 'human', { whole: true });
  assert(pieces.length > 1 && pieces.every(piece => Array.from(piece).length <= SPEAK_CHUNK), pieces.join(' | '));
  assert.equal(pieces.join(''), story, 'nothing is lost or repeated');
  // 一次最多念 SPEAK_LIMIT 个字左右。
  const endless = Array.from({ length: 60 }, (_, n) => `这是第${n + 1}句长长的睡前故事。`).join('');
  const total = texts(endless, 'human', { whole: true }).join('');
  assert(Array.from(total).length <= SPEAK_LIMIT + SPEAK_CHUNK && Array.from(total).length >= SPEAK_LIMIT - SPEAK_CHUNK, String(Array.from(total).length));
});

test('the demon: only her little sounds are read, never her few words and never the note; a reply without them is silent', () => {
  assert.deepEqual(speechPlan('嗯嗯！（摸摸你的头）辛苦…了。嗯。', 'demon', { done: true }).chunks, [{ text: '嗯嗯！嗯。', ready: true, hum: true }]);
  assert.deepEqual(texts('辛苦…了。（摸摸头）', 'demon'), [], 'no little sound: she stays quiet');
  assert.deepEqual(texts('嗯…（歪头）\n\n嗯嗯！', 'demon'), ['嗯…', '嗯嗯！'], 'one per bubble');
  assert.deepEqual(texts('哼歌…一起。嗯嗯～', 'demon'), ['嗯嗯。'], '哼 inside a word is not a sound; a tilde becomes the end');
  assert.deepEqual(texts('唔…不…要。哼！', 'demon'), ['唔…哼！']);
  const help = '嗯嗯！（掏出小纸条，认真写下来）\n## 步骤\n1. 打开设置\n2. 点保存\n（收好纸条）嗯！';
  const plan = speechPlan(help, 'demon', { done: true });
  assert.equal(plan.serious, true); assert.deepEqual(plan.chunks.map(chunk => chunk.text), ['嗯嗯！'], 'not one word of the note');
  assert.deepEqual(texts('（掏出小纸条，轻轻念给你听）\n小兔子，困了。\n月亮出来了，圆圆的。', 'demon', { whole: true }), [], 'her bedtime story is on the note: not read');
  assert.deepEqual(texts('嗯嗯…晚安。（帮你盖好被子）', 'demon', { whole: true }), ['嗯嗯…'], 'her good night: the sound only');
  // 人类时期一条只有“嗯嗯！”的回复也标成哼出来的声音。
  assert.deepEqual(speechPlan('嗯嗯！', 'human', { done: true }).chunks, [{ text: '嗯嗯！', ready: true, hum: true }]);
});

test('good night and bedtime stories (whole) are read in full, help or not, in chunks', () => {
  const story = '从前，山脚下有一间小木屋。每天晚上，月亮都会悄悄爬上屋顶，看看屋里的小女孩睡着了没有。\n小女孩总是把被子拉到下巴，小声说：月亮晚安。\n然后，风也轻轻停了下来。';
  const plan = speechPlan(story, 'human', { done: true, whole: true });
  assert.equal(plan.serious, false);
  assert.deepEqual(plan.chunks.map(chunk => chunk.text), ['从前，山脚下有一间小木屋。', '每天晚上，月亮都会悄悄爬上屋顶，看看屋里的小女孩睡着了没有。', '小女孩总是把被子拉到下巴，小声说：月亮晚安。', '然后，风也轻轻停了下来。']);
  assert(plan.chunks.every(chunk => chunk.ready && !chunk.hum));
  const longer = Array.from({ length: 12 }, (_, n) => `第${n + 1}天，小兔子在草地上找到了一朵新开的花，它高兴地跳了起来。`).join('\n');
  assert.equal(speechPlan(longer, 'human', { done: true }).serious, true, 'in a chat, a text this long would be a long explanation');
  assert.equal(texts(longer, 'human', { whole: true }).join(''), longer.replace(/\n/g, ''), 'as a bedtime story all of it is read');
});

test('while a reply streams in: a chunk is ready once the next sentence has started or its bubble has ended, and ready chunks never change', () => {
  // 一个字一个字地长出来：每一步已经能念的那几段，都是说完以后那几段的开头。
  const replies = [
    ['好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。\n\n（摸摸你的头）早点休息哦。', 'human'],
    ['嗯嗯！今天也辛苦啦。晚饭吃了吗？要好好吃饭哦。不然会饿的，我会担心的。', 'human'],
    ['好的，我来帮你写。\n\n```js\nconsole.log("嗯嗯");\n```\n\n试试看吧。', 'human'],
    ['好呀，我们一起想想。\n\n1. 先列出要做的事\n2. 再排个顺序', 'human'],
    ['那…摸摸头嘛。\n\n嘿嘿，被你摸到啦～今天真开心！', 'human'],
    ['嗯嗯！（摸摸你的头）辛苦…了。\n\n嗯…一起…睡觉。嗯。', 'demon'],
    ['嗯嗯！（掏出小纸条，认真写下来）\n## 步骤\n1. 打开设置', 'demon'],
  ];
  for (const [text, persona] of replies) {
    const final = texts(text, persona), chars = Array.from(text);
    let most = 0;
    for (let n = 1; n <= chars.length; n++) {
      const got = ready(speechPlan(chars.slice(0, n).join(''), persona, { done: false }));
      assert.deepEqual(got, final.slice(0, got.length), `${JSON.stringify(text)} at ${n}: ${JSON.stringify(got)} vs ${JSON.stringify(final)}`);
      assert(got.length >= most, 'what was ready stays ready'); most = got.length;
    }
  }
  // 具体几个时刻：“嗯嗯！”太短，要等下一句；下一句开始了才能念第一段；气泡说完、下一个气泡来了几个字才能念它的最后一句。
  const at = text => ready(speechPlan(text, 'human', { done: false }));
  assert.deepEqual(at('嗯嗯！'), []); assert.deepEqual(at('嗯嗯！今天也辛苦啦。'), []); assert.deepEqual(at('嗯嗯！今天也辛苦啦。晚'), ['嗯嗯！今天也辛苦啦。']);
  assert.deepEqual(at('好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。'), ['好呀，我在呢。']);
  assert.deepEqual(at('好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。\n\n（摸摸你'), ['好呀，我在呢。'], 'an open bracket is not her words yet');
  assert.deepEqual(at('好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。\n\n（摸摸你的头）早点'), ['好呀，我在呢。'], 'two words of the next bubble are not enough to know what comes');
  assert.deepEqual(at('好呀，我在呢。\n\n今天也辛苦啦，要好好吃饭。\n\n（摸摸你的头）早点休息'), ['好呀，我在呢。', '今天也辛苦啦，要好好吃饭。']);
  // 一开始像闲聊、后来出现了列表：从那以后只剩开头那句。
  assert.equal(speechPlan('好呀，我们一起想想。\n\n1', 'human').serious, false);
  assert.equal(speechPlan('好呀，我们一起想想。\n\n1. 先', 'human').serious, true);
  assert.deepEqual(at('好呀，我们一起想想。\n\n1'), [], 'too little of the next line to tell whether help starts there');
  assert.deepEqual(at('好呀，我们一起想想。\n\n1. 先'), ['好呀，我们一起想想。']);
  // 写完（done）时最后一句也能念了。
  assert.deepEqual(ready(speechPlan('那…摸摸头嘛', 'human', { done: false })), []);
  assert.deepEqual(ready(speechPlan('那…摸摸头嘛', 'human', { done: true })), ['那…摸摸头嘛']);
  assert.equal(SPEAK_FIRST, 6);
});
