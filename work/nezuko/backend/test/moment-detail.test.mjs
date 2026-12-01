import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// “记进回忆”时先替你填好的细节（dist/motion-engine.js 的 momentDetail）：这条消息的话，去掉括号里的动作、代码块、图片、链接地址和
// Markdown 记号（行内代码留下字），几行接成一行（没有标点结尾的那行后面接一个逗号），最多 60 个字，超出的截短加省略号。
const { momentDetail } = createRequire(import.meta.url)('../../dist/motion-engine.js');

test('the detail of a moment kept from a message is its words, cleaned, on one line', () => {
  const cases = [
    ['（开心地拍手）太好了！我就知道你可以的。**今天**要好好庆祝一下。', '太好了！我就知道你可以的。今天要好好庆祝一下。'],
    ['看这段：\n```js\nconst a = 1;\n```\n运行一下就好', '看这段：运行一下就好'],
    ['用 `git status` 看一下', '用 git status 看一下'],
    ['![图](upload:abc) 你看[这个地方](https://example.com)，还有 https://example.org/x', '你看这个地方，还有'],
    ['好呀～今天去散步🌸', '好呀，今天去散步'],
    ['## 小结\n- 早点睡\n- 多喝水', '小结，早点睡，多喝水'],
    ['第一行\n第二行。\n第三行', '第一行，第二行。第三行'],
    ['一行\r\n\r\n两行', '一行，两行'],
    ['（摸摸头）', ''], ['', ''], [null, ''],
  ];
  for (const [text, detail] of cases) assert.equal(momentDetail(text), detail, JSON.stringify(text));
});

test('a long message is cut to 60 characters with an ellipsis', () => {
  const long = momentDetail('啊'.repeat(80));
  assert.equal(Array.from(long).length, 60); assert(long.endsWith('…'));
  assert.equal(momentDetail('啊'.repeat(60)), '啊'.repeat(60), 'exactly 60 is kept whole');
  assert.equal(momentDetail('一二三四五', 3), '一二…');
  assert.equal(Array.from(momentDetail('🌸'.repeat(10) + '星'.repeat(70))).length, 60, 'counted by characters, not code units');
});
