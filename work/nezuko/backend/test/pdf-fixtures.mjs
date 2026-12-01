// PDF fixtures written by hand, so the test suite needs neither Chrome nor committed binaries.
// textPdf: Chinese text in a NON-embedded CID font with a predefined CMap (exercises the cmaps folder).
// scannedPdf: pages that contain only a bitmap. encryptedPdf: a Standard security handler that needs a password.
function build(objects, trailerExtra = '') {
  let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'; const offsets = [];
  objects.forEach((content, index) => { offsets.push(body.length); body += `${index + 1} 0 obj\n${content}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
const hexUtf16 = text => Buffer.from(text, 'utf16le').swap16().toString('hex').toUpperCase();
const stream = content => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;

export function textPdf(pages, trailerExtra = '') {
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >> >>] >>'];
  for (const lines of pages) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`);
    objects.push(stream(`BT /F1 14 Tf 72 770 Td 20 TL ${lines.map(line => `<${hexUtf16(line)}> Tj T*`).join(' ')} ET`));
  }
  return build(objects, trailerExtra);
}
export function scannedPdf(pageCount = 2) {
  const kids = Array.from({ length: pageCount }, (_, index) => `${4 + index * 2} 0 R`).join(' ');
  const pixels = 'FFFFFF000000000000FFFFFF';  // 2x2 RGB, hex-encoded
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length + 1} >>\nstream\n${pixels}>\nendstream`];
  for (let index = 0; index < pageCount; index++) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`);
    objects.push(stream('q 595 0 0 842 0 0 cm /Im1 Do Q'));
  }
  return build(objects);
}
// Not real encryption: the dictionary alone makes every reader ask for a password, which is all the test needs.
export const encryptedPdf = () => textPdf([['加密文档']], `/Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -44 /O <${'A1'.repeat(32)}> /U <${'B2'.repeat(32)}> >> /ID [<${'01'.repeat(16)}> <${'01'.repeat(16)}>] `);
