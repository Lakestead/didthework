// Local file copies for Claude Code edits (option A) and at each prompt and reply (option B),
// December 17, 2026 (scripts/lib/filecopies.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from './helpers.mjs';
import { handle } from '../scripts/hook.mjs';
import { versionsDir, pruneVersions } from '../scripts/lib/codex.mjs';
import { contentBefore, copyTurn, turnSnapshots, rememberPath, keepEditCopy, gitRootFor } from '../scripts/lib/filecopies.mjs';
import { checkpointStore, loadCheckpoints } from '../scripts/lib/checkpoint.mjs';
import { chainedCheckpoint } from './helpers.mjs';
import { execFileSync } from 'node:child_process';

const SID = 'sess-cc-1';
const KEYS = ['DTW_HOME', 'DTW_LIVE_NO_SEND', 'DTW_LIVE', 'DTW_CLAUDE_PROJECTS', 'DTW_CODEX_SESSIONS', 'DTW_GROK_SESSIONS', 'DTW_AGY_HOME', 'DTW_FILE_HISTORY'];

function withEnv(fn) {
  return async () => {
    const root = tmpdir('dtw-copies-');
    const old = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    process.env.DTW_HOME = path.join(root, 'dtw');
    process.env.DTW_LIVE_NO_SEND = '1';
    process.env.DTW_CLAUDE_PROJECTS = path.join(root, 'projects');
    process.env.DTW_CODEX_SESSIONS = path.join(root, 'codex');
    process.env.DTW_GROK_SESSIONS = path.join(root, 'grok');
    process.env.DTW_AGY_HOME = path.join(root, 'agy');
    process.env.DTW_FILE_HISTORY = path.join(root, 'file-history');
    delete process.env.DTW_LIVE;
    for (const k of ['DTW_HOME', 'DTW_CLAUDE_PROJECTS', 'DTW_CODEX_SESSIONS', 'DTW_GROK_SESSIONS', 'DTW_AGY_HOME']) fs.mkdirSync(process.env[k], { recursive: true });
    fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    try {
      await fn({ root, work, doc: path.join(work, 'plan.md') });
    } finally {
      for (const k of KEYS) {
        if (old[k] === undefined) delete process.env[k];
        else process.env[k] = old[k];
      }
    }
  };
}

// A Claude Code transcript, written line by line.
function transcript(work) {
  const lines = [];
  let clock = Date.parse('2026-12-17T10:00:00Z');
  const at = (ms) => new Date(ms ?? (clock += 1000)).toISOString();
  const base = (t) => ({ timestamp: t, cwd: work, sessionId: SID });
  const tx = {
    now: () => clock,
    wait(ms) {
      clock += ms;
    },
    person(text) {
      lines.push({ type: 'user', message: { role: 'user', content: text }, ...base(at()) });
    },
    tool(id, name, input, result, text = 'ok') {
      lines.push({ type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }] }, ...base(at()) });
      lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, toolUseResult: result, ...base(at()) });
    },
    save() {
      const dir = path.join(process.env.DTW_CLAUDE_PROJECTS, '-work');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${SID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    },
  };
  return tx;
}

const hook = (o) => handle(JSON.stringify({ session_id: SID, transcript_path: '/x', ...o }));

async function stamp(doc) {
  const { prepare, computeRun } = await import('../scripts/dtw.mjs');
  const { dir, manifest } = prepare({ file: doc, noRelated: true });
  const events = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
  const res = computeRun(manifest.run_id, { items: [], rounds: [] }, {});
  return { res, edits: events.filter((e) => e.kind === 'person_edit') };
}

const V1 = '# Plan\n\nWe launch in May with three cities.\nPricing is ten dollars a month.\nSupport is by email only.\n';
const HAND = V1.replace('Pricing is ten dollars a month.', 'Pricing is ten dollars a month, free for students.');
const AFTER = HAND.replace('Pricing is ten dollars a month, free for students.', 'Pricing: $10 a month; students free.');

// ---------- option A ----------

test('A: the hook keeps the file after a Claude Code edit, only inside the working folder', withEnv(async ({ root, work, doc }) => {
  fs.writeFileSync(doc, V1);
  assert.equal(await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' }), 'recorded');
  assert.equal(fs.readFileSync(path.join(versionsDir(), SID, 'toolu_w1'), 'utf8'), V1);
  const outside = path.join(root, 'elsewhere.md');
  fs.writeFileSync(outside, 'not in the folder\n');
  assert.equal(await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: outside, old_string: 'x', new_string: 'y' }, tool_use_id: 'toolu_e9' }), 'recorded', 'still recorded as a hash');
  assert.equal(fs.existsSync(path.join(versionsDir(), SID, 'toolu_e9')), false, 'a file outside the working folder is not copied');
  const listed = fs.readdirSync(path.join(versionsDir(), SID, 'paths')).map((n) => JSON.parse(fs.readFileSync(path.join(versionsDir(), SID, 'paths', n), 'utf8')).abs);
  assert.deepEqual(listed, [doc]);
  // nothing at all when recording is off
  process.env.DTW_LIVE = '0';
  assert.equal(await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: doc, old_string: 'a', new_string: 'b' }, tool_use_id: 'toolu_off' }), 'off');
  assert.equal(fs.existsSync(path.join(versionsDir(), SID, 'toolu_off')), false);
}));

test('A: the content before an edit is rebuilt only when it undoes to exactly one answer', withEnv(async () => {
  const save = (id, text) => {
    fs.mkdirSync(path.join(versionsDir(), SID), { recursive: true });
    fs.writeFileSync(path.join(versionsDir(), SID, id), text);
  };
  save('e1', AFTER);
  assert.equal(contentBefore(SID, { id: 'e1', name: 'Edit', input: { old_string: 'Pricing is ten dollars a month, free for students.', new_string: 'Pricing: $10 a month; students free.' } }), HAND);
  save('e2', 'b\nb\n');
  assert.equal(contentBefore(SID, { id: 'e2', name: 'Edit', input: { old_string: 'a', new_string: 'b' } }), null, 'new text found twice: ambiguous');
  save('e3', 'x b\n');
  assert.equal(contentBefore(SID, { id: 'e3', name: 'Edit', input: { old_string: 'a', new_string: 'b', replace_all: true } }), null, 'replace_all is not undone');
  assert.equal(contentBefore(SID, { id: 'e3', name: 'Edit', input: { old_string: 'b', new_string: '' } }), null, 'a pure deletion cannot be located');
  save('e4', 'one TWO three FOUR\n');
  assert.equal(contentBefore(SID, { id: 'e4', name: 'MultiEdit', input: { edits: [{ old_string: 'two', new_string: 'TWO' }, { old_string: 'four', new_string: 'FOUR' }] } }), 'one two three four\n');
  // undone text that would not apply forward again (the old text twice) is refused
  save('e5', 'a B a\n');
  assert.equal(contentBefore(SID, { id: 'e5', name: 'Edit', input: { old_string: 'a', new_string: 'B' } }), null);
  assert.equal(contentBefore(SID, { id: 'missing', name: 'Edit', input: { old_string: 'a', new_string: 'b' } }), null);
}));

// The case the December 17 assessment found most often: a hand edit, a partial Read, then an Edit of
// the same line that Claude Code recorded without the content before it.
async function partialReadSession({ work, doc }) {
  const tx = transcript(work);
  tx.person('write a plan');
  fs.writeFileSync(doc, V1);
  tx.tool('toolu_w1', 'Write', { file_path: doc, content: V1 }, { type: 'create', filePath: doc, content: V1 });
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' });
  fs.writeFileSync(doc, HAND); // the person, in an editor
  tx.person('make pricing clearer');
  tx.tool('toolu_r1', 'Read', { file_path: doc, offset: 4, limit: 1 }, { type: 'text', file: { filePath: doc, content: 'Pricing is ten dollars a month, free for students.', startLine: 4, numLines: 1, totalLines: 6 } });
  const edit = { file_path: doc, old_string: 'Pricing is ten dollars a month, free for students.', new_string: 'Pricing: $10 a month; students free.' };
  fs.writeFileSync(doc, AFTER);
  tx.tool('toolu_e1', 'Edit', edit, { filePath: doc, oldString: edit.old_string, newString: edit.new_string, originalFile: null });
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: edit, tool_use_id: 'toolu_e1' });
  tx.save();
}

test('A: a hand edit before an Edit recorded without its original content is the person\'s', withEnv(async (ctx) => {
  await partialReadSession(ctx);
  const { res, edits } = await stamp(ctx.doc);
  assert.ok(res.payload.measures.editing.person > 0, 'the hand edit counts for the person');
  assert.equal(res.unknown.editing, 0, 'nothing is left unknown');
  assert.equal(edits.length, 1, 'the scorer sees the hand edit');
  assert.match(edits[0].said, /free for students/);
  // The rebuilt version now matches what the hook recorded live, so the edit is verified.
  assert.deepEqual([res.versions.checked, res.versions.unverified], [2, 0]);
}));

test('A: without the copy the same hand edit is unknown (the behaviour before December 17)', withEnv(async (ctx) => {
  await partialReadSession(ctx);
  fs.rmSync(path.join(versionsDir(), SID, 'toolu_e1'));
  const { res, edits } = await stamp(ctx.doc);
  assert.equal(res.payload.measures.editing.person, 0);
  assert.ok(res.unknown.editing > 0);
  assert.equal(edits.length, 0);
  assert.deepEqual([res.versions.checked, res.versions.unverified], [1, 0], 'the edit could not be rebuilt, so only the Write is checked');
}));

// The Edit changes a line away from the hand edit: before December 17 it was applied to stale
// content, so the rebuilt file missed the hand edit and did not match its live record, which cost
// the stamp Recorded Live. With the copy it is rebuilt exactly.
async function awaySession({ work, doc }) {
  const tx = transcript(work);
  tx.person('write a plan');
  fs.writeFileSync(doc, V1);
  tx.tool('toolu_w1', 'Write', { file_path: doc, content: V1 }, { type: 'create', filePath: doc, content: V1 });
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' });
  fs.writeFileSync(doc, HAND);
  tx.person('expand support');
  const edit = { file_path: doc, old_string: 'Support is by email only.', new_string: 'Support is by email and chat.' };
  fs.writeFileSync(doc, HAND.replace(edit.old_string, edit.new_string));
  tx.tool('toolu_e1', 'Edit', edit, { filePath: doc, oldString: edit.old_string, newString: edit.new_string, originalFile: null });
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: edit, tool_use_id: 'toolu_e1' });
  tx.save();
}

test('A: an Edit away from a hand edit now matches its live record', withEnv(async (ctx) => {
  await awaySession(ctx);
  const withCopy = (await stamp(ctx.doc)).res;
  assert.deepEqual([withCopy.versions.checked, withCopy.versions.unverified], [2, 0]);
  assert.ok(withCopy.payload.measures.editing.person > 0);
  fs.rmSync(path.join(versionsDir(), SID, 'toolu_e1'));
  const without = (await stamp(ctx.doc)).res;
  assert.equal(without.versions.unverified, 1, 'before: the stale rebuild did not match');
}));

// ---------- option B ----------

test('B: a prompt or reply copies each file the agent edited, only when it changed', withEnv(async ({ work, doc }) => {
  fs.writeFileSync(doc, V1);
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' });
  assert.equal(copyTurn({ session_id: SID, cwd: work, hook_event_name: 'Stop' }), 0, 'unchanged since the edit: no copy');
  fs.writeFileSync(doc, HAND);
  assert.equal(await hook({ cwd: work, hook_event_name: 'UserPromptSubmit', prompt: 'look again' }), 'recorded');
  assert.equal(copyTurn({ session_id: SID, cwd: work, hook_event_name: 'UserPromptSubmit' }), 0, 'already copied by the prompt hook');
  const snaps = turnSnapshots(SID);
  assert.equal(snaps.length, 1);
  assert.deepEqual([snaps[0].kind, snaps[0].path, snaps[0].turnCopy], ['snapshot', doc, 'prompt']);
  assert.equal(fs.readFileSync(snaps[0].backup, 'utf8'), HAND);
  assert.equal((fs.statSync(snaps[0].backup).mode & 0o777).toString(8), '600');
  // a file that is too large or gone is skipped, never an error
  fs.rmSync(doc);
  assert.equal(copyTurn({ session_id: SID, cwd: work, hook_event_name: 'Stop' }), 0);
  // a path listed for another folder is not copied from this one
  const other = path.join(path.dirname(work), 'other.md');
  fs.writeFileSync(other, 'x\n');
  rememberPath(SID, other, Buffer.from('y\n'));
  assert.equal(copyTurn({ session_id: SID, cwd: work, hook_event_name: 'Stop' }), 0);
}));

// A hand edit made after an agent script that may have written the file, in the same turn: the
// copy at the end of the reply separates the script's change (AI) from the hand edit (person).
async function scriptSession({ work, doc }, { stopCopy }) {
  const tx = transcript(work);
  tx.person('write a plan');
  fs.writeFileSync(doc, V1);
  tx.tool('toolu_w1', 'Write', { file_path: doc, content: V1 }, { type: 'create', filePath: doc, content: V1 });
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' });
  fs.writeFileSync(doc, V1.replace('three cities', 'three large cities')); // what the script did
  tx.tool('toolu_b1', 'Bash', { command: 'python3 tools/fix.py plan.md' }, { stdout: '', stderr: '' }, '');
  if (stopCopy) copyTurn({ session_id: SID, cwd: work, hook_event_name: 'Stop' }, new Date(tx.now() + 500));
  tx.save();
  fs.writeFileSync(doc, V1.replace('three cities', 'three large cities').replace('Support is by email only.', 'Support is by email and phone, decided by me.'));
}

test('B: a hand edit after an agent script in the same turn is the person\'s when the reply was copied', withEnv(async (ctx) => {
  await scriptSession(ctx, { stopCopy: true });
  const { res, edits } = await stamp(ctx.doc);
  assert.ok(res.payload.measures.editing.person > 0);
  assert.ok(res.payload.measures.editing.ai > 0, 'the script\'s change is the AI\'s');
  assert.equal(res.unknown.editing, 0);
  assert.equal(edits.length, 1);
  assert.match(edits[0].said, /decided by me/);
  assert.doesNotMatch(edits[0].said, /large/, 'the script\'s word is not shown as the person\'s');
}));

test('B: without the copy the script and the hand edit cannot be split (unknown)', withEnv(async (ctx) => {
  await scriptSession(ctx, { stopCopy: false });
  const { res, edits } = await stamp(ctx.doc);
  assert.equal(res.payload.measures.editing.person, 0);
  assert.ok(res.unknown.editing > 0);
  assert.equal(edits.length, 0);
}));

// Two rounds of hand edits between agent turns: each is seen, not only the net change.
async function roundsSession({ work, doc }, { copies }) {
  const tx = transcript(work);
  tx.person('write a plan');
  fs.writeFileSync(doc, V1);
  tx.tool('toolu_w1', 'Write', { file_path: doc, content: V1 }, { type: 'create', filePath: doc, content: V1 });
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' });
  const R1 = V1 + 'Risks: the person wrote a long paragraph here that they later deleted again.\n';
  fs.writeFileSync(doc, R1);
  if (copies) copyTurn({ session_id: SID, cwd: work, hook_event_name: 'UserPromptSubmit' }, new Date(tx.now() + 500));
  tx.person('what do you think so far');
  const R2 = V1.replace('three cities', 'four cities');
  fs.writeFileSync(doc, R2);
  if (copies) copyTurn({ session_id: SID, cwd: work, hook_event_name: 'UserPromptSubmit' }, new Date(tx.now() + 500));
  tx.person('fine, leave it');
  tx.save();
}

test('B: each round of hand edits between prompts is seen, not only the net change', withEnv(async (ctx) => {
  await roundsSession(ctx, { copies: true });
  const withCopies = (await stamp(ctx.doc)).res.payload.measures.editing.person;
  fs.rmSync(path.join(versionsDir(), SID, 'turns.jsonl'));
  const without = (await stamp(ctx.doc)).res.payload.measures.editing.person;
  assert.ok(without > 0 && without < 20, `net change only: ${without}`);
  assert.ok(withCopies > without + 100, `both rounds: ${withCopies}`);
}));

test('copies of a session are deleted with its folder after 7 days, paths list included', withEnv(async ({ work, doc }) => {
  fs.writeFileSync(doc, V1);
  await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: V1 }, tool_use_id: 'toolu_w1' });
  fs.writeFileSync(doc, HAND);
  copyTurn({ session_id: SID, cwd: work, hook_event_name: 'Stop' });
  const dir = path.join(versionsDir(), SID);
  assert.equal(pruneVersions(), 0, 'recent copies stay');
  const old = new Date(Date.now() - 8 * 86400_000);
  const touch = (p) => {
    for (const n of fs.statSync(p).isDirectory() ? fs.readdirSync(p) : []) touch(path.join(p, n));
    fs.utimesSync(p, old, old);
  };
  touch(dir);
  assert.equal(pruneVersions(), 1);
  assert.equal(fs.existsSync(dir), false);
}));

// ---------- reconciled with working-tree checkpoints (checkpoint.mjs) ----------

const gitInit = (dir) => execFileSync('git', ['init', '-q', dir], { stdio: 'pipe' });

test('turn boundaries: the checkpoint covers files git sees, the turn copy only the rest', withEnv(async ({ work }) => {
  gitInit(work);
  fs.mkdirSync(path.join(work, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(work, '.git', 'info', 'exclude'), 'private/\n');
  fs.mkdirSync(path.join(work, 'private'));
  const seen = path.join(work, 'notes.md');
  const ignored = path.join(work, 'private', 'plan.md');
  for (const [f, id] of [[seen, 'toolu_a'], [ignored, 'toolu_b']]) {
    fs.writeFileSync(f, V1);
    await hook({ cwd: work, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: f, content: V1 }, tool_use_id: id });
  }
  assert.equal(gitRootFor(seen), fs.realpathSync(work));
  assert.equal(gitRootFor(ignored), null, 'an ignored file is not covered by checkpoints');
  fs.writeFileSync(seen, HAND);
  fs.writeFileSync(ignored, HAND);
  await hook({ cwd: work, hook_event_name: 'UserPromptSubmit', prompt: 'look again' });
  const copied = turnSnapshots(SID).map((r) => r.path);
  assert.deepEqual(copied, [ignored], 'only the file the checkpoint cannot see gets a turn copy');
  const cps = loadCheckpoints(work).get(SID);
  assert.equal(cps.length, 1);
  assert.ok(cps[0].files['notes.md'], 'the checkpoint holds the file git sees');
  assert.equal(cps[0].files['private/plan.md'], undefined);
  // with checkpoints turned off, the turn copy takes the file git sees too
  process.env.DTW_CHECKPOINTS = '0';
  try {
    fs.writeFileSync(seen, HAND + 'More.\n');
    await hook({ cwd: work, hook_event_name: 'Stop', last_assistant_message: 'ok' });
    assert.ok(turnSnapshots(SID).some((r) => r.path === seen));
  } finally {
    delete process.env.DTW_CHECKPOINTS;
  }
}));

test('turn and edit copies skip names that look like secrets, and binary files', withEnv(async ({ work }) => {
  const env = path.join(work, '.env');
  fs.writeFileSync(env, 'KEY=1\n');
  assert.equal(keepEditCopy({ session_id: SID, cwd: work, tool_use_id: 'toolu_s', tool_input: { file_path: env } }, fs.readFileSync(env)), false);
  assert.equal(fs.existsSync(path.join(versionsDir(), SID, 'toolu_s')), false);
  rememberPath(SID, env, Buffer.from('old'));
  const bin = path.join(work, 'logo.png');
  fs.writeFileSync(bin, Buffer.from([0x89, 0x50, 0, 1, 2]));
  rememberPath(SID, bin, Buffer.from('old'));
  assert.equal(copyTurn({ session_id: SID, cwd: work, hook_event_name: 'Stop' }), 0);
}));

// Two rounds of hand edits in a document git sees: doc stamps now read the checkpoints.
async function gitRoundsSession({ work, doc }) {
  gitInit(work);
  const tx = transcript(work);
  const cpAt = (ev) => chainedCheckpoint({ session_id: SID, cwd: work, hook_event_name: ev }, tx.now() + 500);
  cpAt('UserPromptSubmit');
  tx.person('write a plan');
  fs.writeFileSync(doc, V1);
  tx.tool('toolu_w1', 'Write', { file_path: doc, content: V1 }, { type: 'create', filePath: doc, content: V1 });
  cpAt('Stop');
  tx.wait(120_000);
  fs.writeFileSync(doc, V1 + 'Risks: the person wrote a long paragraph here that they later deleted again.\n');
  cpAt('UserPromptSubmit');
  tx.person('what do you think so far');
  cpAt('Stop');
  tx.wait(120_000);
  fs.writeFileSync(doc, V1.replace('three cities', 'four cities'));
  cpAt('UserPromptSubmit');
  tx.person('fine, leave it');
  tx.save();
}

test('doc in git: each round of hand edits is seen through the checkpoints', withEnv(async (ctx) => {
  await gitRoundsSession(ctx);
  assert.equal(turnSnapshots(SID).length, 0, 'no turn copies for a file git sees');
  const withCps = await stamp(ctx.doc);
  assert.ok(withCps.res.payload.measures.editing.person > 100, `both rounds: ${withCps.res.payload.measures.editing.person}`);
  assert.equal(withCps.res.unknown.editing, 0);
  assert.equal(withCps.edits.length, 2);
  fs.rmSync(path.join(checkpointStore(ctx.work).store, SID), { recursive: true });
  const without = (await stamp(ctx.doc)).res.payload.measures.editing.person;
  assert.ok(without > 0 && without < 20, `net change only: ${without}`);
}));
