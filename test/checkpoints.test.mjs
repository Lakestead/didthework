import { spawnSync } from 'node:child_process';
// Working-tree checkpoints (December 17, 2026): a change between the agent's Stop and the person's
// next prompt is the person's, also in a file the agent never wrote, unless HEAD moved, the file
// went back to its committed content, a background command was running, or it came faster than
// anyone types. A single commit by another author is credited to nobody.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import { tmpdir, chainedCheckpoint } from './helpers.mjs';
import { prepare, computeRun } from '../scripts/dtw.mjs';
import { takeCheckpoint, checkpointStore, legacyCheckpointDir, loadCheckpoints, pruneStore, pruneCheckpoints, purgeCheckpoints, checkpointStats, manifestHash, segmentsOf, CP_MAX_BYTES, CP_KEEP_DAYS } from '../scripts/lib/checkpoint.mjs';
const storeOf = (repo) => checkpointStore(repo).store;
// A session's checkpoints as stored: one line each in <store>/<session>.jsonl, a full list gzipped.
const sessionLines = (store, sid) => fs.readFileSync(path.join(store, `${sid}.jsonl`), 'utf8').trim().split('\n').map((l) => {
  const o = JSON.parse(l);
  return typeof o.z === 'string' ? JSON.parse(zlib.gunzipSync(Buffer.from(o.z, 'base64')).toString('utf8')) : o;
});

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
const cp = (repo, id, ev, t) => chainedCheckpoint({ hook_event_name: ev === 'stop' ? 'Stop' : 'UserPromptSubmit', session_id: id, cwd: repo }, Date.parse(t));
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
  assert.deepEqual(Object.keys(a.files).filter((k) => a.files[k] !== 'skip').sort(), ['base.js', 'new.js']);
  assert.deepEqual([...a.skipped].sort(), ['.env', 'big.txt', 'pic.bin']);
  // the fingerprints are inside the repository's own git folder
  const dir = path.join(storeOf(repo), 'h1.jsonl');
  assert.ok(dir.startsWith(path.join(fs.realpathSync(repo), '.git', 'didthework')) || dir.startsWith(path.join(repo, '.git', 'didthework')));
  // only a fingerprint is kept: 1 byte, then 12 bytes for each piece of a line, and no text of the file
  const fps = path.join(storeOf(repo), '.fp');
  const fpFile = path.join(fps, `f-${a.files['new.js']}`);
  assert.equal(fs.statSync(fpFile).size, 1 + 12 * AI.trimEnd().split('\n').flatMap(segmentsOf).length);
  assert.equal(fs.statSync(fpFile).mode & 0o777, 0o600);
  for (const e of fs.readdirSync(fps)) assert.equal(fs.readFileSync(path.join(fps, e), 'latin1').includes('return x + y'), false, `${e} holds no code`);
  assert.equal(JSON.stringify(sessionLines(storeOf(repo), 'h1')).includes('return x + y'), false, 'the session file holds no code');
  assert.deepEqual(fs.readdirSync(storeOf(repo)).filter((n) => !n.startsWith('.')), ['h1.jsonl'], 'one file for the session');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).includes('didthework'), false, 'git does not see the copies');
  assert.equal(fs.readdirSync(fps).length, 2);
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
  assert.equal(fs.existsSync(path.join(storeOf(repo), 'k0.jsonl')), false);
  fs.mkdirSync(process.env.DTW_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
  assert.equal(await call('k1', 'UserPromptSubmit'), 'recorded');
  assert.equal(await call('k1', 'Stop'), 'recorded');
  const list = loadCheckpoints(repo).get('k1');
  assert.deepEqual(list.map((c) => c.ev), ['prompt', 'stop']);
  assert.ok(list[0].files['new.js']);
  // the live chain holds the prompt and the reply only
  const recs = fs.readFileSync(path.join(process.env.DTW_HOME, 'live', 'k1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => r.type), ['prompt', 'response']);
  // each record's ref is the keyed hash of the checkpoint taken at that moment
  const { sessionKey } = await import('../scripts/lib/live.mjs');
  assert.deepEqual(recs.map((r) => r.ref), list.map((c) => manifestHash(sessionKey('k1'), c)));
  process.env.DTW_CHECKPOINTS = '0';
  await call('k2', 'UserPromptSubmit');
  delete process.env.DTW_CHECKPOINTS;
  assert.equal(fs.existsSync(path.join(storeOf(repo), 'k2.jsonl')), false);
});

// ---------- plugin 0.28.0: the chain vouches for checkpoints, tighter rules, less kept ----------

// One turn in which the agent writes add.js, then the person types times.js before the next prompt.
function typedAfterAi(repo, id, { stop = cp, prompt = cp, between = () => {}, before = () => {} } = {}) {
  const s = sess(repo, id);
  s.user(T(1), 'Add an add function in add.js');
  cp(repo, id, 'prompt', T(1));
  before(s);
  s.write(T(1, 1), path.join(repo, 'add.js'), AI);
  stop(repo, id, 'stop', T(1, 2));
  fs.writeFileSync(path.join(repo, 'times.js'), HAND);
  between(s);
  s.user(T(1, 30), 'commit');
  prompt(repo, id, 'prompt', T(1, 30));
  return s;
}
const typedBy = (repo) => run({ commit: 'HEAD', cwd: repo }).res.perFile.find((f) => f.file.endsWith('times.js')).drafting.person;
const plain = (repo, id, ev, t) => takeCheckpoint({ hook_event_name: ev === 'stop' ? 'Stop' : 'UserPromptSubmit', session_id: id, cwd: repo }, Date.parse(t));

test('chain: a checkpoint the live chain does not vouch for, or one changed afterwards, gives no credit', () => {
  // the honest case first
  {
    const { repo, projects } = setup();
    typedAfterAi(repo, 'v1').save(projects);
    commit(repo, T(2));
    assert.ok(typedBy(repo) > 50);
  }
  // a checkpoint written without a chain record (added by hand later)
  {
    const { repo, projects } = setup();
    typedAfterAi(repo, 'v2', { prompt: plain }).save(projects);
    commit(repo, T(2));
    assert.equal(typedBy(repo), 0);
  }
  // a vouched checkpoint whose file list is edited afterwards
  {
    const { repo, projects } = setup();
    typedAfterAi(repo, 'v3').save(projects);
    const f = path.join(storeOf(repo), 'v3.jsonl');
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    const j = JSON.parse(lines[1]);
    assert.equal(j.n, 2);
    j.t = T(1, 5);
    lines[1] = JSON.stringify(j);
    fs.writeFileSync(f, `${lines.join('\n')}\n`);
    commit(repo, T(2));
    assert.equal(typedBy(repo), 0);
  }
  // a fingerprint whose bytes are changed
  {
    const { repo, projects } = setup();
    typedAfterAi(repo, 'v4').save(projects);
    const list = loadCheckpoints(repo).get('v4');
    const blob = path.join(storeOf(repo), '.fp', `f-${list[2].files['times.js']}`);
    fs.writeFileSync(blob, Buffer.concat([fs.readFileSync(blob), Buffer.alloc(12, 7)]));
    commit(repo, T(2));
    assert.equal(typedBy(repo), 0);
  }
});

test('commit: a shell job left running in an earlier turn, or an agent tool call between the stop and the prompt, credits nobody', () => {
  // a detached job from the turn before the one that ended at the stop
  {
    const { repo, projects } = setup();
    const s = sess(repo, 'j1');
    s.user(T(0, 30), 'start the generator');
    cp(repo, 'j1', 'prompt', T(0, 30));
    s.tool(T(0, 31), 'Bash', { command: 'nohup node gen.js > out.log 2>&1 &' }, { stdout: '', stderr: '' });
    cp(repo, 'j1', 'stop', T(0, 32));
    s.user(T(1), 'Add an add function in add.js');
    cp(repo, 'j1', 'prompt', T(1));
    s.write(T(1, 1), path.join(repo, 'add.js'), AI);
    cp(repo, 'j1', 'stop', T(1, 2));
    fs.writeFileSync(path.join(repo, 'times.js'), HAND);
    s.user(T(1, 30), 'commit');
    cp(repo, 'j1', 'prompt', T(1, 30));
    s.save(projects);
    commit(repo, T(2));
    assert.equal(typedBy(repo), 0);
  }
  // a dev server or a test run in the background does not take the credit away
  {
    const { repo, projects } = setup();
    typedAfterAi(repo, 'j2', { before: (s) => s.tool(T(1), 'Bash', { command: 'npm run dev', run_in_background: true }, { stdout: '', stderr: '' }) }).save(projects);
    commit(repo, T(2));
    assert.ok(typedBy(repo) > 50);
  }
  // the agent used a tool after its Stop and before the person's prompt (a background agent)
  {
    const { repo, projects } = setup();
    typedAfterAi(repo, 'j3', { between: (s) => s.tool(T(1, 10), 'Read', { file_path: path.join(repo, 'base.js') }) }).save(projects);
    commit(repo, T(2));
    assert.equal(typedBy(repo), 0);
  }
});

test('hook: a checkpoint that runs out of time is given up and leaves a hole in the numbering', () => {
  const { repo } = setup();
  fs.writeFileSync(path.join(repo, 'new.js'), AI);
  const input = (ev) => ({ hook_event_name: ev, session_id: 't1', cwd: repo });
  assert.equal(takeCheckpoint(input('Stop'), Date.parse(T(1))).n, 1);
  assert.equal(takeCheckpoint(input('UserPromptSubmit'), Date.parse(T(1, 1)), { budgetMs: 0 }), null);
  const next = takeCheckpoint(input('Stop'), Date.parse(T(1, 2)));
  assert.equal(next.n, 3);
  assert.equal(next.same, undefined);
  const lines = sessionLines(storeOf(repo), 't1');
  assert.deepEqual(lines.map((l) => [l.n, !!l.gap]), [[1, false], [2, true], [3, false]]);
  assert.ok(lines[2].files, 'the checkpoint after a hole lists its files in full');
  assert.deepEqual(loadCheckpoints(repo).get('t1').map((c) => c.n), [1, 3]);
});

test('fingerprints: a line known from nowhere earns no Writing credit, so credit is by whole clauses', () => {
  // The person types two lines between turns. Before the commit one of them is changed by
  // something that leaves no record of how it read (here: a second hand edit after the last
  // checkpoint), so only the untouched line is rebuilt at the checkpoint.
  const { repo, projects } = setup();
  const s = sess(repo, 'w1');
  s.user(T(1), 'Add an add function in add.js');
  cp(repo, 'w1', 'prompt', T(1));
  s.write(T(1, 1), path.join(repo, 'add.js'), AI);
  cp(repo, 'w1', 'stop', T(1, 2));
  fs.writeFileSync(path.join(repo, 'two.js'), 'export const first = 1;\nexport const second = 2;\n');
  s.user(T(1, 30), 'thanks');
  cp(repo, 'w1', 'prompt', T(1, 30));
  cp(repo, 'w1', 'stop', T(1, 31));
  s.save(projects);
  const whole = 'export const first = 1;\nexport const second = 2;\n'.length;
  fs.writeFileSync(path.join(repo, 'two.js'), 'export const first = 1;\nexport const second = 22;\n');
  commit(repo, T(2));
  const got = run({ commit: 'HEAD', cwd: repo }).res.perFile.find((f) => f.file.endsWith('two.js')).drafting.person;
  assert.ok(got > 15 && got < whole - 15, `one of the two lines: ${got} of ${whole}`);
});

test('hook: a file whose name looks like a secret is not fingerprinted', () => {
  const { repo } = setup();
  fs.writeFileSync(path.join(repo, 'prod.tfvars'), 'region = "us-east-1"\n');
  fs.writeFileSync(path.join(repo, 'fine.js'), 'export const token = makeToken(1);\n');
  const a = plain(repo, 's1', 'stop', T(1));
  assert.deepEqual(Object.keys(a.files).filter((k) => a.files[k] !== 'skip'), ['fine.js']);
  assert.deepEqual([...a.skipped].sort(), ['prod.tfvars']);
});

test('storage: a project\'s sessions share fingerprints, and a checkpoint records only what changed', () => {
  const { repo } = setup();
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(repo, `file${i}.js`), `export const value${i} = ${i};\n`);
  const store = storeOf(repo);
  plain(repo, 'a1', 'prompt', T(1));
  const size = () => fs.readdirSync(path.join(store, '.fp')).length;
  assert.equal(size(), 20);
  // a second and a third session fingerprint nothing again
  plain(repo, 'a2', 'prompt', T(2));
  plain(repo, 'a3', 'prompt', T(3));
  assert.equal(size(), 20);
  // one file changes: one new fingerprint, and the checkpoint names only that file
  fs.writeFileSync(path.join(repo, 'file3.js'), 'export const value3 = 33;\n');
  plain(repo, 'a1', 'stop', T(4));
  assert.equal(size(), 21);
  const second = sessionLines(store, 'a1')[1];
  assert.deepEqual([Object.keys(second.set), second.del, second.files], [['file3.js'], [], undefined]);
  assert.ok(fs.readFileSync(path.join(store, 'a1.jsonl'), 'utf8').trim().split('\n')[1].length < 400);
  // read back, it lists all 20 files with the new fingerprint for the one that changed
  const [first, last] = loadCheckpoints(repo).get('a1');
  assert.equal(Object.keys(last.files).length, 20);
  assert.notEqual(last.files['file3.js'], first.files['file3.js']);
  assert.equal(last.files['file4.js'], first.files['file4.js']);
  // binary files are listed once as left out, not again in every later checkpoint
  fs.writeFileSync(path.join(repo, 'photo.bin'), Buffer.from([1, 0, 2, 0]));
  plain(repo, 'a1', 'prompt', T(5));
  fs.writeFileSync(path.join(repo, 'file4.js'), 'export const value4 = 44;\n');
  plain(repo, 'a1', 'stop', T(6));
  assert.deepEqual(sessionLines(store, 'a1')[2].set, { 'photo.bin': 'skip' });
  assert.deepEqual(Object.keys(sessionLines(store, 'a1')[3].set), ['file4.js']);
  // a session stored the 0.29.0 way, a folder with a file per checkpoint, is still read
  const legacy = path.join(store, 'old1');
  fs.mkdirSync(legacy);
  sessionLines(store, 'a1').forEach((l, i) => fs.writeFileSync(path.join(legacy, `${String(i + 1).padStart(6, '0')}.json${l.files ? '.gz' : ''}`), l.files ? zlib.gzipSync(JSON.stringify(l)) : JSON.stringify(l)));
  assert.deepEqual(loadCheckpoints(repo).get('old1').map((c) => Object.keys(c.files).length), loadCheckpoints(repo).get('a1').map((c) => Object.keys(c.files).length));
  assert.equal(checkpointStats()[0].sessions, 4);
  // a fingerprint no checkpoint names any more is deleted once it is an hour old
  fs.rmSync(path.join(store, 'a1.jsonl'));
  fs.rmSync(legacy, { recursive: true });
  pruneStore(store, Date.now() + 2 * 3600_000);
  assert.equal(size(), 20);
});

test('copies: deleted after 30 days, purged on request, and an earlier plugin\'s home-folder copies are removed', async () => {
  const { repo } = setup();
  fs.writeFileSync(path.join(repo, 'new.js'), AI);
  plain(repo, 'old', 'stop', T(1));
  plain(repo, 'new', 'stop', T(1));
  const store = storeOf(repo);
  const longAgo = new Date(Date.now() - (CP_KEEP_DAYS + 1) * 86400_000);
  fs.utimesSync(path.join(store, 'old.jsonl'), longAgo, longAgo);
  assert.equal(checkpointStats()[0].sessions, 2);
  fs.mkdirSync(path.join(legacyCheckpointDir(), 'sess'), { recursive: true });
  assert.equal(pruneCheckpoints(), 1);
  assert.deepEqual(fs.readdirSync(store).filter((n) => !n.startsWith('.')), ['new.jsonl']);
  assert.equal(fs.existsSync(legacyCheckpointDir()), false);
  // the size cap removes the oldest sessions first and never the one being written
  assert.equal(pruneStore(store, Date.now(), 'new'), 0);
  assert.equal(purgeCheckpoints(), 1);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'didthework')), false);
  assert.deepEqual(checkpointStats(), []);
  // `dtw checkpoints purge` also deletes the readable copies in the home folder
  plain(repo, 'again', 'stop', T(2));
  const copies = ['files', 'office'].map((d) => path.join(process.env.DTW_HOME, 'live', d));
  for (const d of copies) {
    fs.mkdirSync(path.join(d, 'sess'), { recursive: true });
    fs.writeFileSync(path.join(d, 'sess', 'a'), 'text of a file');
  }
  const out = spawnSync(process.execPath, [new URL('../scripts/dtw.mjs', import.meta.url).pathname, 'checkpoints', 'purge'], { encoding: 'utf8', env: process.env });
  assert.match(out.stdout, /in 1 repository, and .* from 2 sessions/);
  for (const d of copies) assert.equal(fs.existsSync(d), false);
  assert.deepEqual(checkpointStats(), []);
  // `dtw checkpoints off` (config) stops the hook taking them
  const { handle } = await import('../scripts/hook.mjs');
  process.env.DTW_LIVE_NO_SEND = '1';
  fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa', checkpoints: false }));
  assert.equal(await handle(JSON.stringify({ session_id: 'off1', hook_event_name: 'UserPromptSubmit', prompt: 'hello', cwd: repo })), 'recorded');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'didthework')), false);
});
