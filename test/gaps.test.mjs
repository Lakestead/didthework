// Tests for the 0.2.0 fixes: shell-write attribution, related sessions, word-level measures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { shellWrites } from '../scripts/lib/shell.mjs';
import { findDocSessions } from '../scripts/lib/sessions.mjs';
import { FileTracker, measureFile } from '../scripts/lib/measures.mjs';
import { prepare, computeRun } from '../scripts/dtw.mjs';
import { placeFixture, tmpdir } from './helpers.mjs';

// ---------- 1. shell commands ----------

test('shell: heredoc that writes another file while naming the doc does not write the doc', () => {
  const r = shellWrites('cd "/w/docs"; cat > notes.md <<\'EOF\'\nSee [the plan](plan.md) for details.\nEOF', '/tmp');
  assert.deepEqual(r.writes.map((w) => w.path), ['/w/docs/notes.md']);
  assert.equal(r.writes[0].content, 'See [the plan](plan.md) for details.\n');
  const py = shellWrites('cd /w/docs; python3 - <<\'EOF\'\np = "other.md"\ns = "Read plan.md first."\nopen(p, "w").write(s)\nEOF', '/');
  assert.deepEqual(py.writes.map((w) => w.path), ['/w/docs/other.md']);
  assert.equal(py.opaque, false);
});

test('shell: cd plus a relative name, and python open(p, "w") with p assigned earlier', () => {
  assert.deepEqual(shellWrites('cd /w/docs && echo hi >> plan.md', '/').writes.map((w) => [w.path, w.append]), [['/w/docs/plan.md', true]]);
  const py = shellWrites('cd "/w/docs" && python3 - <<\'EOF\'\np = "plan.md"\ns = open(p).read()\nopen(p, "w").write(s.replace("a", "b"))\nEOF', '/');
  assert.deepEqual(py.writes.map((w) => w.path), ['/w/docs/plan.md']);
  const abs = shellWrites('python3 - <<EOF\nimport pathlib\np = pathlib.Path("/w/docs/plan.md")\np.write_text(p.read_text().upper())\nEOF', '/');
  assert.deepEqual(abs.writes.map((w) => w.path), ['/w/docs/plan.md']);
  const loop = shellWrites('cd /w/docs; python3 - <<\'EOF\'\nfor p in ["a.md", "plan.md"]:\n    open(p, "w").write(open(p).read())\nEOF', '/');
  assert.deepEqual(loop.writes.map((w) => w.path), ['/w/docs/a.md', '/w/docs/plan.md']);
  const varShell = shellWrites('D="/w/docs"; cat > "$D/plan.md" <<\'X\'\nnew\nX', '/');
  assert.deepEqual(varShell.writes.map((w) => [w.path, w.content]), [['/w/docs/plan.md', 'new\n']]);
});

test('shell: read-only commands write nothing', () => {
  for (const cmd of [
    'cat plan.md | wc -l',
    'grep -n tomato plan.md; ls -la plan.md 2>/dev/null',
    'wc -c plan.md && head -20 plan.md',
    'sed -n 1,5p plan.md',
    'cp plan.md /tmp/backup.md',
    "python3 -c \"print(open('plan.md').read())\"",
    'cat plan.md > /tmp/copy.md 2>&1',
  ]) {
    const r = shellWrites(cmd, '/w/docs');
    assert.ok(!r.writes.some((w) => w.path === '/w/docs/plan.md'), cmd);
  }
  assert.deepEqual(shellWrites("sed -i '' 's/a/b/' plan.md", '/w/docs').writes.map((w) => w.path), ['/w/docs/plan.md']);
  assert.deepEqual(shellWrites('cp /tmp/new.md plan.md', '/w/docs').writes.map((w) => w.path), ['/w/docs/plan.md']);
  // a script we cannot read is opaque, never a write of a named file
  assert.deepEqual(shellWrites('python3 tool.py plan.md', '/w/docs'), { writes: [], opaque: true, broad: false });
});

// ---------- fixture project ----------

const FINAL = '# Plan\n\nPlant sweet peppers in May.\nWater twice a week.\n';

function gapSetup() {
  const root = tmpdir();
  const dir = path.join(root, 'work');
  fs.mkdirSync(dir);
  const doc = path.join(dir, 'plan.md');
  fs.writeFileSync(doc, FINAL);
  const projects = path.join(root, 'projects');
  const vars = { __DOC__: doc, __DIR__: dir };
  for (const [fx, name] of [
    ['gap-a-write.jsonl', 'sess-a'],
    ['gap-b-mention.jsonl', 'sess-mention'],
    ['gap-d-nochange.jsonl', 'sess-nochange'],
    ['gap-c-cdwrite.jsonl', 'sess-cdwrite'],
    ['gap-r1-related.jsonl', 'sess-related'],
    ['gap-r2-old.jsonl', 'sess-old'],
    ['gap-r3-reader.jsonl', 'sess-reader'],
  ]) placeFixture(projects, '-work', fx, `${name}.jsonl`, vars);
  placeFixture(projects, '-elsewhere', 'gap-r4-elsewhere.jsonl', 'sess-elsewhere.jsonl', vars);
  process.env.DTW_CLAUDE_PROJECTS = projects;
  process.env.DTW_HOME = tmpdir();
  return { doc, dir, projects };
}

test('sessions: reads, mentions and a no-op sed are not producing; cd + relative python write is', () => {
  const { doc } = gapSetup();
  const found = findDocSessions(doc);
  assert.deepEqual(found.map((s) => s.sessionId), ['sess-a', 'sess-cdwrite']);
  assert.equal(found[1].shellTouches, 1);
});

// ---------- 2. related sessions ----------

test('related sessions: same project, names or reads the doc, within 30 days before the first edit', () => {
  const { doc } = gapSetup();
  const { manifest } = prepare({ file: doc });
  assert.deepEqual(manifest.sessions.map((s) => s.sessionId), ['sess-a', 'sess-cdwrite']);
  assert.deepEqual(manifest.related_sessions.map((s) => s.sessionId).sort(), ['sess-mention', 'sess-nochange', 'sess-reader', 'sess-related']);
  const events = JSON.parse(fs.readFileSync(path.join(process.env.DTW_HOME, 'work', manifest.run_id, 'events.json'), 'utf8'));
  const rel = events.filter((e) => e.related);
  assert.ok(rel.some((e) => e.who === 'person' && e.text.startsWith('Before we write plan.md')));
  assert.ok(rel.some((e) => e.who === 'ai' && e.text.includes('soil test')));
  assert.ok(!rel.some((e) => e.kind === 'ai_tools' || e.kind === 'ai_edit'), 'related sessions add no tool actions');
  assert.ok(!events.some((e) => e.text.includes('some day I will write')), 'outside the 30-day window');
  assert.ok(!events.some((e) => e.text.includes('plan.md should mention peppers')), 'other project folder');
  // ordered by time across sessions
  const ts = events.map((e) => Date.parse(e.t));
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
  const res = computeRun(manifest.run_id, { items: [], rounds: [] }, {});
  assert.equal(res.payload.counts.sessions, 6);
});

test('related sessions: --no-related and --session', () => {
  const { doc } = gapSetup();
  const none = prepare({ file: doc, noRelated: true }).manifest;
  assert.equal(none.related_sessions.length, 0);
  const one = prepare({ file: doc, noRelated: true, sessionIds: ['sess-old', 'sess-a'] }).manifest;
  assert.deepEqual(one.related_sessions.map((s) => [s.sessionId, s.explicit]), [['sess-old', true]]);
  const events = JSON.parse(fs.readFileSync(path.join(process.env.DTW_HOME, 'work', one.run_id, 'events.json'), 'utf8'));
  assert.ok(events.some((e) => e.related && e.text.includes('some day I will write')));
  assert.throws(() => prepare({ file: doc, sessionIds: ['no-such-session'] }), /no session/);
});

test('measures ignore related sessions; shell edit confirmed by a Read, later hand edit to the person', () => {
  const { doc } = gapSetup();
  const withRel = prepare({ file: doc }).manifest;
  const without = prepare({ file: doc, noRelated: true }).manifest;
  const a = computeRun(withRel.run_id, { items: [], rounds: [] }, {}).payload.measures;
  const b = computeRun(without.run_id, { items: [], rounds: [] }, {}).payload.measures;
  assert.deepEqual(a, b);
  // First version "# Plan" 5 + "Plant ... in May." without "tomatoes" 11 + "Water twice a week." 16.
  // The related session's person message contains "Water twice a week" but cannot claim drafting.
  assert.deepEqual(a.drafting, { person: 0, ai: 32 });
  // The python edit (tomatoes -> peppers, 8 + 7) is the AI's: a Read in the same turn showed it.
  // "sweet" (5) was added later by hand.
  assert.deepEqual(a.editing, { person: 5, ai: 15 });
});

// ---------- 3. word-level measures ----------

const tr = (kind = 'doc') => new FileTracker('/x/a.md', { kind });
const write = (t, content, n = 1) => t.aiWrite({ name: 'Write', input: { content } }, { type: n === 1 ? 'create' : 'update', originalFile: null }, n, n);

test('word level: rewording one word in a long line counts only that word', () => {
  const t = tr();
  const line = 'The quick brown fox jumps over the lazy dog while the farmer watches from the porch.';
  write(t, line + '\n');
  t.observe(line.replace('brown', 'red') + '\n', 2, null, { final: true }); // hand edit
  const m = measureFile(t, '', []);
  assert.deepEqual(m.editing, { person: 8, ai: 0, unknown: 0 }); // "brown" 5 + "red" 3
  assert.equal(m.drafting.ai, line.replace(/\s/g, '').length - 5);
});

test('word level: a moved paragraph keeps its author and counts once', () => {
  const t = tr();
  const A = 'Alpha paragraph with several words in it.';
  const B = 'Beta paragraph that the person moves to the top.';
  write(t, `${A}\n\n${B}\n`);
  t.observe(`${B}\n\n${A}\n`, 2, null, { final: true });
  const m = measureFile(t, '', []);
  const chars = (s) => s.replace(/\s/g, '').length;
  assert.equal(m.editing.person, Math.min(chars(A), chars(B)));
  assert.equal(m.drafting.ai, chars(A) + chars(B));
});

test('hand edit after a shell edit: Read in the same turn splits it; without one it is unknown, not AI', () => {
  // with a Read right after the shell command
  const t = tr();
  write(t, 'one two three\n');
  t.personTurn();
  t.shellWrite({ content: null }, 2, 2); // python rewrote it
  t.observe('one TWO three\n', 3); // Read in the same turn
  t.personTurn();
  t.observe('one TWO three four\n', 4, null, { final: true });
  let m = measureFile(t, '', []);
  assert.deepEqual(m.editing, { person: 4, ai: 6, unknown: 0 });
  // no Read before the person spoke again: the gap cannot be split
  const u = tr();
  write(u, 'one two three\n');
  u.personTurn();
  u.shellWrite({ content: null }, 2, 2);
  u.personTurn();
  u.observe('one TWO three four\n', 4, null, { final: true });
  m = measureFile(u, '', []);
  assert.deepEqual(m.editing, { person: 0, ai: 0, unknown: 10 });
  // a heredoc write is computable: no gap at all
  const c = tr();
  write(c, 'one two three\n');
  c.shellWrite({ content: 'one TWO three\n' }, 2, 2);
  c.personTurn();
  c.observe('one TWO three four\n', 4, null, { final: true });
  m = measureFile(c, '', []);
  assert.deepEqual(m.editing, { person: 4, ai: 6, unknown: 0 });
});

test('word level: a 150 KB doc with 300 versions measures in reasonable time', () => {
  const t = tr();
  const para = (i) => `Paragraph ${i}: ` + Array.from({ length: 40 }, (_, k) => `word${(i * 7 + k) % 97}`).join(' ') + '.';
  let lines = Array.from({ length: 560 }, (_, i) => para(i));
  write(t, lines.join('\n\n') + '\n');
  for (let v = 2; v <= 300; v++) {
    const k = (v * 37) % lines.length;
    lines[k] = lines[k].replace(/word\d+/, `edit${v}`);
    t.aiWrite({ name: 'Write', input: { content: lines.join('\n\n') + '\n' } }, { type: 'update' }, v, v);
  }
  assert.ok(lines.join('\n\n').length > 150_000);
  const start = Date.now();
  const m = measureFile(t, '', []);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 20_000, `took ${elapsed} ms`);
  assert.ok(m.editing.ai > 0 && m.editing.ai < 5000, `editing ${m.editing.ai}`);
});
