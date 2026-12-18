// Google Docs, Sheets, Slides and Drive files (decided by Karl Wirth, December 17, 2026): tool names
// with a product word first, wider text reads, comments kept out of reads, reads by different
// connectors compared, the typing-speed and revision guards, the person's comments, one export
// format per type, imports that keep the local file's credit, and Sheets measured cell by cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseRef, classify, isTextRead, verbName, unwrapResult } from '../scripts/lib/connector.mjs';
import { stripComments, looseText, typedInTime, insertStrings } from '../scripts/lib/appwriting.mjs';
import { parseRevisions, revisionIndex, parseComments, personComments } from '../scripts/lib/appextras.mjs';
import { writeCells, readCells, rangeBox, exportCells, sameValue, attributeSheet } from '../scripts/lib/sheetwriting.mjs';
import { importPath } from '../scripts/lib/evidence.mjs';
import { prepare, computeRun } from '../scripts/dtw.mjs';
import { tmpdir, zipEntries } from './helpers.mjs';

const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const SID = '1ShShShShShShShShShShShSh0123456789';
const GW = (t) => `mcp__google-workspace__${t}`;
const use = (name, input) => ({ kind: 'tool_use', id: 'x', name, input });
const OUT = { items: [], rounds: [], key_claims: [], understanding: [] };

const line = (o) => JSON.stringify(o);
const session = (sid, cwd, recs) => recs.map((r) => line({ sessionId: sid, cwd, ...r })).join('\n') + '\n';
const person = (t, text) => ({ type: 'user', timestamp: t, message: { role: 'user', content: text } });
const call = (t, id, name, input) => ({ type: 'assistant', timestamp: t, message: { id: `m${t}${id}`, role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] } });
const result = (t, id, text, extra = {}) => ({ type: 'user', timestamp: t, ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
const md = (b) => JSON.stringify({ result: b });
const T = (m, s) => `2026-12-10T10:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}Z`;

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const docx = (paras) => zipEntries({ 'word/document.xml': `<w:document ${W}><w:body>${paras.map((p) => `<w:p><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>` });
function xlsx(cells) {
  const rows = {};
  for (const [ref, v] of Object.entries(cells)) (rows[ref.match(/\d+/)[0]] ??= []).push([ref, v]);
  const xml = '<worksheet><sheetData>' + Object.entries(rows).map(([r, cs]) => `<row r="${r}">` + cs.map(([ref, v]) => (Array.isArray(v) ? `<c r="${ref}"><f>${esc(v[0].slice(1))}</f><v>${v[1]}</v></c>` : typeof v === 'number' ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('') + '</row>').join('') + '</sheetData></worksheet>';
  return zipEntries({ 'xl/workbook.xml': '<workbook><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>', 'xl/worksheets/sheet1.xml': xml });
}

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

// One session; prepares a stamp of the app from the export and scores it. Returns
// {manifest, events, res}.
function stamp(recs, exportName, exportContent, { app = `https://docs.google.com/document/d/${DOC}/edit`, extra = {} } = {}) {
  const root = tmpdir();
  const projects = path.join(root, 'projects');
  fs.mkdirSync(path.join(projects, '-w'), { recursive: true });
  fs.writeFileSync(path.join(projects, '-w', 's.jsonl'), session('s', '/w', recs));
  const ef = path.join(root, exportName);
  fs.writeFileSync(ef, exportContent);
  const files = {};
  for (const [k, v] of Object.entries(extra.files || {})) {
    files[k] = path.join(root, `${k}.txt`);
    fs.writeFileSync(files[k], typeof v === 'string' ? v : JSON.stringify(v));
  }
  const env = { DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') };
  return withEnv(env, () => {
    const { dir, manifest } = prepare({ app, textFile: ef, revisionsFile: files.revisions, commentsFile: files.comments });
    const events = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
    const res = computeRun(manifest.run_id, JSON.parse(JSON.stringify(OUT)));
    return { manifest, events, res };
  });
}

const AIT = 'The pricing change ships on Tuesday. The Team plan stays at twelve dollars per seat each month.';
const HAND = 'We will email every admin two weeks before the change so nobody is surprised by the invoice.';
const base = [
  person(T(0, 0), 'Write a launch memo.'),
  call(T(0, 10), 'c1', GW('create_doc'), { title: 'Launch memo', content: AIT }),
  result(T(0, 11), 'c1', md(`Created (ID: ${DOC})`)),
  call(T(0, 30), 'c3', GW('get_doc_as_markdown'), { document_id: DOC }),
  result(T(0, 31), 'c3', md('# Launch memo\n\n' + AIT)),
];
const handEdits = (events) => events.filter((e) => e.kind === 'person_edit');

// ---------- tool names and reads ----------

test('google: tool names with a product word first are read by their verb', () => {
  const ref = parseRef(DOC, 'gdoc');
  assert.equal(verbName('docs_get_text'), 'get_text');
  assert.equal(verbName('gsheets_read'), 'read');
  assert.equal(verbName('google_docs_update_doc'), 'update_doc');
  assert.equal(verbName('docs_and_notes'), 'docs_and_notes');
  const role = (n, input = { documentId: DOC }) => classify(use(n, input), '', ref).role;
  for (const n of ['mcp__workspace__docs.getText', 'mcp__gdrive__gsheets_read', 'mcp__gdrive__gdrive_read_file', 'mcp__composio__GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT', 'mcp__google_docs__read_doc']) assert.equal(role(n), 'read', n);
  assert.equal(role('mcp__google_docs__update_doc', { documentId: DOC, requests: [{ insertText: { location: { index: 1 }, text: 'Hello there from the agent today.' } }] }), 'write');
  for (const n of ['mcp__claude_ai_Google_Drive__read_file_content', 'mcp__google_docs__read_doc', GW('read_sheet_values'), GW('get_presentation'), 'mcp__gdrive__gsheets_read']) assert.ok(isTextRead(use(n, { documentId: DOC })), n);
  for (const n of [GW('export_doc_to_pdf'), GW('get_spreadsheet_info'), GW('get_sheet_formulas'), GW('list_document_comments')]) assert.ok(!isTextRead(use(n, {})), n);
});

test('google: a read returned as JSON with a named text field is unwrapped', () => {
  assert.equal(unwrapResult(JSON.stringify({ content: 'Launch memo' })), 'Launch memo');
  assert.equal(unwrapResult(JSON.stringify({ result: 'x' })), 'x');
});

test('google: export options and paths are not text the agent wrote', () => {
  assert.deepEqual(insertStrings({ fileId: DOC, exportMimeType: 'text/plain', file_path: '/w/a.md', source_format: 'md', valueInputOption: 'USER_ENTERED' }), []);
});

test('google: comments in a markdown read are removed; loose text ignores markdown layout', () => {
  const read = '# Memo\n\nShips Tuesday.[^c1]\n\n[^c1]: **Dana Lee**: Legal has not approved.\n    - **Karl**: ok\n  wrapped\n\n## Comments\n\n- unanchored';
  assert.equal(stripComments(read).trim(), '# Memo\n\nShips Tuesday.');
  assert.equal(looseText('# Memo\n\n| Plan | Price |\n|---|---|\n| **Team** | $12 |'), looseText('Memo\nPlan Price\nTeam $12'));
});

test('google: the typing-speed guard', () => {
  assert.ok(typedInTime(10, 1000)); // within the slack
  assert.ok(typedInTime(100, 60_000));
  assert.ok(!typedInTime(130, 20_000));
});

// ---------- hand edits between reads ----------

test('google: a collaborator comment in a read is never the person\'s hand edit', () => {
  const recs = [...base, person(T(5, 0), 'look again'), call(T(5, 10), 'c4', GW('get_doc_as_markdown'), { document_id: DOC }), result(T(5, 11), 'c4', md('# Launch memo\n\n' + AIT + '[^c1]\n\n[^c1]: **Dana Lee**: Legal has not approved the one year price lock yet, please hold.'))];
  const { events } = stamp(recs, 'm.docx', docx(['Launch memo', AIT]));
  assert.equal(handEdits(events).length, 0);
});

test('google: a hand edit is seen across two connectors\' reads', () => {
  const recs = [...base, person(T(5, 0), 'look again'), call(T(5, 10), 'd1', 'mcp__claude_ai_Google_Drive__read_file_content', { fileId: DOC }), result(T(5, 11), 'd1', JSON.stringify({ content: 'Launch memo\n' + AIT + '\n' + HAND }))];
  const { events, res } = stamp(recs, 'm.docx', docx(['Launch memo', AIT, HAND]));
  assert.ok(handEdits(events).some((e) => e.said.includes('email every admin')));
  assert.ok(res.appWriting.drafting.person >= 70);
});

test('google: text that appears faster than anyone types counts for nobody', () => {
  const LONG = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} explains the migration plan for enterprise customers in careful detail today.`).join(' ');
  const recs = [...base, call(T(0, 51), 'c4', GW('get_doc_as_markdown'), { document_id: DOC }), result(T(0, 52), 'c4', md('# Launch memo\n\n' + AIT + '\n\n' + LONG))];
  const { events, res } = stamp(recs, 'm.docx', docx(['Launch memo', AIT, LONG]));
  assert.equal(handEdits(events).length, 0);
  assert.ok(events.some((e) => e.kind === 'system' && /faster than anyone types/.test(e.text)));
  assert.equal(res.appWriting.drafting.person, 0);
});

// ---------- revisions and comments ----------

const twoReads = [...base, person(T(5, 0), 'look again'), call(T(5, 10), 'c4', GW('get_doc_as_markdown'), { document_id: DOC }), result(T(5, 11), 'c4', md('# Launch memo\n\n' + AIT + '\n\n' + HAND))];
const rev = (who2) => ({ revisions: [
  { id: '1', modifiedTime: '2026-12-10T10:00:40Z', lastModifyingUser: { displayName: 'Karl Wirth', permissionId: 'k1' } },
  { id: '2', modifiedTime: '2026-12-10T10:03:00Z', lastModifyingUser: { displayName: who2, permissionId: who2 === 'Karl Wirth' ? 'k1' : 'd1' } },
] });

test('google: a change another account saved between two reads counts for nobody', () => {
  const { events, res } = stamp(twoReads, 'm.docx', docx(['Launch memo', AIT, HAND]), { extra: { files: { revisions: rev('Dana Lee') } } });
  assert.equal(handEdits(events).length, 0);
  assert.equal(res.appWriting.drafting.person, 0);
  assert.ok(events.some((e) => e.kind === 'system' && /another account/.test(e.text)));
});

test('google: with only the person\'s revisions, the hand edit is theirs', () => {
  const { res, manifest } = stamp(twoReads, 'm.docx', docx(['Launch memo', AIT, HAND]), { extra: { files: { revisions: rev('Karl Wirth') } } });
  assert.ok(res.appWriting.drafting.person >= 70);
  assert.deepEqual(manifest.revisions, { count: 2, person_known: true });
});

test('google: revision lists parse from Drive JSON and the person is found by the first revision after a write', () => {
  const f = path.join(tmpdir(), 'r.json');
  fs.writeFileSync(f, JSON.stringify(rev('Dana Lee')));
  const revs = parseRevisions(f);
  assert.equal(revs.length, 2);
  const idx = revisionIndex(revs, { agentWriteTimes: [Date.parse('2026-12-10T10:00:11Z')] });
  assert.ok(idx.known);
  assert.ok(idx.otherBetween(Date.parse(T(0, 31)), Date.parse(T(5, 11))));
  assert.ok(!idx.otherBetween(Date.parse(T(0, 0)), Date.parse(T(0, 50))));
});

test('google: only the person\'s own comments are kept, from workspace-mcp text or Drive JSON', () => {
  const dir = tmpdir();
  const txt = path.join(dir, 'c.txt');
  fs.writeFileSync(txt, 'Found 2 comments in document X:\\n\\nComment ID: a\\nAuthor: Karl Wirth\\nCreated: 2026-12-10T10:04:00Z\\nQuoted text: twelve dollars per seat\\nContent: Should this be eleven for annual plans? Finance asked.\\n  Replies (1):\\n    Reply ID: r\\n    Author: Dana Lee\\n    Created: x\\n    Content: Legal says hold.\\n\\nComment ID: b\\nAuthor: Dana Lee\\nCreated: x\\nContent: Looks fine to me.\\n');
  const mine = personComments(parseComments(txt), ['Karl Wirth']).map((c) => c.text ?? c.content ?? c.said);
  assert.equal(mine.length, 1);
  assert.match(mine[0], /eleven for annual plans/);
  const json = path.join(dir, 'c.json');
  fs.writeFileSync(json, JSON.stringify({ comments: [{ author: { displayName: 'Someone', me: true }, content: 'My own note on the rollout date.' }, { author: { displayName: 'Dana Lee', me: false }, content: 'Other note.' }] }));
  const own = personComments(parseComments(json), []);
  assert.equal(own.length, 1);
});

test('google: the person\'s comments reach the scorer as their own events', () => {
  const comments = { comments: [{ author: { displayName: 'Someone', me: true }, content: 'My own note on the rollout date.', quotedFileContent: { value: 'ships on Tuesday' } }, { author: { displayName: 'Dana Lee', me: false }, content: 'Other person note.' }] };
  const { events } = stamp(twoReads, 'm.docx', docx(['Launch memo', AIT, HAND]), { extra: { files: { comments } } });
  const said = events.filter((e) => e.kind === 'person_comment').map((e) => e.said);
  assert.deepEqual(said, ['My own note on the rollout date.']);
});

// ---------- export format ----------

test('google: a Google Doc must be exported as .docx', () => {
  assert.throws(() => stamp(base, 'm.txt', 'Launch memo\n' + AIT), /export the Google Doc as \.docx/);
});

// ---------- imports ----------

test('google: an import by file path keeps the credit the local file had', () => {
  const dir = tmpdir();
  const F = path.join(dir, 'notes.md');
  fs.writeFileSync(F, AIT + '\n' + HAND + '\n');
  const read = (t, id, content) => result(t, id, content, { toolUseResult: { type: 'text', file: { filePath: F, content, numLines: 3, startLine: 1, totalLines: 3 } } });
  const recs = [
    person(T(0, 0), 'Draft notes in a local file.'),
    call(T(0, 10), 'w1', 'Write', { file_path: F, content: AIT + '\n' }),
    result(T(0, 11), 'w1', 'File created', { toolUseResult: { type: 'create', filePath: F, content: AIT + '\n', originalFile: null } }),
    person(T(3, 0), 'I added a paragraph. Now put it in Google Docs.'),
    call(T(3, 10), 'r1', 'Read', { file_path: F }),
    read(T(3, 11), 'r1', AIT + '\n' + HAND + '\n'),
    call(T(3, 20), 'imp', GW('import_to_google_doc'), { file_path: F, title: 'Launch memo', source_format: 'md' }),
    result(T(3, 21), 'imp', md(`Imported. Document ID: ${DOC}`)),
    call(T(3, 40), 'rd', GW('get_doc_as_markdown'), { document_id: DOC }),
    result(T(3, 41), 'rd', md(AIT + '\n\n' + HAND)),
  ];
  const { events, res } = stamp(recs, 'm.docx', docx([AIT, HAND]));
  assert.ok(events.some((e) => /imports notes\.md: .* 17 words the person wrote, 17 the AI wrote/.test(e.text)), events.map((e) => e.text).join('\n'));
  assert.ok(res.appWriting.drafting.person >= 70);
  assert.ok(res.appWriting.drafting.ai >= 70);
  assert.equal(res.appWriting.drafting.unknown, 0);
  assert.equal(importPath({ file_path: 'relative.md' }), null);
  assert.equal(importPath({ local_path: 'file:///tmp/a.md' }), '/tmp/a.md');
});

// ---------- Sheets ----------

test('sheets: cells written, read and exported parse to the same addresses', () => {
  assert.deepEqual(writeCells({ range_name: 'Budget!B2', values: [[1, 2], [3]] }).map((c) => `${c.sheet}!${c.ref}=${c.value}`), ['Budget!B2=1', 'Budget!C2=2', 'Budget!B3=3']);
  assert.deepEqual(writeCells({ sheet: 'Budget', range: 'A1:B1', data: [['a', 'b']] }).map((c) => `${c.sheet}!${c.ref}`), ['Budget!A1', 'Budget!B1']);
  assert.deepEqual(writeCells({ data: [{ range: 'S!C3', values: [['q']] }] }).map((c) => c.ref), ['C3']);
  assert.deepEqual(writeCells({ range_name: 'A1', values: '[["x",5]]' }).map((c) => c.value), ['x', '5']);
  const r = readCells(md("Data from range 'Budget!B2:C3' in spreadsheet X:\n\nRow  1: ['Don\\'t', '12']\nRow  2: ['', 'z']"));
  assert.deepEqual(r.map((c) => `${c.ref}=${c.value}`), ["B2=Don't", 'C2=12', 'C3=z']);
  assert.deepEqual(r.box, { sheet: 'Budget', c0: 1, r0: 1, c1: 2, r1: 2 });
  assert.equal(rangeBox('Budget').c1, Infinity);
  assert.equal(readCells(md('Just some text')), null);
  const { cells } = exportCells('## Sheet: Budget\nA1\tItem\nB4\t=SUM(B2:B3)\t6000');
  assert.deepEqual(cells.get('Budget!B4'), { formula: '=SUM(B2:B3)', value: '6000' });
  assert.ok(sameValue('$1,200.00', '1200'));
  assert.ok(sameValue('=sum(B2:B3)', '=SUM(B2:B3)'));
  assert.ok(!sameValue('Design', 'Hosting'));
});

test('sheets: a formula the agent wrote stays the agent\'s when a read shows only its result', () => {
  const out = attributeSheet({
    finalText: '## Sheet: Budget\nA1\tTotal\nB1\t=SUM(C1:C2)\t9',
    writes: [{ t: 1, cells: [{ sheet: 'Budget', ref: 'A1', value: 'Total' }, { sheet: 'Budget', ref: 'B1', value: '=SUM(C1:C2)' }] }],
    reads: [{ t: 2, cells: [{ sheet: 'Budget', ref: 'A1', value: 'Total' }, { sheet: 'Budget', ref: 'B1', value: '9' }], box: rangeBox('Budget!A1:B1') }],
  });
  assert.deepEqual(out.drafting, { person: 0, ai: 16, unknown: 0 });
});

const SAPP = `https://docs.google.com/spreadsheets/d/${SID}/edit`;
const VALS = [['Item', 'Cost'], ['Hosting', 1200], ['Design', 4800], ['Total', '=SUM(B2:B3)']];
const sheetWrite = (t, id) => [call(t, id, GW('modify_sheet_values'), { spreadsheet_id: SID, range_name: 'Budget!A1:B4', values: VALS, value_input_option: 'USER_ENTERED' }), result(t, id, md('Updated 8 cells.'))];
const sheetRead = (t, id, range, rows) => [call(t, id, GW('read_sheet_values'), { spreadsheet_id: SID, range_name: range }), result(t, id, md(`Data from range '${range}' in spreadsheet ${SID}:\n\n` + rows.map((r, i) => `Row ${String(i + 1).padStart(2)}: ${JSON.stringify(r).replace(/"/g, "'")}`).join('\n')))];
const created = [call(T(0, 5), 'cs', GW('create_spreadsheet'), { title: 'Budget' }), result(T(0, 6), 'cs', md(`Created spreadsheet. ID: ${SID}`))];
const FINAL = { A1: 'Item', B1: 'Cost', A2: 'Hosting', B2: 1200, A3: 'Design', B3: 4800, A4: 'Total', B4: ['=SUM(B2:B3)', 6000] };
const ROWS = [['Item', 'Cost'], ['Hosting', '1,200'], ['Design', '4,800'], ['Total', '6,000']];

test('sheets: cells the agent wrote are the AI\'s; a value the person gave first is theirs', () => {
  const a = stamp([person(T(0, 0), 'Make a budget sheet.'), ...created, ...sheetWrite(T(0, 20), 'w1')], 'b.xlsx', xlsx(FINAL), { app: SAPP });
  assert.deepEqual(a.res.appWriting.drafting, { person: 0, ai: 45, unknown: 0 });
  assert.equal(a.res.appWriting.by, 'cell');
  const b = stamp([person(T(0, 0), 'Make a budget sheet: hosting is 1200 and design is 4800.'), ...created, ...sheetWrite(T(0, 20), 'w1')], 'b.xlsx', xlsx(FINAL), { app: SAPP });
  assert.equal(b.res.appWriting.drafting.person, 21); // Hosting, Design, 1200, 4800
});

test('sheets: a cell changed between two reads is the person\'s', () => {
  const recs = [person(T(0, 0), 'Make a budget sheet.'), ...created, ...sheetWrite(T(0, 20), 'w1'), ...sheetRead(T(0, 40), 'r1', 'Budget!A1:B4', ROWS), person(T(5, 0), 'check it again'), ...sheetRead(T(5, 10), 'r2', 'Budget!A1:B4', [ROWS[0], ROWS[1], ['Design', '5,500'], ['Total', '6,700']])];
  const { res } = stamp(recs, 'b.xlsx', xlsx({ ...FINAL, B3: 5500, B4: ['=SUM(B2:B3)', 6700] }), { app: SAPP });
  assert.deepEqual(res.appWriting.drafting, { person: 4, ai: 41, unknown: 0 });
});

test('sheets: a row added after a read that covered it is the person\'s; outside it, unknown', () => {
  const recs = (range) => [person(T(0, 0), 'Make a budget sheet.'), ...created, ...sheetWrite(T(0, 20), 'w1'), ...sheetRead(T(0, 40), 'r1', range, ROWS)];
  const final = xlsx({ ...FINAL, A5: 'Contingency reserve', B5: 900 });
  const whole = stamp(recs('Budget'), 'b.xlsx', final, { app: SAPP });
  assert.deepEqual(whole.res.appWriting.drafting, { person: 22, ai: 45, unknown: 0 });
  assert.ok(handEdits(whole.events).some((e) => e.said.includes('Budget!A5: Contingency reserve')));
  const part = stamp(recs('Budget!A1:B4'), 'b.xlsx', final, { app: SAPP });
  assert.deepEqual(part.res.appWriting.drafting, { person: 0, ai: 45, unknown: 22 });
});
