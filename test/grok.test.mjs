import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from './helpers.mjs';
import { parseGrokSession, isGrokSession, grokMayTouch, mapTool, allGrokSessions, grokSessionById } from '../scripts/lib/grok.mjs';
import { parseTranscript } from '../scripts/lib/transcript.mjs';
import { findDocSessions, sessionFileById } from '../scripts/lib/sessions.mjs';
import { handle, eventFor } from '../scripts/hook.mjs';
import * as L from '../scripts/lib/live.mjs';

const SID = '01a253a9-36f3-7860-976c-000000000001';

function withEnv(fn) {
  return async () => {
    const home = tmpdir('dtw-grok-');
    const keys = ['DTW_HOME', 'DTW_LIVE_NO_SEND', 'DTW_LIVE', 'DTW_CODEX_SESSIONS', 'DTW_CLAUDE_PROJECTS', 'DTW_GROK_SESSIONS'];
    const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.DTW_HOME = path.join(home, 'dtw');
    process.env.DTW_LIVE_NO_SEND = '1';
    process.env.DTW_CODEX_SESSIONS = path.join(home, 'codex-empty');
    process.env.DTW_CLAUDE_PROJECTS = path.join(home, 'claude-empty');
    process.env.DTW_GROK_SESSIONS = path.join(home, 'grok', 'sessions');
    delete process.env.DTW_LIVE;
    for (const k of ['DTW_HOME', 'DTW_CODEX_SESSIONS', 'DTW_CLAUDE_PROJECTS', 'DTW_GROK_SESSIONS']) fs.mkdirSync(process.env[k], { recursive: true });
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

// A Grok Build session log, written as Grok writes it.
function writeSession(root, cwd, id, updates, t0 = 1796699928000000) {
  const dir = path.join(root, encodeURIComponent(cwd), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ info: { id, cwd } }));
  const lines = updates.map((u, i) => JSON.stringify({ timestamp: Math.floor((t0 + i * 1000) / 1e6), timestamp_us: t0 + i * 1000, method: 'session/update', params: { sessionId: id, update: u } }));
  const f = path.join(dir, 'updates.jsonl');
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
}

function sampleUpdates(cwd) {
  const doc = path.join(cwd, 'plan.md');
  return [
    { sessionUpdate: 'hook_execution', event_name: 'user_prompt_submit', runs: [] },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Write plan.md with our ' }, _meta: { modelId: 'grok-4.7', promptIndex: 0 } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'launch steps.' }, _meta: { modelId: 'grok-4.7', promptIndex: 0 } },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll write " } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the plan.' } },
    { sessionUpdate: 'tool_call', toolCallId: 'call-a-0', title: 'write', rawInput: { file_path: doc, content: 'step one\n' }, _meta: { 'x.ai/tool': { name: 'write' } } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-a-0', status: 'completed', content: [{ type: 'diff', path: doc, oldText: '', newText: 'step one\n' }], rawOutput: { type: 'SearchReplace' } },
    { sessionUpdate: 'tool_call', toolCallId: 'call-a-1', title: 'read_file', rawInput: { target_file: doc } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-a-1', status: 'completed', rawOutput: { type: 'ReadFile', FileContent: { raw_output: 'step one\n', absolute_path: doc, offset: null, total_lines: 1 } } },
    { sessionUpdate: 'tool_call', toolCallId: 'call-a-2', title: 'search_replace', rawInput: { file_path: doc, old_string: 'step one', new_string: 'step one\nstep two' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-a-2', status: 'completed', content: [{ type: 'diff', path: doc, oldText: 'step one', newText: 'step one\nstep two' }] },
    { sessionUpdate: 'tool_call', toolCallId: 'call-a-3', title: 'run_terminal_command', rawInput: { command: 'wc -l plan.md' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-a-3', status: 'completed', rawOutput: { type: 'Bash', output_for_prompt: 'exit: 0\n 2 plan.md\n', exit_code: 0, current_dir: cwd } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
    { sessionUpdate: 'turn_completed', usage: { modelUsage: { 'grok-4.7': {} } } },
  ];
}

test('grok: a session log becomes the same records a Claude Code transcript gives', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  const f = writeSession(process.env.DTW_GROK_SESSIONS, cwd, SID, sampleUpdates(cwd));
  assert.ok(isGrokSession(f));
  const s = parseTranscript(f);
  assert.equal(s.sessionId, SID);
  assert.equal(s.cwd, cwd);
  const kinds = s.records.map((r) => (r.kind === 'tool_use' ? `use:${r.name}` : r.kind));
  assert.deepEqual(kinds, ['person', 'ai_text', 'use:Write', 'tool_result', 'use:Read', 'tool_result', 'use:Edit', 'tool_result', 'use:Bash', 'tool_result', 'ai_text']);
  assert.equal(s.records[0].text, 'Write plan.md with our launch steps.');
  assert.equal(s.records[1].text, "I'll write the plan.");
  assert.equal(s.records[1].model, 'grok-4.7');
  assert.deepEqual(s.records[3].result, { type: 'create' });
  assert.equal(s.records[5].result.file.content, 'step one\n');
  assert.equal(s.records[6].input.old_string, 'step one');
  assert.equal(s.records[9].isError, false);
  assert.ok(Date.parse(s.records[0].t) > 0);
}));

test('grok: tool names map to the Claude Code tools', () => {
  assert.deepEqual(mapTool('read_file', { target_file: 'a.md' }, '/w'), { name: 'Read', input: { file_path: '/w/a.md' } });
  assert.equal(mapTool('use_tool', { tool_name: 'mcp__gdocs__update', tool_input: { id: 1 } }).name, 'mcp__gdocs__update');
  assert.equal(mapTool('image_gen', { prompt: 'x' }).name, 'image_gen');
});

test('grok: a failed command is an error result', withEnv(async (home) => {
  const cwd = path.join(home, 'w');
  const f = writeSession(process.env.DTW_GROK_SESSIONS, cwd, SID, [
    { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'run_terminal_command', rawInput: { command: 'false' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: { exit_code: 1, output_for_prompt: 'exit: 1' } },
  ]);
  const r = parseGrokSession(f).records.find((x) => x.kind === 'tool_result');
  assert.equal(r.isError, true);
}));

test('grok: the prefilter only counts tool calls that name the file', () => {
  const mention = Buffer.from(JSON.stringify({ params: { update: { sessionUpdate: 'user_message_chunk', content: { text: 'see plan.md' } } } }) + '\n');
  const edit = Buffer.from(JSON.stringify({ params: { update: { sessionUpdate: 'tool_call', rawInput: { file_path: '/w/plan.md' } } } }) + '\n');
  assert.equal(grokMayTouch(mention, 'plan.md'), false);
  assert.equal(grokMayTouch(edit, 'plan.md'), true);
});

test('grok: stamping finds the Grok session that wrote the doc, and finds it by id', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'plan.md'), 'step one\nstep two\n');
  writeSession(process.env.DTW_GROK_SESSIONS, cwd, SID, sampleUpdates(cwd));
  // a session that only mentions the file is not a producing session
  writeSession(process.env.DTW_GROK_SESSIONS, cwd, '01a253a9-36f3-7860-976c-000000000002', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'what is in plan.md?' }, _meta: { promptIndex: 0 } },
  ]);
  assert.equal(allGrokSessions().length, 2);
  const found = findDocSessions(path.join(cwd, 'plan.md'));
  assert.equal(found.length, 1);
  assert.equal(found[0].sessionId, SID);
  assert.equal(found[0].touches, 2);
  assert.equal(sessionFileById(SID), grokSessionById(SID));
}));

test('grok: the live hook records Grok file tools, keeps a copy, and skips the shutdown Stop', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const doc = path.join(cwd, 'plan.md');
  fs.writeFileSync(doc, 'step one\nstep two\n');
  const base = { session_id: SID, cwd, hookEventName: 'post_tool_use' };
  const st = await handle(JSON.stringify({ ...base, hook_event_name: 'PostToolUse', tool_name: 'search_replace', tool_use_id: 'call-a-2', tool_input: { file_path: doc, old_string: 'step one', new_string: 'step one\nstep two' } }));
  assert.equal(st, 'recorded');
  const kept = path.join(process.env.DTW_HOME, 'live', 'files', SID, 'call-a-2');
  assert.equal(fs.readFileSync(kept, 'utf8'), 'step one\nstep two\n');
  assert.equal(eventFor({ hook_event_name: 'Stop', reason: 'shutdown', session_id: SID }, 'salt'), null);
  assert.equal(eventFor({ hook_event_name: 'Stop', reason: 'end_turn', last_assistant_message: 'done', session_id: SID }, 'salt').type, 'response');
  // with the copy, the reader recovers the content before the edit
  const f = writeSession(process.env.DTW_GROK_SESSIONS, cwd, SID, sampleUpdates(cwd));
  const edit = parseGrokSession(f).records.find((r) => r.kind === 'tool_result' && r.id === 'call-a-2');
  assert.deepEqual(edit.result, { originalFile: 'step one\n' });
  assert.ok(L.readHead(SID).seq >= 1);
}));

// Working-tree checkpoints in Grok Build (plugin 0.28.0). Grok's second Stop at shutdown writes no
// chain record and takes no checkpoint, so it does not come between a reply and the next message.
test('grok: code typed between turns is the person\'s, and the shutdown Stop takes no checkpoint', withEnv(async (home) => {
  const { gitRepo, typedCredit, TYPED } = await import('./helpers.mjs');
  const { checkpointStore } = await import('../scripts/lib/checkpoint.mjs');
  const cwd = path.join(home, 'work');
  const repo = gitRepo(cwd);
  const doc = path.join(cwd, 'plan.md');
  const hook = (o) => handle(JSON.stringify({ session_id: SID, cwd, ...o }));
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Write plan.md with our launch steps.' });
  fs.writeFileSync(doc, 'step one\n');
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'write', tool_use_id: 'call-a-0', tool_input: { file_path: doc, content: 'step one\n' } });
  await hook({ hook_event_name: 'Stop', reason: 'end_turn', last_assistant_message: "I'll write the plan.\n\ndone" });
  await hook({ hook_event_name: 'Stop', reason: 'shutdown' });
  fs.writeFileSync(path.join(cwd, 'double.js'), TYPED);
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'commit it' });
  const dir = path.join(checkpointStore(cwd).store, SID);
  assert.equal(fs.readdirSync(dir).filter((e) => /^\d+\.json(\.gz)?$/.test(e)).length, 3, 'prompt, reply, prompt');
  writeSession(process.env.DTW_GROK_SESSIONS, cwd, SID, [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Write plan.md with our launch steps.' }, _meta: { modelId: 'grok-4.7', promptIndex: 0 } },
    { sessionUpdate: 'tool_call', toolCallId: 'call-a-0', title: 'write', rawInput: { file_path: doc, content: 'step one\n' }, _meta: { 'x.ai/tool': { name: 'write' } } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-a-0', status: 'completed', content: [{ type: 'diff', path: doc, oldText: '', newText: 'step one\n' }], rawOutput: { type: 'SearchReplace' } },
    { sessionUpdate: 'turn_completed', usage: { modelUsage: { 'grok-4.7': {} } } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'commit it' }, _meta: { modelId: 'grok-4.7', promptIndex: 1 } },
  ], (Date.now() - 60_000) * 1000);
  repo.commitAll();
  const got = await typedCredit(cwd, 'double.js');
  assert.ok(got.person > 20, `typed code is the person's: ${got.person}`);
}));
