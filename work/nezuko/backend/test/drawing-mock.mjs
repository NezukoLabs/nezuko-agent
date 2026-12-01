// 测试用的假画画服务（单元测试和浏览器验收共用）：和硅基流动的生图接口一样，POST /v1/images/generations 回 {images:[{url}]}，那个地址给一张生成的 PNG
// （drawing-seed.mjs 的 drawingPng，按第几张换颜色）。createNezukoServer 的 drawingEndpoint 指向它（只在进程里传，启动入口不传）。
// control（调用方可以随时改）：mode 为 ok、fail（回 500）、moderation（回 400，说内容没过审核）或 hang（一直不回，直到对方超时断开）；delayMs 是回答前等多久。
// requests 记着每次请求的模型、描述（prompt）和尺寸；pictures 是画出去的张数。
import http from 'node:http';
import { drawingPng } from './drawing-seed.mjs';

export async function createDrawingMock() {
  const control = { mode: 'ok', delayMs: 0 }, requests = [];
  let pictures = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && /^\/pictures\/\d+\.png$/.test(url.pathname)) {
      const body = drawingPng(Number(url.pathname.match(/\d+/)[0]), 320, 320);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length }); return res.end(body);
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/images/generations') { res.writeHead(404); return res.end(); }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    requests.push({ model: body.model, prompt: body.prompt, size: body.image_size, authorization: req.headers.authorization || '' });
    if (control.mode === 'hang') return;
    if (control.delayMs) await new Promise(resolve => setTimeout(resolve, control.delayMs));
    if (res.destroyed) return;
    if (control.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ message: 'mock drawing failure' })); }
    if (control.mode === 'moderation') { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ code: 30001, message: 'The content is sensitive and was blocked by moderation.' })); }
    const index = ++pictures;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ images: [{ url: `http://127.0.0.1:${server.address().port}/pictures/${index}.png` }], seed: 1000 + index }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    server, control, requests, get pictures() { return pictures; },
    endpoint: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
