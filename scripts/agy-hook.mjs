#!/usr/bin/env node
// didthework live recording for Antigravity CLI (`agy`). Antigravity's hooks carry their own
// camelCase fields and events, so this turns each one into the Claude Code shape hook.mjs records:
//   SessionStart                      -> SessionStart (and the one-time setup or update note)
//   PreInvocation, invocationNum 0    -> UserPromptSubmit with lastUserInput (once per turn: the
//                                        count restarts at 0 on each new message from the person)
//   PostToolUse of a file tool        -> PostToolUse of Write/Edit, ref step-<stepIdx>, plus a local
//                                        copy of the file after the edit (Antigravity keeps none)
//   PostToolUse of call_mcp_tool      -> PostToolUse of mcp__<server>__<tool>
//   Stop                              -> Stop with the turn's last reply, read from the transcript
//                                        (no Antigravity hook carries the reply text)
// The doc nudge (nudge.mjs) runs from here too: file edits add to its tally, and at Stop its block
// decision becomes Antigravity's {decision: "continue", reason}, which keeps the agent going to
// ask once. It never runs again on a Stop that a hook already continued (continuationActive).
// Everything else is ignored. The live log is keyed by rootConversationId; a subagent's file
// refs carry its own conversation id (antigravity.mjs) and its prompts and replies are skipped.
//
// Rules as for hook.mjs: never block, always exit 0, do nothing when the person is not registered
// or has turned recording off. Antigravity expects a JSON object on stdout, so this prints `{}`,
// the session-start note as an injected system message, or the nudge's continue decision at Stop.

import fs from 'node:fs';
import { runDirectly } from './lib/main.mjs';
import { handle } from './hook.mjs';
import { handle as nudge } from './nudge.mjs';
import { sessionNote } from './lib/onboard.mjs';
import { readConfigQuiet, SESSION_ID_RE, MAX_FILE_BYTES } from './lib/live.mjs';
import { saveVersion, insideFolder } from './lib/codex.mjs';
import { AGY_FILE_TOOLS, mapTool } from './lib/antigravity.mjs';

// The person's last message and the replies after it, from the tail of an Antigravity transcript.
export function lastReply(transcriptPath) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"type"')) continue;
      let r;
      try {
        r = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (r.type === 'USER_INPUT') return '';
      if (r.type === 'PLANNER_RESPONSE' && typeof r.content === 'string' && r.content.trim()) return r.content;
    }
  } catch {
    // unreadable
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return '';
}

// One Antigravity hook input -> the Claude Code hook input hook.mjs takes, or null.
export function toClaudeInput(a) {
  if (!a || typeof a !== 'object') return null;
  const conv = String(a.conversationId || '');
  const root = String(a.rootConversationId || conv);
  const sub = conv !== root;
  const base = { session_id: root, cwd: typeof a.cwd === 'string' ? a.cwd : '/', transcript_path: a.transcriptPath };
  switch (a.hookEventName) {
    case 'SessionStart':
      return sub ? null : { ...base, hook_event_name: 'SessionStart', source: 'startup' };
    case 'PreInvocation':
      if (sub || a.invocationNum !== 0 || typeof a.lastUserInput !== 'string') return null;
      return { ...base, hook_event_name: 'UserPromptSubmit', prompt: a.lastUserInput };
    case 'Stop':
      if (sub) return null;
      return { ...base, hook_event_name: 'Stop', last_assistant_message: lastReply(a.transcriptPath) };
    case 'PostToolUse': {
      const call = a.toolCall;
      if (!call || typeof call.name !== 'string' || typeof a.stepIdx !== 'number' || a.error) return null;
      const ref = sub ? `${conv}-step-${a.stepIdx}` : `step-${a.stepIdx}`;
      const m = mapTool(call.name, call.args, a.cwd);
      if (AGY_FILE_TOOLS.has(call.name)) {
        if (typeof m.input.file_path !== 'string' || !m.input.file_path) return null;
        return { ...base, hook_event_name: 'PostToolUse', tool_name: m.name, tool_use_id: ref, tool_input: { file_path: m.input.file_path }, agy: { conv } };
      }
      if (m.name.startsWith('mcp__')) return { ...base, hook_event_name: 'PostToolUse', tool_name: m.name, tool_use_id: ref, tool_input: m.input };
      return null;
    }
    default:
      return null;
  }
}

// The nudge's input for an Antigravity event, or null: file edits with what they wrote, and Stop.
export function nudgeInput(a) {
  if (!a || typeof a !== 'object' || (a.conversationId && a.rootConversationId && a.conversationId !== a.rootConversationId)) return null;
  const base = { session_id: String(a.rootConversationId || a.conversationId || ''), cwd: typeof a.cwd === 'string' ? a.cwd : '/' };
  if (a.hookEventName === 'Stop') return { ...base, hook_event_name: 'Stop', stop_hook_active: !!a.continuationActive, last_assistant_message: lastReply(a.transcriptPath) };
  if (a.hookEventName !== 'PostToolUse' || a.error || !AGY_FILE_TOOLS.has(a.toolCall?.name)) return null;
  const m = mapTool(a.toolCall.name, a.toolCall.args, a.cwd);
  const created = m.name === 'Write' && /^Created file/i.test(String(a.result || ''));
  return { ...base, hook_event_name: 'PostToolUse', tool_name: m.name, tool_input: m.input, ...(created ? { tool_response: { type: 'create' } } : {}) };
}

// Keep the file as it is after an edit, on this machine only, so the reader can undo the edit.
// As for Codex, only a file inside the session's working folder is copied.
function keepCopy(input) {
  const conv = input.agy?.conv;
  if (!conv || !SESSION_ID_RE.test(conv)) return;
  if (!insideFolder(input.cwd, input.tool_input.file_path)) return;
  try {
    const st = fs.statSync(input.tool_input.file_path);
    if (st.size <= MAX_FILE_BYTES) saveVersion(conv, input.tool_use_id, fs.readFileSync(input.tool_input.file_path));
  } catch {
    // gone or unreadable
  }
}

export async function handleAgy(raw) {
  let a;
  try {
    a = JSON.parse(raw);
  } catch {
    return { out: {}, status: 'bad-input' };
  }
  const input = toClaudeInput(a);
  let out = {};
  if (input?.hook_event_name === 'SessionStart' && process.env.DTW_LIVE !== '0') {
    try {
      const note = sessionNote(readConfigQuiet(), { agy: true });
      if (note) out = { injectSteps: [{ systemMessage: { systemMessage: note } }] };
    } catch {
      // no note
    }
  }
  try {
    const n = nudgeInput(a);
    const said = n ? nudge(JSON.stringify(n)) : '';
    const d = said ? JSON.parse(said) : null;
    if (d?.decision === 'block' && d.reason) out = { decision: 'continue', reason: d.reason };
  } catch {
    // no nudge
  }
  if (!input) return { out, status: 'ignored' };
  const status = await handle(JSON.stringify(input));
  if (status === 'recorded' && input.agy) keepCopy(input);
  return { out, status };
}

async function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  let out = {};
  try {
    out = (await handleAgy(raw)).out;
  } catch {
    // never fail the session
  }
  process.stdout.write(JSON.stringify(out) + '\n');
}

if (runDirectly(import.meta.url)) {
  main().finally(() => process.exit(0));
}
