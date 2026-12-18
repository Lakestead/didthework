// Excel and PowerPoint (Karl Wirth, December 17, 2026: every Microsoft document fix covers .xlsx and
// .pptx as well as .docx, for local files and Microsoft 365 connector files). A workbook is measured
// cell by cell; moved slides are a PERSON EDIT with no Writing credit; layout, charts, formatting and
// images are not text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseRef, classify, isTextRead } from '../scripts/lib/connector.mjs';
import { shellWrites } from '../scripts/lib/shell.mjs';
import { officeText, officeNotes, shiftFormula } from '../scripts/lib/office.mjs';
import { writeCells, readCells, attributeSheet } from '../scripts/lib/sheetwriting.mjs';
import { snapshotAfterShell, slideMoves } from '../scripts/lib/officesnap.mjs';
import { prepare, computeRun, officeMatchesHash } from '../scripts/dtw.mjs';
import { hashArtifact } from '../scripts/lib/score.mjs';
import { tmpdir, zipEntries } from './helpers.mjs';

const ID = '01ABCDEFGHIJKLMNOPQRSTUVWXYZ2345';
const MS = (t) => `mcp__ms365__${t}`;
const OUT = { items: [], rounds: [], key_claims: [], understanding: [] };

// ---------- builders ----------

// sheets: [[name, {ref: value | {f, v}}, attrs?]]
function xlsx(sheets, extra = {}) {
  const e = {
    'xl/workbook.xml': `<workbook><sheets>${sheets.map(([n, , a = ''], i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"${a}/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
  };
  sheets.forEach(([, cells], i) => {
    const cs = Object.entries(cells).map(([ref, v]) => {
      if (v && typeof v === 'object') return `<c r="${ref}"${v.s ? ` s="${v.s}"` : ''}>${v.raw ?? `<f>${v.f}</f>`}<v>${v.v ?? ''}</v></c>`;
      return typeof v === 'number' ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
    });
    e[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData><row>${cs.join('')}</row></sheetData></worksheet>`;
  });
  return zipEntries({ ...e, ...extra });
}
// slides: [[paragraph, ...] | {paras, attrs, extra}]
function pptx(slides, extra = {}) {
  const e = {
    'ppt/presentation.xml': `<p:presentation><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships>${slides.map((_, i) => `<Relationship Id="rId${i + 2}" Target="slides/slide${i + 1}.xml"/>`).join('')}</Relationships>`,
  };
  slides.forEach((s, i) => {
    const o = Array.isArray(s) ? { paras: s } : s;
    e[`ppt/slides/slide${i + 1}.xml`] = `<p:sld${o.attrs || ''}>${o.extra || ''}${o.paras.map((p) => `<a:p><a:r><a:rPr b="${o.bold ? 1 : 0}"/><a:t>${p}</a:t></a:r></a:p>`).join('')}</p:sld>`;
  });
  return zipEntries({ ...e, ...extra });
}

const line = (o) => JSON.stringify(o);
const session = (sid, cwd, recs) => recs.map((r) => line({ sessionId: sid, cwd, ...r })).join('\n') + '\n';
const person = (t, text) => ({ type: 'user', timestamp: t, message: { role: 'user', content: text } });
const call = (t, id, name, input) => ({ type: 'assistant', timestamp: t, message: { id: `m${t}${id}`, role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] } });
const result = (t, id, text) => ({ type: 'user', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });

function withEnv(env, fn) {
  const old = {};
  for (const k of Object.keys(env)) {
    old[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}
function oneSession(sid, cwd, recs) {
  const root = tmpdir();
  const projects = path.join(root, 'projects');
  fs.mkdirSync(path.join(projects, '-w'), { recursive: true });
  fs.writeFileSync(path.join(projects, '-w', `${sid}.jsonl`), session(sid, cwd, recs));
  return { root, env: { DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') } };
}
const eventsOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
const chars = (s) => String(s).replace(/\s/g, '').length;

// A Microsoft 365 file stamped from an export (`exportBuf` is written as `name`).
function appRun(recs, name, exportBuf) {
  const { root, env } = oneSession('s', '/w', recs);
  const exp = path.join(root, name);
  fs.writeFileSync(exp, exportBuf);
  return withEnv(env, () => {
    const { dir, manifest } = prepare({ app: ID, appType: 'm365', textFile: exp });
    return { manifest, events: eventsOf(dir), res: computeRun(manifest.run_id, OUT) };
  });
}

// A local Office file with hook snapshots. steps: [{id, command, write: true|false, buf}] in order;
// each writes `buf` (or leaves the file) and stores the snapshot the hook would take. `after`: the
// file as the person leaves it before stamping.
function localRun(name, recs, steps, after) {
  const root = tmpdir();
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const f = path.join(work, name);
  const { env } = oneSession('sess-l', work, recs);
  return withEnv(env, () => {
    const t0 = Date.now();
    for (const st of steps) {
      fs.writeFileSync(f, st.buf);
      if (!st.write) {
        const old = new Date(t0 - 3600_000);
        fs.utimesSync(f, old, old);
      }
      const snaps = snapshotAfterShell({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: st.command }, session_id: 'sess-l', tool_use_id: st.id, cwd: work }, t0);
      assert.equal(snaps[0].write, st.write, st.id);
    }
    if (after) fs.writeFileSync(f, after);
    const { dir, manifest } = prepare({ file: f });
    return { f, manifest, events: eventsOf(dir), res: computeRun(manifest.run_id, OUT) };
  });
}

// ---------- 1. connector names and cell reads ----------

test('excel: Softeria\'s range tools are reads of the workbook\'s cells, and update-excel-range is a write', () => {
  const ref = parseRef(ID, 'm365');
  const u = (name, input) => ({ kind: 'tool_use', id: 'x', name: MS(name), input });
  const input = { 'driveItem-id': ID, 'workbookWorksheet-id': 'Fees', address: 'A1:B2' };
  for (const n of ['get-excel-range', 'get-excel-used-range', 'getExcelRange']) {
    assert.equal(classify(u(n, input), '', ref).role, 'read', n);
    assert.equal(isTextRead(u(n, input)), true, `${n} returns cell values`);
  }
  assert.equal(isTextRead(u('get-excel-range-format', input)), false);
  assert.equal(isTextRead(u('list-excel-worksheets', input)), false);
  assert.equal(classify(u('update-excel-range', { ...input, body: { values: [['Fee', 120]] } }), '', ref).role, 'write');
});

test('excel: cells are read from Softeria\'s input and Microsoft Graph\'s answer, formulas as formula text', () => {
  const w = writeCells({ 'driveItem-id': ID, 'workbookWorksheet-id': 'Fees', address: 'A1:B2', body: { values: [['Fee', 120], ['Total', 240]], formulas: [['', ''], ['', '=B1*2']] } });
  assert.deepEqual(w, [
    { sheet: 'Fees', ref: 'A1', value: 'Fee' },
    { sheet: 'Fees', ref: 'B1', value: '120' },
    { sheet: 'Fees', ref: 'A2', value: 'Total' },
    { sheet: 'Fees', ref: 'B2', value: '=B1*2' },
  ]);
  // a sheet named by its Graph id takes its name from the answer's address
  const byId = writeCells({ 'workbookWorksheet-id': '{00000000-0001-0000-0000-000000000000}', address: 'C3', body: { values: [['x']] } }, '{"address":"Fees!C3","values":[["x"]]}');
  assert.deepEqual(byId, [{ sheet: 'Fees', ref: 'C3', value: 'x' }]);
  const r = readCells('{"address":"Fees!A1:B2","values":[["Fee",120],["Total",240]],"formulas":[["Fee",120],["Total","=B1*2"]]}', {});
  assert.equal(r.formulas, true);
  assert.deepEqual(r.map((c) => `${c.sheet}!${c.ref}=${c.value}`), ['Fees!A1=Fee', 'Fees!B1=120', 'Fees!A2=Total', 'Fees!B2==B1*2']);
});

// ---------- 2. shell writers ----------

test('excel and powerpoint: openpyxl, python-pptx, pandoc, soffice and pptxgenjs writes name their file', () => {
  const w = (cmd) => shellWrites(cmd, '/w');
  const paths = (cmd) => w(cmd).writes.map((x) => x.path);
  assert.deepEqual(paths(`python3 -c "import openpyxl; wb = openpyxl.Workbook(); wb.save('fees.xlsx')"`), ['/w/fees.xlsx']);
  assert.deepEqual(paths(`python3 -c "from pptx import Presentation; prs = Presentation(); prs.save('deck.pptx')"`), ['/w/deck.pptx']);
  assert.deepEqual(paths('pandoc slides.md -o deck.pptx'), ['/w/deck.pptx']);
  assert.deepEqual(paths('soffice --headless --convert-to xlsx data.csv'), ['/w/data.xlsx']);
  assert.deepEqual(paths('soffice --headless --convert-to pptx --outdir out talk.odp'), ['/w/out/talk.pptx']);
  assert.deepEqual(paths(`node -e "const p = new pptxgen(); p.addSlide(); p.writeFile({ fileName: 'deck.pptx' })"`), ['/w/deck.pptx']);
  assert.equal(w(`node -e "p.writeFile({ fileName: 'deck.pptx' })"`).opaque, false);
  // reads stay reads
  assert.deepEqual(paths(`python3 -c "import openpyxl; print(openpyxl.load_workbook('fees.xlsx').active['A1'].value)"`), []);
});

// ---------- 3 and 4. Microsoft 365: hand edits after the last read, whole-range writes ----------

test('excel (Microsoft 365): cells are credited one by one; a cell changed between reads and one added after the last read are the person\'s', () => {
  const read = (cells) => JSON.stringify({ address: 'Fees!A1:B3', values: cells, formulas: cells });
  const { manifest, events, res } = appRun([
    person('2026-12-01T10:00:00Z', 'Fill in the fee table in my workbook'),
    call('2026-12-01T10:00:10Z', 'w1', MS('update-excel-range'), { 'driveItem-id': ID, 'workbookWorksheet-id': 'Fees', address: 'A1:B2', body: { values: [['Setup fee', 1500], ['Monthly support', 400]] } }),
    result('2026-12-01T10:00:11Z', 'w1', '{"address":"Fees!A1:B2"}'),
    call('2026-12-01T10:00:20Z', 'r1', MS('get-excel-range'), { 'driveItem-id': ID, 'workbookWorksheet-id': 'Fees', address: 'A1:B3' }),
    result('2026-12-01T10:00:21Z', 'r1', read([['Setup fee', 1500], ['Monthly support', 400], ['', '']])),
    person('2026-12-01T11:00:00Z', 'I changed one number, look again'),
    call('2026-12-01T11:00:20Z', 'r2', MS('get-excel-range'), { 'driveItem-id': ID, 'workbookWorksheet-id': 'Fees', address: 'A1:B3' }),
    result('2026-12-01T11:00:21Z', 'r2', read([['Setup fee', 1750], ['Monthly support', 400], ['', '']])),
  ], 'fees.xlsx', xlsx([['Fees', { A1: 'Setup fee', B1: 1750, A2: 'Monthly support', B2: 400, A3: 'Total', B3: { f: 'B1+B2', v: 2150 } }]]));
  const w = res.appWriting;
  assert.equal(w.by, 'cell');
  assert.deepEqual(w.cells, { person: 3, ai: 3, unknown: 0 });
  // a cell weighs its characters, spaces included
  assert.equal(w.drafting.person, '1750Total=B1+B2'.length);
  assert.equal(w.drafting.ai, 'Setup feeMonthly support400'.length);
  const edits = events.filter((e) => e.kind === 'person_edit');
  assert.equal(edits.length, 2);
  assert.match(edits[0].text, /Fees!B1\t1750/, 'the hand edit between reads shows the cell, not JSON');
  assert.doesNotMatch(edits[0].text, /[{}]/);
  assert.match(edits[1].text, /Fees!A3: Total/);
  assert.match(edits[1].text, /Fees!B3: =B1\+B2/, 'a formula the person added is the person\'s');
  assert.equal(manifest.measured, false);
});

test('excel (Microsoft 365): a write of the whole range the agent read counts as AI only for the cells it changed', () => {
  const values = [['Region', 'Target'], ['North', 120], ['South', 95], ['East', 130]];
  const { res } = appRun([
    person('2026-12-01T10:00:00Z', 'Fix the south target in my sheet, it should be higher'),
    call('2026-12-01T10:00:10Z', 'r1', MS('get-excel-used-range'), { 'driveItem-id': ID, 'workbookWorksheet-id': 'Plan' }),
    result('2026-12-01T10:00:11Z', 'r1', JSON.stringify({ address: 'Plan!A1:B4', values })),
    call('2026-12-01T10:00:20Z', 'w1', MS('update-excel-range'), { 'driveItem-id': ID, 'workbookWorksheet-id': 'Plan', address: 'A1:B4', body: { values: [values[0], values[1], ['South', 118], values[3]] } }),
    result('2026-12-01T10:00:21Z', 'w1', '{"address":"Plan!A1:B4"}'),
  ], 'plan.xlsx', xlsx([['Plan', { A1: 'Region', B1: 'Target', A2: 'North', B2: 120, A3: 'South', B3: 118, A4: 'East', B4: 130 }]]));
  assert.deepEqual(res.appWriting.cells, { person: 0, ai: 1, unknown: 7 });
  assert.equal(res.appWriting.drafting.ai, '118'.length);
  assert.equal(res.scores.doing, null, 'the person\'s cells stay unknown, so too little is traced');
});

test('powerpoint (Microsoft 365): text added to the deck after the agent\'s last read is a PERSON EDIT', () => {
  const AGENT = 'Our roadmap has three phases for the next two quarters of the year.';
  const HAND = 'Karl added the hiring plan for the support team by hand in PowerPoint.';
  const { events, res } = appRun([
    person('2026-12-01T10:00:00Z', 'Write the roadmap slide'),
    call('2026-12-01T10:00:10Z', 'w1', MS('upload-file-content'), { 'driveItem-id': ID, content: AGENT }),
    result('2026-12-01T10:00:11Z', 'w1', 'ok'),
    call('2026-12-01T10:00:20Z', 'r1', MS('get-drive-item-content'), { 'driveItem-id': ID }),
    result('2026-12-01T10:00:21Z', 'r1', `## Slide 1\n${AGENT}`),
  ], 'deck.pptx', pptx([[AGENT], [HAND]]));
  const ed = events.find((e) => e.kind === 'person_edit');
  assert.equal(ed.said, HAND);
  assert.equal(res.appWriting.drafting.ai, chars(AGENT));
  assert.equal(res.appWriting.drafting.person, chars(HAND));
});

// ---------- 5. extraction ----------

test('excel: a cell that shares a formula gets its own formula; hidden sheets and hidden slides stay in the text; an old mark still checks', () => {
  const d = tmpdir();
  const x = path.join(d, 's.xlsx');
  fs.writeFileSync(x, xlsx([
    ['Fees', { A1: 1, A2: 2, A3: 3, B1: { raw: '<f t="shared" ref="B1:B3" si="0">A1*2+$A$1</f>', v: 3 }, B2: { raw: '<f t="shared" si="0"/>', v: 5 }, B3: { raw: '<f t="shared" si="0"/>', v: 7 } }],
    ['Secret', { A1: 'hidden text' }, ' state="hidden"'],
  ]));
  const text = officeText(x);
  assert.equal(text, '## Sheet: Fees\nA1\t1\nA2\t2\nA3\t3\nB1\t=A1*2+$A$1\t3\nB2\t=A2*2+$A$1\t5\nB3\t=A3*2+$A$1\t7\n## Sheet: Secret\nA1\thidden text');
  assert.equal(shiftFormula('SUM(A1:A3)+LOG10(B2)+"A1"', 1, 1), 'SUM(B2:B4)+LOG10(C3)+"A1"');
  // a mark made before 0.26.0 hashed B2 and B3 as plain values
  const old = text.replace('B2\t=A2*2+$A$1\t5', 'B2\t5').replace('B3\t=A3*2+$A$1\t7', 'B3\t7');
  assert.equal(officeMatchesHash(x, hashArtifact(old)), true);
  assert.equal(officeMatchesHash(x, hashArtifact(text)), true);
  assert.equal(officeMatchesHash(x, hashArtifact('something else')), false);
  const p = path.join(d, 'd.pptx');
  fs.writeFileSync(p, pptx([['Shown'], { paras: ['Hidden slide'], attrs: ' show="0"' }]));
  assert.equal(officeText(p), '## Slide 1\nShown\n## Slide 2\nHidden slide');
});

// ---------- 6. not text ----------

test('excel and powerpoint: formatting, charts and images change no text, so they are no hand edit and earn nothing', () => {
  const d = tmpdir();
  const a = path.join(d, 'a.xlsx');
  const b = path.join(d, 'b.xlsx');
  fs.writeFileSync(a, xlsx([['S', { A1: 'Fee', B1: 10 }]]));
  fs.writeFileSync(b, xlsx([['S', { A1: 'Fee', B1: { raw: '', v: 10, s: 3 } }]], { 'xl/charts/chart1.xml': '<c:chartSpace><c:title><a:t>Fees</a:t></c:title></c:chartSpace>', 'xl/media/image1.png': 'png' }));
  assert.equal(officeText(a), officeText(b));
  const p = path.join(d, 'a.pptx');
  const q = path.join(d, 'b.pptx');
  fs.writeFileSync(p, pptx([['Title']]));
  fs.writeFileSync(q, pptx([{ paras: ['Title'], bold: true, extra: '<p:pic><a:blip r:embed="rId9"/></p:pic>' }], { 'ppt/media/image1.png': 'png' }));
  assert.equal(officeText(p), officeText(q));
});

// ---------- 7. review-only ----------

for (const [name, buf, cmd] of [
  ['fees.xlsx', () => xlsx([['S', { A1: 'Fee', B1: 10 }]]), `python3 -c "import openpyxl; print(openpyxl.load_workbook('fees.xlsx').active['A1'].value)"`],
  ['deck.pptx', () => pptx([['Roadmap'], ['Hiring']]), 'markitdown deck.pptx'],
]) {
  test(`${name.endsWith('xlsx') ? 'excel' : 'powerpoint'}: a local ${path.extname(name)} the agent only read can be stamped, with Writing n/a and Self-scored`, () => {
    const root = tmpdir();
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    const f = path.join(work, name);
    fs.writeFileSync(f, buf());
    const { env } = oneSession('sess-r', work, [
      person('2026-12-01T09:00:00Z', 'Review this file and tell me what is weak'),
      call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: cmd }),
      result('2026-12-01T09:00:21Z', 'b1', 'ok'),
    ]);
    withEnv(env, () => {
      const { manifest } = prepare({ file: f });
      assert.equal(manifest.review_only, true);
      const res = computeRun(manifest.run_id, OUT);
      assert.equal(res.scores.doing, null);
      assert.equal(res.payload.live.reason, 'No producing session.');
      assert.equal(res.payload.artifact_hash, hashArtifact(officeText(f)));
    });
  });
}

test('excel (Microsoft 365): a workbook the agent only read can be stamped, with Writing n/a', () => {
  const { manifest, res } = appRun([
    person('2026-12-01T10:00:00Z', 'Check my budget workbook'),
    call('2026-12-01T10:00:20Z', 'r1', MS('get-excel-used-range'), { 'driveItem-id': ID, 'workbookWorksheet-id': 'S' }),
    result('2026-12-01T10:00:21Z', 'r1', '{"address":"S!A1:B1","values":[["Fee",10]]}'),
  ], 'budget.xlsx', xlsx([['S', { A1: 'Fee', B1: 10 }]]));
  assert.equal(manifest.review_only, true);
  assert.equal(res.appWriting, null);
  assert.equal(res.scores.doing, null);
});

// ---------- 8. comments ----------

test('excel: notes and threaded comments are read once each, by cell; powerpoint: old and modern comments and speaker notes', () => {
  const d = tmpdir();
  const x = path.join(d, 'c.xlsx');
  fs.writeFileSync(x, xlsx([['S', { A1: 'Fee', B1: 10 }]], {
    'xl/comments1.xml': '<comments><commentList><comment ref="B1" authorId="0"><text><r><t>[Threaded comment] Is this monthly?</t></r></text></comment><comment ref="A1" authorId="1"><text><r><t>Use the client\'s word for it.</t></r></text></comment></commentList></comments>',
    'xl/threadedComments/threadedComment1.xml': '<ThreadedComments><threadedComment ref="B1" id="{1}"><text>Is this monthly? The client pays per week.</text></threadedComment></ThreadedComments>',
  }));
  assert.deepEqual(officeNotes(x), [
    { kind: 'comment', text: 'Is this monthly? The client pays per week.', anchor: '', cell: 'B1' },
    { kind: 'comment', text: 'Use the client\'s word for it.', anchor: '', cell: 'A1' },
  ]);
  const p = path.join(d, 'c.pptx');
  fs.writeFileSync(p, pptx([['Roadmap']], {
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="rId9" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
    'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>Say the hiring plan out loud.</a:t></a:r></a:p></p:notes>',
    'ppt/comments/comment1.xml': '<p:cmLst><p:cm authorId="0"><p:text>Move this after the budget slide.</p:text></p:cm></p:cmLst>',
    'ppt/comments/modernComment_100_1.xml': '<p188:cmLst><p188:cm id="{A}"><p188:txBody><a:p><a:r><a:t>Too many words here.</a:t></a:r></a:p></p188:txBody><p188:replyLst><p188:reply id="{B}"><p188:txBody><a:p><a:r><a:t>Cut the second line.</a:t></a:r></a:p></p188:txBody></p188:reply></p188:replyLst></p188:cm></p188:cmLst>',
  }));
  assert.deepEqual(officeNotes(p).map((n) => [n.kind, n.text]), [
    ['note', 'Say the hiring plan out loud.'],
    ['comment', 'Move this after the budget slide.'],
    ['comment', 'Too many words here.'],
    ['comment', 'Cut the second line.'],
  ]);
  assert.equal(officeText(p), '## Slide 1\nRoadmap', 'comments and notes stay out of the hash');
});

test('excel (local): the person\'s cell comments reach the scorer as PERSON COMMENT events naming the cell', () => {
  const write = `python3 -c "import openpyxl; wb = openpyxl.Workbook(); wb.save('fees.xlsx')"`;
  const { events, manifest } = localRun('fees.xlsx', [
    person('2026-12-01T09:00:00Z', 'Make the fee workbook'),
    call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: write }),
    result('2026-12-01T09:00:21Z', 'b1', ''),
  ], [{ id: 'b1', command: write, write: true, buf: xlsx([['S', { A1: 'Fee', B1: 10 }]]) }],
  xlsx([['S', { A1: 'Fee', B1: 10 }]], { 'xl/comments1.xml': '<comments><commentList><comment ref="B1"><text><r><t>This should be weekly, not monthly.</t></r></text></comment></commentList></comments>' }));
  const c = events.find((e) => e.kind === 'person_comment');
  assert.equal(c.said, 'This should be weekly, not monthly.');
  assert.match(c.text, /a comment on cell B1/);
  assert.equal(manifest.comments, 1);
});

// ---------- 9. local snapshots ----------

test('excel (local): with snapshots, cells the agent wrote are AI, and a value and a formula the person typed in Excel are the person\'s', () => {
  const write = `python3 -c "import openpyxl; wb = openpyxl.Workbook(); wb.save('fees.xlsx')"`;
  const read = `python3 -c "import openpyxl; print(openpyxl.load_workbook('fees.xlsx').active['A1'].value)"`;
  const { events, manifest, res } = localRun('fees.xlsx', [
    person('2026-12-01T09:00:00Z', 'Make the fee workbook'),
    call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: write }),
    result('2026-12-01T09:00:21Z', 'b1', ''),
    person('2026-12-01T10:00:00Z', 'I fixed a number, look again'),
    call('2026-12-01T10:00:20Z', 'b2', 'Bash', { command: read }),
    result('2026-12-01T10:00:21Z', 'b2', 'Setup fee'),
  ], [
    { id: 'b1', command: write, write: true, buf: xlsx([['Fees', { A1: 'Setup fee', B1: 1500, A2: 'Monthly support', B2: 400 }]]) },
    { id: 'b2', command: read, write: false, buf: xlsx([['Fees', { A1: 'Setup fee', B1: 1750, A2: 'Monthly support', B2: 400 }]]) },
  ], xlsx([['Fees', { A1: 'Setup fee', B1: 1750, A2: 'Monthly support', B2: 400, A3: 'Total', B3: { f: 'B1+B2', v: 2150 } }]]));
  assert.equal(manifest.snapshots, 2);
  assert.equal(res.appWriting.by, 'cell');
  assert.deepEqual(res.appWriting.cells, { person: 3, ai: 3, unknown: 0 });
  assert.equal(res.appWriting.drafting.person, '1750Total=B1+B2'.length);
  const edits = events.filter((e) => e.kind === 'person_edit');
  assert.equal(edits.length, 2);
  assert.match(edits[0].said, /B1\t1750/);
  assert.match(edits[1].said, /B3\t=B1\+B2\t2150/);
  assert.ok(res.scores.doing !== null, 'Writing is measured');
});

test('powerpoint (local): slides the person moved are a PERSON EDIT with no Writing credit, and new text on a slide is the person\'s', () => {
  const S1 = 'Our roadmap has three phases for the next two quarters of the year.';
  const S2 = 'The budget grows by a small amount each quarter until the launch.';
  const S3 = 'Hiring starts with two support engineers in the first phase of the plan.';
  const HAND = 'Karl added this line about the launch date to the budget slide by hand.';
  const write = `python3 -c "from pptx import Presentation; prs = Presentation(); prs.save('deck.pptx')"`;
  const read = 'markitdown deck.pptx';
  const { events, res } = localRun('deck.pptx', [
    person('2026-12-01T09:00:00Z', 'Make the roadmap deck'),
    call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: write }),
    result('2026-12-01T09:00:21Z', 'b1', ''),
    person('2026-12-01T10:00:00Z', 'I moved things around, look again'),
    call('2026-12-01T10:00:20Z', 'b2', 'Bash', { command: read }),
    result('2026-12-01T10:00:21Z', 'b2', 'ok'),
  ], [
    { id: 'b1', command: write, write: true, buf: pptx([[S1], [S2], [S3]]) },
    // the person moved the hiring slide first, and changed no text
    { id: 'b2', command: read, write: false, buf: pptx([[S3], [S1], [S2]]) },
  ], pptx([[S3], [S1], [S2, HAND]]));
  const edits = events.filter((e) => e.kind === 'person_edit');
  assert.equal(edits.length, 2);
  assert.equal(edits[0].moved, true);
  assert.match(edits[0].text, /moved slides/);
  assert.match(edits[0].text, /1\. Hiring starts/);
  assert.equal(edits[0].said, '', 'the slide text is the agent\'s, so nothing in a move is quotable as the person\'s');
  assert.equal(edits[1].said, HAND, 'after a move, only the new line shows as the person\'s');
  assert.deepEqual(res.appWriting.drafting, { person: chars(HAND), ai: chars(S1) + chars(S2) + chars(S3), unknown: 0 });
});

test('powerpoint: a move is found only when slides that kept their text come in another order', () => {
  assert.equal(slideMoves('## Slide 1\nA\n## Slide 2\nB', '## Slide 1\nA\n## Slide 2\nB\n## Slide 3\nC').moved, false);
  assert.equal(slideMoves('## Slide 1\nA\n## Slide 2\nB', '## Slide 1\nA2\n## Slide 2\nB').moved, false);
  const m = slideMoves('## Slide 1\nA\n## Slide 2\nB\n## Slide 3\nC', '## Slide 1\nC\n## Slide 2\nA\n## Slide 3\nB');
  assert.equal(m.moved, true);
  assert.equal(m.aligned, '## Slide 1\nC\n## Slide 2\nA\n## Slide 3\nB');
});

test('the stamp skill says a Microsoft 365 workbook is exported as the .xlsx itself', () => {
  for (const f of ['skills/dtw/SKILL.md', 'codex-skills/dtw/SKILL.md']) {
    const s = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(s, /\.docx, \.xlsx or \.pptx/, f);
  }
});
