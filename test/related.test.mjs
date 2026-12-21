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

// The same, when the session that started the work ran in Codex or Grok Build, and when Codex
// started a child agent of its own.
test('started sessions: a sender in Codex, Grok Build or Antigravity is found too, and a Codex child agent leads to its parent', async () => {
  const { relaysIn } = await import('../scripts/lib/sessions.mjs');
  const home = tmpdir('dtw-hosts');
  const repo = tmpdir('dtw-hosts-repo');
  process.env.DTW_CODEX_SESSIONS = path.join(home, 'codex');
  process.env.DTW_GROK_SESSIONS = path.join(home, 'grok');
  const day = path.join(process.env.DTW_CODEX_SESSIONS, '2026', '12', '01');
  fs.mkdirSync(day, { recursive: true });
  const cx = (t, type, payload) => JSON.stringify({ timestamp: t, type, payload });
  const rollout = (id, lines) => {
    const f = path.join(day, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    return f;
  };
  const fromCodex = 'Port the second-reading rule to the Android reader, keeping long lines as they are, and report the misread cases you find.';
  const fromCodexNew = 'Write the iPhone release notes from the changelog entries since 1.1, in the same voice as the last ones.';
  const fromGrok = 'Measure how often the Windows reader misreads click in the twenty screens from the test set and list each case.';
  const PARENT = '019db5be-e256-7a61-8bfc-09c454dd1595';
  const CHILD = '019db5c0-9e83-76d0-9d86-1c8a77937e70';
  // Codex, older rollout: the Nimbalyst call is a function_call with its arguments as a string
  const codexSender = rollout(PARENT, [
    cx(T(1), 'session_meta', { id: PARENT, cwd: repo, source: 'vscode' }),
    cx(T(1), 'event_msg', { type: 'user_message', message: 'Plan the Android port and start a session for it.' }),
    cx(T(1, 11), 'response_item', { type: 'function_call', name: 'spawn_session', namespace: 'mcp__nimbalyst_meta_agent', arguments: JSON.stringify({ title: 'Android port', prompt: fromCodex }), call_id: 'c1' }),
  ]);
  // Codex, newer rollout: the same call as an McpToolCall item
  const codexNew = rollout('019db5be-0000-7000-8000-000000000002', [
    cx(T(1), 'session_meta', { id: '019db5be-0000-7000-8000-000000000002', cwd: repo, source: 'vscode' }),
    cx(T(1), 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Get the release notes written.' }] } }),
    cx(T(1, 11), 'event_msg', { type: 'item_completed', item: { type: 'McpToolCall', id: 'c2', server: 'nimbalyst-host', tool: 'send_prompt', arguments: { sessionId: 'x', prompt: fromCodexNew }, status: 'completed' } }),
  ]);
  // Grok Build: a deferred MCP tool called through use_tool
  const gdir = path.join(process.env.DTW_GROK_SESSIONS, encodeURIComponent(repo), '01a27125-023f-7b53-844a-898d7ff132d1');
  fs.mkdirSync(gdir, { recursive: true });
  fs.writeFileSync(path.join(gdir, 'summary.json'), JSON.stringify({ info: { id: '01a27125-023f-7b53-844a-898d7ff132d1', cwd: repo } }));
  const gl = (i, u) => JSON.stringify({ timestamp: 1796100000 + i, timestamp_us: (1796100000 + i) * 1e6, method: 'session/update', params: { sessionId: '01a27125-023f-7b53-844a-898d7ff132d1', update: u } });
  const grokSender = path.join(gdir, 'updates.jsonl');
  fs.writeFileSync(grokSender, [
    gl(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Find out how often click is misread on Windows.' }, _meta: { promptIndex: 0 } }),
    gl(1, { sessionUpdate: 'tool_call', toolCallId: 'g1', title: 'use_tool', rawInput: { tool_name: 'mcp__nimbalyst-host__spawn_session', tool_input: { prompt: fromGrok } }, _meta: { 'x.ai/tool': { name: 'use_tool' } } }),
  ].join('\n') + '\n');
  // Antigravity CLI: an MCP call through call_mcp_tool
  process.env.DTW_AGY_HOME = path.join(home, 'agy');
  const fromAgy = 'Draft the Mac help page for the Safe Mode rule, with the two screenshots from the test run on the T480.';
  const adir = path.join(process.env.DTW_AGY_HOME, 'brain', '3f2b6c1e-8a4d-4f7e-9b1a-2c3d4e5f6a7b', '.system_generated', 'logs');
  fs.mkdirSync(adir, { recursive: true });
  const agySender = path.join(adir, 'transcript_full.jsonl');
  fs.writeFileSync(agySender, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nGet the Safe Mode help page drafted.\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-test', tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'nimbalyst-host', ToolName: 'spawn_session', Arguments: { prompt: fromAgy } } }] },
  ].map((x, i) => JSON.stringify({ step_index: i, status: 'DONE', created_at: `2026-12-01T10:00:0${i}Z`, ...x })).join('\n') + '\n');
  const relays = relaysIn([codexSender, codexNew, grokSender, agySender]);
  const proj = tmpdir('dtw-hosts-proj');
  for (const [i, prompt, sender] of [[1, fromCodex, codexSender], [2, fromCodexNew, codexNew], [3, fromGrok, grokSender], [4, fromAgy, agySender]]) {
    const child = loadSession(save(proj, `child${i}`, [user(`child${i}`, repo, T(2), `[13:50 · session: Planner (abcd1234)]\n${prompt}`)]), { relayPrompts: relays });
    assert.equal(child.records.filter((r) => r.kind === 'person').length, 0, `prompt ${i} is not the person's`);
    assert.deepEqual(startingSessions([child], relays).map((x) => x.file), [sender]);
  }
  // A child agent Codex started itself names its parent thread, with no prompt to match
  const child = rollout(CHILD, [
    cx(T(1, 12), 'session_meta', { id: CHILD, cwd: repo, source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_role: 'explorer' } } } }),
    cx(T(1, 12), 'event_msg', { type: 'user_message', message: 'Investigate the Android reader.' }),
  ]);
  const s = loadSession(child);
  assert.equal(s.records.filter((r) => r.kind === 'person').length, 0);
  const found = startingSessions([s], new Set());
  assert.deepEqual(found.map((x) => x.file), [codexSender]);
  assert.ok(found[0].records.some((r) => r.kind === 'person' && r.text.includes('Android port')));
});

test('related: a session in another host in the same project counts, one in another project does not', async () => {
  const home = tmpdir('dtw-cross');
  const repo = tmpdir('dtw-cross-repo');
  const other = tmpdir('dtw-cross-other');
  const plan = path.join(repo, 'plan.md');
  fs.writeFileSync(plan, '# Plan\n');
  process.env.DTW_CLAUDE_PROJECTS = path.join(home, 'claude');
  process.env.DTW_CODEX_SESSIONS = path.join(home, 'codex');
  process.env.DTW_GROK_SESSIONS = path.join(home, 'grok-none');
  process.env.DTW_AGY_HOME = path.join(home, 'agy-none');
  const day = path.join(process.env.DTW_CODEX_SESSIONS, '2026', '12', '02');
  fs.mkdirSync(day, { recursive: true });
  const cx = (t, type, payload) => JSON.stringify({ timestamp: t, type, payload });
  const rollout = (id, cwd, text) => {
    const f = path.join(day, `rollout-2026-12-02T10-00-00-${id}.jsonl`);
    fs.writeFileSync(f, [cx(T(2), 'session_meta', { id, cwd, source: 'cli' }), cx(T(2, 11), 'event_msg', { type: 'user_message', message: text })].join('\n') + '\n');
    return f;
  };
  const claudeDir = path.join(process.env.DTW_CLAUDE_PROJECTS, repo.replace(/[^A-Za-z0-9-]/g, '-'));
  fs.mkdirSync(claudeDir, { recursive: true });
  const window = { from: Date.parse(T(1)), to: Date.parse(T(10)) };
  // the work was written in Claude Code; the person thought about plan.md in Codex
  const producing = [loadSession(save(claudeDir, 'writer', [user('writer', repo, T(3), 'write it'), tool('writer', repo, T(3, 11), 'w1', 'Write', { file_path: plan, content: '# Plan\nx\n' })]))];
  rollout('019db5be-0000-7000-8000-00000000000a', repo, 'In plan.md the launch must come after the beta, not before.');
  rollout('019db5be-0000-7000-8000-00000000000b', other, 'Rename plan.md in this other project.');
  const found = findRelatedSessions({ producing, names: ['plan.md', plan], paths: [plan], ...window });
  assert.deepEqual(found.map((s) => s.sessionId), ['019db5be-0000-7000-8000-00000000000a']);
  // and the other way round: the work was written in Codex, the thinking was in Claude Code
  const codexWriter = rollout('019db5be-0000-7000-8000-00000000000c', repo, 'write the plan');
  save(claudeDir, 'thinker', [user('thinker', repo, T(2), 'For plan.md: launch after the beta.')]);
  const back = findRelatedSessions({ producing: [loadSession(codexWriter)], names: ['plan.md', plan], paths: [plan], ...window });
  assert.deepEqual(back.map((s) => s.sessionId).sort(), ['019db5be-0000-7000-8000-00000000000a', 'thinker']);
});
