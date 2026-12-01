import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// cuesFrom (dist/motion-engine.js) reads the little actions in her words: bracket actions, 嗯嗯！, asking to be patted.
const { cuesFrom, CUE_LIMIT } = createRequire(import.meta.url)('../../dist/motion-engine.js');
const names = (text, persona) => cuesFrom(text, persona).map(cue => cue.name);

test('bracket actions become cues, one per bracket, in the order of the text', () => {
  assert.deepEqual(names('（歪头）嗯？'), ['tilt']);
  assert.deepEqual(names('（点点头）好。'), ['nod']);
  assert.deepEqual(names('（眯起眼睛笑）'), ['smile']);
  assert.deepEqual(names('（脸红）才没有呢'), ['blush']);
  assert.deepEqual(names('（从箱子里探出脑袋）'), ['lean']);
  assert.deepEqual(names('（揉揉眼睛，打了个哈欠）'), ['drowsy']);
  assert.deepEqual(names('（瞪大眼睛）真的吗'), ['startle']);
  assert.deepEqual(names('(歪头) half-width brackets too'), ['tilt']);
  // One bracket, one cue: her patting you wins over a smile in the same bracket.
  assert.deepEqual(names('（笑着拍拍你的头）'), ['pat']);
  assert.deepEqual(names('（歪头）嗯嗯！（笑）'), ['tilt', 'nod', 'smile']);
  // Ways the real model wrote them (2026-09-29).
  assert.deepEqual(names('（眼睛亮亮）'), ['startle']);
  assert.deepEqual(names('（轻轻晃晃脑袋）'), ['tilt']);
  assert.deepEqual(names('（靠在你身边）'), ['lean']);
  assert.deepEqual(names('（开心地绕着你转）'), ['smile']);
  // Brackets that are not actions of hers, or too long to be one, give nothing.
  assert.deepEqual(names('（掏出小纸条，认真写下来）'), []);
  assert.deepEqual(names('（这是一段很长很长的括号里的说明文字，已经不像是一个小动作了，歪头）'), []);
  const [first, second] = cuesFrom('早…（歪头）嗯嗯！');
  assert.deepEqual([first.at, second.at], [2, 6], 'positions let the page skip cues it already sent while a reply streams');
});

test('both portraits use the same words; 嗯嗯 nods when it agrees, not when it hesitates or asks', () => {
  for (const persona of ['human', 'demon']) {
    assert.deepEqual(names('嗯嗯！我知道啦。', persona), ['nod'], persona);
    assert.deepEqual(names('嗯嗯～', persona), ['nod'], persona);
    assert.deepEqual(names('嗯嗯，好的。', persona), ['nod'], persona);
    assert.deepEqual(names('我听着。嗯嗯。', persona), ['nod'], persona);
    assert.deepEqual(names('嗯嗯……让我想想', persona), [], persona);
    assert.deepEqual(names('嗯嗯？', persona), [], persona);
    assert.deepEqual(names('好呀，我陪你聊。', persona), ['nod'], persona);
    assert.deepEqual(names('哈哈，你又熬夜了', persona), ['smile'], persona);
    assert.deepEqual(names('嘿嘿，被你发现啦', persona), ['smile'], persona);
    assert.deepEqual(names('诶？', persona), ['startle'], persona);
    assert.deepEqual(names('真的吗？好厉害！', persona), ['startle'], persona);
    assert.deepEqual(names('哇，好厉害！', persona), ['startle'], persona);
    assert.deepEqual(names('被你这么说，我都有点不好意思啦', persona), ['blush'], persona);
    assert.deepEqual(names('怎么啦？慢慢说。', persona), ['tilt'], persona);
    assert.deepEqual(names('晚安，明天见。', persona), ['drowsy'], persona);
  }
  assert.deepEqual(names('池塘里的青蛙叫。好哇！这样最好呀。'), [], '哇 and 好呀 only at the start of a sentence');
  assert.deepEqual(names('（歪头）', 'human'), names('（歪头）', 'demon'));
});

test('asking to be patted is told apart from her patting you', () => {
  assert.deepEqual(names('那…摸摸头嘛。'), ['invite']);
  assert.deepEqual(names('你也摸摸我的头，好不好？'), ['invite']);
  assert.deepEqual(names('想要你摸摸头。'), ['invite']);
  assert.deepEqual(names('（低着头，等你摸）'), ['invite']);
  assert.deepEqual(names('来，让我摸摸你的头。'), ['pat']);
  assert.deepEqual(names('被表扬了…好厉害！给你摸摸头！'), ['pat']);
  assert.deepEqual(names('我来摸摸头，辛苦啦。'), ['pat']);
  assert.deepEqual(names('（摸摸你的头）辛苦了'), ['pat']);
  assert.deepEqual(names('（轻轻拍拍你的头）'), ['pat']);
  assert.deepEqual(names('（抱抱）'), ['pat']);
  assert.deepEqual(names('（轻轻抱住你）'), ['pat']);
  assert.deepEqual(names('（把你拉进怀里，轻轻拍拍背）'), ['pat']);
  assert.deepEqual(names('（把你的手捧住）'), ['pat']);
  assert.deepEqual(names('（拉住你的手，轻轻靠着你）困了呀……（慢慢把你抱好）晚安'), ['pat', 'drowsy']);
  assert.deepEqual(names('（轻轻靠着你）'), ['lean']);
  // Being patted by you is not asking for it: she is pleased.
  assert.deepEqual(names('嗯……被你摸摸头，心里暖暖的。'), ['smile']);
  // Lowering her head for a pat, and asking for another one.
  assert.deepEqual(names('（乖乖低下脑袋）'), ['invite']);
  assert.deepEqual(names('好舒服……再摸摸！'), ['invite']);
});

test('words in code blocks and inline code never count, also while a block is still streaming', () => {
  assert.deepEqual(names('嗯嗯！（掏出小纸条，认真写下来）\n```python\nprint("嗯嗯！（歪头）哈哈")\n```\n（笑）'), ['nod', 'smile']);
  assert.deepEqual(names('用 `（歪头）` 这种写法。'), []);
  assert.deepEqual(names('~~~\n（笑）\n~~~\n'), []);
  assert.deepEqual(names('```js\nconst face = "（歪头）嗯嗯！"'), [], 'an unclosed fence hides the rest');
  assert.deepEqual(names('写成 `嗯嗯！（歪头）'), [], 'an unclosed backtick hides the rest of its line');
  const streaming = '好。\n```\n（歪头）', done = streaming + '\n```\n（歪头）';
  assert.deepEqual(names(streaming), []);
  assert.deepEqual(cuesFrom(done).map(cue => [cue.name, cue.at]), [['tilt', done.lastIndexOf('（')]]);
});

test('while a reply streams in, each cue is found once, at the same place as in the whole reply', () => {
  // The page sends a cue the first time it sees its position (app.js cueReply). Feed every prefix, as a stream would.
  const replies = [
    '嗯嗯……晚安。\n\n（轻轻摸摸你的头）好好睡。',
    '（眼睛亮起来，扑过去抱住你）嗯嗯！好厉害！\n\n被表扬了，真棒！  \n（轻轻摸摸你的头）辛苦…了。',
    '欢迎回来！被表扬了呀，真厉害，我替你开心。今天一定做得很认真吧……那，摸摸头嘛。',
    '真的嘛！恭喜你升职啦，我就知道你一定很厉害！得到奖励了，摸摸头嘛。',
    '嗯……被你摸摸头，心里暖暖的。你也要摸摸自己的头。',
    '好呀，我陪你聊。哇哦！（歪头）',
    '嗯嗯！我来写。（掏出小纸条，认真写下来）\n```python\nprint("（歪头）嗯嗯！")\n```\n用 `（笑）` 就好。（点点头）晚安',
    '（歪头）（点头）（笑）（脸红）（打哈欠）嗯嗯！哈哈',
  ];
  for (const reply of replies) {
    const sent = new Map();
    for (let end = 1; end <= reply.length; end++) for (const cue of cuesFrom(reply.slice(0, end))) if (!sent.has(cue.at)) sent.set(cue.at, cue.name);
    assert.deepEqual([...sent].map(([at, name]) => ({ name, at })).sort((a, b) => a.at - b.at), cuesFrom(reply), reply);
  }
});

test('a reply gives each kind of cue once and at most CUE_LIMIT cues, the first ones; nothing comes from empty text', () => {
  assert.equal(CUE_LIMIT, 4);
  assert.deepEqual(names('（歪头）（点头）（笑）（脸红）（打哈欠）嗯嗯！哈哈'), ['tilt', 'nod', 'smile', 'blush']);
  assert.deepEqual(names('嗯嗯！好呀。（点头）嗯嗯！（歪头）'), ['nod', 'tilt'], 'one nod, however often she agrees');
  assert.deepEqual(names(''), []); assert.deepEqual(names(null), []); assert.deepEqual(names(undefined), []);
});
