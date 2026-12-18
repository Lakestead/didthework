// Microsoft documents (decided by Karl Wirth, December 17, 2026): kebab-case and camelCase tool
// names, more Office writers, hand edits after the last read, whole-document writes, the .docx
// extraction fix with the old extraction as a fallback, review-only stamps, comments as evidence
// and local snapshots of Office files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseRef, classify, snakeName } from '../scripts/lib/connector.mjs';
import { shellWrites } from '../scripts/lib/shell.mjs';
import { officeText, officeTextVariants, officeNotes } from '../scripts/lib/office.mjs';
import { ownInsert } from '../scripts/lib/appwriting.mjs';
import { tokenize } from '../scripts/lib/measures.mjs';
import { addedLinesEdit } from '../scripts/lib/evidence.mjs';
import { verifyOutput } from '../scripts/lib/verify.mjs';
import { snapshotAfterShell, loadSnapshots, snapDir } from '../scripts/lib/officesnap.mjs';
import { prepare, computeRun, officeMatchesHash } from '../scripts/dtw.mjs';
import { handle } from '../scripts/hook.mjs';
import * as L from '../scripts/lib/live.mjs';
import { hashArtifact } from '../scripts/lib/score.mjs';
import { tmpdir, zipEntries } from './helpers.mjs';

const ID = '01ABCDEFGHIJKLMNOPQRSTUVWXYZ2345';
const MS = (t) => `mcp__ms365__${t}`;
const use = (name, input) => ({ kind: 'tool_use', id: 'x', name, input });
const OUT = { items: [], rounds: [], key_claims: [], understanding: [] };
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docx = (paras, extra = {}) => zipEntries({ 'word/document.xml': `<w:document ${W}><w:body>${paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`, ...extra });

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
  const done = () => {
    for (const k of Object.keys(env)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(done);
    done();
    return r;
  } catch (e) {
    done();
    throw e;
  }
}

// One session file in a fresh projects folder; returns the env for prepare.
function oneSession(sid, cwd, recs) {
  const root = tmpdir();
  const projects = path.join(root, 'projects');
  fs.mkdirSync(path.join(projects, '-w'), { recursive: true });
  fs.writeFileSync(path.join(projects, '-w', `${sid}.jsonl`), session(sid, cwd, recs));
  return { root, env: { DTW_CLAUDE_PROJECTS: projects, DTW_CODEX_SESSIONS: path.join(root, 'codex'), DTW_HOME: path.join(root, 'home') } };
}
const eventsOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));

// ---------- 1. tool names ----------

test('microsoft: kebab-case and camelCase tool names are read by the same rule as snake_case', () => {
  const ref = parseRef(ID, 'm365');
  const role = (name, input = { driveId: 'b!x', driveItemId: ID, address: 'A1:B2' }) => classify(use(MS(name), input), '', ref).role;
  for (const n of ['get-drive-item', 'get-excel-range', 'get-excel-used-range', 'list-excel-worksheets', 'search-onedrive-files', 'getDriveItem', 'GetDriveItem', 'listDriveItemVersions']) assert.equal(role(n), 'read', n);
  for (const n of ['update-excel-range', 'upload-file-content', 'updateExcelRange', 'find-and-replace', 'findAndReplace']) assert.equal(role(n, { driveItemId: ID, values: 'new text in the sheet' }), 'write', n);
  assert.equal(role('share-drive-item'), 'meta');
  assert.equal(role('move-rename-onedrive-item'), 'meta');
  // copy-drive-item reads its source and creates the copy, like copy_file
  assert.equal(role('copy-drive-item'), 'read');
  const copy = parseRef('01COPYCOPYCOPYCOPYCOPYCOPYCOPY99', 'm365');
  assert.deepEqual(classify(use(MS('copy-drive-item'), { driveItemId: ID }), '{"id":"01COPYCOPYCOPYCOPYCOPYCOPYCOPY99"}', copy), { role: 'create', parent: ID });
  // a verb must be a whole word: "getaway" and "readme" are not reads
  assert.equal(snakeName('getawayPlan'), 'getaway_plan');
  assert.equal(role('getawayPlan', { driveItemId: ID, text: 'some new text here' }), 'write');
});

// ---------- 2. shell writers ----------

test('microsoft: pandoc -o, soffice --convert-to, zip and a python .save() are writes of the named file', () => {
  const w = (cmd) => shellWrites(cmd, '/w').writes.map((x) => x.path);
  assert.deepEqual(w('pandoc notes.md -o report.docx'), ['/w/report.docx']);
  assert.deepEqual(w('pandoc --output=report.docx notes.md'), ['/w/report.docx']);
  assert.deepEqual(w('pandoc --output report.docx notes.md'), ['/w/report.docx']);
  assert.deepEqual(w('soffice --headless --convert-to docx notes.md'), ['/w/notes.docx']);
  assert.deepEqual(w('libreoffice --convert-to "docx:MS Word 2007 XML" --outdir out a.md'), ['/w/out/a.docx']);
  assert.deepEqual(w(`python3 -c "import openpyxl; wb=openpyxl.Workbook(); wb.save('fees.xlsx')"`), ['/w/fees.xlsx']);
  assert.deepEqual(w(`python3 -c "p='deck.pptx'; prs.save(p)"`), ['/w/deck.pptx']);
  assert.deepEqual(w('cd unpacked && zip -r ../report.docx .'), ['/w/report.docx']);
  // reads stay reads
  assert.deepEqual(w('pandoc report.docx -t markdown'), []);
  assert.deepEqual(w(`python3 -c "from docx import Document; print(Document('report.docx').paragraphs)"`), []);
  // a save to a name the script computes cannot be named, so the command may write anything
  assert.equal(shellWrites('python3 -c "prs.save(sys.argv[1])" deck.pptx', '/w').opaque, true);
});

// ---------- 3. hand edit after the last read ----------

const AGENT = 'The quarterly plan covers three goals for the sales team in the northern region this year.';
const HAND = 'Karl added this sentence by hand in Word after reviewing the numbers closely.';

function appRun(recs, finalText, extra = {}) {
  const { root, env } = oneSession('s', '/w', recs);
  const exp = path.join(root, 'export.txt');
  fs.writeFileSync(exp, finalText);
  return withEnv(env, () => {
    const { dir, manifest } = prepare({ app: ID, appType: 'm365', textFile: exp, ...extra });
    return { manifest, events: eventsOf(dir), res: computeRun(manifest.run_id, OUT) };
  });
}

test('microsoft: text added after the agent\'s last clean read is a PERSON EDIT for the scorer, and the person\'s in Drafting', () => {
  const { manifest, events, res } = appRun([
    person('2026-12-01T10:00:00Z', 'Draft the quarterly plan in the Word doc'),
    call('2026-12-01T10:00:10Z', 'w1', MS('update_file_content'), { item_id: ID, content: AGENT }),
    result('2026-12-01T10:00:11Z', 'w1', 'ok'),
    call('2026-12-01T10:00:20Z', 'r1', MS('get_file_content'), { item_id: ID }),
    result('2026-12-01T10:00:21Z', 'r1', AGENT),
  ], `${AGENT}\n${HAND}`);
  assert.equal(manifest.hand_edits, 1);
  const ed = events.find((e) => e.kind === 'person_edit');
  assert.equal(ed.said, HAND);
  assert.ok(ed.final);
  assert.match(ed.text, /after the agent last read it/);
  assert.ok(res.appWriting.drafting.person >= 60);
  // the scorer may quote it as an edit
  const v = verifyOutput({ items: [{ category: 'insights', by: 'person', weight: 2, event: ed.n, quote: 'reviewing the numbers closely', summary: 'x' }], rounds: [] }, events);
  assert.equal(v.items.length, 1);
});

test('microsoft: a layout difference between the agent\'s read and the export is not a hand edit', () => {
  const h = addedLinesEdit('the doc', '# Plan\n\n- Three goals for the team this year.', 'Plan\nThree goals for the team this year.');
  assert.equal(h, null);
  assert.ok(addedLinesEdit('the doc', '# Plan', 'Plan\nA new sentence the person wrote.'));
});

// ---------- 4. whole-document writes ----------

const MEMO = 'Karl wrote this whole memo himself in Word over two days with careful reasoning about pricing and risk. It has many sentences of his own.';
const SECTION = 'The rewritten risk section now names three concrete risks and a mitigation for each one of them.';

test('microsoft: a whole-document write counts as AI only for what it added beyond the agent\'s latest read', () => {
  assert.deepEqual(ownInsert(MEMO, `${MEMO}\n${SECTION}`), [tokenize(SECTION).join(' ')]);
  // an insert that is not the whole document is the agent's in full
  assert.deepEqual(ownInsert(MEMO, SECTION), [SECTION]);
  assert.deepEqual(ownInsert(null, MEMO), [MEMO]);
  const { res } = appRun([
    person('2026-12-01T10:00:00Z', 'Review my memo and improve the weak part'),
    call('2026-12-01T10:00:20Z', 'r1', MS('get_file_content'), { item_id: ID }),
    result('2026-12-01T10:00:21Z', 'r1', MEMO),
    call('2026-12-01T10:00:30Z', 'w1', MS('update_file_content'), { item_id: ID, content: `${MEMO}\n${SECTION}` }),
    result('2026-12-01T10:00:31Z', 'w1', 'ok'),
  ], `${MEMO}\n${SECTION}`);
  const d = res.appWriting.drafting;
  const sectionChars = SECTION.replace(/\s/g, '').length;
  assert.equal(d.ai, sectionChars, 'only the rewritten section is the AI\'s');
  assert.equal(d.unknown, MEMO.replace(/\s/g, '').length - d.person, 'the memo stays unknown, never the AI\'s');
  assert.equal(res.scores.doing, null, 'too little is traced, so Writing is n/a');
});

// ---------- 5. .docx extraction and old marks ----------

test('microsoft: .docx extraction skips a moved paragraph\'s old place and keeps the text after a text box; an old mark still checks', () => {
  const xml = `<w:document ${W}><w:body>
<w:p><w:moveFrom w:id="3"><w:r><w:t>Moved paragraph.</w:t></w:r></w:moveFrom></w:p>
<w:p><w:moveTo w:id="4"><w:r><w:t>Moved paragraph.</w:t></w:r></w:moveTo></w:p>
<w:p><w:r><w:t xml:space="preserve">Before box </w:t></w:r><w:r><mc:AlternateContent><mc:Choice><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t>Text box words</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox><w:txbxContent><w:p><w:r><w:t>Text box words</w:t></w:r></w:p></w:txbxContent></v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>after box</w:t></w:r></w:p>
</w:body></w:document>`;
  const f = path.join(tmpdir(), 'tb.docx');
  fs.writeFileSync(f, zipEntries({ 'word/document.xml': xml }));
  const text = officeText(f);
  assert.equal(text.match(/Moved paragraph\./g).length, 1);
  assert.match(text, /Before box after box\nText box words/);
  assert.equal(text.match(/Text box words/g).length, 1);
  const [now, old] = officeTextVariants(f);
  assert.equal(now, text);
  assert.notEqual(old, now);
  assert.equal(officeMatchesHash(f, hashArtifact(now)), true);
  assert.equal(officeMatchesHash(f, hashArtifact(old)), true, 'a mark made with the old extraction still checks');
  assert.equal(officeMatchesHash(f, hashArtifact('other text')), false);
  // a plain .docx reads the same both ways
  const g = path.join(tmpdir(), 'plain.docx');
  fs.writeFileSync(g, docx(['One.', 'Two.']));
  assert.deepEqual(officeTextVariants(g), ['One.\nTwo.']);
});

// ---------- 6. the stamp skill asks for the driveItem id ----------

test('microsoft: the stamp skill tells the agent to pass the driveItem id with --type m365 for a SharePoint or OneDrive link', () => {
  for (const f of ['skills/dtw/SKILL.md', 'codex-skills/dtw/SKILL.md']) {
    const s = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(s, /SharePoint or OneDrive link/);
    assert.match(s, /driveItem id/);
    assert.match(s, /--type m365/);
  }
});

// ---------- 7. review-only stamps ----------

test('microsoft: a local .docx the agent only read can be stamped, with Writing n/a and Self-scored', () => {
  const root = tmpdir();
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const f = path.join(work, 'report.docx');
  fs.writeFileSync(f, docx([MEMO]));
  const { env } = oneSession('sess-review', work, [
    person('2026-12-01T09:00:00Z', 'Review my report and tell me what is weak'),
    call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: 'pandoc report.docx -t markdown' }),
    result('2026-12-01T09:00:21Z', 'b1', MEMO),
  ]);
  withEnv(env, () => {
    const { dir, manifest } = prepare({ file: f });
    assert.equal(manifest.review_only, true);
    assert.equal(manifest.sessions.length, 1);
    const events = eventsOf(dir);
    assert.ok(!events.some((e) => e.kind === 'ai_edit'), 'a read is never an edit');
    assert.ok(events.some((e) => e.kind === 'person'));
    const res = computeRun(manifest.run_id, OUT);
    assert.equal(res.scores.doing, null);
    assert.equal(res.payload.live.claimed, 'self');
    assert.equal(res.payload.live.reason, 'No producing session.');
    assert.equal(res.payload.artifact_hash, hashArtifact(officeText(f)));
  });
});

test('microsoft: a Microsoft 365 file the agent only read can be stamped, with Writing n/a', () => {
  const { manifest, events, res } = appRun([
    person('2026-12-01T10:00:00Z', 'Review my memo in OneDrive'),
    call('2026-12-01T10:00:20Z', 'r1', MS('get-drive-item'), { driveId: 'b!x', driveItemId: ID }),
    result('2026-12-01T10:00:21Z', 'r1', '{"name":"memo.docx"}'),
  ], MEMO);
  assert.equal(manifest.review_only, true);
  assert.equal(manifest.measured, false);
  assert.ok(!events.some((e) => e.kind === 'ai_edit'));
  assert.equal(res.appWriting, null);
  assert.equal(res.scores.doing, null);
  assert.equal(res.payload.live.reason, 'No producing session.');
});

// ---------- 8. comments as evidence ----------

test('microsoft: the person\'s own Word comments reach the scorer as PERSON COMMENT events and stay out of the hash; an agent\'s comment does not', () => {
  const root = tmpdir();
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const f = path.join(work, 'report.docx');
  const body = `<w:document ${W}><w:body><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>The fee is monthly.</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p><w:p><w:r><w:t>Scope covers two sites.</w:t></w:r></w:p></w:body></w:document>`;
  const comments = `<w:comments ${W}><w:comment w:id="0" w:author="K"><w:p><w:r><w:t>This should be weekly, the client pays per week.</w:t></w:r></w:p></w:comment><w:comment w:id="1" w:author="Claude"><w:p><w:r><w:t>Consider adding a third site.</w:t></w:r></w:p></w:comment></w:comments>`;
  fs.writeFileSync(f, zipEntries({ 'word/document.xml': body, 'word/comments.xml': comments }));
  assert.deepEqual(officeNotes(f).map((n) => n.anchor), ['The fee is monthly.', '']);
  const { env } = oneSession('sess-c', work, [
    person('2026-12-01T09:00:00Z', 'Make the report and suggest one change as a comment'),
    call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: `python3 -c "from docx import Document; d=Document(); d.add_paragraph('x'); d.add_comment(d.paragraphs[0].runs, text='Consider adding a third site.'); d.save('report.docx')"` }),
    result('2026-12-01T09:00:21Z', 'b1', ''),
  ]);
  withEnv(env, () => {
    const { dir, manifest } = prepare({ file: f });
    const events = eventsOf(dir);
    const cs = events.filter((e) => e.kind === 'person_comment');
    assert.equal(cs.length, 1, 'the comment the agent wrote is not the person\'s');
    assert.equal(cs[0].said, 'This should be weekly, the client pays per week.');
    assert.match(cs[0].text, /comment on the words "The fee is monthly\."/);
    assert.equal(manifest.comments, 1);
    assert.equal(manifest.person_messages, 1, 'a comment is not a message');
    assert.match(fs.readFileSync(path.join(dir, 'evidence-01.md'), 'utf8'), /PERSON COMMENT/);
    const v = verifyOutput({ items: [{ category: 'insights', by: 'person', weight: 2, event: cs[0].n, quote: 'the client pays per week', summary: 'x' }], rounds: [{ event: cs[0].n, type: 'info', round: true }] }, events);
    assert.equal(v.items.length, 1, 'a comment can be quoted as the person\'s');
    assert.equal(v.rounds.length, 0, 'a comment is never a round');
    const res = computeRun(manifest.run_id, OUT);
    assert.equal(res.payload.artifact_hash, hashArtifact('The fee is monthly.\nScope covers two sites.'), 'comments stay out of the hash');
  });
});

test('microsoft: speaker notes in a .pptx are read as notes, never as slide text', () => {
  const f = path.join(tmpdir(), 'deck.pptx');
  fs.writeFileSync(f, zipEntries({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Alpha</a:t></a:r></a:p></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="rId9" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
    'ppt/notesSlides/notesSlide1.xml': '<p:notes><a:p><a:r><a:t>Say why alpha comes first.</a:t></a:r></a:p><a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:notes>',
  }));
  assert.equal(officeText(f), '## Slide 1\nAlpha');
  assert.deepEqual(officeNotes(f), [{ kind: 'note', text: 'Say why alpha comes first.', slide: 1 }]);
});

// ---------- 9. local snapshots ----------

const A = 'Agent paragraph one about the client project scope and the timeline for delivery.';
const H1 = 'Karl rewrote the pricing paragraph by hand in Word with the final figures for this year.';
const H2 = 'Karl also added a closing note about the renewal terms and the notice period.';

test('microsoft: the hook keeps the text of an Office file a shell command changed, on this machine only, and records nothing in the chain', async () => {
  const home = tmpdir();
  const work = tmpdir();
  const f = path.join(work, 'report.docx');
  await withEnv({ DTW_HOME: home, DTW_LIVE_NO_SEND: '1' }, async () => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
    fs.writeFileSync(f, docx([A]));
    const hook = (id, command) => handle(JSON.stringify({ session_id: 'sess-h', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: id, cwd: work }));
    assert.equal(await hook('toolu_1', `python3 -c "from docx import Document; d=Document(); d.save('report.docx')"`), 'office');
    assert.equal(await hook('toolu_2', 'pandoc report.docx -t plain'), 'ignored', 'unchanged since the last snapshot');
    assert.equal(await hook('toolu_3', 'ls -la'), 'ignored');
    const file = path.join(snapDir(), 'sess-h', 'toolu_1.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const [snap] = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual([snap.path, snap.write, snap.text], [f, true, A]);
    assert.equal(L.readLog('sess-h').length, 0, 'a Bash call adds nothing to the live chain');
    // a file outside the session's working folder is never copied
    const other = path.join(tmpdir(), 'elsewhere.docx');
    fs.writeFileSync(other, docx([A]));
    assert.equal(await hook('toolu_4', `cp ${f} ${other}`), 'ignored');
  });
});

test('microsoft: with snapshots, Writing is measured for a local .docx: agent text is AI, hand edits between and after snapshots are the person\'s', () => {
  const root = tmpdir();
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const f = path.join(work, 'report.docx');
  const write = `python3 -c "from docx import Document; d=Document(); d.add_paragraph('x'); d.save('report.docx')"`;
  const { env } = oneSession('sess-snap', work, [
    person('2026-12-01T09:00:00Z', 'Make me a Word report please'),
    call('2026-12-01T09:00:20Z', 'b1', 'Bash', { command: write }),
    result('2026-12-01T09:00:21Z', 'b1', ''),
    person('2026-12-01T10:00:00Z', 'I changed the pricing, read it again'),
    call('2026-12-01T10:00:20Z', 'b2', 'Bash', { command: 'pandoc report.docx -t plain' }),
    result('2026-12-01T10:00:21Z', 'b2', `${A}\n${H1}`),
  ]);
  withEnv(env, () => {
    const t0 = Date.now();
    // the agent's write
    fs.writeFileSync(f, docx([A]));
    assert.equal(snapshotAfterShell({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: write }, session_id: 'sess-snap', tool_use_id: 'b1', cwd: work }, t0)[0].write, true);
    // the person saves in Word; ten minutes later the agent reads the file
    fs.writeFileSync(f, docx([A, H1]));
    const old = new Date(t0 - 3600_000);
    fs.utimesSync(f, old, old);
    assert.equal(snapshotAfterShell({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pandoc report.docx -t plain' }, session_id: 'sess-snap', tool_use_id: 'b2', cwd: work }, t0)[0].write, false);
    // the person edits once more before stamping
    fs.writeFileSync(f, docx([A, H1, H2]));
    assert.equal(loadSnapshots(['sess-snap'], f).size, 2);
    const { dir, manifest } = prepare({ file: f });
    assert.equal(manifest.snapshots, 2);
    const edits = eventsOf(dir).filter((e) => e.kind === 'person_edit');
    assert.deepEqual(edits.map((e) => e.said), [H1, H2]);
    const res = computeRun(manifest.run_id, OUT);
    const chars = (s) => s.replace(/\s/g, '').length;
    assert.deepEqual(res.appWriting.drafting, { person: chars(H1) + chars(H2), ai: chars(A), unknown: 0 });
    assert.ok(res.scores.doing !== null, 'Writing is measured');
    assert.equal(res.payload.live.claimed, 'self', 'trust is unchanged: scripts are not in the live record');
    // the payload carries the same fields as before: nothing new reaches the server
    assert.deepEqual(Object.keys(res.payload.measures).sort(), ['drafting', 'editing', 'research']);
  });
});

