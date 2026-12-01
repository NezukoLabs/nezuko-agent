// Hand-written text extraction for .docx / .xlsx / .pptx: fflate (through zipguard) + a small XML tokenizer.
// No DOM is built, no entity declarations are honoured, no macro part (vbaProject.bin) is ever opened.
import { readZipDirectory, readZipText, ZipError } from './zipguard.mjs';

// ---------- XML tokenizer ----------
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([^\s<>\/!?=]+)((?:\s+[^\s=<>\/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/y;
const ENTITY = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const decodeXml = text => text.includes('&') ? text.replace(ENTITY, (all, dec, hex, name) => name ? NAMED[name] : safeChar(dec ? Number(dec) : parseInt(hex, 16))) : text;
const safeChar = code => code > 0x10ffff || code === 0 || (code >= 0xd800 && code <= 0xdfff) ? '' : String.fromCodePoint(code);
const local = name => { const i = name.indexOf(':'); return i < 0 ? name : name.slice(i + 1); };
export function attr(raw, name) {
  if (!raw) return undefined;
  const match = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(raw);
  return match ? decodeXml(match[1] ?? match[2]) : undefined;
}
const STOP = Symbol('stop'); const walkPosition = () => TOKEN.lastIndex;
// handler(kind, localName, rawAttributes | text). kind: 'open' | 'close' | 'text'. Self-closing tags emit open then close.
export function walkXml(xml, handler) {
  if (/<!DOCTYPE/i.test(xml.slice(0, 4096)) || xml.includes('<!ENTITY')) throw new ZipError('XML_DTD', '文档包含不允许的 DTD 声明。');
  for (let position = xml.charCodeAt(0) === 0xfeff ? 1 : 0; position < xml.length;) {
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(xml);
    if (!match) throw new ZipError('XML_MALFORMED', '文档内部的 XML 已损坏。');
    position = TOKEN.lastIndex;
    if (match[6] !== undefined) handler('text', null, match[6]);
    else if (match[1] !== undefined) handler('text', null, match[1]);
    else if (match[3] !== undefined) {
      const name = local(match[3]);
      if (match[2]) handler('close', name, '');
      else { handler('open', name, match[4]); if (match[5]) handler('close', name, ''); }
    }
    TOKEN.lastIndex = position;
  }
}
const relationships = xml => { const map = new Map(); if (xml) walkXml(xml, (kind, name, raw) => { if (kind === 'open' && name === 'Relationship') map.set(attr(raw, 'Id'), { target: attr(raw, 'Target'), type: attr(raw, 'Type'), external: attr(raw, 'TargetMode') === 'External' }); }); return map; };
const resolve = (base, target) => { if (target.startsWith('/')) return target.slice(1); const parts = base.split('/').slice(0, -1); for (const part of target.split('/')) { if (part === '..') parts.pop(); else if (part !== '.') parts.push(part); } return parts.join('/'); };
const relsPath = part => { const i = part.lastIndexOf('/'); return `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`; };
const clean = text => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const cellText = text => clean(text).replace(/\s*\r?\n\s*/g, ' / ').replace(/\t/g, ' ').replace(/\|/g, '\\|').trim();

function mainPart(bytes, directory, fallback, limits) {
  const root = relationships(readZipText(bytes, directory, '_rels/.rels', limits));
  for (const rel of root.values()) if (rel.type?.endsWith('/officeDocument')) return resolve('', rel.target);
  return fallback;
}

// ---------- DOCX ----------
function headingLevels(stylesXml) {
  const levels = new Map(); levels.lists = new Set(); let current = null;
  if (stylesXml) walkXml(stylesXml, (kind, name, raw) => {
    if (kind === 'open' && name === 'style') current = attr(raw, 'w:styleId');
    else if (kind === 'close' && name === 'style') current = null;
    else if (kind === 'open' && current && name === 'name') { const value = String(attr(raw, 'w:val') || ''); const match = /^(?:heading|标题)\s*([1-9])$/i.exec(value); if (match) levels.set(current, Number(match[1])); else if (/^(title|标题)$/i.test(value)) levels.set(current, 1); }
    else if (kind === 'open' && current && name === 'outlineLvl' && !levels.has(current)) { const level = Number(attr(raw, 'w:val')); if (level >= 0 && level < 9) levels.set(current, level + 1); }
    else if (kind === 'open' && current && name === 'numPr') levels.lists.add(current);
  });
  return levels;
}
export function bodyToText(xml, levels = new Map()) {
  const out = []; const tables = []; let paragraph = null, inText = false, skip = 0, style = null, listItem = false, paragraphs = 0;
  const SKIP = new Set(['Fallback', 'del', 'moveFrom', 'instrText', 'delText', 'pict']);
  const emit = line => { const table = tables.at(-1); if (table) { if (table.cell) table.cell.push(line); } else out.push(line); };
  walkXml(xml, (kind, name, raw) => {
    if (skip) { if (kind === 'open' && SKIP.has(name)) skip++; else if (kind === 'close' && SKIP.has(name)) skip--; return; }
    if (kind === 'text') { if (inText && paragraph !== null) paragraph += decodeXml(raw); return; }
    if (kind === 'open') {
      if (SKIP.has(name)) { skip = 1; return; }
      switch (name) {
        case 'p': paragraph = ''; style = null; listItem = false; break;
        case 'pStyle': style = attr(raw, 'w:val'); break;
        case 'numPr': listItem = true; break;
        case 't': inText = true; break;
        case 'tab': if (paragraph !== null && !/w:val=/.test(raw)) paragraph += '\t'; break;
        case 'br': case 'cr': if (paragraph !== null) paragraph += attr(raw, 'w:type') === 'page' ? '' : '\n'; break;
        case 'noBreakHyphen': if (paragraph !== null) paragraph += '-'; break;
        case 'tbl': tables.push({ rows: [], row: null, cell: null }); break;
        case 'tr': if (tables.length) tables.at(-1).row = []; break;
        case 'tc': if (tables.length) tables.at(-1).cell = []; break;
      }
      return;
    }
    switch (name) {
      case 't': inText = false; break;
      case 'p': {
        if (paragraph === null) break;
        const text = clean(paragraph).trimEnd(); paragraph = null; paragraphs++;
        if (!text.trim()) break;
        const level = levels.get(style);
        emit(tables.length ? text : level ? `${'#'.repeat(Math.min(level, 6))} ${text.trim()}` : listItem || levels.lists?.has(style) ? `- ${text}` : text);
        break;
      }
      case 'tc': { const table = tables.at(-1); if (table?.row && table.cell) { table.row.push(cellText(table.cell.join('\n'))); table.cell = null; } break; }
      case 'tr': { const table = tables.at(-1); if (table?.row) { table.rows.push(table.row); table.row = null; } break; }
      case 'tbl': {
        const table = tables.pop(); if (!table) break;
        const lines = table.rows.filter(row => row.some(Boolean)).map(row => `| ${row.join(' | ')} |`);
        if (tables.length) { if (tables.at(-1).cell) tables.at(-1).cell.push(lines.join('\n')); } else if (lines.length) out.push(lines.join('\n'));
        break;
      }
    }
  });
  return { text: out.join('\n\n'), paragraphs };
}
export function extractDocx(bytes, limits) {
  const directory = readZipDirectory(bytes, limits), main = mainPart(bytes, directory, 'word/document.xml', limits);
  const xml = readZipText(bytes, directory, main, limits);
  if (xml === null) throw new ZipError('NOT_DOCX', '这不是有效的 Word 文档（缺少正文部分）。');
  const rels = relationships(readZipText(bytes, directory, relsPath(main), limits));
  const find = suffix => { for (const rel of rels.values()) if (rel.type?.endsWith(suffix) && !rel.external) return resolve(main, rel.target); return null; };
  const stylesPart = find('/styles'), levels = headingLevels(stylesPart ? readZipText(bytes, directory, stylesPart, limits) : null);
  const body = bodyToText(xml, levels), sections = [body.text];
  for (const [suffix, label] of [['/footnotes', '脚注'], ['/endnotes', '尾注']]) {
    const part = find(suffix), extra = part ? readZipText(bytes, directory, part, limits) : null;
    if (extra) { const notes = bodyToText(extra, levels).text.trim(); if (notes) sections.push(`【${label}】\n${notes}`); }
  }
  const app = readZipText(bytes, directory, 'docProps/app.xml', limits), pages = app ? Number(/<Pages>(\d+)<\/Pages>/.exec(app)?.[1]) || null : null;
  return { kind: 'docx', text: sections.join('\n\n'), pages, units: { paragraphs: body.paragraphs }, hasMacros: directory.entries.has('word/vbaProject.bin') };
}

// ---------- XLSX ----------
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const isDateFormat = code => /[ymdhs]/i.test(String(code).replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, ''));
function dateStyles(stylesXml) {
  const custom = new Map(), flags = []; let inCellXfs = false;
  if (stylesXml) walkXml(stylesXml, (kind, name, raw) => {
    if (kind === 'open' && name === 'numFmt') custom.set(Number(attr(raw, 'numFmtId')), attr(raw, 'formatCode') || '');
    else if (name === 'cellXfs') inCellXfs = kind === 'open';
    else if (kind === 'open' && name === 'xf' && inCellXfs) { const id = Number(attr(raw, 'numFmtId') || 0); flags.push(BUILTIN_DATE.has(id) || (custom.has(id) && isDateFormat(custom.get(id)))); }
  });
  return flags;
}
const unescapeExcel = text => text.includes('_x') ? text.replace(/_x([0-9A-Fa-f]{4})_/g, (all, hex) => safeChar(parseInt(hex, 16))) : text;
function sharedStrings(xml) {
  const list = []; let current = null, inText = false, phonetic = 0;
  if (xml) walkXml(xml, (kind, name, raw) => {
    if (kind === 'text') { if (inText && !phonetic && current !== null) current += decodeXml(raw); }
    else if (kind === 'open') { if (name === 'si') current = ''; else if (name === 'rPh') phonetic++; else if (name === 't') inText = true; }
    else if (name === 'si') { list.push(unescapeExcel(current ?? '')); current = null; } else if (name === 'rPh') phonetic--; else if (name === 't') inText = false;
  });
  return list;
}
function serialToIso(serial, date1904) {
  const ms = Math.round((serial + (date1904 ? 1462 : 0) - 25569) * 86400000);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return String(serial);
  const iso = new Date(ms).toISOString();
  return serial < 1 ? iso.slice(11, 19) : Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}
const columnIndex = ref => { let n = 0; for (let i = 0; i < ref.length; i++) { const c = ref.charCodeAt(i); if (c < 65 || c > 90) break; n = n * 26 + (c - 64); } return n - 1; };
function sheetToText(xml, strings, dates, date1904, { maxRows, maxColumns }) {
  const lines = []; let row = null, cell = null, capture = null, value = '', totalRows = 0, width = 0, cut = false, stoppedAt = -1;
  try { walkXml(xml, (kind, name, raw) => {
    if (kind === 'text') { if (capture) value += raw; return; }
    if (kind === 'open') {
      if (name === 'row') { row = []; }
      else if (name === 'c' && row) cell = { column: columnIndex(attr(raw, 'r') || ''), type: attr(raw, 't') || 'n', style: Number(attr(raw, 's') || 0), text: '' };
      else if (cell && (name === 'v' || name === 't')) { capture = name; value = ''; }
      return;
    }
    if (name === 'v' || name === 't') {
      if (capture === name && cell) {
        const text = decodeXml(value);
        if (name === 't') cell.text += cell.type === 'inlineStr' ? unescapeExcel(text) : '';
        else if (cell.type === 's') cell.text = strings[Number(text)] ?? '';
        else if (cell.type === 'b') cell.text = text === '1' ? 'TRUE' : 'FALSE';
        else if (cell.type === 'n') { const number = Number(text); cell.text = !Number.isFinite(number) ? text : dates[cell.style] ? serialToIso(number, date1904) : String(Number(number.toPrecision(15))); }
        else cell.text = unescapeExcel(text);
      }
      capture = null;
    } else if (name === 'c' && cell && row) {
      const at = cell.column >= 0 ? cell.column : row.length;
      if (at < maxColumns) row[at] = cellText(cell.text); else if (cell.text) cut = true;
      cell = null;
    } else if (name === 'row' && row) {
      const cells = Array.from(row, item => item ?? '');
      while (cells.length && !cells.at(-1)) cells.pop();
      if (cells.length) { totalRows++; width = Math.max(width, cells.length); if (lines.length < maxRows) lines.push(cells.join('\t')); }
      row = null;
      if (lines.length >= maxRows) { stoppedAt = walkPosition(); throw STOP; }
    }
  }); } catch (error) { if (error !== STOP) throw error; }
  // Past the row limit nothing is tokenised any more; the remaining rows are only counted.
  if (stoppedAt >= 0) { const more = /<(?:[\w.-]+:)?row[\s>]/g; more.lastIndex = stoppedAt; while (more.exec(xml)) totalRows++; }
  return { lines, totalRows, width, truncated: totalRows > lines.length || cut };
}
export function extractXlsx(bytes, limits, options = {}) {
  const { maxRows = 2000, maxColumns = 64, maxSheets = 20 } = options;
  const directory = readZipDirectory(bytes, limits), main = mainPart(bytes, directory, 'xl/workbook.xml', limits);
  const workbook = readZipText(bytes, directory, main, limits);
  if (workbook === null) throw new ZipError('NOT_XLSX', '这不是有效的 Excel 工作簿（缺少 workbook 部分）。');
  const rels = relationships(readZipText(bytes, directory, relsPath(main), limits)), sheets = []; let date1904 = false;
  walkXml(workbook, (kind, name, raw) => { if (kind !== 'open') return; if (name === 'sheet') sheets.push({ name: attr(raw, 'name') || '', rel: attr(raw, 'r:id'), hidden: (attr(raw, 'state') || 'visible') !== 'visible' }); else if (name === 'workbookPr') date1904 = ['1', 'true'].includes(attr(raw, 'date1904')); });
  const find = suffix => { for (const rel of rels.values()) if (rel.type?.endsWith(suffix) && !rel.external) return resolve(main, rel.target); return null; };
  const stringsPart = find('/sharedStrings'), stylesPart = find('/styles');
  const strings = sharedStrings(stringsPart ? readZipText(bytes, directory, stringsPart, limits) : null);
  const dates = dateStyles(stylesPart ? readZipText(bytes, directory, stylesPart, limits) : null);
  const sections = []; let truncated = sheets.length > maxSheets, rows = 0;
  for (const sheet of sheets.slice(0, maxSheets)) {
    const target = rels.get(sheet.rel);
    if (!target || target.external || !target.type?.endsWith('/worksheet')) { sections.push(`## 工作表：${sheet.name}（非数据表，已跳过）`); continue; }
    const xml = readZipText(bytes, directory, resolve(main, target.target), limits);
    if (xml === null) continue;
    const data = sheetToText(xml, strings, dates, date1904, { maxRows, maxColumns }); rows += data.totalRows; truncated ||= data.truncated;
    sections.push(`## 工作表：${sheet.name}${sheet.hidden ? '（隐藏）' : ''}（${data.totalRows} 行 × ${data.width} 列${data.truncated ? `，仅保留前 ${data.lines.length} 行` : ''}）\n${data.lines.join('\n')}`);
  }
  return { kind: 'xlsx', text: sections.join('\n\n'), pages: sheets.length, units: { sheets: sheets.length, rows }, truncated, hasMacros: directory.entries.has('xl/vbaProject.bin') };
}

// ---------- PPTX ----------
function slideToText(xml) {
  const blocks = []; let paragraph = null, inText = false, skip = 0, table = null, shape = null, placeholder = null;
  const flush = () => { if (shape && shape.lines.length && !['sldNum', 'dt', 'ftr', 'hdr', 'sldImg'].includes(shape.placeholder)) blocks.push((shape.placeholder === 'title' || shape.placeholder === 'ctrTitle' ? '### ' : '') + shape.lines.join('\n')); shape = null; };
  walkXml(xml, (kind, name, raw) => {
    if (skip) { if (name === 'Fallback') skip += kind === 'open' ? 1 : kind === 'close' ? -1 : 0; return; }
    if (kind === 'text') { if (inText && paragraph !== null) paragraph += decodeXml(raw); return; }
    if (kind === 'open') {
      if (name === 'Fallback') skip = 1;
      else if (name === 'sp' || name === 'graphicFrame') { flush(); shape = { lines: [], placeholder: null }; }
      else if (name === 'ph' && shape) shape.placeholder = attr(raw, 'type') || 'body';
      else if (name === 'p') paragraph = '';
      else if (name === 't') inText = true;
      else if (name === 'br' && paragraph !== null) paragraph += '\n';
      else if (name === 'tbl') table = { rows: [], row: null, cell: null };
      else if (name === 'tr' && table) table.row = [];
      else if (name === 'tc' && table) table.cell = [];
      return;
    }
    if (name === 't') inText = false;
    else if (name === 'p' && paragraph !== null) { const text = clean(paragraph).trimEnd(); paragraph = null; if (text.trim()) { if (table?.cell) table.cell.push(text); else (shape ||= { lines: [], placeholder: null }).lines.push(text); } }
    else if (name === 'tc' && table?.row && table.cell) { table.row.push(cellText(table.cell.join('\n'))); table.cell = null; }
    else if (name === 'tr' && table?.row) { table.rows.push(table.row); table.row = null; }
    else if (name === 'tbl' && table) { const lines = table.rows.map(row => `| ${row.join(' | ')} |`); if (lines.length) (shape ||= { lines: [], placeholder: null }).lines.push(lines.join('\n')); table = null; }
    else if (name === 'sp' || name === 'graphicFrame') flush();
  });
  flush();
  return blocks.join('\n');
}
export function extractPptx(bytes, limits, options = {}) {
  const { maxSlides = 500, notes = true } = options;
  const directory = readZipDirectory(bytes, limits), main = mainPart(bytes, directory, 'ppt/presentation.xml', limits);
  const presentation = readZipText(bytes, directory, main, limits);
  if (presentation === null) throw new ZipError('NOT_PPTX', '这不是有效的 PowerPoint 演示文稿（缺少 presentation 部分）。');
  const rels = relationships(readZipText(bytes, directory, relsPath(main), limits)), order = [];
  walkXml(presentation, (kind, name, raw) => { if (kind === 'open' && name === 'sldId') order.push(attr(raw, 'r:id')); });
  const sections = []; let index = 0;
  for (const id of order.slice(0, maxSlides)) {
    const rel = rels.get(id); index++;
    if (!rel || rel.external) continue;
    const part = resolve(main, rel.target), xml = readZipText(bytes, directory, part, limits);
    if (xml === null) continue;
    let text = slideToText(xml);
    if (notes) {
      const slideRels = relationships(readZipText(bytes, directory, relsPath(part), limits));
      for (const item of slideRels.values()) if (item.type?.endsWith('/notesSlide') && !item.external) { const notesXml = readZipText(bytes, directory, resolve(part, item.target), limits), notesText = notesXml ? slideToText(notesXml).trim() : ''; if (notesText) text += `\n【备注】${notesText}`; }
    }
    sections.push(`## 第 ${index} 页\n${text}`.trimEnd());
  }
  return { kind: 'pptx', text: sections.join('\n\n'), pages: order.length, units: { slides: order.length }, truncated: order.length > maxSlides, hasMacros: directory.entries.has('ppt/vbaProject.bin') };
}
