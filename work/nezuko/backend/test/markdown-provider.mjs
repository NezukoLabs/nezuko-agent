import http from 'node:http';
import { isMemoryRequest, answerMemory } from './memory-mock.mjs';
import { isGreetingRequest, answerGreeting } from './greeting-mock.mjs';
import { isRecentRequest, answerRecent } from './recent-mock.mjs';
import { isLifeRequest, answerLife } from './life-mock.mjs';

// A local Responses stream for checking the packaged UI. It never forwards a
// request and only returns fixed, non-private test content.
const sources = [
  { type: 'url', url: 'https://example.org/research', title: '示例研究资料' },
  { type: 'url', url: 'https://docs.example.net/report', title: '另一份示例报告' },
];

function latestUserText(input) {
  const item = Array.isArray(input) ? [...input].reverse().find(value => value.role === 'user') : input;
  if (typeof item === 'string') return item;
  if (typeof item?.content === 'string') return item.content;
  return (item?.content || []).map(part => part.text || '').join('\n');
}

const examples = {
  base: [
    '### Markdown ',
    '验收\n\n这里是 **粗',
    '体**、*斜体* 与 [安全',
    '链接](https://example.org/docs)。\n\n',
    '1. 第一项\n2. 第二项\n\n- 无序项\n\n> 引用段落\n\n---\n\n',
    '行内 `code()`。\n\n```j',
    'avascript\nconst value = "<img src=x onerror=evil()>";\n',
    'console.log(value);\n```\n\n',
    '| 名称 | 值 |\n| --- | --- |\n| A | 1 |\n',
  ],
  search: [
    '### 联网检索\n\n依据 **官',
    '方资料** [普通链',
    '接](https://example.org/guide) 与 另一来源 汇总。\n\n',
    '> 引用编号只对应本轮实际返回的来源。\n\n',
    '| 来源 | 说明 |\n| --- | --- |\n| 官方资料 | 检索摘要 |\n',
  ],
  unsafe: [
    '## 安全渲染\n\n<script>alert(1)</script> ',
    '<img src=x onerror=alert(2)>\n\n',
    '[危险链接](javascript:alert(3)) 与 ',
    '![远程像素](https://tracking.example.org/pixel.png)\n\n',
    '`<svg onload=alert(4)>` 和 <svg onload=alert(5)>。',
  ],
};

function longChunks() {
  const beginning = [
    '## 长文与窄屏排版\n\n',
    '```text\n',
    `LONG_CODE_${'W'.repeat(260)}\n`,
    '```\n\n',
    '| 第一列 | 第二列 | 第三列 |\n| --- | --- | --- |\n',
    `| ${'宽表格内容'.repeat(16)} | 长单元格 | https://example.org/${'very-long-url-'.repeat(16)} |\n\n`,
  ];
  return beginning.concat(Array.from({ length: 55 }, (_, index) =>
    `第 ${index + 1} 段：这是一条本地模拟的流式长回复，用来检查用户向上阅读时页面不会强制滚回底部。\n\n`));
}

function scenario(prompt) {
  if (prompt.includes('MARKDOWN_SEARCH')) return 'search';
  if (prompt.includes('MARKDOWN_LONG')) return 'long';
  if (prompt.includes('MARKDOWN_UNSAFE')) return 'unsafe';
  return 'base';
}

export function createMarkdownProvider({ delayMs = 75 } = {}) {
  const requests = [], memoryRequests = [], greetingRequests = [], recentRequests = [], lifeRequests = [];
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }
    let payload;
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 2_000_000) throw new Error('too large');
      }
      payload = JSON.parse(body);
    } catch {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Invalid fixture payload' } }));
      return;
    }

    // 长期记忆的整理请求另外记数，不算进 requests。
    if (isMemoryRequest(payload)) { const record = { id: memoryRequests.length + 1 }; memoryRequests.push(record); return answerMemory(response, payload, record); }
    // 开场问候的请求也另外记数，按 greeting-mock.mjs 回固定的问候。
    if (isGreetingRequest(payload)) { const record = { id: greetingRequests.length + 1 }; greetingRequests.push(record); return answerGreeting(response, payload, record); }
    // 最近两天要用的上一段对话的摘要（recent-mock.mjs）也另外记数。
    if (isRecentRequest(payload)) { const record = { id: recentRequests.length + 1 }; recentRequests.push(record); return answerRecent(response, payload, record); }
    // 她自己的小日子（life-mock.mjs）也另外记数。
    if (isLifeRequest(payload)) { const record = { id: lifeRequests.length + 1 }; lifeRequests.push(record); return answerLife(response, payload, record); }
    const prompt = latestUserText(payload.input);
    const kind = scenario(prompt);
    const usingSearch = kind === 'search' && payload.tools?.some(tool => tool.type === 'web_search');
    const id = requests.length + 1;
    const record = { id, kind, usingSearch, inputItems: payload.input?.length || 0, closed: false, completed: false, deltas: 0 };
    requests.push(record);
    const chunks = kind === 'search' && !usingSearch
      ? ['联网开关未开启，本轮没有', '执行搜索。']
      : kind === 'long' ? longChunks() : examples[kind];
    const finalText = chunks.join('');
    const responseId = `resp_markdown_${id}`;
    const messageId = `msg_markdown_${id}`;
    const callId = `call_markdown_${id}`;
    const outputIndex = usingSearch ? 1 : 0;
    const searchItem = { id: callId, type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['本地 Markdown 验收查询'], sources } };
    const annotations = usingSearch ? [
      { type: 'url_citation', url: sources[0].url, title: sources[0].title, start_index: finalText.indexOf('官方资料'), end_index: finalText.indexOf('官方资料') + '官方资料'.length },
      { type: 'url_citation', url: sources[1].url, title: sources[1].title, start_index: finalText.indexOf('另一来源'), end_index: finalText.indexOf('另一来源') + '另一来源'.length },
    ] : [];
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    response.flushHeaders();
    let sequence = 0;
    const emit = (type, data = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`);
    emit('response.created', { response: { id: responseId, object: 'response', status: 'in_progress', output: [] } });
    if (usingSearch) {
      emit('response.output_item.added', { output_index: 0, item: { id: callId, type: 'web_search_call', status: 'in_progress' } });
      emit('response.web_search_call.in_progress', { output_index: 0, item_id: callId });
      emit('response.web_search_call.searching', { output_index: 0, item_id: callId });
    }
    let index = 0;
    const timer = setInterval(() => {
      if (usingSearch && index === 0) {
        emit('response.web_search_call.completed', { output_index: 0, item_id: callId });
        emit('response.output_item.done', { output_index: 0, item: searchItem });
      }
      if (index === 0) {
        emit('response.output_item.added', { output_index: outputIndex, item: { id: messageId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
        emit('response.content_part.added', { item_id: messageId, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      }
      if (index < chunks.length) {
        emit('response.output_text.delta', { item_id: messageId, output_index: outputIndex, content_index: 0, delta: chunks[index++] });
        record.deltas++;
        return;
      }
      clearInterval(timer);
      for (const annotation of annotations) emit('response.output_text.annotation.added', { item_id: messageId, output_index: outputIndex, content_index: 0, annotation });
      const message = { id: messageId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: finalText, annotations }] };
      emit('response.output_text.done', { item_id: messageId, output_index: outputIndex, content_index: 0, text: finalText });
      emit('response.output_item.done', { output_index: outputIndex, item: message });
      emit('response.completed', { response: { id: responseId, object: 'response', status: 'completed', output: usingSearch ? [searchItem, message] : [message], usage: { input_tokens: 20, output_tokens: 100, total_tokens: 120 } } });
      record.completed = true;
      response.end();
    }, kind === 'long' ? Math.max(delayMs, 220) : delayMs);
    response.on('close', () => { record.closed = true; clearInterval(timer); });
  });
  return { server, requests, memoryRequests, greetingRequests, recentRequests, lifeRequests };
}
