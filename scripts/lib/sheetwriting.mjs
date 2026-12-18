// Writing in a Google Sheet, measured cell by cell (decided by Karl Wirth, December 17, 2026).
// Since plugin 0.26.0 an Excel workbook is measured the same way, both a Microsoft 365 file the
// agent wrote through a connector (Softeria's update-excel-range and get-excel-range, whose input
// names the cells by `address` and puts the grid in `body`) and a local .xlsx, whose snapshots
// (officesnap.mjs) stand in for writes and reads. A write that sends a cell the value it already
// had (the agent re-sending what it read) leaves that cell's credit as it was, as a
// whole-document write does in appwriting.mjs.
//
// A sheet is cells, not running text, so the five-word runs appwriting.mjs traces find little in
// it. Instead each cell of the final export is credited by what the session shows about that cell:
// - The agent wrote it (a connector call with a range and values): the AI's, unless the person
//   had given that value first in a message (a number or phrase the agent only carried in).
// - A later read shows it changed with no agent write in between: the person's, unless the
//   typing-speed or revision checks in evidence.mjs refused that read (then nobody's).
// - It differs from the last thing the session saw and the checks after the last read passed
//   (dtw.mjs lastReadAddsOk): the person's. Otherwise unknown.
// - Never seen in the session: unknown.
// Formulas count by their formula text, since reads return computed values; a cell holding a
// formula the agent wrote stays the agent's when a read shows only its result.
// Each cell weighs its characters, as text does elsewhere. Numbers are compared loosely ($12,
// 12.00 and 12 are the same value).

import { TRACE_MIN } from './appwriting.mjs';

// "A1" -> {col: 0, row: 0}
function cellPos(ref) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(String(ref).trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) - 1 };
}
function refOf(col, row) {
  let s = '';
  let c = col + 1;
  while (c > 0) {
    const r = (c - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s + (row + 1);
}

// "Sheet1!B2:C4" -> {sheet: 'Sheet1', col, row} (the top left cell); a bare sheet name or a
// whole column starts at A1 or at that column's row 1.
export function rangeStart(range) {
  let s = String(range || '').trim();
  let sheet = null;
  const bang = s.lastIndexOf('!');
  if (bang >= 0) {
    sheet = s.slice(0, bang).replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
    s = s.slice(bang + 1);
  }
  const first = s.split(':')[0];
  const pos = cellPos(first);
  if (pos) return { sheet, ...pos };
  const colOnly = /^\$?([A-Za-z]{1,3})$/.exec(first);
  if (colOnly) return { sheet, ...cellPos(colOnly[1] + '1') };
  const rowOnly = /^\$?(\d+)$/.exec(first);
  if (rowOnly) return { sheet, col: 0, row: Number(rowOnly[1]) - 1 };
  if (bang < 0 && first && !/\d/.test(first)) return { sheet: first.replace(/^'(.*)'$/, '$1'), col: 0, row: 0 };
  return { sheet, col: 0, row: 0 };
}

// The area a range covers: {sheet, c0, r0, c1, r1}, open ends as Infinity ("Budget", "A:B").
export function rangeBox(range) {
  const start = rangeStart(range);
  let s = String(range || '').trim();
  const bang = s.lastIndexOf('!');
  const hasSheetOnly = bang < 0 && !/\d/.test(s) && !/:/.test(s) && !/^\$?[A-Za-z]{1,3}$/.test(s);
  if (bang >= 0) s = s.slice(bang + 1);
  if (hasSheetOnly || !s) return { sheet: start.sheet, c0: 0, r0: 0, c1: Infinity, r1: Infinity };
  const [, end] = s.split(':');
  if (end === undefined) return { sheet: start.sheet, c0: start.col, r0: start.row, c1: start.col, r1: start.row };
  const e = cellPos(end);
  if (e) return { sheet: start.sheet, c0: start.col, r0: start.row, c1: e.col, r1: e.row };
  const col = /^\$?([A-Za-z]{1,3})$/.exec(end);
  if (col) return { sheet: start.sheet, c0: start.col, r0: start.row, c1: cellPos(col[1] + '1').col, r1: Infinity };
  return { sheet: start.sheet, c0: start.col, r0: start.row, c1: Infinity, r1: Infinity };
}
const inBox = (box, sheet, ref) => {
  const p = cellPos(ref);
  // (Open ends come back from the saved timeline as null: JSON has no Infinity.)
  const hi = (v) => (v === null || v === undefined ? Infinity : v);
  return !!(box && p && box.sheet === sheet && p.col >= box.c0 && p.col <= hi(box.c1) && p.row >= box.r0 && p.row <= hi(box.r1));
};

function grid(values) {
  let v = values;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(v)) return null;
  if (v.every((r) => !Array.isArray(r))) v = [v];
  return v.map((r) => (Array.isArray(r) ? r : [r]));
}

// formulas: an optional grid of the same shape (Microsoft Graph's `formulas`); a cell whose
// formula starts with "=" is given as its formula.
function cellsAt(range, values, formulas = null) {
  const g = grid(values);
  if (!g) return null;
  const fg = formulas ? grid(formulas) : null;
  const start = rangeStart(range);
  const cells = [];
  g.forEach((r, i) =>
    r.forEach((v, j) => {
      const f = fg?.[i]?.[j];
      if (typeof f === 'string' && f.startsWith('=')) v = f;
      if (v === null || v === undefined) return;
      cells.push({ sheet: start.sheet, ref: refOf(start.col + j, start.row + i), value: String(v) });
    }),
  );
  return cells;
}

// A worksheet named by its Graph id ("{00000000-0001-0000-0000-000000000000}") is not its name.
const SHEET_ID = /^\{?[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27}\}?$/;
const SHEET_KEYS = ['sheet', 'sheet_name', 'sheetName', 'worksheet', 'worksheet_name', 'worksheetName', 'worksheet-id', 'worksheetId', 'worksheet_id', 'workbookWorksheet-id', 'workbookWorksheetId'];

// The cells a connector call writes: {range|range_name|a1_notation, values} or a batch of them
// (data: [{range, values}]). Returns [] when the call names no cells.
// resultText: the call's result. Microsoft Graph answers a range write with the range, whose
// `address` names the sheet ("Fees!A1:B2") when the input named it only by id.
export function writeCells(input, resultText = null) {
  if (!input || typeof input !== 'object') return [];
  const out = [];
  const one = (o) => {
    if (!o || typeof o !== 'object') return;
    let body = o.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = null;
      }
    }
    const b = body && typeof body === 'object' ? body : {};
    let range = o.range_name ?? o.range ?? o.rangeName ?? o.a1_notation ?? o.a1Notation ?? o.address ?? b.address;
    // Some servers send the grid as `data` and name the sheet in its own field.
    const values = o.values ?? b.values ?? o.value_range?.values ?? o.valueRange?.values ?? (Array.isArray(o.data) && Array.isArray(o.data[0]) ? o.data : undefined);
    const formulas = o.formulas ?? b.formulas ?? null;
    let sheet = SHEET_KEYS.map((k) => o[k]).find((x) => typeof x === 'string');
    if (sheet && SHEET_ID.test(sheet)) sheet = undefined;
    if (typeof range === 'string' && typeof sheet === 'string' && !range.includes('!')) range = `'${sheet.replace(/'/g, "''")}'!${range}`;
    if (typeof range === 'string' && !range.includes('!') && resultText) {
      try {
        const addr = JSON.parse(String(resultText))?.address;
        if (typeof addr === 'string' && addr.includes('!')) range = addr;
      } catch {
        // not JSON
      }
    }
    if (range !== undefined && (values !== undefined || formulas)) {
      const c = cellsAt(range, values ?? formulas, values !== undefined ? formulas : null);
      if (c) out.push(...c);
    }
  };
  one(input);
  for (const k of ['data', 'value_ranges', 'valueRanges', 'updates']) {
    let d = input[k];
    if (typeof d === 'string') {
      try {
        d = JSON.parse(d);
      } catch {
        d = null;
      }
    }
    if (Array.isArray(d)) d.forEach(one);
  }
  return out;
}

// The cells a read returns: workspace-mcp text ("... range 'Sheet1!A1:C3' ...\nRow  1: ['a', 'b']"),
// or JSON with {range, values}. Returns null when the result is not a cell read.
export function readCells(text, input = {}) {
  const s = String(text ?? '');
  try {
    const j = JSON.parse(s);
    const o = j && typeof j === 'object' ? j.result && typeof j.result === 'object' ? j.result : j : null;
    if (o && Array.isArray(o.values)) {
      // Microsoft Graph names the range `address` and gives the formulas beside the values.
      const range = o.range ?? o.address ?? input.range_name ?? input.range ?? input.address ?? 'A1';
      const cells = cellsAt(range, o.values, Array.isArray(o.formulas) ? o.formulas : null);
      if (cells) {
        cells.box = rangeBox(range);
        if (Array.isArray(o.formulas)) cells.formulas = true;
      }
      return cells;
    }
    if (j && typeof j.result === 'string') return readCells(j.result, input);
  } catch {
    // text
  }
  const rows = [...s.matchAll(/^\s*Row\s+(\d+):\s*(\[.*\])\s*$/gm)];
  if (!rows.length) return null;
  const named = /range\s+['"]?([^'"\n]+?)['"]?(?:\s+in\b|:(?=\s|$)|\n|$)/im.exec(s)?.[1];
  const start = rangeStart(named ?? input.range_name ?? input.range ?? 'A1');
  const cells = [];
  cells.box = rangeBox(named ?? input.range_name ?? input.range ?? 'A1');
  for (const m of rows) {
    const i = Number(m[1]) - 1;
    let vals;
    try {
      vals = JSON.parse(m[2].replace(/'((?:[^'\\]|\\.)*)'/g, (_, x) => JSON.stringify(x.replace(/\\'/g, "'"))));
    } catch {
      continue;
    }
    vals.forEach((v, j) => {
      if (v === null || v === '') return;
      cells.push({ sheet: start.sheet, ref: refOf(start.col + j, start.row + i), value: String(v) });
    });
  }
  return cells;
}

// The final export (office.mjs xlsx text): Map "sheet!REF" -> {formula, value}, and the sheet order.
export function exportCells(text) {
  const cells = new Map();
  const sheets = [];
  let sheet = '';
  for (const line of String(text || '').split('\n')) {
    const h = /^## Sheet: (.*)$/.exec(line);
    if (h) {
      sheet = h[1];
      sheets.push(sheet);
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 2 || !cellPos(parts[0])) continue;
    if (parts.length >= 3 && parts[1].startsWith('=')) cells.set(`${sheet}!${parts[0]}`, { formula: parts[1], value: parts.slice(2).join('\t') });
    else cells.set(`${sheet}!${parts[0]}`, { formula: null, value: parts.slice(1).join('\t') });
  }
  return { cells, sheets };
}

const num = (s) => {
  const t = String(s).trim().replace(/[$€£¥,\s]/g, '').replace(/%$/, '');
  return t !== '' && /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t) ? Number(t) : null;
};
export function sameValue(a, b) {
  const x = String(a ?? '').trim();
  const y = String(b ?? '').trim();
  if (x === y) return true;
  if (x.startsWith('=') || y.startsWith('=')) return x.replace(/\s+/g, '').toUpperCase() === y.replace(/\s+/g, '').toUpperCase();
  const nx = num(x);
  const ny = num(y);
  if (nx !== null && ny !== null) return Math.abs(nx - ny) < 1e-9 * Math.max(1, Math.abs(nx));
  return x.toLowerCase() === y.toLowerCase();
}

// A value the person gave first: the cell's text appears in an earlier person message as whole
// words, or as the same number. Single characters and lone small numbers do not count.
function dictatedBy(value, persons, t) {
  const v = String(value).trim();
  if (!v || v.startsWith('=')) return false;
  const n = num(v);
  if (n === null && v.length < 3) return false;
  if (n !== null && String(Math.abs(n)).replace('.', '').length < 2) return false;
  const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'iu');
  return persons.some((p) => (p.t === undefined || !(p.t > t)) && (re.test(p.text) || (n !== null && (p.text.match(/[-+]?\$?\d[\d,]*\.?\d*/g) || []).some((w) => num(w) === n))));
}

// writes: [{t, cells}], reads: [{t, cells, blocked, formulas, whole}] in any order (formulas: the
// read shows formula text; whole: it shows every cell, as a local snapshot does). finalText: the xlsx export text.
// persons: [{t, text}]. afterLastReadOk: false when dtw.mjs found another account's revision (or
// an implausible typing speed) after the last read.
export function attributeSheet({ finalText, writes = [], reads = [], persons = [], afterLastReadOk = true }) {
  const { cells: final, sheets } = exportCells(finalText);
  const key = (c) => `${c.sheet ?? sheets[0] ?? ''}!${c.ref}`;
  const state = new Map(); // key -> {who, value, t}
  const steps = [...writes.map((w) => ({ ...w, write: true })), ...reads.map((r) => ({ ...r, write: false }))].sort((a, b) => a.t - b.t || (a.write ? -1 : 1));
  for (const st of steps) {
    for (const c of st.cells || []) {
      const k = key(c);
      const was = state.get(k);
      if (st.write) {
        // A cell sent the value it already had keeps its credit (plugin 0.26.0).
        if (was && sameValue(was.value, c.value)) continue;
        state.set(k, { who: dictatedBy(c.value, persons, st.t) ? 'person' : 'ai', value: c.value, t: st.t });
        continue;
      }
      if (!was) state.set(k, { who: 'unknown', value: c.value, t: st.t });
      // A read shows the formula's result, unless it shows formulas (a snapshot, a Graph read).
      else if (was.value.startsWith('=') && !st.formulas) continue;
      else if (!sameValue(was.value, c.value)) state.set(k, { who: st.blocked ? 'unknown' : 'person', value: c.value, t: st.t });
    }
  }
  // The last read after the last write: a cell it covered but did not show was empty then, so
  // text there now was added after it.
  const lastWrite = Math.max(-Infinity, ...writes.map((w) => w.t));
  const lastRead = reads.filter((r) => r.t >= lastWrite).sort((a, b) => b.t - a.t)[0];
  const lastBox = lastRead?.box ? { ...lastRead.box, sheet: lastRead.box.sheet ?? sheets[0] ?? '' } : null;
  const late = [];
  const drafting = { person: 0, ai: 0, unknown: 0 };
  let total = 0;
  const cellsBy = { person: 0, ai: 0, unknown: 0 };
  for (const [k, cell] of final) {
    const content = cell.formula ?? cell.value;
    const len = content.length;
    if (!len) continue;
    total += len;
    const s = state.get(k);
    let who = 'unknown';
    const [sheet, ref] = [k.slice(0, k.lastIndexOf('!')), k.slice(k.lastIndexOf('!') + 1)];
    if (s) {
      if (sameValue(s.value, content) || (cell.formula === null && sameValue(s.value, cell.value)) || (s.value.startsWith('=') && cell.formula && sameValue(s.value, cell.formula))) who = s.who;
      else {
        who = afterLastReadOk ? 'person' : 'unknown';
        late.push(`${k}: ${content}`);
      }
    } else if (lastRead?.whole || inBox(lastBox, sheet, ref)) {
      who = afterLastReadOk ? 'person' : 'unknown';
      late.push(`${k}: ${content}`);
    }
    drafting[who] += len;
    cellsBy[who]++;
  }
  const traced = drafting.person + drafting.ai;
  const measured = total > 0 && traced >= TRACE_MIN * total;
  const reason = measured ? '' : total === 0 ? 'the sheet is empty' : `only ${Math.round((100 * traced) / total)}% of the cells can be traced to the agent or the person`;
  return { drafting, traced, total, measured, reason, cells: cellsBy, by: 'cell', late };
}
