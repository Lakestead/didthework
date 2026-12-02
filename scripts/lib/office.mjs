// Text of Office files (.docx, .xlsx, .pptx) for the artifact hash and the scorer, with no
// dependencies: a small ZIP reader (stored and deflated entries) and plain XML scanning.
//
// What is extracted:
// - .docx: the body (word/document.xml), one line per paragraph, tabs and line breaks kept.
//   Headers and footers are left out, so a mark placed in the footer never changes the hash.
// - .xlsx: per sheet, in workbook order, "## Sheet: <name>" and one line per non-empty cell:
//   "<ref>\t<value>", or "<ref>\t=<formula>\t<value>" when the cell has a formula.
// - .pptx: per slide, in presentation order, "## Slide <n>" and one line per paragraph.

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

function docxText(z) {
  const xml = z.get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('no word/document.xml in this .docx');
  return paragraphs(xml, 'w:p', 'w:t').join('\n');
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

function xlsxText(z) {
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
    for (const c of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = `<c${c[1]}>`;
      const ref = attr(tag, 'r') || '';
      const type = attr(tag, 't');
      const body = c[2] || '';
      const f = body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
      const v = body.match(/<v>([\s\S]*?)<\/v>/);
      let value = v ? unxml(v[1]) : '';
      if (type === 's' && v) value = shared[Number(v[1])] ?? '';
      else if (type === 'inlineStr') value = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => unxml(x[1])).join('');
      else if (type === 'b' && v) value = v[1] === '1' ? 'TRUE' : 'FALSE';
      if (!f && value === '') continue;
      out.push(f ? `${ref}\t=${unxml(f[1])}\t${value}` : `${ref}\t${value}`);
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

// Text of an exported artifact: Office files are extracted, anything else is read as UTF-8 with
// a leading byte order mark removed (Google's plain-text export starts with one).
export function exportText(file) {
  if (isOfficeFile(file)) return officeText(file);
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}
