// 上传文件的存储：图片、GLB 模型和几种文档，按内容哈希命名，同一文件只存一份。
// 图片和模型按声明的类型核对文件头；文档按文件名和内容判断（见 documents.mjs），文本类统一存成 .txt。
// 文件放在 data/uploads/，和两个数据库一样属于受保护的运行数据，升级时不会被覆盖。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, stat, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { sniffDocument, DOCUMENT_TYPES, DOCUMENT_KIND_BY_EXT } from './documents.mjs';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const ALLOWED_TYPES = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'model/gltf-binary': 'glb' });
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const EXT_TYPES = { ...Object.fromEntries(Object.entries(ALLOWED_TYPES).map(([type, ext]) => [ext, type])), ...Object.fromEntries(Object.values(DOCUMENT_TYPES).map(type => [type.ext, type.mime])) };
const ID_PATTERN = /^[a-f0-9]{64}\.(png|jpg|webp|gif|glb|pdf|docx|xlsx|pptx|txt)$/;
const UNSUPPORTED = '只支持 PNG、JPEG、WebP、GIF 图片，GLB 模型，以及 PDF、Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx）、TXT、Markdown、CSV、JSON 文档。';
const problem = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

// 声明的类型必须和文件头对得上，防止把别的东西改个后缀塞进来。
function matchesMagic(bytes, mimeType) {
  const head = bytes.subarray(0, 12);
  switch (mimeType) {
    case 'image/png': return head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    case 'image/jpeg': return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/gif': return head.length >= 4 && head.toString('latin1', 0, 4) === 'GIF8';
    case 'image/webp': return head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP';
    case 'model/gltf-binary': return head.length >= 4 && head.toString('latin1', 0, 4) === 'glTF';
    default: return false;
  }
}
export function normalizeMimeType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase();
  if (type === 'image/jpg') return 'image/jpeg';
  if (type === 'application/octet-stream' || type === 'model/gltf.binary') return 'model/gltf-binary';
  return type;
}
export function sanitizeName(name, ext) {
  const cleaned = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
  return cleaned || `upload.${ext}`;
}
export function isUploadId(value) { return typeof value === 'string' && ID_PATTERN.test(value); }
export const mimeTypeOf = id => EXT_TYPES[id.split('.').pop()];
// 上传标识对应的文档类型（pdf/docx/xlsx/pptx/text）；图片和模型返回 null。
export const documentKindOf = id => DOCUMENT_KIND_BY_EXT[String(id).split('.').pop()] || null;

export function createUploadStore(dir) {
  return {
    dir,
    async save({ bytes, mimeType, name }) {
      if (!bytes?.length) throw problem(400, '文件为空。');
      if (bytes.length > MAX_UPLOAD_BYTES) throw problem(413, `文件超过 ${MAX_UPLOAD_BYTES / 1048576} MB 上限。`);
      let type = normalizeMimeType(mimeType), ext = ALLOWED_TYPES[type], document = null;
      if (!ext || !matchesMagic(bytes, type)) {
        // 声明为图片却对不上文件头的，照旧拒绝；其余按文件名和内容判断是不是文档。
        if (IMAGE_TYPES.has(type)) throw problem(415, '文件内容与声明的类型不符。');
        let kind;
        try { kind = sniffDocument(bytes, name); } catch (error) { throw problem(error.status || 415, error.message, error.code); }
        // 明确声明成图片或模型（或文件名是 .glb）却对不上的，说类型不符；其余说支持哪些类型。
        const declared = String(mimeType || '').split(';')[0].trim().toLowerCase(), claimed = ext && (declared && declared !== 'application/octet-stream' || String(name).toLowerCase().endsWith('.glb'));
        if (!kind) throw problem(415, claimed ? '文件内容与声明的类型不符。' : UNSUPPORTED);
        ({ ext, mime: type } = DOCUMENT_TYPES[kind]); document = kind;
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex'), id = `${sha256}.${ext}`;
      await mkdir(dir, { recursive: true });
      const target = path.join(dir, id);let created = false;
      try { await stat(target); }
      catch {
        const partial = `${target}.part-${randomUUID()}`;
        try { await writeFile(partial, bytes); await rename(partial, target); created = true; }
        catch (error) { await rm(partial, { force: true }); throw error; }
      }
      // created：这次上传新建了文件。文档解析被拒时只删这种文件，别处已经引用的同一文件不动。
      return { id, name: sanitizeName(name, ext), mimeType: type, size: bytes.length, sha256, ...(document ? { document } : {}), created };
    },
    pathOf(id) { if (!isUploadId(id)) throw problem(400, '无效的附件标识。'); return path.join(dir, id); },
    async describe(id) {
      if (!isUploadId(id)) throw problem(400, '无效的附件标识。');
      try { const info = await stat(path.join(dir, id)); return { id, mimeType: mimeTypeOf(id), size: info.size }; }
      catch (error) { if (error.code === 'ENOENT') throw problem(404, '附件不存在，请重新上传。'); throw error; }
    },
    // 删除一个上传文件；文件本来就不在时返回 false。
    async remove(id) {
      if (!isUploadId(id)) throw problem(400, '无效的附件标识。');
      try { await rm(path.join(dir, id)); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    },
    async open(id) {
      if (!isUploadId(id)) throw problem(400, '无效的附件标识。');
      try { const bytes = await readFile(path.join(dir, id)); return { id, bytes, mimeType: mimeTypeOf(id) }; }
      catch (error) { if (error.code === 'ENOENT') throw problem(404, '附件不存在，请重新上传。'); throw error; }
    },
  };
}
