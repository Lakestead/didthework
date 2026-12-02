// Edits and reads through Nimbalyst's wiki tools (applyCollabDocEdit, readCollabDoc), which name a
// page by id. The file comes from the tool's result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTranscript, editedPath, wikiReadPath } from '../scripts/lib/transcript.mjs';
import { buildEvents } from '../scripts/lib/evidence.mjs';
import { measureFile } from '../scripts/lib/measures.mjs';
import { tmpdir } from './helpers.mjs';

const EDIT = 'mcp__plugin_nimbalyst-wiki_nimbalyst-local__applyCollabDocEdit';
const READ = 'mcp__plugin_nimbalyst-wiki_nimbalyst-local__readCollabDoc';
const WIKI = '/w/wiki';
const res = (id, t, p, extra = {}) => ({ kind: 'tool_result', id, t, isError: false, text: JSON.stringify({ wikiFolder: WIKI, id: 'X', path: p, ...extra }), result: null });

test('transcript: a wiki edit or read gets the file its result names, as it was then', () => {
  const dir = tmpdir();
  const f = path.join(dir, 's.jsonl');
  const line = (o) => JSON.stringify(o);
  fs.writeFileSync(f, [
    line({ type: 'assistant', timestamp: '2026-11-25T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'e1', name: EDIT, input: { filePath: 'local-wiki://01ABC', replacements: [{ oldText: 'a', newText: 'b' }] } }] } }),
    line({ type: 'user', timestamp: '2026-11-25T10:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: [{ type: 'text', text: JSON.stringify({ wikiFolder: WIKI, id: '01ABC', path: 'Decisions.md', version: 'h1' }) }] }] } }),
    line({ type: 'assistant', timestamp: '2026-11-25T10:01:00Z', message: { content: [{ type: 'tool_use', id: 'r1', name: READ, input: { filePath: 'local-wiki://01DEF' } }] } }),
    line({ type: 'user', timestamp: '2026-11-25T10:01:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: [{ type: 'text', text: JSON.stringify({ wikiFolder: WIKI, id: '01DEF', path: 'The game/Heroes.md', markdown: 'x' }) }] }] } }),
    line({ type: 'assistant', timestamp: '2026-11-25T10:02:00Z', message: { content: [{ type: 'tool_use', id: 'e2', name: EDIT, input: { filePath: 'local-wiki://01ABC', replacements: [{ oldText: 'zz', newText: 'b' }] } }] } }),
    line({ type: 'user', timestamp: '2026-11-25T10:02:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 'e2', is_error: true, content: [{ type: 'text', text: 'oldText not found' }] }] } }),
  ].join('\n'));
  const recs = parseTranscript(f).records.filter((r) => r.kind === 'tool_use');
  assert.equal(editedPath(recs[0]), '/w/wiki/Decisions.md');
  assert.equal(editedPath(recs[1]), null, 'a read is not an edit');
  assert.equal(wikiReadPath(recs[1]), '/w/wiki/The game/Heroes.md');
  assert.equal(editedPath(recs[2]), null, 'a failed edit changed nothing');
});

test('evidence: a wiki edit is an AI edit of the artifact; later changes are never the person\'s', () => {
  const doc = '/w/wiki/Decisions.md';
  const v0 = '---\nid: 01ABC\n---\n# Decisions\n\nSix heroes.\n';
  const records = [
    { kind: 'person', t: '2026-11-25T10:00:00Z', text: 'update the decisions page' },
    { kind: 'tool_use', id: 'r0', name: 'Read', t: '2026-11-25T10:00:01Z', input: { file_path: doc } },
    { kind: 'tool_result', id: 'r0', t: '2026-11-25T10:00:02Z', text: '', result: { type: 'text', file: { filePath: doc, content: v0, startLine: 1, numLines: 6, totalLines: 6 } } },
    { kind: 'tool_use', id: 'e1', name: EDIT, t: '2026-11-25T10:01:00Z', wikiPath: doc, input: { filePath: 'local-wiki://01ABC', replacements: [{ oldText: 'Six heroes.', newText: 'Heroes wait at places.' }] } },
    res('e1', '2026-11-25T10:01:01Z', 'Decisions.md'),
    { kind: 'tool_use', id: 'e2', name: EDIT, t: '2026-11-25T10:02:00Z', wikiPath: doc, input: { filePath: 'local-wiki://01ABC', replacements: [], content: '# Decisions\n\nHeroes wait at places.\nPacks are free.\n' } },
    res('e2', '2026-11-25T10:02:01Z', 'Decisions.md'),
    { kind: 'person', t: '2026-11-25T10:05:00Z', text: 'thanks' },
  ];
  const { events, trackers } = buildEvents([{ role: 'producing', records }], new Map([[doc, {}]]), { kind: 'doc' });
  const edits = events.filter((e) => e.kind === 'ai_edit');
  assert.equal(edits.length, 2);
  assert.match(edits[0].text, /^Wiki edit \/w\/wiki\/Decisions\.md \[ARTIFACT\] \(1 replacement\)$/);
  assert.match(edits[1].text, /rewrote the page/);
  const tr = trackers.get(doc);
  assert.equal(tr.raw, '---\nid: 01ABC\n---\n# Decisions\n\nHeroes wait at places.\nPacks are free.\n', 'body replaced, frontmatter kept');
  assert.deepEqual(tr.steps.map((s) => s.actor), ['ai', 'ai']);
  // The tool saved a slightly different file than rebuilt (it normalized it); seen after the
  // person's next message, that difference is unknown, not a hand edit.
  tr.personTurn();
  const saved = '---\nid: 01ABC\nupdated: 2026-11-25\n---\n# Decisions\n\nHeroes wait at places.\nPacks are free.\n';
  tr.observe(saved, Date.parse('2026-11-25T10:06:00Z'), null, { final: true });
  assert.equal(tr.steps.at(-1).actor, 'unknown');
  const m = measureFile(tr, saved, []);
  assert.equal(m.editing.person, 0);
  assert.ok(m.editing.unknown > 0);
  assert.equal(events.filter((e) => e.kind === 'person_edit').length, 0);
});
