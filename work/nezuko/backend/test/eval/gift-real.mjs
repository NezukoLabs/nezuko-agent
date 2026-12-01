// 特别的日子送的画，用真实的画画接口画两张（人类时期、鬼时期各一张）看画得怎么样：node test/eval/gift-real.mjs
// 配置照 relay.mjs 的 loadRelayConfig（桌面 config.env 的临时副本，读完就删，密钥不打印）；描述就是应用发的那一句（gifts.mjs 的 giftPrompt），
// 画好的存进 test/tmp/gifts-real/（不进仓库）。每张按硅基流动的价钱计费（Z-Image-Turbo 约 0.1 元）。
import { mkdir, mkdtemp, copyFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRelayConfig, redactor } from './relay.mjs';
import { drawPicture } from '../../drawing.mjs';
import { createUploadStore } from '../../uploads.mjs';
import { giftPrompt } from '../../gifts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), outDir = path.join(here, '..', 'tmp', 'gifts-real');
const base = await loadRelayConfig(), redact = redactor(base);
if (base.drawing !== true) throw new Error('现在的配置不能画（要硅基流动，画画开着）。');
await mkdir(outDir, { recursive: true });
const scratch = await mkdtemp(path.join(os.tmpdir(), 'nezuko-gift-real-')), uploads = createUploadStore(path.join(scratch, 'uploads'));
const month = new Date().getMonth() + 1, results = [];
try {
  // 只画给了的那几种人设（node test/eval/gift-real.mjs demon），不给就两种都画。
  const wanted = process.argv.slice(2);
  for (const [persona, occasion, likes] of [['human', { kind: 'birthday' }, ['草莓蛋糕']], ['demon', { kind: 'birthday' }, []]].filter(([persona]) => !wanted.length || wanted.includes(persona))) {
    const prompt = giftPrompt({ occasion, persona, month, likes }), started = Date.now();
    try {
      const picture = await drawPicture(base, { prompt, shape: 'square' }, { uploads });
      const file = path.join(outDir, `${persona}-${occasion.kind}.${picture.mimeType.split('/')[1].replace('jpeg', 'jpg')}`);
      await copyFile(uploads.pathOf(picture.id), file);
      results.push({ persona, occasion: occasion.kind, model: picture.model, seconds: Math.round((Date.now() - started) / 100) / 10, file, prompt });
    } catch (error) { results.push({ persona, occasion: occasion.kind, error: redact(String(error?.message || error)), prompt }); }
  }
} finally { await rm(scratch, { recursive: true, force: true }); }
console.log(JSON.stringify(results, null, 2));
