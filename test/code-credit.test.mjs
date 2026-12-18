// Code in git and on GitHub (December 17, 2026): formatters and tree-rewriting commands are never
// the person's hand edit, each file has its own window, other authors' commits are credited to
// nobody, the person's review comments are Understanding evidence, and Editing has a floor.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from './helpers.mjs';
import { prepare, computeRun, authorship } from '../scripts/dtw.mjs';
import { rewritesTree, shellWrites } from '../scripts/lib/shell.mjs';
import { formattingOnly, splitOutside } from '../scripts/lib/measures.mjs';
import { computeScores, EDITING_FLOOR } from '../scripts/lib/score.mjs';
import { addReviewEvents } from '../scripts/lib/evidence.mjs';
import { verifyOutput, verifyUnderstanding } from '../scripts/lib/verify.mjs';

process.env.DTW_GH = '0'; // never call the GitHub CLI from tests

const ME = { name: 'Me', email: 'me@t' };
const MATE = { name: 'Some Teammate', email: 'mate@t' };
const T = (h, m = 0) => `2026-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
function g(cwd, args, date, who = ME, committer = who) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email } });
}
function setup() {
  const root = tmpdir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  g(repo, ['init', '-q', '-b', 'main'], T(0));
  g(repo, ['config', 'user.email', ME.email], T(0));
  g(repo, ['config', 'user.name', ME.name], T(0));
  fs.writeFileSync(path.join(repo, 'base.js'), 'export const a = 1;\n');
  g(repo, ['add', '.'], T(0));
  g(repo, ['commit', '-q', '-m', 'base'], T(0));
  const projects = path.join(root, 'projects');
  process.env.DTW_CLAUDE_PROJECTS = projects;
  process.env.DTW_CODEX_SESSIONS = path.join(root, 'codex');
  process.env.DTW_HOME = path.join(root, 'home');
  return { root, repo, projects };
}
// A small Claude Code transcript.
function sess(repo, id) {
  const L = [];
  let n = 0;
  const b = { sessionId: id, cwd: repo, version: '2.1.325', userType: 'external' };
  return {
    user(t, text) {
      L.push({ ...b, type: 'user', timestamp: t, message: { role: 'user', content: text } });
    },
    tool(t, name, input, result) {
      const idd = `${id}-c${++n}`;
      L.push({ ...b, type: 'assistant', timestamp: t, message: { id: 'm' + t, role: 'assistant', model: 'claude-test-1', content: [{ type: 'tool_use', id: idd, name, input }] } });
      L.push({ ...b, type: 'user', timestamp: new Date(Date.parse(t) + 1000).toISOString(), message: { role: 'user', content: [{ tool_use_id: idd, type: 'tool_result', content: 'ok' }] }, ...(result ? { toolUseResult: result } : {}) });
    },
    write(t, f, content) {
      this.tool(t, 'Write', { file_path: f, content }, { type: 'create', filePath: f, originalFile: null });
    },
    bash(t, command) {
      this.tool(t, 'Bash', { command }, { stdout: '', stderr: '' });
    },
    save(projects) {
      const d = path.join(projects, '-repo');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, id + '.jsonl'), L.map((x) => JSON.stringify(x)).join('\n') + '\n');
    },
  };
}
const EMPTY = { items: [], rounds: [], key_claims: [], understanding: [] };
function run(args) {
  const { manifest, dir } = prepare(args);
  const res = computeRun(manifest.run_id, EMPTY, {});
  const edits = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8')).filter((e) => e.kind === 'person_edit');
  return { manifest, res, edits };
}

const AI = 'export function add(x, y) {\n  return x + y;\n}\n';
const HAND = 'export function add(x, y) {\n  if (typeof x !== "number") throw new TypeError("x");\n  return x + y;\n}\n';
const UGLY = "export function add(x,y){\n  const s = 'sum'\n  return x+y\n}\nexport const list = [1,2,3]\n";
const PRETTY = 'export function add(x, y) {\n  const s = "sum";\n  return x + y;\n}\nexport const list = [1, 2, 3];\n';

test('shell: commands that rewrite the working tree without naming a file', () => {
  for (const cmd of ['git commit -m "add"', 'git add -A && git commit -m x', 'git stash pop', 'git pull --rebase', 'git -C sub merge main', 'npx prettier --write .', 'npm run format', 'pnpm lint:fix', 'yarn dlx prettier -w src', 'make fmt', 'cargo fmt', 'go fmt ./...', 'ruff format', 'eslint --fix src', 'black .', 'pre-commit run --all-files']) {
    assert.equal(shellWrites(cmd, '/w').broad, true, cmd);
  }
  for (const cmd of ['git status', 'git log -3', 'git diff', 'git add -A', 'git stash list', 'git checkout -b feat', 'npm test', 'npm run test', 'npx prettier --check .', 'eslint src', 'ruff check', 'make test', 'cargo build', 'ls']) {
    assert.equal(shellWrites(cmd, '/w').broad, false, cmd);
  }
  assert.equal(rewritesTree('git', ['switch', '-c', 'x']), false);
});

test('formatting: quotes, commas, semicolons, brackets and layout only; a changed operator or word is not', () => {
  assert.equal(formattingOnly(["const s = 'sum'"], ['const s = "sum";']), true);
  assert.equal(formattingOnly(['foo(a,', '  b)'], ['foo(a, b);']), true);
  assert.equal(formattingOnly(['if (a < b) x()'], ['if (a <= b) x()']), false);
  assert.equal(formattingOnly(["const s = 'sum'"], ['const s = "total";']), false);
  const sp = splitOutside("a = 'x'\nkeep\nold line", 'a = "x";\nkeep\nnew line by hand', (r, a) => formattingOnly(r, a));
  assert.deepEqual([sp.hit, sp.rest, sp.mid], [1, 1, 'a = "x";\nkeep\nold line']);
});

test('commit: a formatter run outside the agent is credited to nobody and makes no PERSON EDIT', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'add.js');
  const s = sess(repo, 'sf1');
  s.user(T(1), 'Add an add function in add.js');
  s.write(T(1, 1), f, UGLY);
  s.save(projects);
  fs.writeFileSync(f, PRETTY);
  g(repo, ['add', '.'], T(2));
  g(repo, ['commit', '-q', '-m', 'add'], T(2));
  const { res, edits } = run({ commit: 'HEAD', cwd: repo });
  assert.deepEqual(res.payload.measures.editing, { person: 0, ai: 0 });
  assert.equal(edits.length, 0);
  assert.equal(res.nobody.format, 7);
  assert.equal(res.scores.editing, null);
  assert.equal(res.scores.doing, 0, 'Building rests on Drafting, which the AI wrote');
});

test('commit: a hand edit made in the same gap as a formatter run stays the person\'s, without the formatting', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'add.js');
  const s = sess(repo, 'sf2');
  s.user(T(1), 'Add an add function in add.js');
  s.write(T(1, 1), f, UGLY);
  s.save(projects);
  fs.writeFileSync(f, PRETTY + 'export const typedByHand = add(20, 22);\n');
  g(repo, ['add', '.'], T(2));
  g(repo, ['commit', '-q', '-m', 'add'], T(2));
  const { res, edits } = run({ commit: 'HEAD', cwd: repo });
  assert.equal(edits.length, 1);
  assert.match(edits[0].said, /typedByHand/);
  assert.doesNotMatch(edits[0].text, /"sum"/, 'the reformatted lines are not shown as the person\'s');
  assert.equal(res.payload.measures.editing.person, 'exportconsttypedByHand=add(20,22);'.length);
});

test('commit: a change seen after the agent ran a formatter, a package script or git commit is never the person\'s', () => {
  // The agent wrote `x - y`; the file then says `x * y`, a change of substance, after the command.
  for (const cmd of ['npx prettier --write .', 'npm run format', 'git add -A && git commit -m "add"', 'git stash pop']) {
    const { repo, projects } = setup();
    const f = path.join(repo, 'add.js');
    const s = sess(repo, 'sf3');
    s.user(T(1), 'Add a function in add.js');
    s.write(T(1, 1), f, 'export function f(x, y) {\n  return x - y;\n}\n');
    s.bash(T(1, 2), cmd);
    s.save(projects);
    fs.writeFileSync(f, 'export function f(x, y) {\n  return x * y;\n}\n');
    g(repo, ['add', '.'], T(2));
    g(repo, ['commit', '-q', '-m', 'add'], T(2));
    const { res, edits } = run({ commit: 'HEAD', cwd: repo });
    assert.equal(res.payload.measures.editing.person, 0, cmd);
    assert.equal(edits.length, 0, cmd);
  }
});

test('commit: a squash commit or a rebased commit made after the base branch moved can still be stamped', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'add.js');
  const s = sess(repo, 'se');
  s.user(T(1), 'Add an add function in add.js');
  s.write(T(1, 1), f, AI);
  s.save(projects);
  g(repo, ['checkout', '-q', '-b', 'feat'], T(1));
  fs.writeFileSync(f, AI);
  g(repo, ['add', '.'], T(2));
  g(repo, ['commit', '-q', '-m', 'add'], T(2));
  g(repo, ['checkout', '-q', 'main'], T(3));
  fs.writeFileSync(path.join(repo, 'other.js'), 'export const o = 1;\n');
  g(repo, ['add', '.'], T(3), MATE);
  g(repo, ['commit', '-q', '-m', 'other PR'], T(3), MATE);
  g(repo, ['merge', '-q', '--squash', 'feat'], T(6));
  g(repo, ['commit', '-q', '-m', 'squash'], T(6));
  const sq = run({ commit: 'HEAD', cwd: repo });
  assert.equal(sq.manifest.sessions.length, 1);
  assert.deepEqual(sq.res.payload.measures.drafting, { person: 0, ai: 34 });
  g(repo, ['checkout', '-q', 'feat'], T(7));
  g(repo, ['rebase', '-q', 'main~1'], T(7));
  const rb = run({ commit: 'HEAD', cwd: repo });
  assert.deepEqual(rb.res.payload.measures.drafting, { person: 0, ai: 34 });
});

test('commit: work on a file from before the base history last changed that file is outside its window', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'base.js');
  const s = sess(repo, 'sw');
  s.user(T(1), 'add b');
  s.tool(T(1, 1), 'Edit', { file_path: f, old_string: 'export const a = 1;', new_string: 'export const a = 1;\nexport const b = 2;' }, { filePath: f, originalFile: 'export const a = 1;\n' });
  s.save(projects);
  fs.writeFileSync(f, 'export const a = 1;\nexport const b = 2;\n');
  g(repo, ['commit', '-q', '-am', 'b'], T(2));
  fs.writeFileSync(f, 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
  g(repo, ['commit', '-q', '-am', 'c by hand, no session since'], T(3));
  assert.throws(() => prepare({ commit: 'HEAD', cwd: repo }), /no Claude Code or Codex session/);
});

test('pull request: another author\'s commit, a merge of the base branch and an applied suggestion are credited to nobody; the person\'s own later commit is theirs', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'add.js');
  const s = sess(repo, 'sp');
  g(repo, ['checkout', '-q', '-b', 'feat'], T(0, 30));
  s.user(T(1), 'Add an add function in add.js');
  s.write(T(1, 1), f, AI);
  s.save(projects);
  fs.writeFileSync(f, AI);
  g(repo, ['add', '.'], T(2));
  g(repo, ['commit', '-q', '-m', 'add\n\nCo-Authored-By: Claude <claude@example.com>'], T(2));
  // a teammate's commit on the branch
  fs.writeFileSync(f, AI + 'export const fromTeammate = "not typed by the stamping person";\n');
  g(repo, ['commit', '-q', '-am', 'teammate'], T(3), MATE);
  // an applied suggestion: the person is the author, the teammate a co-author
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + 'export const suggested = "written by the reviewer";\n');
  g(repo, ['commit', '-q', '-am', 'Apply suggestions from code review\n\nCo-authored-by: Some Teammate <mate@t>'], T(4), ME, { name: 'GitHub', email: 'web@example.com' });
  // the base branch moves in the same file and is merged into the branch
  g(repo, ['checkout', '-q', 'main'], T(5));
  fs.writeFileSync(path.join(repo, 'add.js'), '// a header that landed on main from someone else\n');
  g(repo, ['add', '.'], T(5), MATE);
  g(repo, ['commit', '-q', '-m', 'main moves'], T(5), MATE);
  g(repo, ['checkout', '-q', 'feat'], T(6));
  try {
    g(repo, ['merge', '-q', '--no-edit', 'main'], T(6));
  } catch {
    fs.writeFileSync(f, '// a header that landed on main from someone else\n' + AI + 'export const fromTeammate = "not typed by the stamping person";\nexport const suggested = "written by the reviewer";\n');
    g(repo, ['add', '.'], T(6));
    g(repo, ['commit', '-q', '--no-edit'], T(6));
  }
  // the person's own commit in GitHub's web editor: author the person, committer GitHub
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + 'export const mine = "typed by me in the web editor";\n');
  g(repo, ['commit', '-q', '-am', 'Update add.js'], T(7), ME, { name: 'GitHub', email: 'web@example.com' });

  const { manifest, res, edits } = run({ range: 'main..feat', cwd: repo });
  assert.equal(manifest.authors.assumed, '');
  assert.deepEqual(manifest.authors.others.map((c) => c.why), ['by Some Teammate', 'co-authored by Some Teammate', 'a merge']);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].said, 'export const mine = "typed by me in the web editor";');
  assert.equal(res.payload.measures.editing.person, 'exportconstmine="typedbymeinthewebeditor";'.length);
  assert.deepEqual(res.payload.measures.drafting, { person: 0, ai: 34 }, 'the agent\'s text from before the merge is still measured');
  assert.ok(res.nobody.other > 0);
});

test('authorship: with no commit under the person\'s address, the address on the most commits is taken and reported', () => {
  const { repo } = setup();
  const c = (email, extra = {}) => ({ sha: 'a'.repeat(40), name: email, email, parents: ['p'], coauthors: [], ...extra });
  const a = authorship(repo, [c('x@t'), c('x@t'), c('y@t'), c('dependabot[bot]@users.noreply.github.com', { name: 'dependabot[bot]' })]);
  assert.equal(a.assumed, 'x@t');
  assert.deepEqual(a.others.map((o) => o.why), ['by y@t', 'by the bot dependabot[bot]']);
  const b = authorship(repo, [c('x@t'), c('other@t')], ['other@t']);
  assert.equal(b.assumed, '');
  assert.deepEqual(b.others.map((o) => o.why), ['by x@t']);
});

test('editing floor: below 100 edited characters Editing is n/a and leaves the average', () => {
  assert.equal(EDITING_FLOOR, 100);
  const m = (e) => ({ research: { person: 0, ai: 0 }, drafting: { person: 0, ai: 500 }, editing: e });
  assert.equal(computeScores([], m({ person: 7, ai: 0 })).editing, null);
  assert.equal(computeScores([], m({ person: 7, ai: 0 })).doing, 0);
  assert.equal(computeScores([], m({ person: 99, ai: 0 })).editing, null);
  assert.equal(computeScores([], m({ person: 100, ai: 0 })).editing, 5);
  assert.equal(computeScores([], m({ person: 100, ai: 0 })).doing, 3);
  assert.equal(computeScores([], m({ person: 30, ai: 70 })).editing, 2);
});

test('review comments: Understanding evidence only, quoted from the person\'s words, and the stamp that relies on one is Self-scored', () => {
  const events = [
    { n: 1, t: T(1), session: 1, who: 'person', kind: 'person', text: 'Add retries to the uploader' },
    { n: 2, t: T(1, 1), session: 1, who: 'ai', kind: 'ai_edit', text: 'Write upload.js [ARTIFACT]', file: '/r/upload.js' },
  ];
  addReviewEvents(events, [{ login: 'me', t: T(5), path: 'upload.js', line: 12, hunk: '@@ -1 +1,3 @@\n+for (let i = 0; i < 3; i++) retry();', body: 'Why three tries and not a backoff? A flaky network will fail all three within a second.' }]);
  assert.equal(events[2].kind, 'person_review');
  const out = {
    key_claims: ['Retries failed uploads up to 3 times'],
    items: [{ category: 'questions', by: 'person', weight: 2, event: 3, quote: 'Why three tries and not a backoff?', summary: 'x' }],
    understanding: [
      { claim: 0, kind: 'asked', event: 3, quote: 'Why three tries and not a backoff?' },
      { claim: 0, kind: 'asked', event: 3, quote: 'for (let i = 0; i < 3; i++) retry();' },
    ],
  };
  const v = verifyOutput(out, events);
  assert.equal(v.items.length, 0);
  assert.match(v.rejected[0].reasons.join(' '), /review comment/);
  const u = verifyUnderstanding(out, events, v);
  assert.deepEqual(u.levels, [1]);
  assert.equal(u.evidence.length, 1, 'the diff lines shown as context are not quotable');
});
