// PDF text through unpdf (pdf.js without a native canvas). CJK fonts that are not embedded need the cmaps folder.
import { getDocumentProxy } from 'unpdf';
export class PdfError extends Error { constructor(code, message) { super(message); this.name = 'PdfError'; this.code = code; } }

export async function extractPdf(bytes, { cmapDir, maxChars = Infinity, maxPages = 2000, allowOwnerEncrypted = false } = {}) {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, stopAtErrors: false, ...(cmapDir ? { cMapUrl: cmapDir.replaceAll('\\', '/').replace(/\/?$/, '/'), cMapPacked: true } : {}) });
  } catch (error) {
    if (error?.name === 'PasswordException') throw new PdfError('PDF_ENCRYPTED', '这份 PDF 设置了打开密码，无法读取。请先解除密码后再上传。');
    if (error?.name === 'InvalidPDFException' || error?.name === 'FormatError') throw new PdfError('PDF_INVALID', '这份 PDF 已损坏或格式不正确。');
    throw new PdfError('PDF_FAILED', '这份 PDF 无法解析。');
  }
  try {
    const { info } = await pdf.getMetadata().catch(() => ({ info: {} }));
    const encrypted = Boolean(info?.EncryptFilterName);
    if (encrypted && !allowOwnerEncrypted) throw new PdfError('PDF_ENCRYPTED', '这份 PDF 已加密（设有权限密码），无法读取。请先解除加密后再上传。');
    const pages = pdf.numPages, parts = []; let chars = 0, emptyPages = 0, readPages = 0, truncated = pages > maxPages;
    for (let number = 1; number <= Math.min(pages, maxPages); number++) {
      const page = await pdf.getPage(number), content = await page.getTextContent();
      let text = '', lastY = null;
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        const y = item.transform?.[5];
        if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 1 && text && !text.endsWith('\n')) text += '\n';
        text += item.str; if (item.hasEOL) text += '\n';
        if (y !== undefined && item.str) lastY = y;
      }
      page.cleanup();
      text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); readPages++;
      if (text.replace(/\s/g, '').length < 2) { emptyPages++; continue; }
      parts.push(`【第 ${number} 页】\n${text}`); chars += text.length;
      if (chars > maxChars) { truncated = number < pages; break; }
    }
    if (chars < Math.max(16, readPages * 4)) throw new PdfError('PDF_NO_TEXT', `这份 PDF 共 ${pages} 页，但没有可提取的文字，可能是扫描件或图片。请先做文字识别，或把页面截图后作为图片上传。`);
    return { kind: 'pdf', text: parts.join('\n\n'), pages, units: { pages, readPages, emptyPages }, truncated, encrypted };
  } finally { await pdf.loadingTask?.destroy?.().catch?.(() => {}); }
}
