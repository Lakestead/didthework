import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { prepare, computeRun } from '../scripts/dtw.mjs';
import { diffLines } from '../scripts/lib/measures.mjs';
import { docSetup, commitSetup, tmpdir } from './helpers.mjs';

test('diffLines matches the longest common subsequence', () => {
  const { pairs } = diffLines(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd', 'e']);
  assert.deepEqual(pairs, [[0, 0], [2, 2], [3, 3]]);
});

test('doc: drafting and editing by who produced each change', () => {
  const { doc, projects } = docSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  process.env.DTW_HOME = tmpdir();
  const { manifest } = prepare({ file: doc });
  assert.equal(manifest.sessions.length, 1);
  assert.equal(manifest.person_messages, 4); // the closing "thanks" falls after the last edit
  const res = computeRun(manifest.run_id, { items: [], rounds: [] }, {});
  // Characters of tokens (whitespace not counted). First version (first AI write), all of it
  // survives: "# Garden plan" 11 + "Plant tomatoes in May." 19 + "Water twice a week." 16
  assert.deepEqual(res.payload.measures.drafting, { person: 0, ai: 46 });
  // Later: pasted sentence via AI edit -> person 35; hand edit adds the word "early" -> person 5;
  // AI adds "Harvest in August." -> ai 16
  assert.deepEqual(res.payload.measures.editing, { person: 40, ai: 16 });
  assert.equal(res.unknown.drafting, 0);
});

test('doc: a hand edit after the last session counts as person editing', () => {
  const { doc, projects } = docSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  process.env.DTW_HOME = tmpdir();
  const { manifest } = prepare({ file: doc });
  fs.appendFileSync(doc, 'Mulch in June.\n'); // 12 token chars typed by hand
  const res = computeRun(manifest.run_id, { items: [], rounds: [] }, {});
  assert.deepEqual(res.payload.measures.editing, { person: 52, ai: 16 });
});

test('commit: added lines, pasted text and pre-commit hand edits', () => {
  const { repo, projects } = commitSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  process.env.DTW_HOME = tmpdir();
  const { manifest } = prepare({ commit: 'HEAD', cwd: repo });
  assert.equal(manifest.kind, 'commit');
  assert.equal(manifest.sessions.length, 1);
  const res = computeRun(manifest.run_id, { items: [], rounds: [] }, {});
  // app.js first version, in the lines the commit adds: "export function add(x, y) {" 23 +
  // "return x + y;" 10 + "}" 1; notes.md "# Notes" 6. notes.md "The add function never throws on
  // numbers." (35) was typed by the person first.
  assert.deepEqual(res.payload.measures.drafting, { person: 35, ai: 40 });
  // hand edit before commit adds "// sum" -> 5 token chars
  assert.deepEqual(res.payload.measures.editing, { person: 5, ai: 0 });
  assert.equal(res.payload.artifact_ref.length, 40);
  assert.match(res.payload.artifact_hash, /^[0-9a-f]{64}$/);
  assert.equal(res.payload.work_kind, 'code');
  assert.equal(res.payload.label, 'add function');
  assert.ok(fs.existsSync(path.join(process.env.DTW_HOME, 'work', manifest.run_id, 'artifact.txt')));
});

import { FileTracker, measureFile } from '../scripts/lib/measures.mjs';

test('Edit results with originalFile null (not recorded) do not read as a deleted file', () => {
  const tr = new FileTracker('/x/a.md');
  tr.aiWrite({ name: 'Write', input: { content: 'one line here\n' } }, { type: 'create', originalFile: null }, 1, 1);
  tr.aiWrite({ name: 'Edit', input: { old_string: 'one line here', new_string: 'one line here\ntwo line here' } }, { originalFile: null }, 2, 2);
  assert.equal(tr.steps.length, 2);
  assert.ok(tr.steps.every((s) => s.actor === 'ai'));
  const m = measureFile(tr, 'one line here\ntwo line here\n', []);
  assert.deepEqual(m.drafting, { person: 0, ai: 11, unknown: 0 });
  assert.deepEqual(m.editing, { person: 0, ai: 11, unknown: 0 });
});

test('changes after an AI shell write go to the AI; lost track without one is unknown', () => {
  const tr = new FileTracker('/x/a.md');
  tr.aiWrite({ name: 'Write', input: { content: 'alpha\n' } }, { type: 'create', originalFile: null }, 1, 1);
  tr.bashMention(); // python heredoc rewrote the file
  tr.aiWrite({ name: 'Edit', input: { old_string: 'not there', new_string: 'x' } }, { originalFile: null }, 2, 2); // cannot apply
  tr.observe('alpha\nbeta gamma\n', 3, null, { final: true });
  assert.equal(tr.steps.at(-1).actor, 'ai');
  const tr2 = new FileTracker('/x/b.md');
  tr2.aiWrite({ name: 'Write', input: { content: 'alpha\n' } }, { type: 'create', originalFile: null }, 1, 1);
  tr2.aiWrite({ name: 'Edit', input: { old_string: 'not there', new_string: 'x' } }, { originalFile: null }, 2, 2);
  tr2.observe('alpha\nbeta gamma\n', 3, null, { final: true });
  assert.equal(tr2.steps.at(-1).actor, 'unknown');
});
