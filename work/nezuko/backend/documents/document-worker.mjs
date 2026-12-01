// Parser child process. One job per process: read the upload, extract text, write <output>, report metadata over IPC.
// Started by documents.mjs with a heap cap, the permission model, a wall-clock timeout (parent side) and the
// RSS watchdog thread below (child side). Nothing here may print to stdout: libraries log through console.
import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

const job = JSON.parse(process.argv[2]);
for (const method of ['log', 'info', 'warn', 'error', 'debug']) console[method] = () => {};

// ---- memory watchdog: V8 heap flags do not limit ArrayBuffers, so sample the process RSS from another thread ----
if (job.maxRssMB > 0) {
  const watchdog = new Worker(`
    const { workerData } = require('node:worker_threads');
    setInterval(() => { if (process.memoryUsage.rss() > workerData.limit * 1048576) { try { require('node:fs').writeSync(2, 'PARSER_MEMORY_LIMIT\\n'); } catch {} process.kill(process.pid, 'SIGKILL'); } }, 20);
  `, { eval: true, workerData: { limit: job.maxRssMB }, resourceLimits: { maxOldGenerationSizeMb: 16 } });
  watchdog.unref();
}

const started = performance.now();
const send = message => new Promise(resolve => process.send(message, () => resolve()));
try {
  const bytes = readFileSync(job.input);
  let result;
  if (job.kind === 'pdf') result = await (await import('./pdf-text.mjs')).extractPdf(bytes, { cmapDir: job.cmapDir, maxChars: job.maxChars, allowOwnerEncrypted: job.allowOwnerEncrypted });
  else if (job.kind === 'docx') result = (await import('./ooxml.mjs')).extractDocx(bytes);
  else if (job.kind === 'xlsx') result = (await import('./ooxml.mjs')).extractXlsx(bytes, undefined, { maxRows: job.maxRows ?? 2000 });
  else if (job.kind === 'pptx') result = (await import('./ooxml.mjs')).extractPptx(bytes);
  else if (job.kind === 'text') {
    const { decodeText } = await import('./text-decode.mjs');
    let detect = null; try { detect = (await import('chardet')).default.analyse; } catch {}
    const decoded = decodeText(bytes, { detect });
    result = { kind: 'text', text: decoded.text.replace(/\r\n?/g, '\n'), pages: null, units: { lines: decoded.text.split(/\r\n?|\n/).length }, encoding: decoded.encoding };
  } else throw Object.assign(new Error('不支持的文档类型。'), { code: 'UNSUPPORTED' });

  // Budget: keep whole paragraphs, say so when something was cut.
  const original = result.text.length; let text = result.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ''), truncated = Boolean(result.truncated);
  if (text.length > job.maxChars) { const cut = text.lastIndexOf('\n', job.maxChars); text = text.slice(0, cut > job.maxChars * 0.8 ? cut : job.maxChars); truncated = true; }
  writeFileSync(job.output, text, 'utf8');
  await send({ ok: true, kind: result.kind, pages: result.pages ?? null, units: result.units ?? {}, chars: text.length, originalChars: original, truncated, encoding: result.encoding, encrypted: result.encrypted || false, hasMacros: result.hasMacros || false, ms: Math.round(performance.now() - started), peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024) });
  process.exit(0);
} catch (error) {
  const known = ['ZipError', 'PdfError', 'TextError'].includes(error?.name) || error?.code === 'UNSUPPORTED';
  try { writeSync(2, `parser error: ${error?.name} ${error?.code || ''} ${String(error?.message).slice(0, 200)}\n`); } catch {}
  await send({ ok: false, code: known ? error.code : 'PARSE_FAILED', message: known ? error.message : '文档解析失败，文件可能已损坏。', ms: Math.round(performance.now() - started) });
  process.exit(known ? 0 : 1);
}
