// Text decoding with the built-in TextDecoder only (Node 24 ships full ICU: gbk, gb18030, big5, shift_jis, euc-kr...).
// Order: BOM -> strict UTF-8 -> (optional detector for Big5 / Shift_JIS / EUC-KR) -> strict GB18030 -> reject.
export class TextError extends Error { constructor(code, message) { super(message); this.name = 'TextError'; this.code = code; } }
const strict = (encoding, bytes) => { try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { return null; } };
export function looksBinary(bytes) {
  const head = bytes.subarray(0, 8192); let control = 0;
  for (const byte of head) if (byte === 0 || byte < 9 || (byte > 13 && byte < 32 && byte !== 27)) control++;
  return head.length > 0 && control > head.length * 0.02;
}
// detect: optional function(bytes) -> [{ name, confidence }] (chardet.analyse has exactly this shape).
export function decodeText(bytes, { detect = null } = {}) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: 'utf-8', text: new TextDecoder('utf-8').decode(bytes) };
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', text: new TextDecoder('utf-16le').decode(bytes) };
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', text: new TextDecoder('utf-16be').decode(bytes) };
  if (looksBinary(bytes)) throw new TextError('TEXT_BINARY', '这个文件看起来不是文本文件。');
  const utf8 = strict('utf-8', bytes);
  if (utf8 !== null) return { encoding: 'utf-8', text: utf8 };
  if (detect) {
    const LEGACY = { Big5: 'big5', Shift_JIS: 'shift_jis', 'EUC-JP': 'euc-jp', 'EUC-KR': 'euc-kr' };
    const best = detect(bytes.subarray(0, 65536))?.[0];
    if (best && LEGACY[best.name] && best.confidence >= 80) { const text = strict(LEGACY[best.name], bytes); if (text !== null) return { encoding: LEGACY[best.name], text }; }
  }
  const gb = strict('gb18030', bytes);
  if (gb !== null) return { encoding: 'gb18030', text: gb };
  // Last resort for a damaged file: keep what can be read, mark the rest with U+FFFD.
  const loose = new TextDecoder('gb18030').decode(bytes), bad = (loose.match(/�/g) || []).length;
  if (bad > loose.length * 0.01) throw new TextError('TEXT_ENCODING', '无法识别这个文本文件的编码。');
  return { encoding: 'gb18030', text: loose, damaged: bad };
}
