// Artifacts outside local text files: connector (MCP) artifacts such as Google Docs and Slack
// messages, Office files written by scripts, and pull requests (a range of commits).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { parseRef, classify, isTextRead, unwrapResult, resultFailed } from '../scripts/lib/connector.mjs';
import { officeText, readZip, exportText } from '../scripts/lib/office.mjs';
import { findConnectorSessions, findDocSessions } from '../scripts/lib/sessions.mjs';
import { prepare, computeRun } from '../scripts/dtw.mjs';
import { hashArtifact, sha256Hex } from '../scripts/lib/score.mjs';
import { tmpdir, commitSetup } from './helpers.mjs';
import { attributeApp, insertStrings } from '../scripts/lib/appwriting.mjs';
import { handle } from '../scripts/hook.mjs';
import * as L from '../scripts/lib/live.mjs';

const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const SRC = '1SrcSrcSrcSrcSrcSrcSrcSrcSrc0123456789';
const GW = (t) => `mcp__google-workspace__${t}`;
const use = (name, input, id = 'u1') => ({ kind: 'tool_use', id, name, input });

// ---------- a minimal ZIP writer for Office fixtures ----------
function zip(entries) {
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nm = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nm.length, 28);
    ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, comp);
    centrals.push(ch, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const n = Object.keys(entries).length;
  end.writeUInt16LE(n, 8);
  end.writeUInt16LE(n, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const DOCX = {
  'word/document.xml': '<?xml version="1.0"?><w:document><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Consulting Agreement</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Fee: </w:t></w:r><w:r><w:t>$8,000 &amp; travel</w:t></w:r><w:r><w:tab/><w:t>weekly</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>Line one</w:t><w:br/><w:t>Line two</w:t></w:r></w:p></w:body></w:document>',
  'word/footer1.xml': '<w:ftr><w:p><w:r><w:t>didthework footer mark</w:t></w:r></w:p></w:ftr>',
};

test('office: .docx body text, one line per paragraph; the footer is left out', () => {
  const f = path.join(tmpdir(), 'a.docx');
  fs.writeFileSync(f, zip(DOCX));
  assert.equal(officeText(f), 'Consulting Agreement\nFee: $8,000 & travel\tweekly\n\nLine one\nLine two');
  assert.equal(exportText(f), officeText(f));
});

test('office: .xlsx values and formulas per sheet, in workbook order; .pptx slide text in order', () => {
  const dir = tmpdir();
  const x = path.join(dir, 'b.xlsx');
  fs.writeFileSync(x, zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Fees" sheetId="1" r:id="rId2"/><sheet name="Notes" sheetId="2" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Weeks</t></si><si><r><t>To</t></r><r><t>tal</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>12</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><f>B1*8000</f><v>96000</v></c><c r="C2"/></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Paid monthly</t></is></c><c r="B1" t="b"><v>1</v></c></row></sheetData></worksheet>',
  }));
  assert.equal(officeText(x), '## Sheet: Fees\nA1\tWeeks\nB1\t12\nA2\tTotal\nB2\t=B1*8000\t96000\n## Sheet: Notes\nA1\tPaid monthly\nB1\tTRUE');
  const p = path.join(dir, 'c.pptx');
  fs.writeFileSync(p, zip({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:pPr/><a:r><a:t>First </a:t></a:r><a:r><a:t>slide</a:t></a:r></a:p><a:p></a:p></p:sld>',
  }));
  assert.equal(officeText(p), '## Slide 1\nFirst slide\n## Slide 2\nSecond');
  assert.throws(() => readZip(Buffer.from('not a zip at all, just some text bytes here')), /not a ZIP/);
});

test('connector: links and ids parse to a type and id', () => {
  assert.deepEqual(parseRef(`https://docs.google.com/document/d/${DOC}/edit?tab=t.0`), { type: 'gdoc', id: DOC, key: `gdoc:${DOC}`, needles: [DOC] });
  assert.equal(parseRef(`https://docs.google.com/spreadsheets/d/${DOC}/edit#gid=0`).type, 'gsheet');
  assert.equal(parseRef(`https://docs.google.com/presentation/u/1/d/${DOC}/edit`).type, 'gslides');
  assert.equal(parseRef(`https://drive.google.com/file/d/${DOC}/view`).type, 'gdrive');
  assert.equal(parseRef(DOC, 'gsheet').key, `gsheet:${DOC}`);
  const s = parseRef('https://acme.slack.com/archives/C0123ABCD/p1732555555000100');
  assert.equal(s.id, 'C0123ABCD:1732555555.000100');
  assert.equal(s.channel, 'C0123ABCD');
  assert.deepEqual(s.needles, ['1732555555.000100']);
  assert.throws(() => parseRef('nope', 'slack'), /permalink/);
  const m = parseRef('https://acme.sharepoint.com/:w:/r/sites/x/_layouts/15/Doc.aspx?sourcedoc=%7B0A1B2C3D-0000-1111-2222-333344445555%7D&file=Plan.docx');
  assert.equal(m.type, 'm365');
  assert.equal(m.id, '0A1B2C3D-0000-1111-2222-333344445555');
  assert.equal(parseRef('just words'), null);
  assert.throws(() => parseRef('x', 'nosuch'), /unknown type/);
});

test('connector: one rule classifies any MCP tool as write, read, metadata or create', () => {
  const ref = parseRef(DOC, 'gdoc');
  assert.equal(classify(use(GW('batch_update_doc'), { document_id: DOC, operations: [{ type: 'insert_text' }] }), '', ref).role, 'write');
  assert.equal(classify(use(GW('find_and_replace_doc'), { document_id: DOC, find_text: 'a', replace_text: 'b' }), '', ref).role, 'write');
  assert.equal(classify(use('mcp__other_vendor__updateDocument', { url: `https://docs.google.com/document/d/${DOC}/edit`, body: 'x' }), '', ref).role, 'write');
  assert.equal(classify(use(GW('get_doc_as_markdown'), { document_id: DOC }), '', ref).role, 'read');
  assert.equal(classify(use(GW('export_doc_to_pdf'), { document_id: DOC, pdf_filename: 'x.pdf' }), '', ref).role, 'read');
  assert.equal(classify(use(GW('update_drive_file'), { file_id: DOC, trashed: true }), '', ref).role, 'meta');
  assert.equal(classify(use(GW('manage_document_comment'), { document_id: DOC, comment: 'hi' }), '', ref).role, 'meta');
  assert.equal(classify(use(GW('create_doc'), { title: 'New' }), `Created doc ${DOC}`, ref).role, 'create');
  const copy = classify(use(GW('copy_drive_file'), { file_id: SRC, new_name: 'Agreement' }), `Original file ID: ${SRC}\nNew file ID: ${DOC}`, ref);
  assert.deepEqual(copy, { role: 'create', parent: SRC });
  assert.equal(classify(use(GW('copy_drive_file'), { file_id: DOC }), `New file ID: ${SRC}`, ref).role, 'read', 'copying it is a read of it');
  assert.equal(classify(use(GW('search_drive_files'), { query: 'x' }), `- ${DOC}`, ref).role, null);
  assert.equal(classify(use('Bash', { command: `echo ${DOC}` }), '', ref).role, null, 'only MCP tools');
  assert.ok(isTextRead(use(GW('get_doc_as_markdown'), {})));
  assert.ok(isTextRead(use(GW('get_doc_content'), {})));
  assert.ok(!isTextRead(use(GW('inspect_doc_structure'), {})));
  assert.equal(unwrapResult('{"result":"Error: Batch operation failed"}'), 'Error: Batch operation failed');
  assert.ok(resultFailed({ text: '{"result":"Error: Batch operation failed"}' }));
  assert.ok(!resultFailed({ text: '{"result":"Successfully executed 2 operations"}' }));
});

test('connector: a Slack message is created by the send that returned its ts; a thread reply is not an edit', () => {
  const ref = parseRef('C0123ABCD:1732555555.000100', 'slack');
  const send = use('mcp__slack__slack_post_message', { channel_id: 'C0123ABCD', text: 'Launch is Tuesday.' });
  assert.equal(classify(send, '{"ok":true,"ts":"1732555555.000100"}', ref).role, 'create');
  assert.equal(classify(use('mcp__slack__chat_update', { channel: 'C0123ABCD', ts: '1732555555.000100', text: 'Launch is Wednesday.' }), '', ref).role, 'write');
  const reply = use('mcp__slack__slack_reply_to_thread', { channel_id: 'C0123ABCD', thread_ts: '1732555555.000100', text: 'ok' });
  assert.equal(classify(reply, '{"ts":"1732555999.000200","thread_ts":"1732555555.000100"}', ref).role, null);
  assert.equal(classify(send, '{"ts":"1732555555.000100"}', parseRef('C9999999:1732555555.000100', 'slack')).role, null, 'another channel');
});

// ---------- end to end through prepare and computeRun ----------

const line = (o) => JSON.stringify(o);
function session(sid, cwd, recs) {
  return recs.map((r) => line({ sessionId: sid, cwd, ...r })).join('\n') + '\n';
}
const person = (t, text) => ({ type: 'user', timestamp: t, message: { role: 'user', content: text } });
const ai = (t, text) => ({ type: 'assistant', timestamp: t, message: { id: `m${t}`, role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }] } });
const call = (t, id, name, input) => ({ type: 'assistant', timestamp: t, message: { id: `m${t}${id}`, role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] } });
const result = (t, id, text, isError = false) => ({ type: 'user', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], ...(isError ? { is_error: true } : {}) }] } });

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

function gdocSetup() {
  const root = tmpdir();
  const projects = path.join(root, 'projects');
  const dir = path.join(projects, '-work');
  fs.mkdirSync(dir, { recursive: true });
  const md = (body) => JSON.stringify({ result: body });
  // Day 1: the proposal (SRC) is written; the person edits it by hand between two reads.
  fs.writeFileSync(path.join(dir, 'sess-proposal.jsonl'), session('sess-proposal', '/work', [
    person('2026-11-23T10:00:00Z', 'Write a proposal for the client in this doc. Twenty hours a week, fixed weekly fee.'),
    call('2026-11-23T10:00:10Z', 'p1', GW('batch_update_doc'), { document_id: SRC, operations: [{ type: 'insert_text', index: 1, text: 'Proposal\nTwenty hours a week.\n' }] }),
    result('2026-11-23T10:00:11Z', 'p1', md('Successfully executed 1 operations')),
    call('2026-11-23T10:00:20Z', 'p2', GW('get_doc_as_markdown'), { document_id: SRC }),
    result('2026-11-23T10:00:21Z', 'p2', md('# Proposal\n\nTwenty hours a week.')),
    ai('2026-11-23T10:00:30Z', 'Done. The proposal says twenty hours a week.'),
    person('2026-11-23T11:00:00Z', 'I tightened it, look again'),
    call('2026-11-23T11:00:10Z', 'p3', GW('get_doc_as_markdown'), { document_id: SRC }),
    result('2026-11-23T11:00:11Z', 'p3', md('# Proposal\n\nTwenty hours a week, with one week on site in London.')),
    ai('2026-11-23T11:00:20Z', 'Your London week reads well.'),
    // after the copy below, edits to the proposal no longer count
    call('2026-11-25T12:00:00Z', 'p4', GW('batch_update_doc'), { document_id: SRC, operations: [{ type: 'insert_text', index: 1, text: 'late' }] }),
    result('2026-11-25T12:00:01Z', 'p4', md('Successfully executed 1 operations')),
  ]));
  // Day 2: the agreement (DOC) is a copy of the proposal, then changed.
  fs.writeFileSync(path.join(dir, 'sess-agreement.jsonl'), session('sess-agreement', '/work', [
    person('2026-11-24T09:00:00Z', 'Turn the proposal into a signable agreement. Keep it as Karl Wirth, not the LLC.'),
    call('2026-11-24T09:00:10Z', 'a1', GW('copy_drive_file'), { file_id: SRC, new_name: 'Agreement' }),
    result('2026-11-24T09:00:11Z', 'a1', md(`Successfully copied\n\nOriginal file ID: ${SRC}\nNew file ID: ${DOC}`)),
    call('2026-11-24T09:00:20Z', 'a2', GW('batch_update_doc'), { document_id: DOC, operations: [{ type: 'find_replace', find_text: 'Proposal', replace_text: 'Consulting Agreement' }] }),
    result('2026-11-24T09:00:21Z', 'a2', md('Successfully executed 1 operations')),
    call('2026-11-24T09:00:30Z', 'a3', GW('batch_update_doc'), { document_id: DOC, operations: [{ type: 'bad' }] }),
    result('2026-11-24T09:00:31Z', 'a3', md('Error: Batch operation failed')),
    call('2026-11-24T09:00:40Z', 'a4', GW('update_drive_file'), { file_id: DOC, name: 'Agreement (final)' }),
    result('2026-11-24T09:00:41Z', 'a4', md('Updated')),
    ai('2026-11-24T09:01:00Z', 'The agreement is ready.'),
  ]));
  // Another session that only reads it and talks about it while it is being written.
  fs.writeFileSync(path.join(dir, 'sess-reader.jsonl'), session('sess-reader', '/work', [
    person('2026-11-24T09:00:12Z', `Is the agreement https://docs.google.com/document/d/${DOC}/edit fair to me?`),
    call('2026-11-24T09:00:13Z', 'r1', GW('get_doc_as_markdown'), { document_id: DOC }),
    result('2026-11-24T09:00:14Z', 'r1', md('# Consulting Agreement')),
    ai('2026-11-24T09:00:15Z', 'Yes, mostly.'),
  ]));
  const exp = path.join(root, 'Agreement_ab12cd34.docx');
  fs.writeFileSync(exp, zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Consulting Agreement</w:t></w:r></w:p><w:p><w:r><w:t>Twenty hours a week, with one week on site in London.</w:t></w:r></w:p></w:body></w:document>' }));
  return { root, projects, exp };
}

test('connector: the copy chain brings in the source doc\'s sessions, up to the copy', () => {
  const { root, projects } = gdocSetup();
  withEnv({ DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') }, () => {
    const f = findConnectorSessions(parseRef(DOC, 'gdoc'));
    assert.deepEqual(f.members.map((m) => m.id), [DOC, SRC]);
    assert.equal(f.members[1].until, Date.parse('2026-11-24T09:00:10Z'));
    assert.deepEqual(f.sessions.map((s) => s.sessionId), ['sess-proposal', 'sess-agreement']);
    assert.deepEqual([...f.touches.keys()].sort(), ['a1', 'a2', 'p1'], 'failed write, metadata change and the edit after the copy are not touches');
    assert.ok(f.invalidating.has('a3') && f.invalidating.has('a4'));
    assert.ok(f.reads.has('p2') && f.reads.has('p3'));
  });
});

test('connector: prepare and finalize a Google Doc: hand edit seen, Writing traced from the agent\'s own edits, Self-scored without a live record, keyed by doc id', () => {
  const { root, projects, exp } = gdocSetup();
  withEnv({ DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') }, () => {
    const { dir, manifest } = prepare({ app: `https://docs.google.com/document/d/${DOC}/edit`, textFile: exp, workKind: 'agreement' });
    assert.equal(manifest.source, 'app');
    assert.equal(manifest.label, 'Agreement');
    assert.equal(manifest.artifact_key, `gdoc:${DOC}`);
    assert.equal(manifest.sessions.length, 2);
    assert.deepEqual(manifest.related_sessions.map((s) => s.sessionId), ['sess-reader']);
    assert.equal(manifest.hand_edits, 1);
    const events = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
    const he = events.find((e) => e.kind === 'person_edit');
    assert.match(he.text, /\+ Twenty hours a week, with one week on site in London\./);
    assert.equal(he.said, 'Twenty hours a week, with one week on site in London.');
    const edits = events.filter((e) => e.kind === 'ai_edit');
    assert.equal(edits.length, 3);
    assert.match(edits[0].text, /\[ARTIFACT SOURCE\]/);
    assert.match(edits[1].text, /^copy_drive_file \(google-workspace\) created the artifact \[ARTIFACT\]/);
    assert.match(edits[2].text, /find_replace.*Consulting Agreement/);
    assert.ok(!JSON.stringify(edits.map((e) => e.text)).includes(DOC), 'ids are left out of the notes');
    const artifact = fs.readFileSync(path.join(dir, 'artifact.txt'), 'utf8');
    assert.equal(artifact, 'Consulting Agreement\nTwenty hours a week, with one week on site in London.');

    const out = { items: [{ category: 'direction', by: 'person', weight: 2, turning_point: true, event: 1, quote: 'Twenty hours a week, fixed weekly fee', summary: 'Set the scope' }], rounds: [], key_claims: ['Twenty hours a week'], understanding: [] };
    const res = computeRun(manifest.run_id, out);
    assert.equal(res.payload.kind, 'doc');
    assert.equal(res.payload.work_kind, 'agreement');
    assert.equal(res.payload.artifact_ref, '');
    assert.equal(res.payload.artifact_hash, hashArtifact('Consulting Agreement\nTwenty hours a week, with one week on site in London.'));
    // "Consulting Agreement" came in through the agent's find-and-replace (AI); "Twenty hours a
    // week" was typed by the person before the agent inserted it, and the London sentence was a
    // hand edit (person). The final "." has no traceable origin (unknown, not sent).
    assert.deepEqual(res.payload.measures.drafting, { person: 42, ai: 19 });
    assert.deepEqual(res.payload.measures.editing, { person: 0, ai: 0 });
    assert.equal(res.appWriting.drafting.unknown, 1);
    assert.equal(res.scores.drafting, 3);
    assert.equal(res.scores.editing, null);
    assert.equal(res.scores.doing, 3);
    assert.equal(res.scores.thinking, 5);
    assert.deepEqual(res.payload.live, { claimed: 'self', reason: 'No live recording on this machine.', sessions: [] });
    assert.equal(res.artifactKey, `gdoc:${DOC}`);
    assert.equal(res.payload.counts.sessions, 3);
  });
});

test('connector: prepare needs the exported text for an app whose versions cannot be rebuilt', () => {
  const { root, projects } = gdocSetup();
  withEnv({ DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') }, () => {
    assert.throws(() => prepare({ app: DOC, appType: 'gdoc' }), /--text <file>/);
    assert.throws(() => prepare({ app: '1ZzZzZzZzZzZzZzZzZzZzZzZzZzZzZz', appType: 'gdoc', textFile: 'x' }), /no Claude Code or Codex session created, changed or read this Google Doc/);
  });
});

test('connector: a Slack message is measured from the text the tool sent; a later edit in Slack is the person\'s', () => {
  const root = tmpdir();
  const projects = path.join(root, 'projects');
  fs.mkdirSync(path.join(projects, '-w'), { recursive: true });
  const TS = '1732555555.000100';
  fs.writeFileSync(path.join(projects, '-w', 'sess-slack.jsonl'), session('sess-slack', '/w', [
    person('2026-11-24T09:00:00Z', 'Tell the team the launch moves to Wednesday because QA found a blocker'),
    call('2026-11-24T09:00:10Z', 's1', 'mcp__slack__slack_post_message', { channel_id: 'C0123ABCD', text: 'Heads up: the launch moves to Wednesday because QA found a blocker.' }),
    result('2026-11-24T09:00:11Z', 's1', JSON.stringify({ ok: true, ts: TS })),
  ]));
  const text = path.join(root, 'msg.txt');
  fs.writeFileSync(text, 'Heads up: the launch moves to Wednesday because QA found a blocker. Thanks all!');
  withEnv({ DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') }, () => {
    const p0 = prepare({ app: 'https://acme.slack.com/archives/C0123ABCD/p1732555555000100' });
    assert.equal(p0.manifest.text_from, 'the last version sent in the record');
    const { manifest } = prepare({ app: 'https://acme.slack.com/archives/C0123ABCD/p1732555555000100', textFile: text });
    assert.equal(manifest.work_kind, 'message');
    const res = computeRun(manifest.run_id, { items: [], rounds: [], key_claims: [], understanding: [] });
    assert.ok(res.payload.measures.drafting.ai > 40);
    assert.ok(res.payload.measures.editing.person > 0, 'the added words after sending are the person\'s');
    assert.equal(res.payload.live.claimed, 'self');
    assert.match(res.payload.live.reason, /No live recording on this machine/);
  });
});

test('office: a .docx written by a script the session wrote and ran is produced by that session; Writing n/a', () => {
  const root = tmpdir();
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const docx = path.join(work, 'report.docx');
  fs.writeFileSync(docx, zip(DOCX));
  const projects = path.join(root, 'projects');
  fs.mkdirSync(path.join(projects, '-work'), { recursive: true });
  fs.writeFileSync(path.join(projects, '-work', 'sess-office.jsonl'), session('sess-office', work, [
    person('2026-11-24T09:00:00Z', 'Make a Word report for the client, fee is $8,000 & travel'),
    call('2026-11-24T09:00:10Z', 'w1', 'Write', { file_path: path.join(work, 'make_report.py'), content: "from docx import Document\nd = Document()\nd.save('report.docx')\n" }),
    result('2026-11-24T09:00:11Z', 'w1', 'ok'),
    call('2026-11-24T09:00:20Z', 'b1', 'Bash', { command: 'python3 make_report.py' }),
    result('2026-11-24T09:00:21Z', 'b1', ''),
    call('2026-11-24T09:00:30Z', 'b2', 'Bash', { command: 'unzip -l report.docx' }),
    result('2026-11-24T09:00:31Z', 'b2', 'listing'),
  ]));
  withEnv({ DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') }, () => {
    const found = findDocSessions(docx);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].touchIds, ['b1']);
    const { dir, manifest } = prepare({ file: docx });
    assert.equal(manifest.source, 'office');
    const events = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
    assert.match(events.find((e) => e.kind === 'ai_edit').text, /python3 make_report\.py \[writes ARTIFACT report\.docx\]/);
    const res = computeRun(manifest.run_id, { items: [], rounds: [], key_claims: [], understanding: [] });
    assert.equal(res.payload.artifact_hash, hashArtifact(officeText(docx)));
    assert.equal(res.scores.doing, null);
    assert.match(res.payload.live.reason, /written by scripts/);
    assert.equal(res.changedSincePrepare, false);
  });
});

test('pull request: a range of commits is scored like one commit over the combined patch', () => {
  const { repo, projects } = commitSetup();
  withEnv({ DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(repo, '..', 'codex'), DTW_HOME: path.join(repo, '..', 'home') }, () => {
    const { manifest } = prepare({ range: 'main~1..main', cwd: repo });
    assert.equal(manifest.kind, 'commit');
    assert.equal(manifest.source, 'range');
    assert.equal(manifest.work_kind, 'pull request');
    assert.ok(manifest.sessions.length >= 1);
    const head = execFileSync('git', ['rev-parse', 'main'], { cwd: repo, encoding: 'utf8' }).trim();
    const base = execFileSync('git', ['rev-parse', 'main~1'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(manifest.sha, head);
    assert.equal(manifest.artifact_key, `range:${repo}:${base}..${head}`);
    const res = computeRun(manifest.run_id, { items: [], rounds: [], key_claims: [], understanding: [] });
    const patch = execFileSync('git', ['diff-tree', '-p', '--root', '--no-commit-id', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', base, head], { cwd: repo, encoding: 'utf8' });
    assert.equal(res.payload.artifact_hash, sha256Hex(patch));
    assert.equal(res.payload.artifact_ref, head);
    assert.ok(res.payload.measures.drafting.ai > 0, 'Building is measured');
    assert.throws(() => prepare({ range: 'main..main', cwd: repo }), /no commits/);
  });
});

// Replay saved transcripts through the hooks, as Claude Code would have called them live.
async function replayLive(file) {
  const recs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  const sid = recs[0].sessionId;
  let last = null;
  const stop = async () => {
    if (last !== null) await handle(JSON.stringify({ session_id: sid, hook_event_name: 'Stop', last_assistant_message: last }));
    last = null;
  };
  await handle(JSON.stringify({ session_id: sid, hook_event_name: 'SessionStart', source: 'startup' }));
  for (const r of recs) {
    if (r.type === 'user' && typeof r.message.content === 'string') {
      await stop();
      await handle(JSON.stringify({ session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: r.message.content }));
    } else if (r.type === 'assistant') {
      for (const b of r.message.content) {
        if (b.type === 'text') last = b.text;
        if (b.type === 'tool_use') await handle(JSON.stringify({ session_id: sid, hook_event_name: 'PostToolUse', tool_name: b.name, tool_input: b.input, tool_use_id: b.id, cwd: r.cwd }));
      }
    }
  }
  await stop();
}

async function withEnvAsync(env, fn) {
  const old = {};
  for (const k of Object.keys(env)) {
    old[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}

test('connector live: the hook records a salted hash of each connector call\'s name and input, never its result', async () => {
  const home = tmpdir();
  await withEnvAsync({ DTW_HOME: home, DTW_LIVE_NO_SEND: '1' }, async () => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
    const input = { document_id: DOC, operations: [{ type: 'insert_text', index: 1, text: 'Secret clause' }] };
    assert.equal(await handle(JSON.stringify({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: GW('batch_update_doc'), tool_input: input, tool_use_id: 'toolu_1', tool_response: 'whole doc text' })), 'recorded');
    assert.equal(await handle(JSON.stringify({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: GW('batch_update_doc'), tool_input: input })), 'ignored', 'no tool id, nothing to match');
    assert.equal(await handle(JSON.stringify({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_2' })), 'ignored');
    const [rec] = L.readLog('s1');
    assert.equal(rec.type, 'tool');
    assert.equal(rec.ref, 'toolu_1');
    assert.equal(rec.path, '');
    // key order does not matter; the input is hashed, not the result
    const reordered = { operations: [{ text: 'Secret clause', index: 1, type: 'insert_text' }], document_id: DOC };
    assert.equal(rec.sha256, L.contentHash(L.sessionKey('s1'), L.toolCanon(GW('batch_update_doc'), reordered)));
    const raw = fs.readFileSync(path.join(L.liveDir(), 's1.jsonl'), 'utf8');
    assert.ok(!raw.includes('Secret') && !raw.includes('whole doc') && !raw.includes(DOC), 'no text and no ids beyond the tool id');
  });
});

test('connector live: a Google Doc stamp is Recorded Live when every connector edit matches its record; Self-scored when one is missing or changed', async () => {
  const { root, projects, exp } = gdocSetup();
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
  const env = { DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: home, DTW_LIVE_NO_SEND: '1' };
  await withEnvAsync(env, async () => {
    const dir = path.join(projects, '-work');
    for (const f of ['sess-proposal.jsonl', 'sess-agreement.jsonl', 'sess-reader.jsonl']) await replayLive(path.join(dir, f));
    const out = { items: [{ category: 'direction', by: 'person', weight: 2, turning_point: true, event: 1, quote: 'Twenty hours a week, fixed weekly fee', summary: 'Set the scope' }], rounds: [], key_claims: ['Twenty hours a week'], understanding: [] };
    const run = () => computeRun(prepare({ app: `https://docs.google.com/document/d/${DOC}/edit`, textFile: exp }).manifest.run_id, out).payload.live;
    const ok = run();
    assert.equal(ok.claimed, 'live', ok.reason);
    assert.deepEqual(ok.sessions.map((s) => s.session_id), ['sess-proposal', 'sess-agreement']);

    // the transcript is changed after the fact: the find-and-replace now claims different text
    const ag = path.join(dir, 'sess-agreement.jsonl');
    const original = fs.readFileSync(ag, 'utf8');
    fs.writeFileSync(ag, original.replace('"replace_text":"Consulting Agreement"', '"replace_text":"Consulting Agreement (drafted by me)"'));
    assert.match(run().reason, /connector edit of the artifact does not match its live record/);
    fs.writeFileSync(ag, original);

    // a connector edit the hook never saw (plugin installed mid-session, or an invented call)
    const log = L.readLog('sess-agreement');
    fs.rmSync(path.join(L.liveDir(), 'sess-agreement.jsonl'));
    fs.rmSync(path.join(L.liveDir(), 'sess-agreement.head'));
    for (const r of log) if (r.ref !== 'a2') L.appendRecord('sess-agreement', { type: r.type, sha256: r.sha256, ref: r.ref, pathHash: r.path });
    assert.match(run().reason, /connector edit of the artifact has no live record/);
  });
});

test('app writing: the text a call carried in counts, never the text it searched for, ids or metadata', () => {
  assert.deepEqual(insertStrings({ document_id: DOC, operations: [{ type: 'find_replace', find_text: 'Proposal', replace_text: 'Consulting Agreement' }, { type: 'insert_text', index: 4, text: 'Fee: $8,000' }], user_google_email: 'a@b.c', title: 'Agreement' }), ['Consulting Agreement', 'Fee: $8,000']);
  assert.deepEqual(insertStrings({ spreadsheet_id: DOC, range_name: 'A1:B2', values: [['Region', 'Revenue'], ['East', '=SUM(B3:B9)']] }), ['Region', 'Revenue', 'East', '=SUM(B3:B9)']);
});

test('app writing: dictated text is the person\'s, text the AI wrote first stays the AI\'s even when quoted later, untraced text is unknown and too little tracing is n/a', () => {
  const ai = 'The consultant will deliver a market sizing model and a pricing recommendation by March.';
  const said = 'Payment is due within thirty days of each invoice, sent monthly.';
  const r = attributeApp({
    finalText: `${ai}\n${said}`,
    inserts: [{ t: 100, text: ai }, { t: 300, text: said }],
    persons: [{ t: 200, text: `I like "${ai}" and add: ${said}` }],
  });
  const len = (x) => x.replace(/\s+/g, '').length;
  assert.equal(r.drafting.ai, len(ai));
  assert.equal(r.drafting.person, len(said));
  assert.equal(r.drafting.unknown, 0);
  assert.equal(r.measured, true);

  // a doc mostly copied in from somewhere the record does not cover
  const copied = 'This agreement is made between the parties named below and governs all services, deliverables, payment terms, confidentiality, and termination.';
  const n = attributeApp({ finalText: `${copied}\nFee: $8,000`, inserts: [{ t: 1, text: 'Fee: $8,000' }] });
  assert.equal(n.measured, false);
  assert.match(n.reason, /only \d+% of the text can be traced/);

  // text added after the agent's last read, with no agent change since, is the person's
  const h = attributeApp({ finalText: `${ai}\nSigned in Boston on 34 Farnsworth Street.`, inserts: [{ t: 1, text: ai }], lastRead: { text: ai, clean: true } });
  assert.equal(h.drafting.person, len('Signed in Boston on 34 Farnsworth Street.'));
  const d = attributeApp({ finalText: `${ai}\nSigned in Boston on 34 Farnsworth Street.`, inserts: [{ t: 1, text: ai }], lastRead: { text: ai, clean: false } });
  assert.equal(d.drafting.person, 0, 'an agent call ran after the last read, so the addition cannot be told apart');
});

test('app writing: a short fact the person dictated is theirs; a word the AI used first, or a plain instruction word, is not', () => {
  const len = (x) => x.replace(/\s+/g, '').length;
  const doc = 'Consulting Agreement\nThe consultant works from 34 Farnsworth Street, Boston. The agreement is governed by Massachusetts law.';
  const r = attributeApp({
    finalText: doc,
    inserts: [{ t: 300, text: 'Consulting Agreement' }, { t: 300, text: 'The consultant works from 34 Farnsworth Street, Boston.' }, { t: 300, text: 'The agreement is governed by Massachusetts law.' }],
    persons: [{ t: 100, text: 'Turn this into an agreement' }, { t: 200, text: 'its 34 farnsworth, update' }, { t: 250, text: 'say the agreement is governed by massachusetts law' }],
    others: [{ t: 50, text: 'I can draft the agreement. Which state law should govern it?' }, { t: 300, text: 'Done.' }],
  });
  // "34 farnsworth" was first written by the person; "agreement" alone is an instruction word;
  // "the agreement is governed by massachusetts law" is 7 words, so it is matched as typed text,
  // without case (the closing period was not typed).
  assert.equal(r.drafting.person, len('34 Farnsworth') + len('The agreement is governed by Massachusetts law'));
  // a phrase the AI had already written is not the person's, even if the person repeats it
  const q = attributeApp({
    finalText: 'Fees are paid monthly in arrears.',
    inserts: [{ t: 300, text: 'Fees are paid monthly in arrears.' }],
    persons: [{ t: 200, text: 'keep monthly in arrears' }],
    others: [{ t: 100, text: 'I suggest fees paid monthly in arrears.' }, { t: 300, text: 'Fees are paid monthly in arrears.' }],
  });
  assert.equal(q.drafting.person, 0);
});
