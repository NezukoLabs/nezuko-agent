import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remarkRehype from 'remark-rehype';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeStringify from 'rehype-stringify';

// The source text and citation offsets remain application data. This module
// only creates a disposable, sanitized display tree from that raw text.
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkBreaks);
const schema = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames || []).filter(tag => tag !== 'img'),
  attributes: {
    ...defaultSchema.attributes,
    a: [...(defaultSchema.attributes?.a || []), ['className', 'web-citation'], 'title', 'ariaLabel'],
  },
  protocols: { ...defaultSchema.protocols, href: ['http', 'https'] },
};
const codeTypes = new Set(['code', 'inlineCode']);
const blockContainers = new Set(['paragraph', 'heading', 'blockquote', 'list', 'listItem', 'table', 'tableRow', 'tableCell', 'footnoteDefinition']);
const pendingRenders = new WeakMap();

function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function visit(node, fn, parent = null, index = -1) {
  fn(node, parent, index);
  if (Array.isArray(node.children)) for (let i = 0; i < node.children.length; i++) visit(node.children[i], fn, node, i);
}

function neutralizeUnsafeMarkdown(node) {
  if (!Array.isArray(node.children)) return;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.type === 'html') {
      node.children[i] = { type: 'text', value: child.value || '', position: child.position };
    } else if (child.type === 'image' || child.type === 'imageReference') {
      const label = `图片：${child.alt || '未命名图片'}`;
      const url = child.type === 'image' ? safeUrl(child.url) : null;
      node.children[i] = url
        ? { type: 'link', url, children: [{ type: 'text', value: label }], position: child.position }
        : { type: 'text', value: label, position: child.position };
    } else if (child.type === 'code') {
      child.lang = typeof child.lang === 'string' && /^[a-z0-9_+.#-]{1,32}$/i.test(child.lang) ? child.lang : null;
      child.meta = null;
    } else neutralizeUnsafeMarkdown(child);
  }
}

function isInsideCode(tree, start, end) {
  let found = false;
  visit(tree, node => {
    if (!codeTypes.has(node.type)) return;
    const from = node.position?.start?.offset, to = node.position?.end?.offset;
    if (Number.isInteger(from) && Number.isInteger(to) && start >= from && end <= to) found = true;
  });
  return found;
}

function renderedText(node) {
  if (typeof node.value === 'string') return node.value;
  return Array.isArray(node.children) ? node.children.map(renderedText).join('') : '';
}

function splitText(child, offset, source) {
  const start = child.position.start.offset, end = child.position.end.offset;
  const raw = source.slice(start, end), prefix = source.slice(start, offset);
  let split = offset - start;
  if (raw !== child.value) {
    const decoded = renderedText(parser.parse(prefix));
    split = child.value.startsWith(decoded) ? decoded.length : child.value.length;
  }
  split = Math.max(0, Math.min(child.value.length, split));
  const left = { ...child, value: child.value.slice(0, split), position: { start: child.position.start, end: { ...child.position.end, offset } } };
  const right = { ...child, value: child.value.slice(split), position: { start: { ...child.position.start, offset }, end: child.position.end } };
  return [left, right];
}

function insertAt(parent, offset, markers, source) {
  if (!Array.isArray(parent.children)) return false;
  const children = parent.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const start = child.position?.start?.offset, end = child.position?.end?.offset;
    if (!Number.isInteger(start) || !Number.isInteger(end) || offset < start || offset > end) continue;
    if (codeTypes.has(child.type)) return false;
    if (blockContainers.has(child.type) && insertAt(child, offset, markers, source)) return true;
    if (offset === start) { children.splice(i, 0, ...markers); return true; }
    if (offset === end || child.type === 'link' || child.type === 'linkReference') {
      children.splice(i + 1, 0, ...markers); return true;
    }
    if (child.type === 'text') {
      const [left, right] = splitText(child, offset, source);
      children.splice(i, 1, ...(left.value ? [left] : []), ...markers, ...(right.value ? [right] : []));
      return true;
    }
    if (insertAt(child, offset, markers, source)) return true;
    children.splice(i + 1, 0, ...markers); return true;
  }
  if (blockContainers.has(parent.type) && children.length && offset >= (parent.position?.end?.offset ?? Infinity)) {
    children.push(...markers); return true;
  }
  return false;
}

function replaceLiteralMarker(parent, start, end, literal, marker, source) {
  if (!Array.isArray(parent.children)) return false;
  const children = parent.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i], from = child.position?.start?.offset, to = child.position?.end?.offset;
    if (!Number.isInteger(from) || !Number.isInteger(to) || start < from || end > to) continue;
    if (codeTypes.has(child.type) || child.type === 'link' || child.type === 'linkReference') return false;
    if (child.type === 'text' && source.slice(from, to) === child.value && child.value.slice(start - from, end - from) === literal) {
      const before = child.value.slice(0, start - from), after = child.value.slice(end - from);
      children.splice(i, 1,
        ...(before ? [{ ...child, value: before, position: { start: child.position.start, end: { ...child.position.end, offset: start } } }] : []),
        marker,
        ...(after ? [{ ...child, value: after, position: { start: { ...child.position.start, offset: end }, end: child.position.end } }] : []));
      return true;
    }
    if (replaceLiteralMarker(child, start, end, literal, marker, source)) return true;
  }
  return false;
}

function citationNode(source, number) {
  const label = String(source.title || source.domain || '来源').replace(/[<>\u0000-\u001f]/g, '').slice(0, 300);
  const domain = String(source.domain || new URL(source.url).hostname).replace(/[<>\u0000-\u001f]/g, '').slice(0, 255);
  return {
    type: 'link', url: source.url, title: `${label} · ${domain}`,
    children: [{ type: 'text', value: `[${number}]` }],
    data: { hProperties: { className: ['web-citation'], ariaLabel: `来源 ${number}：${label}` } },
  };
}

function addCitations(tree, text, search) {
  const sources = [], byId = new Map();
  for (const candidate of (search?.sources || []).slice(0, 64)) {
    const url = safeUrl(candidate?.url);
    if (!url || typeof candidate?.id !== 'string' || !candidate.id || byId.has(candidate.id)) continue;
    const row = { ...candidate, url, number: sources.length + 1 };
    sources.push(row); byId.set(candidate.id, row);
  }
  const groups = new Map();
  for (const citation of (search?.citations || []).slice(0, 160)) {
    const source = byId.get(citation.sourceId), start = citation.start, end = citation.end;
    if (!source || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length) continue;
    if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end] || '')) continue;
    if (isInsideCode(tree, start, end)) continue;
    const group = groups.get(end) || new Map(); group.set(source.id, source); groups.set(end, group);
  }
  for (const [end, ids] of [...groups].sort((a, b) => a[0] - b[0])) {
    const remaining = [];
    for (const source of ids.values()) {
      const marker = citationNode(source, source.number);
      const literals = [`[${source.number}]`, `【${source.number}】`];
      const after = literals.find(literal => text.startsWith(literal, end));
      const before = literals.find(literal => text.slice(Math.max(0, end - literal.length), end) === literal);
      if (after && replaceLiteralMarker(tree, end, end + after.length, after, marker, text)) continue;
      if (before && replaceLiteralMarker(tree, end - before.length, end, before, marker, text)) continue;
      remaining.push(marker);
    }
    if (remaining.length) insertAt(tree, end, remaining, text);
  }
}

function secureLinks() {
  return tree => visit(tree, node => {
    if (node.type !== 'element' || node.tagName !== 'a') return;
    const href = safeUrl(node.properties?.href);
    if (!href) { node.tagName = 'span'; node.properties = {}; return; }
    node.properties.href = href;
    // Only application-created citation nodes carry this aria label. Restore
    // their styling after the sanitizer has removed arbitrary class values.
    if (typeof node.properties.ariaLabel === 'string' && /^来源 \d+：/.test(node.properties.ariaLabel)) node.properties.className = ['web-citation'];
    node.properties.target = '_blank';
    node.properties.rel = ['noopener', 'noreferrer'];
  });
}

const compiler = unified()
  .use(remarkRehype, { allowDangerousHtml: false })
  .use(rehypeSanitize, schema)
  .use(secureLinks)
  .use(rehypeStringify);

export function renderMarkdownHtml(raw, search = null) {
  const text = String(raw ?? '');
  const tree = parser.runSync(parser.parse(text));
  neutralizeUnsafeMarkdown(tree);
  if (search) addCitations(tree, text, search);
  return String(compiler.stringify(compiler.runSync(tree)));
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const temporary = document.createElement('textarea');
  temporary.value = text; temporary.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.append(temporary); temporary.select();
  const copied = document.execCommand('copy'); temporary.remove();
  if (!copied) throw new Error('Clipboard unavailable');
}

function decorate(fragment) {
  for (const pre of fragment.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const wrapper = document.createElement('div'); wrapper.className = 'markdown-code-block';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'markdown-code-copy';
    button.textContent = '复制代码'; button.setAttribute('aria-label', '复制代码块原文');
    button.addEventListener('click', async () => {
      try { await copyText(code.textContent || ''); button.textContent = '已复制'; }
      catch { button.textContent = '复制失败'; }
      setTimeout(() => { if (button.isConnected) button.textContent = '复制代码'; }, 1600);
    });
    pre.replaceWith(wrapper); wrapper.append(button, pre);
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrapper = document.createElement('div'); wrapper.className = 'markdown-table-scroll';
    table.replaceWith(wrapper); wrapper.append(table);
  }
}

function paint(body, state) {
  state.timer = 0;
  const pending = state.pending; if (!pending || state.key === pending.key) return;
  state.pending = null;
  const scroller = body.closest('#messages, .transcript');
  const following = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const oldTop = scroller?.scrollTop || 0;
  try {
    const template = document.createElement('template');
    template.innerHTML = renderMarkdownHtml(pending.text, pending.search);
    const fragment = template.content;
    decorate(fragment);
    body.classList.add('markdown-body');
    body.replaceChildren(fragment);
  } catch {
    body.classList.remove('markdown-body');
    body.textContent = pending.text;
  }
  state.key = pending.key;
  if (scroller) scroller.scrollTop = following ? scroller.scrollHeight : oldTop;
}

export function render(body, raw, search = null, status = 'done') {
  const text = String(raw ?? '');
  const key = JSON.stringify([text, search?.citations || [], (search?.sources || []).map(source => [source.id, source.url, source.title])]);
  let state = pendingRenders.get(body);
  if (!state) { state = { key: null, pending: null, timer: 0 }; pendingRenders.set(body, state); }
  if (state.key === key && !state.pending) return;
  state.pending = { text, search, key };
  const streaming = ['pending', 'running', 'streaming'].includes(status);
  if (!streaming) { if (state.timer) clearTimeout(state.timer); paint(body, state); }
  else if (!state.timer) state.timer = setTimeout(() => paint(body, state), 45);
}
