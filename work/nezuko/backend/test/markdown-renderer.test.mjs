import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdownHtml } from '../markdown-renderer.mjs';

test('common Markdown and GFM render as structure with safe external links', () => {
  const raw = '### 标题\n\n一行\n下一行，**粗体**、*斜体*、`inline()` 与 [文档](https://example.org/docs)。\n\n1. 第一项\n2. 第二项\n\n- 无序项\n\n> 引用\n\n---\n\n```js\nconst value = 1;\n```\n\n| 名称 | 值 |\n| --- | --- |\n| A | 1 |';
  const html = renderMarkdownHtml(raw);
  for (const tag of ['h3', 'strong', 'em', 'ol', 'ul', 'blockquote', 'hr', 'pre', 'code', 'table']) assert.match(html, new RegExp(`<${tag}(?:\\s|>)`));
  assert.match(html, /一行<br>\s*下一行/);
  assert.match(html, /href="https:\/\/example\.org\/docs"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
});

test('raw offsets map actual search citations beside Markdown formatting and ordinary links', () => {
  const raw = '依据 **官方资料** [普通链接](https://example.org/guide) 与 另一来源 汇总。';
  const search = {
    sources: [{ id: 'one', url: 'https://example.org/research', title: '检索来源' }, { id: 'two', url: 'https://example.net/report', title: '第二来源' }],
    citations: [
      { sourceId: 'one', start: raw.indexOf('官方资料'), end: raw.indexOf('官方资料') + '官方资料'.length },
      { sourceId: 'two', start: raw.indexOf('另一来源'), end: raw.indexOf('另一来源') + '另一来源'.length },
      { sourceId: 'one', start: raw.indexOf('官方资料'), end: raw.indexOf('官方资料') + '官方资料'.length },
      { sourceId: 'fake', start: 0, end: 2 },
    ],
  };
  const html = renderMarkdownHtml(raw, search);
  assert.match(html, /<strong>官方资料/);
  assert.match(html, /普通链接<\/a>/);
  assert.match(html, /href="https:\/\/example\.org\/guide"/);
  assert.equal((html.match(/class="web-citation"/g) || []).length, 2);
  assert.equal((html.match(/href="https:\/\/example\.org\/research"/g) || []).length, 1);
  assert.equal((html.match(/href="https:\/\/example\.net\/report"/g) || []).length, 1);
  assert(!/<a[^>]*href="https:\/\/example\.org\/guide"[^>]*>[^<]*<a/.test(html));
});

test('citation markers in code stay code; an existing visible marker is linked once', () => {
  const source = { id: 'one', url: 'https://example.org/source', title: '来源' };
  const raw = '正文[1] 和 `代码[1]`。\n\n```text\n围栏[1]\n```';
  const citation = { sourceId: 'one', start: 0, end: 2 };
  const codeStart = raw.indexOf('代码'), fenceStart = raw.indexOf('围栏');
  const html = renderMarkdownHtml(raw, { sources: [source], citations: [citation, { sourceId: 'one', start: codeStart, end: codeStart + 2 }, { sourceId: 'one', start: fenceStart, end: fenceStart + 2 }] });
  assert.equal((html.match(/class="web-citation"/g) || []).length, 1);
  assert(!html.includes('[1][1]'));
  assert.match(html, /<code>代码\[1\]<\/code>/);
  assert.match(html, /围栏\[1\]/);
});

test('a citation offset after a printed source number reuses that number', () => {
  const raw = '已核实[1]。';
  const html = renderMarkdownHtml(raw, {
    sources: [{ id: 'one', url: 'https://example.org/source', title: '来源' }],
    citations: [{ sourceId: 'one', start: 0, end: '已核实[1]'.length }],
  });
  assert.equal((html.match(/class="web-citation"/g) || []).length, 1);
  assert(!html.includes('[1][1]'));
});

test('a citation ending after a Markdown link stays beside it rather than nesting another anchor', () => {
  const raw = '参阅 [普通文档](https://example.org/docs) 后继续。';
  const end = raw.indexOf(')') + 1;
  const html = renderMarkdownHtml(raw, {
    sources: [{ id: 'verified', url: 'https://example.net/source', title: '已检索资料' }],
    citations: [{ sourceId: 'verified', start: raw.indexOf('['), end }],
  });
  assert.match(html, /普通文档<\/a><a[^>]*class="web-citation"[^>]*>\[1\]<\/a>/);
  assert.equal((html.match(/<a\b/g) || []).length, 2);
});

test('model HTML, executable URLs, language labels and remote images cannot execute or load', () => {
  const raw = '## 安全\n\n<script>alert(1)</script> <img src=x onerror=evil()>\n\n[危险](javascript:alert(2)) ![远程图片](https://tracker.example/pixel.png)\n\n```\"><svg onload=evil()>\ncode\n```';
  const html = renderMarkdownHtml(raw);
  assert(!/<(?:script|img|svg)\b|href="javascript:/i.test(html));
  assert.match(html, /(?:&lt;|&#x3C;)script>/);
  assert.match(html, /图片：远程图片/);
  assert.match(html, /href="https:\/\/tracker\.example\/pixel\.png"/);
  const title = renderMarkdownHtml('资料', {
    sources: [{ id: 'real', url: 'https://example.org/source', title: '\"><img src=x onerror=evil()>' }],
    citations: [{ sourceId: 'real', start: 0, end: 2 }],
  });
  assert.equal((title.match(/class="web-citation"/g) || []).length, 1);
  assert(!/<img\b/i.test(title));
});

test('incomplete streaming syntax stays readable and final syntax becomes complete Markdown', () => {
  const partials = ['这里是 **粗', '[链接](https://exa', '```javascript\nconst value = 1'];
  for (const part of partials) assert.doesNotThrow(() => renderMarkdownHtml(part));
  assert.match(renderMarkdownHtml('这里是 **粗体**'), /<strong>粗体<\/strong>/);
  assert.match(renderMarkdownHtml('[链接](https://example.org)'), /href="https:\/\/example\.org\/"/);
  assert.match(renderMarkdownHtml('```javascript\nconst value = 1\n```'), /<pre><code class="language-javascript">/);
});
