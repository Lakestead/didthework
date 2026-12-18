// Working-tree checkpoints (December 17, 2026): a change between the agent's Stop and the person's
// next prompt is the person's, also in a file the agent never wrote, unless HEAD moved, the file
// went back to its committed content, a background command was running, or it came faster than
// anyone types. A single commit by another author is credited to nobody.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from './helpers.mjs';
import { prepare, computeRun } from '../scripts/dtw.mjs';
import { takeCheckpoint, checkpointDir, loadCheckpoints, CP_MAX_BYTES } from '../scripts/lib/checkpoint.mjs';

process.env.DTW_GH = '0'; // never call the GitHub CLI from tests

const ME = { name: 'Me', email: 'me@t' };
const MATE = { name: 'Some Teammate', email: 'mate@t' };
const T = (h, m = 0) => `2026-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
function g(cwd, args, date, who = ME) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email } });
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
      fs.writeFileSync(f, content);
      this.tool(t, 'Write', { file_path: f, content }, { type: 'create', filePath: f, originalFile: null });
    },
    save(projects) {
      const d = path.join(projects, '-repo');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, id + '.jsonl'), L.map((x) => JSON.stringify(x)).join('\n') + '\n');
    },
  };
}
const cp = (repo, id, ev, t) => takeCheckpoint({ hook_event_name: ev === 'stop' ? 'Stop' : 'UserPromptSubmit', session_id: id, cwd: repo }, Date.parse(t));
const EMPTY = { items: [], rounds: [], key_claims: [], understanding: [] };
function run(args) {
  const { manifest, dir } = prepare(args);
  const res = computeRun(manifest.run_id, EMPTY, {});
  const edits = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8')).filter((e) => e.kind === 'person_edit');
  return { manifest, res, edits };
}
const commit = (repo, t, who = ME) => {
  g(repo, ['add', '.'], t, who);
  g(repo, ['commit', '-q', '-m', 'work'], t, who);
};

const AI = 'export function add(x, y) {\n  return x + y;\n}\n';
const HAND = 'export function times(x, y) {\n  if (typeof x !== "number") throw new TypeError("x");\n  return x * y;\n}\n';

test('hook: a checkpoint lists the changed files, copies each once and leaves secrets, binaries and large files out', () => {
  const { repo } = setup();
  fs.writeFileSync(path.join(repo, 'new.js'), AI);
  fs.writeFileSync(path.join(repo, 'base.js'), 'export const a = 2;\n');
  fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=abc\n');
  fs.writeFileSync(path.join(repo, 'pic.bin'), Buffer.from([1, 0, 2, 0]));
  fs.writeFileSync(path.join(repo, 'big.txt'), 'x'.repeat(CP_MAX_BYTES + 1));
  const a = cp(repo, 'h1', 'stop', T(1));
  assert.deepEqual(Object.keys(a.files).sort(), ['base.js', 'new.js']);
  assert.deepEqual([...a.skipped].sort(), ['.env', 'big.txt', 'pic.bin']);
  const dir = path.join(checkpointDir(), 'h1');
  assert.equal(fs.readFileSync(path.join(dir, `b-${a.files['new.js']}`), 'utf8'), AI);
  assert.equal(fs.statSync(path.join(dir, `b-${a.files['new.js']}`)).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(dir).filter((e) => e.startsWith('b-')).length, 2);
  // nothing changed: the next checkpoint only says so, and a deleted file is noted as gone
  fs.rmSync(path.join(repo, '.env'));
  fs.rmSync(path.join(repo, 'pic.bin'));
  fs.rmSync(path.join(repo, 'big.txt'));
  cp(repo, 'h1', 'prompt', T(1, 1));
  assert.equal(cp(repo, 'h1', 'stop', T(1, 2)).same, true);
  fs.rmSync(path.join(repo, 'base.js'));
  assert.equal(cp(repo, 'h1', 'prompt', T(1, 3)).files['base.js'], 'gone');
  assert.equal(loadCheckpoints(repo).get('h1').length, 4);
  assert.equal(loadCheckpoints(repo).get('h1')[2].files['new.js'], a.files['new.js']);
  // outside a git repository there is nothing to do
  assert.equal(takeCheckpoint({ hook_event_name: 'Stop', session_id: 'h2', cwd: path.dirname(repo) }), null);
});

test('commit: a file the person typed between two turns, which the agent never wrote, is the person\'s', () => {
  const { repo, projects } = setup();
  const s = sess(repo, 'c1');
  s.user(T(1), 'Add an add function in add.js');
  cp(repo, 'c1', 'prompt', T(1));
  s.write(T(1, 1), path.join(repo, 'add.js'), AI);
  cp(repo, 'c1', 'stop', T(1, 2));
  fs.writeFileSync(path.join(repo, 'times.js'), HAND);
  s.user(T(1, 30), 'I wrote times.js myself, commit both');
  cp(repo, 'c1', 'prompt', T(1, 30));
  s.save(projects);
  commit(repo, T(2));
  const { res, edits } = run({ commit: 'HEAD', cwd: repo });
  const times = res.perFile.find((f) => f.file.endsWith('times.js'));
  assert.ok(times.drafting.person > 60 && times.drafting.ai === 0 && times.drafting.unknown === 0, JSON.stringify(times.drafting));
  assert.ok(res.perFile.find((f) => f.file.endsWith('add.js')).drafting.ai > 0);
  assert.equal(res.checkpoint, times.drafting.person);
  assert.equal(edits.length, 1);
  assert.match(edits[0].said, /throw new TypeError/);
});

test('commit: without checkpoints the same hand-typed file stays credited to nobody', () => {
  const { repo, projects } = setup();
  const s = sess(repo, 'c2');
  s.user(T(1), 'Add an add function in add.js');
  s.write(T(1, 1), path.join(repo, 'add.js'), AI);
  fs.writeFileSync(path.join(repo, 'times.js'), HAND);
  s.user(T(1, 30), 'I wrote times.js myself, commit both');
  s.save(projects);
  commit(repo, T(2));
  const { res } = run({ commit: 'HEAD', cwd: repo });
  const times = res.perFile.find((f) => f.file.endsWith('times.js'));
  assert.equal(times.drafting.person, 0);
  assert.ok(times.drafting.unknown > 60);
  assert.equal(res.checkpoint, 0);
});

test('commit: a commit the person typed entirely, with a session open, can be stamped', () => {
  const { repo, projects } = setup();
  const s = sess(repo, 'c3');
  s.user(T(1), 'How should I structure a times function?');
  cp(repo, 'c3', 'prompt', T(1));
  cp(repo, 'c3', 'stop', T(1, 2));
  fs.writeFileSync(path.join(repo, 'times.js'), HAND);
  s.user(T(1, 30), 'Done, I typed it.');
  cp(repo, 'c3', 'prompt', T(1, 30));
  s.save(projects);
  commit(repo, T(2));
  const { res, manifest } = run({ commit: 'HEAD', cwd: repo });
  assert.equal(manifest.sessions.length, 1);
  assert.ok(res.payload.measures.drafting.person > 60);
  assert.equal(res.payload.measures.drafting.ai, 0);
});

test('commit: a later hand edit of an agent-written file is seen at the next prompt, with no agent read', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'add.js');
  const s = sess(repo, 'c4');
  s.user(T(1), 'Add an add function in add.js');
  cp(repo, 'c4', 'prompt', T(1));
  s.write(T(1, 1), f, AI);
  cp(repo, 'c4', 'stop', T(1, 2));
  fs.writeFileSync(f, AI.replace('  return x + y;', '  if (typeof x !== "number") throw new TypeError("x");\n  return x + y;'));
  s.user(T(1, 30), 'ok');
  cp(repo, 'c4', 'prompt', T(1, 30));
  s.save(projects);
  commit(repo, T(2));
  const { res, edits } = run({ commit: 'HEAD', cwd: repo });
  assert.ok(res.perFile[0].editing.person > 30, JSON.stringify(res.perFile[0].editing));
  assert.ok(res.perFile[0].drafting.ai > 0);
  assert.equal(edits.length, 1);
});

test('commit: a change between turns is credited to nobody when HEAD moved, a background command ran, or it came too fast', () => {
  // HEAD moved between the Stop and the prompt (a checkout, a pull, a rebase)
  {
    const { repo, projects } = setup();
    const s = sess(repo, 'g1');
    s.user(T(1), 'Add an add function in add.js');
    cp(repo, 'g1', 'prompt', T(1));
    s.write(T(1, 1), path.join(repo, 'add.js'), AI);
    cp(repo, 'g1', 'stop', T(1, 2));
    fs.writeFileSync(path.join(repo, 'other.txt'), 'x\n');
    g(repo, ['add', 'other.txt'], T(1, 10));
    g(repo, ['commit', '-q', '-m', 'other'], T(1, 10));
    fs.writeFileSync(path.join(repo, 'times.js'), HAND);
    s.user(T(1, 30), 'commit');
    cp(repo, 'g1', 'prompt', T(1, 30));
    s.save(projects);
    commit(repo, T(2));
    const { res, edits } = run({ commit: 'HEAD', cwd: repo });
    const times = res.perFile.find((f) => f.file.endsWith('times.js'));
    assert.equal(times.drafting.person, 0);
    assert.equal(edits.length, 0);
  }
  // the agent started a background command in the turn before
  {
    const { repo, projects } = setup();
    const s = sess(repo, 'g2');
    s.user(T(1), 'Add an add function in add.js and start the generator');
    cp(repo, 'g2', 'prompt', T(1));
    s.write(T(1, 1), path.join(repo, 'add.js'), AI);
    s.tool(T(1, 1), 'Bash', { command: 'node gen.js', run_in_background: true }, { stdout: '', stderr: '' });
    cp(repo, 'g2', 'stop', T(1, 2));
    fs.writeFileSync(path.join(repo, 'times.js'), HAND);
    s.user(T(1, 30), 'commit');
    cp(repo, 'g2', 'prompt', T(1, 30));
    s.save(projects);
    commit(repo, T(2));
    const { res } = run({ commit: 'HEAD', cwd: repo });
    assert.equal(res.perFile.find((f) => f.file.endsWith('times.js')).drafting.person, 0);
  }
  // far more text than anyone types in the time between the two checkpoints
  {
    const { repo, projects } = setup();
    const s = sess(repo, 'g3');
    s.user(T(1), 'Add an add function in add.js');
    cp(repo, 'g3', 'prompt', T(1));
    s.write(T(1, 1), path.join(repo, 'add.js'), AI);
    cp(repo, 'g3', 'stop', T(1, 2));
    fs.writeFileSync(path.join(repo, 'big.js'), Array.from({ length: 400 }, (_, i) => `export const value${i} = compute(${i}, "label ${i}");`).join('\n') + '\n');
    s.user(T(1, 3), 'commit');
    cp(repo, 'g3', 'prompt', T(1, 3));
    s.save(projects);
    commit(repo, T(2));
    const { res } = run({ commit: 'HEAD', cwd: repo });
    assert.equal(res.perFile.find((f) => f.file.endsWith('big.js')).drafting.person, 0);
  }
});

test('commit: a file restored to its committed content between turns is not the person\'s edit', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'base.js');
  const s = sess(repo, 'r1');
  s.user(T(1), 'Change a to 2 and add add.js');
  cp(repo, 'r1', 'prompt', T(1));
  s.write(T(1, 1), path.join(repo, 'add.js'), AI);
  s.tool(T(1, 1), 'Write', { file_path: f, content: 'export const a = 2;\nexport const b = 3;\n' }, { type: 'update', filePath: f, originalFile: 'export const a = 1;\n' });
  fs.writeFileSync(f, 'export const a = 2;\nexport const b = 3;\n');
  cp(repo, 'r1', 'stop', T(1, 2));
  g(repo, ['checkout', '--', 'base.js'], T(1, 10));
  s.user(T(1, 30), 'commit add.js');
  cp(repo, 'r1', 'prompt', T(1, 30));
  s.save(projects);
  commit(repo, T(2));
  const { res, edits } = run({ commit: 'HEAD', cwd: repo });
  assert.equal(edits.length, 0);
  assert.equal(res.checkpoint, 0);
});

test('commit: a single commit by another author is credited to nobody and the report can say so', () => {
  const { repo, projects } = setup();
  const f = path.join(repo, 'add.js');
  const s = sess(repo, 'a1');
  s.user(T(1), 'Add an add function in add.js');
  s.write(T(1, 1), f, AI);
  s.save(projects);
  commit(repo, T(2), MATE);
  const { res, manifest } = run({ commit: 'HEAD', cwd: repo });
  assert.equal(manifest.authors.others.length, 1);
  assert.match(manifest.authors.others[0].why, /Some Teammate/);
  assert.equal(res.payload.measures.drafting.person, 0);
  // named as the person's own address, the same commit is theirs
  const mine = run({ commit: 'HEAD', cwd: repo, me: ['mate@t'] });
  assert.equal(mine.manifest.authors, undefined);
  assert.ok(mine.res.payload.measures.drafting.ai > 0);
});

test('hook: a prompt and a stop each take a checkpoint when recording is on, and none when it is off or DTW_CHECKPOINTS=0', async () => {
  const { handle } = await import('../scripts/hook.mjs');
  const { repo } = setup();
  process.env.DTW_LIVE_NO_SEND = '1';
  fs.writeFileSync(path.join(repo, 'new.js'), AI);
  const call = (sid, ev) => handle(JSON.stringify({ session_id: sid, hook_event_name: ev, prompt: 'hello', last_assistant_message: 'done', cwd: repo }));
  // not registered: nothing is kept
  await call('k0', 'UserPromptSubmit');
  assert.equal(fs.existsSync(path.join(checkpointDir(), 'k0')), false);
  fs.mkdirSync(process.env.DTW_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
  assert.equal(await call('k1', 'UserPromptSubmit'), 'recorded');
  assert.equal(await call('k1', 'Stop'), 'recorded');
  const list = loadCheckpoints(repo).get('k1');
  assert.deepEqual(list.map((c) => c.ev), ['prompt', 'stop']);
  assert.ok(list[0].files['new.js']);
  // the live chain holds the prompt and the reply only
  const log = fs.readFileSync(path.join(process.env.DTW_HOME, 'live', 'k1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepEqual(log, ['prompt', 'response']);
  process.env.DTW_CHECKPOINTS = '0';
  await call('k2', 'UserPromptSubmit');
  delete process.env.DTW_CHECKPOINTS;
  assert.equal(fs.existsSync(path.join(checkpointDir(), 'k2')), false);
});
