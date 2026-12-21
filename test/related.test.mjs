// Related sessions after a review of one project's month of commits (December 21, 2026): submodule names are not file
// names, a file counts only from its previous commit, a session with no message from the person
// adds nothing, and the session that started a producing session is followed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from './helpers.mjs';

process.env.DTW_HOME = tmpdir('dtw-related-home');
const { findRelatedSessions, startingSessions, namesInText } = await import('../scripts/lib/sessions.mjs');
const { loadSession, relayPromptsFrom } = await import('../scripts/lib/transcript.mjs');

const T = (d, h = 10) => `2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;
const user = (sid, cwd, t, text) => ({ sessionId: sid, cwd, type: 'user', timestamp: t, message: { role: 'user', content: text } });
const tool = (sid, cwd, t, id, name, input) => ({ sessionId: sid, cwd, type: 'assistant', timestamp: t, message: { id: `m${id}`, role: 'assistant', model: 'claude-test-1', content: [{ type: 'tool_use', id, name, input }] } });
const said = (sid, cwd, t, text) => ({ sessionId: sid, cwd, type: 'assistant', timestamp: t, message: { id: `m${t}${text.length}`, role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text }] } });
const save = (dir, sid, recs) => {
  const f = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(f, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
};

test('names: a file name counts only as a whole word', () => {
  assert.equal(namesInText('see Changes.md, then commit', 'Changes.md'), true);
  assert.equal(namesInText('the mac app', 'mac'), true);
  assert.equal(namesInText('this machine runs macOS', 'mac'), false);
  assert.equal(namesInText('all scenarios pass', 'ios'), false);
  assert.equal(namesInText('open nimbalyst-local/wiki/Changes.md', 'wiki/Changes.md'), true);
});

test('related: submodule names, a file before its previous commit, and sessions with no person message do not count', () => {
  const proj = tmpdir('dtw-related-proj');
  const repo = tmpdir('dtw-related-repo');
  fs.mkdirSync(path.join(repo, 'mac'));
  const log = path.join(repo, 'Changes.md');
  fs.writeFileSync(log, '# Changes\n');
  const producing = [loadSession(save(proj, 'prod', [user('prod', repo, T(10), 'update the changelog'), tool('prod', repo, T(10, 11), 'w1', 'Write', { file_path: log, content: '# Changes\nnew\n' })]))];
  // a message naming the submodule "mac" (as a word, and inside "machine")
  save(proj, 'submodule', [user('submodule', repo, T(9), 'the mac app crashed on this machine')]);
  // read the changelog before its previous commit (Dec 5), and after it
  save(proj, 'early', [user('early', repo, T(3), 'start'), tool('early', repo, T(3, 11), 'r1', 'Read', { file_path: log })]);
  save(proj, 'late', [user('late', repo, T(8), 'what changed this week?'), tool('late', repo, T(8, 11), 'r2', 'Read', { file_path: log })]);
  // a session with no message from the person: its only prompt came from another session
  save(proj, 'relayonly', [user('relayonly', repo, T(8), 'Update from the parent session: read Changes.md'), tool('relayonly', repo, T(8, 11), 'r3', 'Read', { file_path: log })]);
  const ids = (fileFrom) =>
    findRelatedSessions({
      producing,
      names: ['mac', path.join(repo, 'mac'), 'Changes.md', log],
      paths: [path.join(repo, 'mac'), log],
      from: Date.parse(T(1)),
      to: Date.parse(T(10, 12)),
      fileFrom,
    })
      .map((s) => s.sessionId)
      .sort();
  assert.deepEqual(ids(null), ['early', 'late']);
  assert.deepEqual(ids(new Map([[log, Date.parse(T(5))]])), ['late']);
});

test('started sessions: the session that sent the prompt is followed, and its own sender too', () => {
  const proj = tmpdir('dtw-started-proj');
  const repo = tmpdir('dtw-started-repo');
  const port = 'Port session for Windows, from session "Text misread simulation". Read first: the research note, then apply the same rule to the Windows reader.';
  const plan = 'Plan the misread fix across every platform and start one port session per platform when the rule is settled.';
  const top = save(proj, 'top', [user('top', repo, T(1), 'The click misread worries me. Plan a fix that waits for a second reading.'), tool('top', repo, T(1, 11), 's1', 'mcp__nimbalyst-host__spawn_session', { title: 'Planner', prompt: plan })]);
  const mid = save(proj, 'mid', [
    user('mid', repo, T(1, 12), `[11:00 · session: Top (abcd1234)]\n${plan}`),
    said('mid', repo, T(1, 13), 'A second reading on every platform.'),
    user('mid', repo, T(1, 14), 'Yes, and keep the old behaviour for long lines.'),
    tool('mid', repo, T(1, 15), 's2', 'mcp__nimbalyst-host__spawn_session', { title: 'Windows port', prompt: port }),
  ]);
  const child = save(proj, 'child', [user('child', repo, T(1, 16), `[13:50 · session: Text misread simulation (1e30bf99)]\n${port}`)]);
  const relays = relayPromptsFrom([top, mid, child]);
  const s = loadSession(child, { relayPrompts: relays });
  assert.equal(s.records.filter((r) => r.kind === 'person').length, 0, 'the port prompt is not the person');
  const found = startingSessions([s], relays);
  assert.deepEqual(found.map((x) => [x.sessionId, x.startedBy]), [['mid', true], ['top', true]]);
  assert.ok(found[0].records.some((r) => r.kind === 'person' && r.text.includes('long lines')));
  assert.deepEqual(startingSessions([s], relays, 1).map((x) => x.sessionId), ['mid']);
  assert.deepEqual(startingSessions([s], new Set()), []);
});
