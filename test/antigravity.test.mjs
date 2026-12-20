import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from './helpers.mjs';
import { parseAgySession, isAgySession, agyMayTouch, mapTool, allAgySessions, agySessionById, agySiblings, userRequestText } from '../scripts/lib/antigravity.mjs';
import { parseTranscript } from '../scripts/lib/transcript.mjs';
import { findDocSessions, sessionFileById } from '../scripts/lib/sessions.mjs';
import { toClaudeInput, handleAgy, lastReply, nudgeInput } from '../scripts/agy-hook.mjs';
import { opts as nudgeOpts } from '../scripts/nudge.mjs';
import { claudeMarketplaceDir, sessionNote } from '../scripts/lib/onboard.mjs';
import { agentFile, manifestVersion } from '../scripts/lib/files.mjs';
import { jobFor, agentDefinition, saveReply, agyArgs, userPrompt } from '../scripts/agy-score.mjs';
import { checkLive } from '../scripts/lib/livecheck.mjs';
import * as L from '../scripts/lib/live.mjs';

const CID = '0a1b2c3d-0000-4000-8000-000000000001';
const CID2 = '0a1b2c3d-0000-4000-8000-000000000002';
const SUB = '0a1b2c3d-0000-4000-8000-000000000003';

function withEnv(fn) {
  return async () => {
    const home = tmpdir('dtw-agy-');
    const keys = ['DTW_HOME', 'DTW_LIVE_NO_SEND', 'DTW_LIVE', 'DTW_CODEX_SESSIONS', 'DTW_CLAUDE_PROJECTS', 'DTW_GROK_SESSIONS', 'DTW_AGY_HOME'];
    const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.DTW_HOME = path.join(home, 'dtw');
    process.env.DTW_LIVE_NO_SEND = '1';
    process.env.DTW_CODEX_SESSIONS = path.join(home, 'codex-empty');
    process.env.DTW_CLAUDE_PROJECTS = path.join(home, 'claude-empty');
    process.env.DTW_GROK_SESSIONS = path.join(home, 'grok-empty');
    process.env.DTW_AGY_HOME = path.join(home, 'agy');
    delete process.env.DTW_LIVE;
    for (const k of ['DTW_HOME', 'DTW_CODEX_SESSIONS', 'DTW_CLAUDE_PROJECTS', 'DTW_GROK_SESSIONS', 'DTW_AGY_HOME']) fs.mkdirSync(process.env[k], { recursive: true });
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

// An Antigravity conversation transcript, written as Antigravity writes it.
function writeConversation(id, steps, { full = true } = {}) {
  const dir = path.join(process.env.DTW_AGY_HOME, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, full ? 'transcript_full.jsonl' : 'transcript.jsonl');
  fs.writeFileSync(f, steps.map((s, i) => JSON.stringify({ step_index: i, status: 'DONE', created_at: new Date(Date.UTC(2026, 11, 1, 10, 0, i)).toISOString().replace('.000', ''), ...s })).join('\n') + '\n');
  return f;
}

// Antigravity's conversation index: workspace and parent of each conversation.
function writeIndex(rows) {
  const db = new DatabaseSync(path.join(process.env.DTW_AGY_HOME, 'conversation_summaries.db'));
  db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT "")');
  const ins = db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id) VALUES (?, ?, ?)');
  for (const r of rows) ins.run(r.id, JSON.stringify([`file://${r.cwd}`]), r.parent || '');
  db.close();
}

const user = (text) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T10:00:00Z.\n</ADDITIONAL_METADATA>` });
const result = (text) => ({ type: 'GENERIC', source: 'MODEL', content: `Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\n${text}` });

function sampleSteps(cwd) {
  const doc = path.join(cwd, 'plan.md');
  return [
    user('Write plan.md with our launch steps.'),
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-test', tool_calls: [{ name: 'write_file', args: { Path: doc, Content: 'step one\n', Overwrite: true } }, { name: 'read_file', args: { Path: doc } }] },
    result('Created file.'),
    result('Showing lines 1-1 of 1\n1: step one'),
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-test', tool_calls: [{ name: 'edit_file', args: { Path: doc, Target: 'step one', Replacement: 'step one\nstep two' } }] },
    result(`Made 1 replacement in ${doc} starting at line 1 (+2/-1 lines).`),
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-test', tool_calls: [{ name: 'run_command', args: { CommandLine: 'wc -l plan.md', WaitMsBeforeAsync: 5000 } }] },
    result('Command exited with code 0.\n\nCommand output:\n       2 plan.md\n'),
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-test', content: 'Done: two steps.' },
    user('Thanks, that is all.'),
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '<SYSTEM_MESSAGE>note</SYSTEM_MESSAGE>' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-test', content: 'You are welcome.' },
  ];
}

test('antigravity: a conversation becomes the same records a Claude Code transcript gives', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  writeIndex([{ id: CID, cwd }]);
  const f = writeConversation(CID, sampleSteps(cwd));
  assert.ok(isAgySession(f));
  const s = parseTranscript(f);
  assert.equal(s.sessionId, CID);
  assert.equal(s.cwd, cwd);
  const kinds = s.records.map((r) => (r.kind === 'tool_use' ? `use:${r.name}` : r.kind));
  assert.deepEqual(kinds, ['person', 'use:Write', 'use:Read', 'tool_result', 'tool_result', 'use:Edit', 'tool_result', 'use:Bash', 'tool_result', 'ai_text', 'person', 'ai_text']);
  assert.equal(s.records[0].text, 'Write plan.md with our launch steps.');
  // a tool call's id is the step index of its result, as the live hook sees it
  assert.deepEqual(s.records.filter((r) => r.kind === 'tool_use').map((r) => r.id), ['step-2', 'step-3', 'step-5', 'step-7']);
  assert.deepEqual(s.records[3].result, { type: 'create' });
  assert.equal(s.records[4].result.file.content, 'step one\n');
  assert.equal(s.records[5].input.old_string, 'step one');
  assert.equal(s.records[8].isError, false);
  assert.equal(s.records[8].text.startsWith('Command exited'), true);
  assert.equal(s.records[9].model, 'gemini-test');
}));

test('antigravity: transcript.jsonl args are JSON-encoded strings and decode the same', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  const enc = sampleSteps(cwd).map((s) => (s.tool_calls ? { ...s, tool_calls: s.tool_calls.map((c) => ({ ...c, args: Object.fromEntries(Object.entries(c.args).map(([k, v]) => [k, JSON.stringify(v)])) })) } : s));
  const f = writeConversation(CID, enc, { full: false });
  const w = parseAgySession(f).records.find((r) => r.name === 'Write');
  assert.equal(w.input.content, 'step one\n');
  assert.equal(w.input.file_path, path.join(cwd, 'plan.md'));
  // with no conversation index, the working folder is the one the files share
  assert.equal(parseAgySession(f).cwd, cwd);
}));

test('antigravity: tool names map to the Claude Code tools', () => {
  assert.deepEqual(mapTool('read_file', { Path: '/w/a.md', StartLine: 3, EndLine: 4 }), { name: 'Read', input: { file_path: '/w/a.md', offset: 3, limit: 2 } });
  assert.equal(mapTool('call_mcp_tool', { ServerName: 'docs', ToolName: 'update', Arguments: { id: 1 } }).name, 'mcp__docs__update');
  const multi = mapTool('multi_replace_file_content', { TargetFile: '/w/a.md', ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }, { TargetContent: 'c', ReplacementContent: 'd' }] });
  assert.equal(multi.name, 'MultiEdit');
  assert.equal(multi.input.edits.length, 2);
  assert.equal(mapTool('generate_image', { Prompt: 'x' }).name, 'generate_image');
  assert.equal(userRequestText('<USER_REQUEST>\nhi there\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>'), 'hi there');
});

test('antigravity: a failed command is an error result', withEnv(async (home) => {
  const f = writeConversation(CID, [
    user('run it'),
    { type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: { CommandLine: 'false' } }] },
    result('Command exited with code 1.\n'),
  ]);
  assert.equal(parseAgySession(f).records.find((r) => r.kind === 'tool_result').isError, true);
}));

test('antigravity: the prefilter only counts tool calls that name the file', () => {
  const mention = Buffer.from(JSON.stringify(user('see plan.md')) + '\n');
  const edit = Buffer.from(JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: '/w/plan.md' } }] }) + '\n');
  assert.equal(agyMayTouch(mention, 'plan.md'), false);
  assert.equal(agyMayTouch(edit, 'plan.md'), true);
});

test('antigravity: stamping finds the conversation that wrote the doc, skips scorer runs, and finds siblings', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'plan.md'), 'step one\nstep two\n');
  writeIndex([{ id: CID, cwd }, { id: CID2, cwd }]);
  writeConversation(CID, sampleSteps(cwd));
  // a conversation that only mentions the file is not a producing session
  writeConversation(CID2, [user('what is in plan.md?'), { type: 'PLANNER_RESPONSE', content: 'Two steps.' }]);
  // a scorer run reads the file but is never a session behind it
  const scorer = '0a1b2c3d-0000-4000-8000-0000000000ff';
  writeConversation(scorer, [user(userPrompt('/x/INDEX.md', 'Score the evidence package at')), { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { Path: path.join(cwd, 'plan.md'), Content: 'x' } }] }, result('Created file.')]);
  assert.equal(allAgySessions().length, 3);
  const found = findDocSessions(path.join(cwd, 'plan.md'));
  assert.equal(found.length, 1);
  assert.equal(found[0].sessionId, CID);
  assert.equal(found[0].touches, 2);
  assert.equal(sessionFileById(CID), agySessionById(CID));
  assert.deepEqual(agySiblings(agySessionById(CID)), [agySessionById(CID2)]);
}));

test('antigravity hook: events map to the Claude Code hook input', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  const tp = writeConversation(CID, sampleSteps(cwd));
  const base = { conversationId: CID, rootConversationId: CID, cwd, transcriptPath: tp, lastUserInput: 'Thanks, that is all.' };
  assert.deepEqual(toClaudeInput({ ...base, hookEventName: 'PreInvocation', invocationNum: 0 }), { session_id: CID, cwd, transcript_path: tp, hook_event_name: 'UserPromptSubmit', prompt: 'Thanks, that is all.' });
  // later model calls in the same turn are not new prompts
  assert.equal(toClaudeInput({ ...base, hookEventName: 'PreInvocation', invocationNum: 1 }), null);
  assert.equal(toClaudeInput({ ...base, hookEventName: 'PostInvocation', invocationNum: 0 }), null);
  assert.equal(toClaudeInput({ ...base, hookEventName: 'Stop' }).last_assistant_message, 'You are welcome.');
  assert.equal(lastReply(tp), 'You are welcome.');
  const edit = toClaudeInput({ ...base, hookEventName: 'PostToolUse', stepIdx: 5, error: '', toolCall: { id: 'call_1', name: 'edit_file', args: { Path: path.join(cwd, 'plan.md'), Target: 'a', Replacement: 'b' } } });
  assert.equal(edit.tool_name, 'Edit');
  assert.equal(edit.tool_use_id, 'step-5');
  assert.equal(edit.tool_input.file_path, path.join(cwd, 'plan.md'));
  // a failed call and a read are not recorded
  assert.equal(toClaudeInput({ ...base, hookEventName: 'PostToolUse', stepIdx: 5, error: 'boom', toolCall: { name: 'edit_file', args: { Path: '/w/a' } } }), null);
  assert.equal(toClaudeInput({ ...base, hookEventName: 'PostToolUse', stepIdx: 3, error: '', toolCall: { name: 'read_file', args: { Path: '/w/a' } } }), null);
  // a subagent's edits go to the parent's log with its own id; its prompts do not count
  const sub = { ...base, conversationId: SUB };
  assert.equal(toClaudeInput({ ...sub, hookEventName: 'PostToolUse', stepIdx: 2, error: '', toolCall: { name: 'write_file', args: { Path: '/w/a', Content: 'x' } } }).tool_use_id, `${SUB}-step-2`);
  assert.equal(toClaudeInput({ ...sub, hookEventName: 'PreInvocation', invocationNum: 0 }), null);
  const mcp = toClaudeInput({ ...base, hookEventName: 'PostToolUse', stepIdx: 9, error: '', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'docs', ToolName: 'update', Arguments: { id: 1 } } } });
  assert.equal(mcp.tool_name, 'mcp__docs__update');
}));

test('antigravity hook: a whole session records live and passes the live check', withEnv(async (home) => {
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const doc = path.join(cwd, 'plan.md');
  writeIndex([{ id: CID, cwd }]);
  const steps = sampleSteps(cwd);
  const tp = writeConversation(CID, steps);
  const base = { conversationId: CID, rootConversationId: CID, cwd, transcriptPath: tp };
  const send = async (a) => (await handleAgy(JSON.stringify({ ...base, ...a }))).status;
  assert.equal(await send({ hookEventName: 'SessionStart', lastUserInput: 'Write plan.md with our launch steps.' }), 'recorded');
  assert.equal(await send({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Write plan.md with our launch steps.' }), 'recorded');
  fs.writeFileSync(doc, 'step one\n');
  assert.equal(await send({ hookEventName: 'PostToolUse', stepIdx: 2, error: '', toolCall: { name: 'write_file', args: steps[1].tool_calls[0].args } }), 'recorded');
  assert.equal(await send({ hookEventName: 'PreInvocation', invocationNum: 1, lastUserInput: 'Write plan.md with our launch steps.' }), 'ignored');
  fs.writeFileSync(doc, 'step one\nstep two\n');
  assert.equal(await send({ hookEventName: 'PostToolUse', stepIdx: 5, error: '', toolCall: { name: 'edit_file', args: steps[4].tool_calls[0].args } }), 'recorded');
  // the hook keeps the file as it was after the edit, and the reader undoes the edit on it
  const kept = path.join(process.env.DTW_HOME, 'live', 'files', CID, 'step-5');
  assert.equal(fs.readFileSync(kept, 'utf8'), 'step one\nstep two\n');
  const editResult = parseAgySession(tp).records.find((r) => r.kind === 'tool_result' && r.id === 'step-5');
  assert.deepEqual(editResult.result, { originalFile: 'step one\n' });
  // Stop reads the reply from the transcript, as it stood at the end of that turn
  const turn1 = writeConversation(CID, steps.slice(0, 9));
  assert.equal(await send({ hookEventName: 'Stop', transcriptPath: turn1 }), 'recorded');
  writeConversation(CID, steps);
  assert.equal(await send({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Thanks, that is all.' }), 'recorded');
  assert.equal(await send({ hookEventName: 'Stop' }), 'recorded');
  const live = checkLive([{ file: tp, sessionId: CID }], [doc]);
  assert.equal(live.claimed, 'live', live.reason);
  assert.equal(live.sessions[0].count, L.readHead(CID).seq);
  // Antigravity wants a JSON object on stdout
  const out = await handleAgy('{"hookEventName":"PostInvocation"}');
  assert.deepEqual(out.out, {});
}));

test('antigravity hook: nothing is recorded when recording is off', withEnv(async (home) => {
  process.env.DTW_LIVE = '0';
  const r = await handleAgy(JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId: CID, rootConversationId: CID, cwd: home, lastUserInput: 'hi' }));
  assert.equal(r.status, 'off');
  assert.deepEqual(r.out, {});
}));

test('antigravity scorer: the run uses Claude\'s scorer prompt with Antigravity tools only', () => {
  const job = jobFor('/r/INDEX.md');
  assert.equal(job.out, '/r/scorer-output.json');
  assert.equal(jobFor('/r/SUMMARY.md').out, '/r/summary-output.json');
  const def = agentDefinition(job.agentFile);
  assert.match(def, /^---\nname: didthework-scorer\n/);
  assert.match(def, /tools:\n {2}- read_file\ninheritCustomizations: false/);
  assert.match(def, /You are didthework's scorer/);
  assert.doesNotMatch(def, /model: opus/);
  const args = agyArgs(userPrompt('/r/INDEX.md', job.ask), { model: 'm1' });
  assert.deepEqual(args.slice(0, 2), ['--agent', 'didthework-scorer']);
  assert.ok(args.includes('m1'));
  assert.equal(args[args.length - 1], '-p=didthework scorer run. Score the evidence package at /r/INDEX.md');
  assert.doesNotMatch(def, /write_file/);
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'dtw-agy-reply-'));
  const out = path.join(dir, 'scorer-output.json');
  assert.equal(saveReply(out, 'no json'), false);
  assert.equal(fs.existsSync(out), false);
  assert.equal(saveReply(out, '{"matches":[]}'), true);
  assert.equal(fs.readFileSync(out, 'utf8'), '{"matches":[]}');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('antigravity hook: the doc nudge asks once at Stop, as a continue decision', withEnv(async (home) => {
  nudgeOpts.skipTemp = false;
  try {
    const cwd = path.join(home, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    const doc = path.join(cwd, 'memo.md');
    const text = 'A paragraph about orchards. '.repeat(40);
    fs.writeFileSync(doc, text);
    const tp = writeConversation(CID, [user('Write memo.md'), { type: 'PLANNER_RESPONSE', content: 'Written.' }]);
    const base = { conversationId: CID, rootConversationId: CID, cwd, transcriptPath: tp };
    const write = { ...base, hookEventName: 'PostToolUse', stepIdx: 2, error: '', result: 'Created file.', toolCall: { name: 'write_file', args: { Path: doc, Content: text } } };
    assert.equal(nudgeInput(write).tool_response.type, 'create');
    assert.deepEqual((await handleAgy(JSON.stringify(write))).out, {});
    const stop = (await handleAgy(JSON.stringify({ ...base, hookEventName: 'Stop', continuationActive: false }))).out;
    assert.equal(stop.decision, 'continue');
    assert.match(stop.reason, /memo\.md/);
    // a Stop that a hook already continued never nudges, and a subagent's edits do not count
    assert.equal(nudgeInput({ ...base, hookEventName: 'Stop', continuationActive: true }).stop_hook_active, true);
    assert.equal(nudgeInput({ ...write, conversationId: SUB }), null);
    assert.equal(nudgeInput({ ...base, hookEventName: 'PostToolUse', error: '', toolCall: { name: 'read_file', args: { Path: doc } } }), null);
  } finally {
    nudgeOpts.skipTemp = true;
  }
}));

test('antigravity: the setup note shows the same command as Claude Code, and update finds the marketplace folder', withEnv(async (home) => {
  fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), '{}');
  assert.match(sessionNote({}, {}), /\/didthework:dtw setup/);
  const fake = path.join(home, 'fakehome');
  const mp = path.join(home, 'mp');
  fs.mkdirSync(path.join(fake, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(fake, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ didthework: { installLocation: mp } }));
  assert.equal(claudeMarketplaceDir(fake), null);
  fs.mkdirSync(path.join(mp, '.antigravity-plugin'), { recursive: true });
  fs.writeFileSync(path.join(mp, '.antigravity-plugin', 'plugin.json'), '{}');
  assert.equal(claudeMarketplaceDir(fake), mp);
}));

test('antigravity build: agent prompts and the version are found without agents/ and .claude-plugin/', () => {
  const root = tmpdir('dtw-agybuild-');
  assert.equal(agentFile('scorer', root), path.join(root, 'prompts', 'scorer.md'));
  assert.equal(manifestVersion(root), null);
  fs.mkdirSync(path.join(root, '.antigravity-plugin'));
  fs.writeFileSync(path.join(root, '.antigravity-plugin', 'plugin.json'), JSON.stringify({ name: 'didthework', version: '9.9.9' }));
  assert.equal(manifestVersion(root), '9.9.9');
  fs.mkdirSync(path.join(root, 'agents'));
  fs.writeFileSync(path.join(root, 'agents', 'scorer.md'), 'x');
  assert.equal(agentFile('scorer', root), path.join(root, 'agents', 'scorer.md'));
});

// Working-tree checkpoints in Antigravity CLI (plugin 0.28.0): PreInvocation 0 is the prompt and
// Stop the reply, so the same checkpoints are taken and tied to the chain.
test('antigravity: code typed between turns is the person\'s, from a checkpoint the chain vouches for', withEnv(async (home) => {
  const { gitRepo, typedCredit, TYPED } = await import('./helpers.mjs');
  const cwd = path.join(home, 'work');
  const repo = gitRepo(cwd);
  const doc = path.join(cwd, 'plan.md');
  writeIndex([{ id: CID, cwd }]);
  const steps = sampleSteps(cwd);
  const tp = writeConversation(CID, steps);
  const base = { conversationId: CID, rootConversationId: CID, cwd, transcriptPath: tp };
  const send = async (a) => (await handleAgy(JSON.stringify({ ...base, ...a }))).status;
  await send({ hookEventName: 'SessionStart', lastUserInput: 'Write plan.md with our launch steps.' });
  await send({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Write plan.md with our launch steps.' });
  fs.writeFileSync(doc, 'step one\n');
  await send({ hookEventName: 'PostToolUse', stepIdx: 2, error: '', toolCall: { name: 'write_file', args: steps[1].tool_calls[0].args } });
  fs.writeFileSync(doc, 'step one\nstep two\n');
  await send({ hookEventName: 'PostToolUse', stepIdx: 5, error: '', toolCall: { name: 'edit_file', args: steps[4].tool_calls[0].args } });
  const turn1 = writeConversation(CID, steps.slice(0, 9));
  await send({ hookEventName: 'Stop', transcriptPath: turn1 });
  writeConversation(CID, steps);
  fs.writeFileSync(path.join(cwd, 'double.js'), TYPED);
  await send({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Thanks, that is all.' });
  await send({ hookEventName: 'Stop' });
  assert.ok(L.readLog(CID).filter((r) => r.type === 'prompt' || r.type === 'response').every((r) => /^[0-9a-f]{64}$/.test(r.ref)));
  repo.commitAll();
  const got = await typedCredit(cwd, 'double.js');
  assert.ok(got.person > 20, `typed code is the person's: ${got.person}`);
  assert.equal(got.live.claimed, 'live', got.live.reason);
}));
