// Text of Office files (.docx, .xlsx, .pptx) for the artifact hash and the scorer, with no
// dependencies: a small ZIP reader (stored and deflated entries) and plain XML scanning.
//
// What is extracted:
// - .docx: the body (word/document.xml), one line per paragraph, tabs and line breaks kept.
//   Headers and footers are left out, so a mark placed in the footer never changes the hash.
//   Tracked deletions and the old place of a moved paragraph are left out; a text box is read
//   as its own paragraphs after the paragraph that holds it. Comments are not part of the text
//   (docxComments reads them, as evidence for the scorer only).
// - .xlsx: per sheet, in workbook order, "## Sheet: <name>" and one line per non-empty cell:
//   "<ref>\t<value>", or "<ref>\t=<formula>\t<value>" when the cell has a formula. A cell that
//   shares a formula with the cell above or beside it (<f t="shared" si="0"/>) gets that formula
//   rebuilt for its own place (since plugin 0.26.0). Hidden sheets are included.
// - .pptx: per slide, in presentation order, "## Slide <n>" and one line per paragraph. Hidden
//   slides are included. Layout, charts, formatting and images are not text and are left out.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const OFFICE_EXT = new Set(['.docx', '.xlsx', '.pptx']);
export const isOfficeFile = (p) => OFFICE_EXT.has(path.extname(String(p || '')).toLowerCase());

// Map entry name -> Buffer, from the central directory.
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a ZIP file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged ZIP central directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (buf.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    if (method === 0) out.set(name, data);
    else if (method === 8) out.set(name, zlib.inflateRawSync(data));
  }
  return out;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function unxml(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENT[e] ?? m;
  });
}

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? unxml(m[1]) : null;
};

// Paragraph texts of a WordprocessingML or DrawingML part. `p`, `t`: tag names with prefix.
function paragraphs(xml, p, t) {
  const out = [];
  const re = new RegExp(`<${p}(?:\\s[^>]*)?>([\\s\\S]*?)</${p}>|<${p}(?:\\s[^>]*)?/>`, 'g');
  for (const m of xml.matchAll(re)) {
    const body = m[1] || '';
    let line = '';
    const tok = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>|<(?:w:tab|a:tab)\\b[^>]*/>|<(?:w:br|a:br|w:cr)\\b[^>]*/?>`, 'g');
    for (const x of body.matchAll(tok)) {
      if (x[1] !== undefined) line += unxml(x[1]);
      else if (/tab/.test(x[0])) line += '\t';
      else line += '\n';
    }
    out.push(line);
  }
  return out;
}

// The .docx body as plugins before 0.23.0 read it. Kept so a mark made then still checks: a moved
// paragraph's old place (w:moveFrom) was read too, and a text box cut its paragraph short.
function docxTextLegacy(xml) {
  return paragraphs(xml, 'w:p', 'w:t').join('\n');
}

// The .docx body since plugin 0.23.0 (December 17, 2026, Karl Wirth): the old place of a moved
// paragraph (w:moveFrom) is left out, as a deletion is, and the text of a text box
// (w:txbxContent) is read as its own paragraphs right after the paragraph that holds it, so the
// text after the box is kept. The VML copy of a text box (mc:Fallback) is left out, so its text
// is read once.
const TXBX = /<w:txbxContent(?:\s[^>]*)?>((?:(?!<w:txbxContent[\s>])[\s\S])*?)<\/w:txbxContent>/;
function docxTextCurrent(xml) {
  let body = xml.replace(/<mc:Fallback(?:\s[^>]*)?>[\s\S]*?<\/mc:Fallback>/g, '').replace(/<w:moveFrom(?=[\s>])[^>]*>[\s\S]*?<\/w:moveFrom>/g, '');
  // Innermost text boxes first: each becomes a marker that stands for its own paragraphs.
  const boxes = [];
  for (let m = body.match(TXBX); m; m = body.match(TXBX)) {
    boxes.push(m[1]);
    body = body.slice(0, m.index) + `<w:txbxRef n="${boxes.length - 1}"/>` + body.slice(m.index + m[0].length);
  }
  const lines = (part) => {
    const out = [];
    for (const m of part.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g)) {
      const inner = m[1] || '';
      out.push(paragraphs(`<w:p>${inner.replace(/<w:txbxRef n="\d+"\/>/g, '')}</w:p>`, 'w:p', 'w:t')[0]);
      for (const r of inner.matchAll(/<w:txbxRef n="(\d+)"\/>/g)) out.push(...lines(boxes[Number(r[1])]));
    }
    return out;
  };
  return lines(body).join('\n');
}

function docxXml(z) {
  const xml = z.get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('no word/document.xml in this .docx');
  return xml;
}

function docxText(z) {
  return docxTextCurrent(docxXml(z));
}

// Targets of a relationships part, by id, resolved against `baseDir`.
function rels(z, relPath, baseDir) {
  const xml = z.get(relPath)?.toString('utf8') || '';
  const map = new Map();
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    let target = attr(m[0], 'Target');
    if (!id || !target) continue;
    target = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(baseDir, target));
    map.set(id, target);
  }
  return map;
}

// A shared formula moved from its anchor cell to another cell, as Excel fills it: every relative
// row and column moves by the same offset; "$" parts, text in quotes and function names stay.
function colNum(s) {
  let n = 0;
  for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}
function colName(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
function cellXY(ref) {
  const m = /^([A-Za-z]{1,3})(\d+)$/.exec(ref || '');
  return m ? { c: colNum(m[1]), r: Number(m[2]) } : null;
}
export function shiftFormula(formula, dr, dc) {
  return String(formula)
    .split(/("(?:[^"]|"")*")/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/(^|[^A-Za-z0-9_.$!])(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/g, (m, pre, ca, col, ra, row) => {
            const c = ca ? colNum(col) : colNum(col) + dc;
            const r = ra ? Number(row) : Number(row) + dr;
            if (c < 1 || r < 1 || colNum(col) > 16384) return m;
            return `${pre}${ca}${ca ? col.toUpperCase() : colName(c)}${ra}${r}`;
          })
        // a sheet-qualified reference (Sheet1!A1) moves too
        .replace(/(!)(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/g, (m, bang, ca, col, ra, row) => `${bang}${ca}${ca ? col.toUpperCase() : colName(colNum(col) + dc)}${ra}${ra ? Number(row) : Number(row) + dr}`),
    )
    .join('');
}

// rebuild: give cells of a shared formula their own formula (plugin 0.26.0 and later). Without it
// the .xlsx reads as plugins before 0.26.0 read it, kept so a mark made then still checks.
function xlsxText(z, { rebuild = true } = {}) {
  const shared = [];
  const sst = z.get('xl/sharedStrings.xml')?.toString('utf8') || '';
  for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push([...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => unxml(x[1])).join(''));
  }
  const wb = z.get('xl/workbook.xml')?.toString('utf8');
  if (!wb) throw new Error('no xl/workbook.xml in this .xlsx');
  const r = rels(z, 'xl/_rels/workbook.xml.rels', 'xl');
  const out = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name') || '';
    const target = r.get(attr(m[0], 'r:id'));
    const xml = target ? z.get(target)?.toString('utf8') : null;
    out.push(`## Sheet: ${name}`);
    if (!xml) continue;
    const sharedF = new Map(); // si -> {formula, at}
    for (const c of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = `<c${c[1]}>`;
      const ref = attr(tag, 'r') || '';
      const type = attr(tag, 't');
      const body = c[2] || '';
      let f = body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
      if (rebuild) {
        const ft = body.match(/<f\b[^>]*?(?:\/>|>)/)?.[0];
        if (ft && attr(ft, 't') === 'shared' && attr(ft, 'si') !== null) {
          const si = attr(ft, 'si');
          if (f && f[1].trim()) sharedF.set(si, { formula: unxml(f[1]), at: cellXY(ref) });
          else {
            const base = sharedF.get(si);
            const here = cellXY(ref);
            if (base && base.at && here) f = [null, shiftFormula(base.formula, here.r - base.at.r, here.c - base.at.c), true];
          }
        }
      }
      const v = body.match(/<v>([\s\S]*?)<\/v>/);
      let value = v ? unxml(v[1]) : '';
      if (type === 's' && v) value = shared[Number(v[1])] ?? '';
      else if (type === 'inlineStr') value = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => unxml(x[1])).join('');
      else if (type === 'b' && v) value = v[1] === '1' ? 'TRUE' : 'FALSE';
      if (!f && value === '') continue;
      out.push(f ? `${ref}\t=${f[2] ? f[1] : unxml(f[1])}\t${value}` : `${ref}\t${value}`);
    }
  }
  return out.join('\n');
}

function pptxText(z) {
  const pres = z.get('ppt/presentation.xml')?.toString('utf8');
  if (!pres) throw new Error('no ppt/presentation.xml in this .pptx');
  const r = rels(z, 'ppt/_rels/presentation.xml.rels', 'ppt');
  const out = [];
  let n = 0;
  for (const m of pres.matchAll(/<p:sldId\b[^>]*>/g)) {
    const target = r.get(attr(m[0], 'r:id'));
    const xml = target ? z.get(target)?.toString('utf8') : null;
    out.push(`## Slide ${++n}`);
    if (xml) out.push(...paragraphs(xml, 'a:p', 'a:t').filter((l) => l.trim()));
  }
  return out.join('\n');
}

export function officeText(file) {
  const ext = path.extname(file).toLowerCase();
  const z = readZip(fs.readFileSync(file));
  if (ext === '.docx') return docxText(z);
  if (ext === '.xlsx') return xlsxText(z);
  if (ext === '.pptx') return pptxText(z);
  throw new Error(`not an Office file: ${file}`);
}

// Comments in a .docx, .xlsx or .pptx and speaker notes in a .pptx (December 17, 2026, Karl Wirth: "evidence for
// the scorer only"). They are never part of the extracted text or the hash. Each is
// { kind: 'comment' | 'note', text, anchor (the commented words, for a comment), slide (for a
// note) }. The author and date in the file are not read: anyone can type them.
// Excel notes and threaded comments (xl/comments*.xml, xl/threadedComments/*) and PowerPoint
// comments (ppt/comments/*, the older comment*.xml and the newer modernComment_*.xml) were added
// for plugin 0.26.0. An Excel comment names its cell (`cell`); a threaded comment also has a
// note copy in xl/comments*.xml for older Excel versions ("[Threaded comment] ..."), which is skipped
// so each is read once.
export const NOTE_ANCHOR_MAX = 300;
const partsIn = (z, re) => [...z.keys()].filter((k) => re.test(k)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
function xlsxComments(z) {
  const out = [];
  const threaded = new Set();
  for (const k of partsIn(z, /^xl\/threadedComments\/[^/]+\.xml$/)) {
    const xml = z.get(k).toString('utf8');
    for (const m of xml.matchAll(/<threadedComment\b([^>]*)>([\s\S]*?)<\/threadedComment>/g)) {
      const t = m[2].match(/<text(?:\s[^>]*)?>([\s\S]*?)<\/text>/);
      const text = t ? unxml(t[1]).trim() : '';
      const ref = attr(`<x${m[1]}>`, 'ref') || '';
      if (ref) threaded.add(`${k}\0${ref}`);
      if (text) out.push({ kind: 'comment', text, anchor: '', ...(ref ? { cell: ref } : {}) });
    }
  }
  const anyThreaded = threaded.size > 0;
  for (const k of partsIn(z, /^xl\/comments[^/]*\.xml$/)) {
    const xml = z.get(k).toString('utf8');
    for (const m of xml.matchAll(/<comment\b([^>]*)>([\s\S]*?)<\/comment>/g)) {
      const text = [...m[2].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => unxml(x[1])).join('').trim();
      if (!text) continue;
      if (anyThreaded && /^\[Threaded comment\]/i.test(text)) continue;
      const ref = attr(`<x${m[1]}>`, 'ref') || '';
      out.push({ kind: 'comment', text, anchor: '', ...(ref ? { cell: ref } : {}) });
    }
  }
  return out;
}
function pptxComments(z) {
  const out = [];
  for (const k of partsIn(z, /^ppt\/comments\/[^/]+\.xml$/)) {
    const xml = z.get(k).toString('utf8');
    if (/modernComment/i.test(k)) {
      // <p188:cm> holds <p188:txBody> with DrawingML paragraphs; its replies (<p188:reply>) too.
      for (const m of xml.matchAll(/<(\w+:)?txBody(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?txBody>/g)) {
        const text = paragraphs(m[2], 'a:p', 'a:t').join('\n').trim();
        if (text) out.push({ kind: 'comment', text, anchor: '' });
      }
    } else {
      for (const m of xml.matchAll(/<p:text(?:\s[^>]*)?>([\s\S]*?)<\/p:text>/g)) {
        const text = unxml(m[1]).trim();
        if (text) out.push({ kind: 'comment', text, anchor: '' });
      }
    }
  }
  return out;
}
export function officeNotes(file) {
  const ext = path.extname(file).toLowerCase();
  if (!OFFICE_EXT.has(ext)) return [];
  const z = readZip(fs.readFileSync(file));
  if (ext === '.xlsx') return xlsxComments(z);
  const out = [];
  if (ext === '.docx') {
    const doc = z.get('word/document.xml')?.toString('utf8') || '';
    const xml = z.get('word/comments.xml')?.toString('utf8') || '';
    for (const m of xml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/g)) {
      const text = paragraphs(m[2], 'w:p', 'w:t').join('\n').trim();
      if (!text) continue;
      const id = attr(`<x${m[1]}>`, 'w:id');
      let anchor = '';
      if (id !== null) {
        const esc = id.replace(/[^\w-]/g, '');
        const a = doc.match(new RegExp(`<w:commentRangeStart\\b[^>]*w:id="${esc}"[^>]*/>([\\s\\S]*?)<w:commentRangeEnd\\b[^>]*w:id="${esc}"`));
        if (a) anchor = [...a[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((x) => unxml(x[1])).join('').trim();
      }
      out.push({ kind: 'comment', text, anchor: anchor.length > NOTE_ANCHOR_MAX ? anchor.slice(0, NOTE_ANCHOR_MAX) + '…' : anchor });
    }
  } else {
    const pres = z.get('ppt/presentation.xml')?.toString('utf8') || '';
    const r = rels(z, 'ppt/_rels/presentation.xml.rels', 'ppt');
    let n = 0;
    for (const m of pres.matchAll(/<p:sldId\b[^>]*>/g)) {
      n++;
      const slide = r.get(attr(m[0], 'r:id'));
      if (!slide) continue;
      const sr = rels(z, path.posix.join(path.posix.dirname(slide), '_rels', `${path.posix.basename(slide)}.rels`), path.posix.dirname(slide));
      const notes = [...sr.values()].find((t) => /notesSlides\/[^/]+\.xml$/.test(t));
      const xml = notes ? z.get(notes)?.toString('utf8') : null;
      if (!xml) continue;
      // The slide number placeholder holds only a number: not a note.
      const text = paragraphs(xml, 'a:p', 'a:t').filter((l) => l.trim() && !/^\d+$/.test(l.trim())).join('\n').trim();
      if (text) out.push({ kind: 'note', text, slide: n });
    }
    out.push(...pptxComments(z));
  }
  return out;
}

// Every text an Office file has been read as, the current extraction first. A re-check of a mark
// tries them in order, so a mark made before the .docx or .xlsx extraction changed still checks
// (decided by Karl Wirth, December 17, 2026). .pptx has no older form.
export function officeTextVariants(file) {
  const ext = path.extname(file).toLowerCase();
  const z = readZip(fs.readFileSync(file));
  if (ext === '.xlsx') return [...new Set([xlsxText(z), xlsxText(z, { rebuild: false })])];
  if (ext !== '.docx') return [officeText(file)];
  const xml = docxXml(z);
  return [...new Set([docxTextCurrent(xml), docxTextLegacy(xml)])];
}

// Text of an exported artifact: Office files are extracted, anything else is read as UTF-8 with
// a leading byte order mark removed (Google's plain-text export starts with one).
export function exportText(file) {
  if (isOfficeFile(file)) return officeText(file);
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}
