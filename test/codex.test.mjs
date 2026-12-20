import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { tmpdir } from './helpers.mjs';
import { parsePatch, hunkToEdit, unifiedHunks, fileToolIds, patchFileRefs, parseCodexRollout, rolloutMayTouch, beforeEdits } from '../scripts/lib/codex.mjs';
import { parseTranscript } from '../scripts/lib/transcript.mjs';
import { handle } from '../scripts/hook.mjs';
import { checkLive } from '../scripts/lib/livecheck.mjs';
import * as L from '../scripts/lib/live.mjs';
import { configModel, scorerPrompt, codexArgs } from '../scripts/codex-score.mjs';

const SID = '01a1e996-aaaa-7bbb-8ccc-000000000001';

function withEnv(fn) {
  return async () => {
    const home = tmpdir('dtw-codex-');
    const keys = ['DTW_HOME', 'DTW_LIVE_NO_SEND', 'DTW_LIVE', 'DTW_CODEX_SESSIONS', 'DTW_CLAUDE_PROJECTS'];
    const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.DTW_HOME = path.join(home, 'dtw');
    process.env.DTW_LIVE_NO_SEND = '1';
    process.env.DTW_CODEX_SESSIONS = path.join(home, 'codex', 'sessions');
    process.env.DTW_CLAUDE_PROJECTS = path.join(home, 'claude-empty');
    delete process.env.DTW_LIVE;
    fs.mkdirSync(process.env.DTW_HOME, { recursive: true });
    fs.mkdirSync(process.env.DTW_CLAUDE_PROJECTS, { recursive: true });
    fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' }));
    try {
      await fn(home);
    } finally {
      for (const k of keys) {
        if (old[k] === undefined) delete process.env[k];
        else process.env[k] = old[k];
      }
    }
  };
}

// ---------- patches and diffs ----------

test('apply_patch text: add, update with hunks, delete, move', () => {
  const files = parsePatch(
    '*** Begin Patch\n*** Add File: a.md\n+one\n+two\n*** Update File: /w/b.txt\n*** Move to: /w/c.txt\n@@\n alpha\n-beta\n+BETA\n@@ def f\n x\n+y\n*** Delete File: d.txt\n*** End Patch',
  );
  assert.deepEqual(files.map((f) => [f.path, f.op]), [['a.md', 'add'], ['/w/b.txt', 'update'], ['d.txt', 'delete']]);
  assert.equal(files[0].content, 'one\ntwo\n');
  assert.equal(files[1].moveTo, '/w/c.txt');
  assert.deepEqual(files[1].hunks.map((h) => hunkToEdit(h.lines)), [
    { old_string: 'alpha\nbeta\n', new_string: 'alpha\nBETA\n' },
    { old_string: 'x\n', new_string: 'x\ny\n' },
  ]);
});

test('unified diff hunks, including a last line with no newline', () => {
  const h = unifiedHunks('@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n');
  assert.equal(h.length, 1);
  assert.deepEqual(hunkToEdit(h[0].lines), { old_string: 'alpha\nbeta\ngamma\n', new_string: 'alpha\nBETA\ngamma\n' });
  const n = unifiedHunks('@@ -2 +2 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n');
  assert.deepEqual(hunkToEdit(n[0].lines), { old_string: 'old', new_string: 'new' });
  assert.equal(beforeEdits('a\nnew', [hunkToEdit(n[0].lines)]), 'a\nold');
});

test('per-file tool ids do not depend on the order of the files', () => {
  const a = fileToolIds('exec-1', ['/w/z.md', '/w/a.md']);
  const b = fileToolIds('exec-1', ['/w/a.md', '/w/z.md']);
  assert.deepEqual([...a].sort(), [...b].sort());
  assert.equal(a.get('/w/a.md'), 'exec-1-1');
  assert.equal(fileToolIds('exec-2', ['/w/a.md']).get('/w/a.md'), 'exec-2');
  // the hook (patch text, relative paths) and the reader (FileChange, absolute paths) agree
  const refs = patchFileRefs('exec-1', '*** Begin Patch\n*** Add File: z.md\n+z\n*** Update File: a.md\n@@\n-a\n+b\n*** End Patch', '/w');
  assert.deepEqual(refs, [{ abs: '/w/z.md', ref: 'exec-1-2' }, { abs: '/w/a.md', ref: 'exec-1-1' }]);
});

// ---------- rollouts ----------

const line = (t, type, payload) => JSON.stringify({ timestamp: t, type, payload });
const item = (t, it) => line(t, 'event_msg', { type: 'item_completed', thread_id: SID, item: it });

function writeRollout(home, lines, { zst = false } = {}) {
  const dir = path.join(home, 'codex', 'sessions', '2026', '11', '17');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `rollout-2026-11-17T08-00-00-${SID}.jsonl${zst ? '.zst' : ''}`);
  const text = lines.join('\n') + '\n';
  fs.writeFileSync(f, zst ? zlib.zstdCompressSync(Buffer.from(text)) : text);
  return f;
}

test('modern rollout: person and AI text, shell commands, multi-file edits, failed edits', withEnv(async (home) => {
  const f = writeRollout(home, [
    line('2026-11-17T08:00:00Z', 'session_meta', { id: SID, session_id: SID, cwd: '/w' }),
    line('2026-11-17T08:00:00Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n<INSTRUCTIONS>be brief</INSTRUCTIONS>' }] }),
    item('2026-11-17T08:00:01Z', { type: 'UserMessage', content: [{ type: 'text', text: 'Write the plan' }, { type: 'image' }] }),
    item('2026-11-17T08:00:02Z', { type: 'AgentMessage', id: 'msg_1', content: [{ type: 'Text', text: 'On it.' }], phase: 'commentary' }),
    item('2026-11-17T08:00:03Z', { type: 'CommandExecution', id: 'call_1', command: ['/bin/zsh', '-lc', 'cat notes.md'], cwd: 'file:///w', exit_code: 0, status: 'completed', aggregated_output: 'x' }),
    item('2026-11-17T08:00:04Z', { type: 'FileChange', id: 'exec-a', status: 'completed', changes: { '/w/plan.md': { type: 'add', content: 'one\n' }, '/w/notes.md': { type: 'update', unified_diff: '@@ -1 +1 @@\n-x\n+y\n', move_path: null } } }),
    item('2026-11-17T08:00:05Z', { type: 'FileChange', id: 'exec-b', status: 'failed', changes: { '/w/plan.md': { type: 'update', unified_diff: '@@ -1 +1 @@\n-one\n+two\n' } } }),
    item('2026-11-17T08:00:06Z', { type: 'AgentMessage', id: 'msg_2', content: [{ type: 'Text', text: 'Done.' }], phase: 'final_answer' }),
  ]);
  const s = parseTranscript(f);
  assert.equal(s.sessionId, SID);
  assert.equal(s.cwd, '/w');
  const kinds = s.records.map((r) => `${r.kind}:${r.name || ''}:${r.id || ''}`);
  assert.deepEqual(kinds, [
    'person::', 'ai_text::', 'tool_use:Bash:call_1', 'tool_result::call_1',
    'tool_use:Write:exec-a-2', 'tool_result::exec-a-2', 'tool_use:Edit:exec-a-1', 'tool_result::exec-a-1',
    'tool_use:Edit:exec-b', 'tool_result::exec-b', 'ai_text::',
  ]);
  assert.equal(s.records[0].text, 'Write the plan\n\n[image attached]'); // AGENTS.md text is not the person's
  assert.equal(s.records[2].input.command, 'cat notes.md');
  assert.equal(s.records[2].cwd, '/w');
  assert.deepEqual(s.records[5].result, { type: 'create' });
  assert.equal(s.records[9].isError, true);
  // the same file compressed reads the same
  const z = writeRollout(home, fs.readFileSync(f, 'utf8').trim().split('\n'), { zst: true });
  assert.deepEqual(parseTranscript(z).records, s.records);
}));

test('older rollouts: user and agent messages, shell calls and apply_patch calls', withEnv(async (home) => {
  const f = writeRollout(home, [
    line('2026-03-01T08:00:00Z', 'session_meta', { id: SID, cwd: '/w' }),
    line('2026-03-01T08:00:01Z', 'event_msg', { type: 'user_message', message: 'Fix the typo' }),
    line('2026-03-01T08:00:02Z', 'response_item', { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['bash', '-lc', 'grep -n teh doc.md'], workdir: '/w' }) }),
    line('2026-03-01T08:00:03Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: '3:teh' }),
    line('2026-03-01T08:00:04Z', 'response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** Begin Patch\n*** Update File: doc.md\n@@\n-teh\n+the\n*** End Patch' }),
    line('2026-03-01T08:00:05Z', 'response_item', { type: 'custom_tool_call_output', call_id: 'c2', output: 'Success.' }),
    line('2026-03-01T08:00:06Z', 'event_msg', { type: 'agent_message', message: 'Fixed.' }),
  ]);
  const r = parseCodexRollout(f).records;
  assert.deepEqual(r.map((x) => x.kind + ':' + (x.name || '')), ['person:', 'tool_use:Bash', 'tool_result:', 'tool_use:Edit', 'tool_result:', 'ai_text:']);
  assert.deepEqual(r[3].input, { file_path: '/w/doc.md', old_string: 'teh\n', new_string: 'the\n' });
}));

test('prefilter: a name mentioned only in text or tool output is not a touch', () => {
  const mention = item('t', { type: 'AgentMessage', content: [{ type: 'Text', text: 'see plan.md' }] });
  const output = line('t', 'response_item', { type: 'function_call_output', call_id: 'c', output: 'plan.md' });
  assert.equal(rolloutMayTouch(Buffer.from([mention, output].join('\n')), 'plan.md'), false);
  const edit = item('t', { type: 'FileChange', id: 'e', changes: { '/w/plan.md': { type: 'add', content: '' } } });
  assert.equal(rolloutMayTouch(Buffer.from([mention, edit].join('\n')), 'plan.md'), true);
  const cmd = item('t', { type: 'CommandExecution', id: 'c', command: ['/bin/zsh', '-lc', "echo hi >> plan.md"] });
  assert.equal(rolloutMayTouch(Buffer.from(cmd), 'plan.md'), true);
});

// ---------- live recording end to end ----------

// One Codex session: the AI writes plan.md, the person edits a line by hand, the AI adds a line.
// Each step is written to disk and passed through the hook the way Codex calls it, and the rollout
// is written the way Codex saves it.
async function codexSession(home, { tamper = false } = {}) {
  const work = path.join(home, 'work');
  fs.mkdirSync(work, { recursive: true });
  const doc = path.join(work, 'plan.md');
  const notes = path.join(work, 'notes.md');
  fs.writeFileSync(notes, 'Seeds from the co-op.\n');
  const hook = (o) => handle(JSON.stringify({ session_id: SID, cwd: work, transcript_path: '/x', ...o }));
  const v1 = '# Garden plan\n\nPlant tomatoes in May.\nWater twice a week.\n';
  const v2 = v1.replace('in May', 'in early May'); // by hand
  const v3 = v2 + 'Harvest in August.\n';

  await hook({ hook_event_name: 'SessionStart', source: 'startup' });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Draft a short garden plan in plan.md' });
  fs.writeFileSync(doc, v1);
  fs.writeFileSync(notes, 'Seeds from the co-op.\nAsk about cedar.\n');
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_use_id: 'exec-1', tool_input: { command: `*** Begin Patch\n*** Add File: ${doc}\n+${v1.trimEnd().split('\n').join('\n+')}\n*** Update File: ${notes}\n@@\n Seeds from the co-op.\n+Ask about cedar.\n*** End Patch` } });
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Drafted plan.md.' });
  fs.writeFileSync(doc, v2);
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Add when to harvest' });
  fs.writeFileSync(doc, v3);
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_use_id: 'exec-2', tool_input: { command: `*** Begin Patch\n*** Update File: ${doc}\n@@\n Water twice a week.\n+Harvest in August.\n*** End Patch` } });
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Added the harvest month.' });

  const diff2 = tamper ? '@@ -4 +4,2 @@\n Water twice a week.\n+Harvest in July.\n' : '@@ -4 +4,2 @@\n Water twice a week.\n+Harvest in August.\n';
  const rollout = writeRollout(home, [
    line('2026-11-17T08:00:00Z', 'session_meta', { id: SID, session_id: SID, cwd: work }),
    item('2026-11-17T08:00:01Z', { type: 'UserMessage', content: [{ type: 'text', text: 'Draft a short garden plan in plan.md' }] }),
    item('2026-11-17T08:00:02Z', { type: 'FileChange', id: 'exec-1', status: 'completed', changes: { [doc]: { type: 'add', content: v1 }, [notes]: { type: 'update', unified_diff: '@@ -1 +1,2 @@\n Seeds from the co-op.\n+Ask about cedar.\n' } } }),
    item('2026-11-17T08:00:03Z', { type: 'AgentMessage', id: 'm1', content: [{ type: 'Text', text: 'Drafted plan.md.' }], phase: 'final_answer' }),
    item('2026-11-17T08:01:00Z', { type: 'UserMessage', content: [{ type: 'text', text: 'Add when to harvest' }] }),
    item('2026-11-17T08:01:02Z', { type: 'FileChange', id: 'exec-2', status: 'completed', changes: { [doc]: { type: 'update', unified_diff: diff2 } } }),
    item('2026-11-17T08:01:03Z', { type: 'AgentMessage', id: 'm2', content: [{ type: 'Text', text: 'Added the harvest month.' }], phase: 'final_answer' }),
  ]);
  if (tamper) fs.writeFileSync(doc, v2 + 'Harvest in July.\n');
  return { doc, rollout, v1, v3 };
}

test('Codex: the hook records each file of a multi-file edit and keeps local versions', withEnv(async (home) => {
  await codexSession(home);
  const log = L.readLog(SID);
  assert.deepEqual(log.map((r) => r.type + ':' + r.ref), [
    'session_start:', 'prompt:', 'file:exec-1-2', 'file:exec-1-1', 'response:', 'prompt:', 'file:exec-2', 'response:',
  ]);
  assert.equal(fs.readFileSync(path.join(process.env.DTW_HOME, 'live', 'files', SID, 'exec-2'), 'utf8').endsWith('Harvest in August.\n'), true);
}));

test('Codex: Recorded Live, every agent edit matches its live record, and a hand edit between AI edits is the person\'s', withEnv(async (home) => {
  const { doc, rollout } = await codexSession(home);
  const live = checkLive([{ file: rollout, sessionId: SID }], [doc]);
  assert.equal(live.claimed, 'live', live.reason);

  const { prepare, computeRun } = await import('../scripts/dtw.mjs');
  const prep = prepare({ file: doc });
  assert.equal(prep.manifest.sessions.length, 1);
  const res = computeRun(prep.manifest.run_id, { items: [], rounds: [] }, {});
  assert.equal(res.payload.live.claimed, 'live', res.payload.live.reason);
  assert.deepEqual([res.versions.checked, res.versions.verified], [2, 2]);
  assert.ok(res.payload.measures.editing.person > 0, 'the hand edit counts for the person');
  assert.ok(res.payload.measures.editing.ai > 0, 'the AI\'s second edit is measured');
  assert.equal(res.unknown.editing, 0);
}));

test('Codex: an edited rollout no longer matches the live record', withEnv(async (home) => {
  const { doc } = await codexSession(home, { tamper: true });
  const { prepare, computeRun } = await import('../scripts/dtw.mjs');
  const res = computeRun(prepare({ file: doc }).manifest.run_id, { items: [], rounds: [] }, {});
  assert.equal(res.payload.live.claimed, 'self');
  assert.match(res.payload.live.reason, /does not match its live record/);
}));

// ---------- edits removed from the saved session (December 7, 2026) ----------

test('Codex: an edit cut out of the rollout is noticed, for an edit of one file and of several', withEnv(async (home) => {
  const { doc, rollout } = await codexSession(home);
  const MISSING = 'An edit in the live record is missing from the saved session.';
  const original = fs.readFileSync(rollout, 'utf8');
  assert.equal(checkLive([{ file: rollout, sessionId: SID }], [doc]).claimed, 'live');
  // exec-2 changed only the document, so its live record carries the call id as it is.
  const cut = (id) => original.split('\n').filter((l) => !l.includes(`"id":"${id}"`)).join('\n');
  assert.notEqual(cut('exec-2'), original);
  fs.writeFileSync(rollout, cut('exec-2'));
  let r = checkLive([{ file: rollout, sessionId: SID }], [doc]);
  assert.deepEqual([r.claimed, r.reason], ['self', MISSING]);
  assert.equal(r.detail, `Session ${SID.slice(0, 8)}`);
  // exec-1 changed two files, so the document's record is "exec-1-2" (its rank among the paths).
  assert.equal(L.readLog(SID).find((x) => x.type === 'file').ref, 'exec-1-2');
  fs.writeFileSync(rollout, cut('exec-1'));
  r = checkLive([{ file: rollout, sessionId: SID }], [doc]);
  assert.deepEqual([r.claimed, r.reason], ['self', MISSING]);
  // The edit kept, but the other file of the same call dropped from it: the id no longer fits.
  fs.writeFileSync(rollout, original.replace(/,"[^"]*notes\.md":\{[^}]*\}/, ''));
  assert.notEqual(fs.readFileSync(rollout, 'utf8'), original);
  r = checkLive([{ file: rollout, sessionId: SID }], [doc]);
  assert.equal(r.claimed, 'self');
  fs.writeFileSync(rollout, original);
  assert.equal(checkLive([{ file: rollout, sessionId: SID }], [doc]).claimed, 'live');
}));

test('Codex: a patch that deletes the document and one that puts it back leave the session Recorded Live', withEnv(async (home) => {
  const { doc, rollout, v3 } = await codexSession(home);
  const work = path.dirname(doc);
  const hook = (o) => handle(JSON.stringify({ session_id: SID, cwd: work, transcript_path: '/x', ...o }));
  fs.rmSync(doc);
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_use_id: 'exec-3', tool_input: { command: `*** Begin Patch\n*** Delete File: ${doc}\n*** End Patch` } });
  fs.writeFileSync(doc, v3);
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_use_id: 'exec-4', tool_input: { command: `*** Begin Patch\n*** Add File: ${doc}\n+${v3.trimEnd().split('\n').join('\n+')}\n*** End Patch` } });
  fs.appendFileSync(rollout, [
    item('2026-11-17T08:02:00Z', { type: 'FileChange', id: 'exec-3', status: 'completed', changes: { [doc]: { type: 'delete' } } }),
    item('2026-11-17T08:02:01Z', { type: 'FileChange', id: 'exec-4', status: 'completed', changes: { [doc]: { type: 'add', content: v3 } } }),
  ].join('\n') + '\n');
  assert.deepEqual(L.readLog(SID).slice(-2).map((x) => x.ref), ['exec-3', 'exec-4']);
  const r = checkLive([{ file: rollout, sessionId: SID }], [doc]);
  assert.equal(r.claimed, 'live', r.reason);
}));

// ---------- scorer run ----------

test('Codex scorer: fixed prompt, isolated run, model from config', () => {
  const p = scorerPrompt('/tmp/run/INDEX.md');
  assert.doesNotMatch(p, /^---/);
  assert.match(p, /Score the evidence package at \/tmp\/run\/INDEX.md/);
  const a = codexArgs('/tmp/run/INDEX.md');
  for (const flag of ['--ephemeral', '--skip-git-repo-check', 'hooks', 'project_doc_max_bytes=0', 'read-only', '/tmp/run', '/tmp/run/scorer-reply.txt']) assert.ok(a.includes(flag), flag);
  assert.equal(configModel('model = "gpt-x"\n[profiles.a]\nmodel = "other"\n'), 'gpt-x');
  assert.equal(configModel('[profiles.a]\nmodel = "other"\n'), null);
  const m = codexArgs('/tmp/run/INDEX.md', { model: 'gpt-6.2-sol' });
  assert.equal(m[m.indexOf('-m') + 1], 'gpt-6.2-sol');
});

test('Codex scorer: fast tier by default, retried once on the Codex default if it fails, explicit model never retried', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtw-codex-'));
  fs.writeFileSync(path.join(dir, 'INDEX.md'), '# x\n');
  const log = path.join(dir, 'calls.log');
  const fake = path.join(dir, 'codex');
  // Fails (replies nothing) when given -m gpt-6.2-sol; otherwise Codex writes the scorer's reply,
  // here in a code fence, to the file named after -o, and the script saves it as the output.
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${log}"\ncase "$*" in *"-m gpt-6.2-sol"*) exit 1;; esac\nout=""; prev=""; for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done\nprintf '\\140\\140\\140json\\n{"items":[]}\\n\\140\\140\\140\\n' > "$out"\n`, { mode: 0o755 });
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'codex-score.mjs');
  const r = spawnSync('node', [script, path.join(dir, 'INDEX.md'), '--codex', fake], { encoding: 'utf8', env: { ...process.env, DTW_CODEX_MODEL: '' } });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2);
  assert.match(calls[0], /-m gpt-6\.2-sol/);
  assert.doesNotMatch(calls[1], / -m /);
  assert.match(calls[1], /-s read-only/, 'the scorer runs in a read-only sandbox');
  const { parseAgentJson } = await import('../scripts/lib/verify.mjs');
  assert.deepEqual(parseAgentJson(fs.readFileSync(path.join(dir, 'scorer-output.json'), 'utf8')), { items: [] }, 'the reply is saved as the output');
  assert.equal(fs.existsSync(path.join(dir, 'scorer-reply.txt')), false);
  assert.equal(fs.statSync(path.join(dir, 'scorer-output.json')).mode & 0o777, 0o600);
  fs.rmSync(path.join(dir, 'scorer-output.json'));
  fs.writeFileSync(log, '');
  const r2 = spawnSync('node', [script, path.join(dir, 'INDEX.md'), '--codex', fake, '--model', 'gpt-6.2-sol'], { encoding: 'utf8' });
  assert.notEqual(r2.status, 0, 'an explicit model is not swapped');
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

// Working-tree checkpoints in Codex (plugin 0.28.0): the same hook, so code typed between two turns
// in a file Codex never wrote is the person's, and the checkpoint's hash in the chain leaves the
// session Recorded Live.
test('Codex: code typed between turns is the person\'s, from a checkpoint the chain vouches for', withEnv(async (home) => {
  const { gitRepo, typedCredit, TYPED } = await import('./helpers.mjs');
  const work = path.join(home, 'work');
  const repo = gitRepo(work);
  const doc = path.join(work, 'plan.md');
  const hook = (o) => handle(JSON.stringify({ session_id: SID, cwd: work, transcript_path: '/x', ...o }));
  const v1 = '# Garden plan\n\nPlant tomatoes in May.\n';
  await hook({ hook_event_name: 'SessionStart', source: 'startup' });
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Draft a short garden plan in plan.md' });
  fs.writeFileSync(doc, v1);
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_use_id: 'exec-1', tool_input: { command: `*** Begin Patch\n*** Add File: ${doc}\n+${v1.trimEnd().split('\n').join('\n+')}\n*** End Patch` } });
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Drafted plan.md.' });
  fs.writeFileSync(path.join(work, 'double.js'), TYPED);
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'commit it' });
  await hook({ hook_event_name: 'Stop', last_assistant_message: 'Committed.' });
  const log = L.readLog(SID);
  assert.ok(log.filter((r) => r.type === 'prompt' || r.type === 'response').every((r) => /^[0-9a-f]{64}$/.test(r.ref)), 'each prompt and reply record carries a checkpoint hash');
  writeRollout(home, [
    line('2026-11-17T08:00:00Z', 'session_meta', { id: SID, session_id: SID, cwd: work }),
    item('2026-11-17T08:00:01Z', { type: 'UserMessage', content: [{ type: 'text', text: 'Draft a short garden plan in plan.md' }] }),
    item('2026-11-17T08:00:02Z', { type: 'FileChange', id: 'exec-1', status: 'completed', changes: { [doc]: { type: 'add', content: v1 } } }),
    item('2026-11-17T08:00:03Z', { type: 'AgentMessage', id: 'm1', content: [{ type: 'Text', text: 'Drafted plan.md.' }], phase: 'final_answer' }),
    item('2026-11-17T08:01:00Z', { type: 'UserMessage', content: [{ type: 'text', text: 'commit it' }] }),
    item('2026-11-17T08:01:03Z', { type: 'AgentMessage', id: 'm2', content: [{ type: 'Text', text: 'Committed.' }], phase: 'final_answer' }),
  ]);
  repo.commitAll();
  const got = await typedCredit(work, 'double.js');
  assert.ok(got.person > 20, `typed code is the person's: ${got.person}`);
  assert.equal(got.live.claimed, 'live', got.live.reason);
}));
