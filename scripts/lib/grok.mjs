// Grok Build support: reads Grok session logs (~/.grok/sessions/<encoded cwd>/<session id>/updates.jsonl)
// read-only and turns them into the same normalized records transcript.mjs produces for Claude
// Code, so scoring, measures and the live check run unchanged.
//
// Grok loads Claude Code plugins as they are (skills, agents, hooks), and its hook input carries
// Claude Code's field names next to its own, so the live hook needs only Grok's tool names. Only
// its session log differs. Each line is {timestamp_us, method, params: {sessionId, update}};
// update.sessionUpdate is one of
//   user_message_chunk   {content: {type:"text", text} | {type:"image", ...}, _meta: {modelId, promptIndex}}
//   agent_message_chunk  {content: {type:"text", text}}   (the reply, in pieces)
//   agent_thought_chunk  (reasoning, ignored)
//   tool_call            {toolCallId, title: <tool name>, rawInput}
//   tool_call_update     {toolCallId, status: "completed"|"failed", content, rawOutput}
//   turn_completed       {usage: {modelUsage: {<model>: ...}}}
//   hook_execution, hook_annotation, ... (ignored)
// Tools map to the Claude Code tools the rest of the plugin knows:
//   write {file_path, content}                    -> Write
//   search_replace {file_path, old_string, ...}   -> Edit
//   read_file {target_file, offset, limit}        -> Read
//   run_terminal_command {command}                -> Bash
//   grep, list_dir, web_fetch, spawn_subagent     -> Grep, LS, WebFetch, Agent
// Grok keeps no file content from before an edit. As for Codex, the live hook keeps the file as it
// was right after each edit (codex.mjs, "local file versions") and the reader undoes the edit on it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyUserText } from './text.mjs';
import { readVersion, beforeEdits } from './codex.mjs';

export function grokSessionsDir() {
  return process.env.DTW_GROK_SESSIONS || path.join(process.env.GROK_HOME || path.join(os.homedir(), '.grok'), 'sessions');
}

const SESSION_FILE = /(^|\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/updates\.jsonl$/;

export function isGrokSession(file) {
  return SESSION_FILE.test(String(file || ''));
}

// Grok's own names for the file-writing tools, as the live hook sees them.
export const GROK_FILE_TOOLS = new Set(['write', 'search_replace']);

// All session logs: <sessions>/<encoded cwd>/<session id>/updates.jsonl
export function allGrokSessions(root = grokSessionsDir()) {
  const out = [];
  let projects = [];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    let ents = [];
    try {
      ents = fs.readdirSync(path.join(root, p.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const f = path.join(root, p.name, e.name, 'updates.jsonl');
      if (isGrokSession(f) && fs.existsSync(f)) out.push(f);
    }
  }
  return out;
}

export function grokSessionById(id, root = grokSessionsDir()) {
  return allGrokSessions(root).find((f) => path.basename(path.dirname(f)) === id) || null;
}

// The other sessions in the same project folder (for related sessions).
export function grokSiblings(file) {
  const proj = path.dirname(path.dirname(file));
  let ents = [];
  try {
    ents = fs.readdirSync(proj, { withFileTypes: true });
  } catch {
    return [];
  }
  return ents.filter((e) => e.isDirectory()).map((e) => path.join(proj, e.name, 'updates.jsonl')).filter((f) => isGrokSession(f) && fs.existsSync(f));
}

function readLines(file) {
  let s;
  try {
    s = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of s.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // partial last line of a live session
    }
  }
  return out;
}

function iso(r) {
  if (typeof r.timestamp_us === 'number') return new Date(Math.floor(r.timestamp_us / 1000)).toISOString();
  if (typeof r.timestamp === 'number') return new Date(r.timestamp * 1000).toISOString();
  return null;
}

// The session's folder, from summary.json next to the log.
function summaryCwd(file) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'summary.json'), 'utf8'));
    return s?.info?.cwd || null;
  } catch {
    return null;
  }
}

// A Grok tool call -> {name, input} in Claude Code terms.
export function mapTool(name, raw, cwd) {
  const i = raw && typeof raw === 'object' ? raw : {};
  const abs = (p) => (typeof p === 'string' && p ? path.resolve(cwd || '/', p) : p);
  switch (name) {
    case 'write':
      return { name: 'Write', input: { file_path: abs(i.file_path), content: typeof i.content === 'string' ? i.content : '' } };
    case 'search_replace':
      return { name: 'Edit', input: { file_path: abs(i.file_path), old_string: String(i.old_string ?? ''), new_string: String(i.new_string ?? ''), replace_all: !!i.replace_all } };
    case 'read_file':
      return { name: 'Read', input: { file_path: abs(i.target_file || i.file_path), ...(i.offset != null ? { offset: i.offset } : {}), ...(i.limit != null ? { limit: i.limit } : {}) } };
    case 'run_terminal_command':
      return { name: 'Bash', input: { command: String(i.command ?? '') } };
    case 'grep':
      return { name: 'Grep', input: i };
    case 'list_dir':
      return { name: 'LS', input: { path: abs(i.target_directory) } };
    case 'web_fetch':
      return { name: 'WebFetch', input: { url: i.url } };
    case 'spawn_subagent':
      return { name: 'Agent', input: { prompt: i.prompt, description: i.description } };
    case 'use_tool':
      // a deferred tool (connectors among them) called by name
      if (typeof i.tool_name === 'string' && i.tool_name.startsWith('mcp__')) return { name: i.tool_name, input: i.tool_input && typeof i.tool_input === 'object' ? i.tool_input : {} };
      return { name: 'use_tool', input: i };
    default:
      return { name: String(name || 'tool'), input: i };
  }
}

function contentText(content) {
  const parts = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (c?.type === 'content' && c.content?.type === 'text' && typeof c.content.text === 'string') parts.push(c.content.text);
  }
  return parts.join('\n');
}

// Parse one session log into the transcript.mjs record shapes.
export function parseGrokSession(file, { sidechain = false, relayPrompts = null } = {}) {
  const lines = readLines(file);
  const out = [];
  let cwd = summaryCwd(file);
  let sessionId = path.basename(path.dirname(file));
  let model = null;
  const uses = new Map(); // toolCallId -> tool_use record
  const done = new Set(); // toolCallIds with a result
  let ai = null; // the reply being assembled from chunks
  let person = null; // the prompt being assembled from chunks
  const flushAi = () => {
    if (ai && ai.text.trim()) out.push({ kind: 'ai_text', t: ai.t, text: ai.text, model, cwd, msgId: ai.id });
    ai = null;
  };
  const flushPerson = () => {
    if (!person) return;
    const p = person;
    person = null;
    if (sidechain) return;
    const k = classifyUserText(p.text, relayPrompts);
    const texts = [];
    if (k.person) texts.push(k.person);
    for (let n = 0; n < p.images; n++) texts.push('[image attached]');
    if (k.relay) out.push({ kind: 'relay', t: p.t, text: k.relay, cwd });
    const text = texts.join('\n\n').trim();
    const onlyAttachments = /^(\[(image|document) attached\]\s*)+$/.test(text);
    if (text && !(onlyAttachments && k.relay)) out.push({ kind: 'person', t: p.t, text, cwd });
  };
  for (const r of lines) {
    const u = r.params?.update;
    if (!u || typeof u !== 'object') continue;
    if (r.params?.sessionId && typeof r.params.sessionId === 'string') sessionId = r.params.sessionId;
    const t = iso(r);
    const kind = u.sessionUpdate;
    if (kind === 'user_message_chunk') {
      flushAi();
      const idx = u._meta?.promptIndex ?? null;
      if (u._meta?.modelId) model = u._meta.modelId;
      if (!person || person.idx !== idx) {
        flushPerson();
        person = { t, idx, text: '', images: 0 };
      }
      if (u.content?.type === 'text' && typeof u.content.text === 'string') person.text += u.content.text;
      else if (/image/i.test(u.content?.type || '')) person.images++;
      continue;
    }
    if (kind === 'agent_thought_chunk') continue;
    flushPerson();
    if (kind === 'agent_message_chunk') {
      if (u.content?.type !== 'text' || typeof u.content.text !== 'string') continue;
      if (!ai) ai = { t, text: '', id: `${sessionId}-${out.length}` };
      ai.text += u.content.text;
      continue;
    }
    if (kind === 'tool_call') {
      flushAi();
      const id = u.toolCallId;
      if (!id || uses.has(id)) continue;
      const toolName = u._meta?.['x.ai/tool']?.name || u.title;
      const m = mapTool(toolName, u.rawInput, cwd);
      const rec = { kind: 'tool_use', t, id, name: m.name, input: m.input, cwd, grok: true };
      uses.set(id, rec);
      out.push(rec);
      continue;
    }
    if (kind === 'tool_call_update') {
      const id = u.toolCallId;
      const use = uses.get(id);
      if (!use || done.has(id) || (u.status !== 'completed' && u.status !== 'failed')) continue;
      done.add(id);
      const ro = u.rawOutput && typeof u.rawOutput === 'object' ? u.rawOutput : {};
      if (use.name === 'Bash' && ro.current_dir) use.cwd = ro.current_dir;
      const failed = u.status === 'failed' || (typeof ro.exit_code === 'number' && ro.exit_code !== 0);
      const text = typeof ro.output_for_prompt === 'string' ? ro.output_for_prompt : contentText(u.content);
      let result = null;
      if (use.name === 'Read' && ro.FileContent && typeof ro.FileContent.raw_output === 'string') {
        const fc = ro.FileContent;
        const lines = fc.raw_output.split('\n').length - (fc.raw_output.endsWith('\n') ? 1 : 0);
        result = { file: { filePath: fc.absolute_path || use.input.file_path, content: fc.raw_output, startLine: fc.offset ?? 1, numLines: lines, totalLines: fc.total_lines ?? lines } };
      } else if (use.name === 'Write') {
        const diff = (u.content || []).find((c) => c?.type === 'diff');
        if (diff && diff.oldText === '') result = { type: 'create' };
      } else if (use.name === 'Edit' && !failed) {
        // the content before the edit, from the copy the live hook kept after it
        const after = readVersion(sessionId, id);
        const before = after === null ? null : beforeEdits(after, [use.input]);
        if (before !== null) result = { originalFile: before };
      }
      out.push({ kind: 'tool_result', t, id, isError: failed, text, result, grok: true });
      continue;
    }
    if (kind === 'turn_completed') {
      flushAi();
      const mu = u.usage?.modelUsage;
      if (mu && typeof mu === 'object' && Object.keys(mu).length) model = Object.keys(mu)[0];
      continue;
    }
    if (/compact/i.test(String(kind || ''))) {
      flushAi();
      out.push({ kind: 'compact', t, cwd });
    }
  }
  flushPerson();
  flushAi();
  return { file, cwd, sessionId, records: out };
}

// Whether a session log's bytes show a tool call that names `basename` in its input. Mentions in
// prompts, replies and tool output do not count (see codex.mjs rolloutMayTouch).
export function grokMayTouch(buf, basename) {
  const needle = JSON.stringify(basename).slice(1, -1);
  const s = buf.toString('utf8');
  let i = s.indexOf(needle);
  while (i !== -1) {
    const a = s.lastIndexOf('\n', i) + 1;
    let b = s.indexOf('\n', i);
    if (b === -1) b = s.length;
    const line = s.slice(a, b);
    if (line.includes('"sessionUpdate":"tool_call"')) {
      try {
        const u = JSON.parse(line).params?.update;
        if (JSON.stringify(u?.rawInput ?? '').includes(needle)) return true;
      } catch {
        // partial line
      }
    }
    i = s.indexOf(needle, b);
  }
  return false;
}
