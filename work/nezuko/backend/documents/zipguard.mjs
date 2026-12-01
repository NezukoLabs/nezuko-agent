// Zip reader with bomb defences. Step 1 reads ONLY the central directory (no inflation) and enforces
// entry-count / declared-size / ratio limits. Step 2 inflates a chosen entry through fflate's streaming
// Inflate with a hard output cap, so a central directory that lies about sizes cannot blow memory.
import { Inflate } from 'fflate';

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 5000,                 // real Office files: tens to a few thousand parts
  maxDeclaredTotal: 512 * 1048576,  // sum of declared uncompressed sizes of ALL entries
  maxEntryBytes: 64 * 1048576,      // one XML part we are willing to inflate
  maxInflatedTotal: 128 * 1048576,  // everything we actually inflate for one document
  maxRatio: 200,                    // declared uncompressed / compressed, for entries above 1 MB
});
export class ZipError extends Error { constructor(code, message) { super(message); this.name = 'ZipError'; this.code = code; } }
const fail = (code, message) => { throw new ZipError(code, message); };
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 4294967296;
const SLICE = 4096; // deflate expands at most ~1032x, so one slice can overshoot a cap by about 4 MB
const utf8 = new TextDecoder('utf-8'), latin1 = new TextDecoder('latin1');

export function readZipDirectory(bytes, limits = ZIP_LIMITS) {
  if (bytes.length < 22 || u32(bytes, 0) !== 0x04034b50) fail('NOT_ZIP', '不是有效的压缩包。');
  let eocd = -1;
  for (let i = bytes.length - 22, stop = Math.max(0, bytes.length - 22 - 65535); i >= stop; i--) if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) fail('NO_DIRECTORY', '压缩包目录缺失或已损坏。');
  if (u16(bytes, eocd + 4) !== 0 || u16(bytes, eocd + 6) !== 0) fail('MULTI_DISK', '不支持分卷压缩包。');
  let count = u16(bytes, eocd + 10), size = u32(bytes, eocd + 12), offset = u32(bytes, eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || u32(bytes, locator) !== 0x07064b50) fail('BAD_ZIP64', 'ZIP64 目录损坏。');
    const record = u64(bytes, locator + 8);
    if (record + 56 > bytes.length || u32(bytes, record) !== 0x06064b50) fail('BAD_ZIP64', 'ZIP64 目录损坏。');
    count = u64(bytes, record + 32); size = u64(bytes, record + 40); offset = u64(bytes, record + 48);
  }
  if (count > limits.maxEntries) fail('TOO_MANY_ENTRIES', `压缩包内有 ${count} 个条目，超过 ${limits.maxEntries} 个上限。`);
  if (offset + size > bytes.length) fail('BAD_DIRECTORY', '压缩包目录越界。');
  const entries = new Map(); let at = offset, declaredTotal = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || u32(bytes, at) !== 0x02014b50) fail('BAD_DIRECTORY', '压缩包目录损坏。');
    const flags = u16(bytes, at + 8), method = u16(bytes, at + 10), nameLength = u16(bytes, at + 28), extraLength = u16(bytes, at + 30), commentLength = u16(bytes, at + 32);
    let compressed = u32(bytes, at + 20), declared = u32(bytes, at + 24), local = u32(bytes, at + 42);
    const name = (flags & 0x800 ? utf8 : latin1).decode(bytes.subarray(at + 46, at + 46 + nameLength));
    for (let e = at + 46 + nameLength, end = e + extraLength; e + 4 <= end;) {
      const id = u16(bytes, e), length = u16(bytes, e + 2); let p = e + 4;
      if (id === 1) {
        if (declared === 0xffffffff) { declared = u64(bytes, p); p += 8; }
        if (compressed === 0xffffffff) { compressed = u64(bytes, p); p += 8; }
        if (local === 0xffffffff) { local = u64(bytes, p); p += 8; }
      }
      e += 4 + length;
    }
    declaredTotal += declared;
    if (declaredTotal > limits.maxDeclaredTotal) fail('TOO_LARGE', `解压后的总大小超过 ${limits.maxDeclaredTotal / 1048576} MB 上限。`);
    if (declared > 1048576 && declared > compressed * limits.maxRatio) fail('RATIO', `条目 ${name} 的压缩比异常（${Math.round(declared / Math.max(1, compressed))} 倍）。`);
    if (local + 30 > bytes.length) fail('BAD_DIRECTORY', '压缩包条目越界。');
    entries.set(name, { name, method, flags, compressed, declared, local, encrypted: (flags & 1) === 1 });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return { entries, count, declaredTotal, budget: { inflated: 0 } };
}

// Inflate one entry. Output is capped by min(declared size, limits.maxEntryBytes); the running total
// across the document is capped by limits.maxInflatedTotal. Aborts as soon as a cap is crossed.
export function readZipEntry(bytes, directory, name, limits = ZIP_LIMITS) {
  const entry = directory.entries.get(name);
  if (!entry) return null;
  if (entry.encrypted) fail('ENCRYPTED', '压缩包条目已加密。');
  if (entry.method !== 0 && entry.method !== 8) fail('METHOD', `不支持的压缩方式 ${entry.method}。`);
  if (entry.declared > limits.maxEntryBytes) fail('ENTRY_TOO_LARGE', `条目 ${name} 解压后为 ${Math.round(entry.declared / 1048576)} MB，超过上限。`);
  if (u32(bytes, entry.local) !== 0x04034b50) fail('BAD_ENTRY', '压缩包条目损坏。');
  const start = entry.local + 30 + u16(bytes, entry.local + 26) + u16(bytes, entry.local + 28), end = start + entry.compressed;
  if (end > bytes.length) fail('BAD_ENTRY', '压缩包条目越界。');
  const source = bytes.subarray(start, end), cap = entry.declared;
  const spend = amount => { directory.budget.inflated += amount; if (directory.budget.inflated > limits.maxInflatedTotal) fail('TOO_LARGE', '文档解压后的内容超过上限。'); };
  if (entry.method === 0) { if (source.length !== cap) fail('SIZE_MISMATCH', '压缩包条目大小与目录不符。'); spend(source.length); return source; }
  const chunks = []; let produced = 0;
  const stream = new Inflate();
  stream.ondata = chunk => { produced += chunk.length; if (produced > cap) fail('SIZE_MISMATCH', `条目 ${name} 实际解压大小超过目录声明的 ${cap} 字节。`); spend(chunk.length); chunks.push(chunk); };
  // Feed in slices so the cap is checked between slices instead of after the whole input.
  for (let p = 0; p < source.length; p += SLICE) stream.push(source.subarray(p, Math.min(source.length, p + SLICE)), p + SLICE >= source.length);
  if (produced !== cap) fail('SIZE_MISMATCH', `条目 ${name} 实际解压大小与目录声明不符。`);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(produced); let o = 0; for (const chunk of chunks) { out.set(chunk, o); o += chunk.length; }
  return out;
}
export const readZipText = (bytes, directory, name, limits) => { const data = readZipEntry(bytes, directory, name, limits); return data ? new TextDecoder('utf-8').decode(data) : null; };
