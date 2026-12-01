import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// 闲聊时她的回复像发微信一样分成几个气泡（dist/motion-engine.js）：replyParts 决定拆不拆、拆成哪几段，实时生成和打开历史都用它；
// replyPause 和 replyStep 决定实时生成时下一个气泡什么时候出来。
const { replyParts, replyPause, replyPace, replyStep, SPLIT_PARTS, SPLIT_CHARS, PAUSE_MIN, PAUSE_MAX, REPLY_WAIT } = createRequire(import.meta.url)('../../dist/motion-engine.js');

test('chatting splits at blank lines into two to four short parts; one paragraph stays one', () => {
  assert.equal(SPLIT_PARTS, 4); assert.equal(SPLIT_CHARS, 80);
  assert.deepEqual(replyParts('好呀，我在呢。\n\n今天也辛苦啦。\n\n早点休息哦。'), ['好呀，我在呢。', '今天也辛苦啦。', '早点休息哦。']);
  assert.deepEqual(replyParts('  嗯，我听着。\r\n\r\n  \n你慢慢说。\n'), ['嗯，我听着。', '你慢慢说。'], 'Windows line breaks, a blank line with spaces, extra blank lines');
  assert.deepEqual(replyParts('今天降温了。\n记得多穿一件。\n\n**一定**哦。'), ['今天降温了。\n记得多穿一件。', '**一定**哦。'], 'a single line break stays inside its part; bold is fine');
  assert.equal(replyParts('只有一段，不用拆。'), null);
  assert.equal(replyParts('第一行\n第二行，只是换了一行'), null);
  assert.deepEqual(replyParts('一\n\n二\n\n三\n\n四'), ['一', '二', '三', '四']);
  assert.equal(replyParts('一\n\n二\n\n三\n\n四\n\n五'), null, 'five parts are not chatting');
  for (const empty of ['', '   \n\n  ', null, undefined]) assert.equal(replyParts(empty), null, JSON.stringify(empty));
});

test('code blocks, inline code, lists, headings, tables, quotes and rules keep the reply whole', () => {
  const whole = [
    '好的，写好了。\n\n```js\nconsole.log(1)\n```\n\n试试看吧。',
    '好的。\n\n~~~\nplain\n~~~',
    '用 `npm test` 跑一下。\n\n跑完告诉我。',
    '明天这样安排：\n\n- 早起\n- 跑步',
    '明天这样安排：\n\n* 早起\n* 跑步',
    '步骤如下：\n\n1. 打开设置\n2. 点保存',
    '步骤如下：\n\n1) 打开设置\n2) 点保存',
    '步骤如下：\n\n1、打开设置\n2、点保存',
    '分两部分说。\n\n一、为什么\n二、怎么做',
    '## 总结\n\n今天学了很多。',
    '对比一下：\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |',
    '他说过：\n\n> 慢慢来。',
    '上半段。\n\n---\n\n下半段。',
  ];
  for (const text of whole) assert.equal(replyParts(text), null, text);
  // Numbers, dashes and stars inside a sentence are not lists or rules.
  assert.deepEqual(replyParts('我 3.5 点到家。\n\n你几点？'), ['我 3.5 点到家。', '你几点？']);
  assert.deepEqual(replyParts('今天走了一万步——好累。\n\n*小声* 想吃冰淇淋。'), ['今天走了一万步——好累。', '*小声* 想吃冰淇淋。']);
});

test('a paragraph longer than 80 characters keeps the whole reply as one message', () => {
  const eighty = '好'.repeat(79) + '。', longer = '好'.repeat(80) + '。';
  assert.deepEqual(replyParts(`${eighty}\n\n嗯嗯。`), [eighty, '嗯嗯。'], '80 characters is still short');
  assert.equal(replyParts(`${longer}\n\n嗯嗯。`), null);
  assert.deepEqual(replyParts(`${'好 '.repeat(80).trim()}\n\n嗯。`)?.length, 2, 'spaces do not count');
  assert.equal(replyParts(`嗯嗯。\n\n${'这是一段很长的解释，'.repeat(9)}`), null, 'a long explanation after a short opening');
});

test('the demon persona: bracket actions are her words and split like them; what she writes on her little note stays whole', () => {
  assert.deepEqual(replyParts('嗯嗯！（歪头）\n\n一起…玩？\n\n（拉拉你的袖子）'), ['嗯嗯！（歪头）', '一起…玩？', '（拉拉你的袖子）']);
  assert.deepEqual(replyParts('(歪头) 嗯？\n\n早…上好。'), ['(歪头) 嗯？', '早…上好。'], 'half-width brackets too');
  assert.equal(replyParts('嗯！\n\n（掏出小纸条，认真写下来）\n\n第一步：把米洗干净。\n\n第二步：加水煮二十分钟。'), null, 'her little note is serious help');
  assert.equal(replyParts('嗯嗯！（掏出小纸条，认真写下来）\n\n```python\nprint("hi")\n```'), null);
});

test('while a reply streams in, the parts so far agree with the whole reply; one paragraph and a blank line already counts', () => {
  const reply = '好呀，我在呢。\n\n今天也辛苦啦，\n要好好吃饭。\n\n（摸摸你的头）早点休息。', parts = replyParts(reply);
  assert.equal(parts.length, 3);
  for (let end = 1; end <= reply.length; end++) {
    const prefix = reply.slice(0, end), live = replyParts(prefix, true);
    if (!live) { assert.equal(replyParts(prefix), null); continue; }
    live.forEach((part, index) => assert(index < live.length - 1 ? part === parts[index] : parts[index].startsWith(part), JSON.stringify({ prefix, live })));
  }
  assert.deepEqual(replyParts('好呀，我在呢。\n\n', true), ['好呀，我在呢。'], 'her next message is on its way');
  assert.equal(replyParts('好呀，我在呢。\n\n'), null, 'a finished reply with one paragraph is one message');
  assert.equal(replyParts('好呀，我在呢。', true), null, 'nothing says more is coming');
  // A reply that turns into real help stops being split as soon as the code or list starts.
  assert.deepEqual(replyParts('好的，我来写。\n\n', true), ['好的，我来写。']);
  assert.equal(replyParts('好的，我来写。\n\n`', true), null);
  assert.equal(replyParts('好的，我来写。\n\n- ', true), null);
});

test('the next bubble waits 0.4 to 1.2 s by its length, only as long as the model was faster, and a reply waits 3 s at most', () => {
  assert.equal(PAUSE_MIN, 400); assert.equal(PAUSE_MAX, 1200); assert.equal(REPLY_WAIT, 3000);
  assert.equal(replyPause(''), 400); assert.equal(replyPause('嗯'), 420); assert.equal(replyPause('一 二'), 440, 'spaces do not count');
  assert.equal(replyPause('字'.repeat(40)), 1200); assert.equal(replyPause('字'.repeat(80)), 1200);
  // A fast model: the whole reply came in at once at t=1000. The first bubble shows at once, the others one after another.
  const parts = ['好呀，我在呢。', '今天也辛苦啦。', '早点休息哦。'], one = replyPause(parts[1]), two = replyPause(parts[2]);
  assert.deepEqual([one, two], [540, 520]);
  let pace = replyStep(replyPace(1000), parts, 1000);
  assert.deepEqual(pace, { shown: 1, at: 1000, due: 1540, left: REPLY_WAIT - 540 });
  assert.equal(replyStep(pace, parts, 1539).shown, 1, 'not yet');
  pace = replyStep(pace, parts, 1540);
  assert.deepEqual(pace, { shown: 2, at: 1540, due: 2060, left: REPLY_WAIT - 540 - 520 });
  pace = replyStep(pace, parts, 2100);
  assert.deepEqual(pace, { shown: 3, at: 2060, due: null, left: REPLY_WAIT - 1060 }, 'a late look shows it at once');
  // A slow model: the second part came 2 s after the first, longer than she would have typed it: no waiting.
  pace = replyStep(replyPace(0), ['甲'], 0);
  assert.deepEqual(pace, { shown: 1, at: 0, due: null, left: REPLY_WAIT }, 'the next part has not come in yet');
  assert.deepEqual(replyStep(pace, ['甲', '乙乙'], 2000), { shown: 2, at: 2000, due: null, left: REPLY_WAIT });
  // In between: it came 0.3 s after, she would have taken 0.44 s; the rest is waited for.
  assert.deepEqual(replyStep(pace, ['甲', '乙乙'], 300), { shown: 1, at: 0, due: 440, left: REPLY_WAIT - 140 });
  // Four long parts at once: 1.2 s, 1.2 s, then only the 0.6 s that is left.
  const long = Array.from({ length: 4 }, (_, index) => String(index).repeat(60));
  const shownAt = []; pace = replyStep(replyPace(0), long, 0);
  for (let now = 0; now <= 5000; now += 10) { const next = replyStep(pace, long, now); if (next.shown > pace.shown) shownAt.push(now); pace = next; }
  assert.deepEqual(shownAt, [1200, 2400, 3000]); assert.equal(pace.left, 0);
  // Nothing is waited for twice: stepping again at the same time changes nothing.
  assert.deepEqual(replyStep(pace, long, 5000), pace);
});
