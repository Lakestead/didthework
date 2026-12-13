// Antigravity CLI (`agy`) support: reads Antigravity conversations
// (~/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl)
// read-only and turns them into the same normalized records transcript.mjs produces for Claude
// Code, so scoring, measures and the live check run unchanged.
//
// Each line of the transcript is one step {step_index, source, type, status, created_at, ...}:
//   USER_INPUT        {content: "<USER_REQUEST>\n...\n</USER_REQUEST>\n<ADDITIONAL_METADATA>..."}
//   PLANNER_RESPONSE  {model, content (the reply, may be absent), tool_calls: [{name, args}]}
//   GENERIC           the result of the next unanswered tool call, in call order
//                     {status, content: "Created At: ...\nCompleted At: ...\n<result>"}
//   SYSTEM_MESSAGE    (ignored)
// transcript_full.jsonl keeps tool args as JSON values; transcript.jsonl keeps each value
// JSON-encoded as a string. Both are read. The transcript has no tool call ids: a tool call's id
// here is `step-<n>`, n being the step_index of its result step, which is the `stepIdx` the live
// hook gets in PostToolUse (agy-hook.mjs), so the reader and the live record agree.
//
// Tools map to the Claude Code tools the rest of the plugin knows:
//   write_file {Path, Content, Overwrite}          -> Write
//   edit_file {Path, Target, Replacement}          -> Edit
//   read_file {Path, StartLine, EndLine}           -> Read
//   run_command {CommandLine, Cwd}                 -> Bash
//   grep_search, find_by_name, list_dir            -> Grep, Glob, LS
//   read_url_content, search_web, invoke_subagent  -> WebFetch, WebSearch, Agent
// write_to_file, replace_file_content, multi_replace_file_content and view_file are older names
// Antigravity still lists; they are mapped by the same rules but were not seen in a real session.
//
// The transcript has no working folder. It comes from Antigravity's conversation index
// (conversation_summaries.db, read-only), else from the folder the session's files share.
// Antigravity keeps no file content from before an edit. As for Codex and Grok, the live hook
// keeps the file as it was right after each edit (codex.mjs, "local file versions") and the
// reader undoes the edit on it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { classifyUserText } from './text.mjs';
import { readVersion, beforeEdits } from './codex.mjs';

const require = createRequire(import.meta.url);

export function agyHome() {
  return process.env.DTW_AGY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}
export function agyBrainDir() {
  return path.join(agyHome(), 'brain');
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SESSION_FILE = new RegExp(`(^|/)brain/${UUID}/\\.system_generated/logs/transcript(_full)?\\.jsonl$`);

export function isAgySession(file) {
  return SESSION_FILE.test(String(file || ''));
}

// Antigravity's names for the file-writing tools, as the live hook sees them.
export const AGY_FILE_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);

// The scorer's own run (agy-score.mjs) is an Antigravity conversation too, and its first message
// starts with this mark. It is never a session that made or shaped the artifact, so the reader
// skips it.
export const SCORER_MARK = 'didthework scorer run.';

function conversationId(file) {
  return path.basename(path.dirname(path.dirname(path.dirname(file))));
}

function transcriptOf(convDir) {
  const logs = path.join(convDir, '.system_generated', 'logs');
  for (const n of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const f = path.join(logs, n);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// One transcript file per conversation: <brain>/<id>/.system_generated/logs/transcript_full.jsonl
export function allAgySessions(root = agyBrainDir()) {
  let ents = [];
  try {
    ents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory() || !new RegExp(`^${UUID}$`).test(e.name)) continue;
    const f = transcriptOf(path.join(root, e.name));
    if (f) out.push(f);
  }
  return out;
}

export function agySessionById(id, root = agyBrainDir()) {
  if (!new RegExp(`^${UUID}$`).test(String(id || ''))) return null;
  return transcriptOf(path.join(root, id));
}

// ---------- conversation index ----------

// conversation id -> {cwd, parent}, from Antigravity's conversation_summaries.db. Read-only; an
// empty map when the file or node:sqlite is missing.
let indexCache = null;
export function conversationIndex() {
  const dbFile = path.join(agyHome(), 'conversation_summaries.db');
  let mtime = 0;
  try {
    mtime = fs.statSync(dbFile).mtimeMs;
  } catch {
    return new Map();
  }
  if (indexCache && indexCache.file === dbFile && indexCache.mtime === mtime) return indexCache.map;
  const map = new Map();
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbFile, { readOnly: true });
    for (const r of db.prepare('SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries').all()) {
      let cwd = null;
      try {
        const uris = JSON.parse(r.workspace_uris || '[]');
        const u = Array.isArray(uris) ? uris.find((x) => typeof x === 'string' && x.startsWith('file://')) : null;
        if (u) cwd = decodeURIComponent(new URL(u).pathname);
      } catch {
        // no workspace
      }
      map.set(String(r.conversation_id), { cwd, parent: r.parent_conversation_id || null });
    }
  } catch {
    // locked, missing or an older Node: fall back to the files' common folder
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  indexCache = { file: dbFile, mtime, map };
  return map;
}

// The other conversations in the same workspace (for related sessions).
export function agySiblings(file) {
  const id = conversationId(file);
  const idx = conversationIndex();
  const cwd = idx.get(id)?.cwd;
  if (!cwd) return [];
  const root = path.dirname(path.dirname(path.dirname(path.dirname(file))));
  return allAgySessions(root).filter((f) => f !== file && idx.get(conversationId(f))?.cwd === cwd);
}

// Subagent conversations started by this one.
export function agySubagentFiles(file) {
  const id = conversationId(file);
  const root = path.dirname(path.dirname(path.dirname(path.dirname(file))));
  const out = [];
  for (const [cid, v] of conversationIndex()) {
    if (v.parent !== id) continue;
    const f = transcriptOf(path.join(root, cid));
    if (f) out.push(f);
  }
  return out;
}

// The top conversation a subagent conversation belongs to (itself if it has no parent).
export function agyParentOf(file) {
  const idx = conversationIndex();
  const root = path.dirname(path.dirname(path.dirname(path.dirname(file))));
  let id = conversationId(file);
  for (let n = 0; n < 10; n++) {
    const p = idx.get(id)?.parent;
    if (!p) break;
    id = p;
  }
  return id === conversationId(file) ? file : transcriptOf(path.join(root, id)) || file;
}

// ---------- parsing ----------

function readSteps(file) {
  const byIndex = new Map();
  const add = (text, encoded) => {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue; // partial last line of a live session
      }
      if (typeof r?.step_index !== 'number') continue;
      if (encoded && Array.isArray(r.tool_calls)) r.tool_calls = r.tool_calls.map((c) => ({ ...c, args: decodeArgs(c.args) }));
      byIndex.set(r.step_index, r);
    }
  };
  const full = !file.endsWith('/transcript.jsonl');
  // Long conversations may also be kept in numbered chunks next to the file; read those first so
  // the main file's copy of a step wins.
  const chunkDir = path.join(path.dirname(file), 'chunks', full ? 'transcript_full' : 'transcript');
  try {
    for (const n of fs.readdirSync(chunkDir).filter((x) => x.endsWith('.jsonl')).sort()) add(fs.readFileSync(path.join(chunkDir, n), 'utf8'), !full);
  } catch {
    // no chunks
  }
  try {
    add(fs.readFileSync(file, 'utf8'), !full);
  } catch {
    // unreadable
  }
  return [...byIndex.values()].sort((a, b) => a.step_index - b.step_index);
}

// transcript.jsonl keeps each arg value JSON-encoded as a string.
function decodeArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v !== 'string') {
      out[k] = v;
      continue;
    }
    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

// The person's text in a USER_INPUT step: what is inside <USER_REQUEST>, without the metadata
// Antigravity adds after it.
export function userRequestText(content) {
  const s = String(content || '');
  const m = s.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
  return m ? m[1] : s.replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g, '').trim();
}

// A tool result step's text, without the "Created At / Completed At" lines Antigravity puts first.
function resultText(content) {
  return String(content || '').replace(/^(Created At: [^\n]*\n)?(Completed At: [^\n]*\n?)?/, '');
}

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

// An Antigravity tool call -> {name, input} in Claude Code terms.
export function mapTool(name, raw, cwd) {
  const i = raw && typeof raw === 'object' ? raw : {};
  const abs = (p) => (typeof p === 'string' && p ? path.resolve(cwd || '/', p.replace(/^file:\/\//, '')) : p);
  const file = i.Path ?? i.TargetFile ?? i.AbsolutePath ?? i.File;
  switch (name) {
    case 'write_file':
    case 'write_to_file':
      return { name: 'Write', input: { file_path: abs(file), content: str(i.Content ?? i.CodeContent) } };
    case 'edit_file':
      return { name: 'Edit', input: { file_path: abs(file), old_string: str(i.Target ?? i.TargetContent), new_string: str(i.Replacement ?? i.ReplacementContent), replace_all: !!(i.AllowMultiple ?? i.ReplaceAll) } };
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const chunks = Array.isArray(i.ReplacementChunks) ? i.ReplacementChunks : [i];
      const edits = chunks.map((c) => ({ old_string: str(c.Target ?? c.TargetContent), new_string: str(c.Replacement ?? c.ReplacementContent), replace_all: !!c.AllowMultiple }));
      if (edits.length === 1) return { name: 'Edit', input: { file_path: abs(file), ...edits[0] } };
      return { name: 'MultiEdit', input: { file_path: abs(file), edits } };
    }
    case 'read_file':
    case 'view_file':
      return { name: 'Read', input: { file_path: abs(file), ...(i.StartLine != null ? { offset: i.StartLine } : {}), ...(i.EndLine != null && i.StartLine != null ? { limit: i.EndLine - i.StartLine + 1 } : {}) } };
    case 'run_command':
      return { name: 'Bash', input: { command: str(i.CommandLine ?? i.Command) } };
    case 'grep_search':
      return { name: 'Grep', input: { pattern: i.Query ?? i.Pattern, path: abs(i.SearchPath ?? i.SearchDirectory) } };
    case 'find_by_name':
      return { name: 'Glob', input: { pattern: i.Pattern, path: abs(i.SearchDirectory) } };
    case 'list_dir':
      return { name: 'LS', input: { path: abs(i.DirectoryPath ?? i.Path) } };
    case 'read_url_content':
      return { name: 'WebFetch', input: { url: i.Url } };
    case 'search_web':
      return { name: 'WebSearch', input: { query: i.query ?? i.Query } };
    case 'invoke_subagent':
      return { name: 'Agent', input: { prompt: JSON.stringify(i.Subagents ?? i) } };
    case 'call_mcp_tool':
      // a connector call, named the way Claude Code names it
      if (typeof i.ServerName === 'string' && typeof i.ToolName === 'string') return { name: `mcp__${i.ServerName}__${i.ToolName}`, input: i.Arguments && typeof i.Arguments === 'object' ? i.Arguments : {} };
      return { name: 'call_mcp_tool', input: i };
    default:
      return { name: String(name || 'tool'), input: i };
  }
}

// "Showing lines 3-4 of 10\n3: a\n4: b" -> {content, startLine, numLines, totalLines}
function readResult(text) {
  const m = text.match(/^Showing lines (\d+)-(\d+) of (\d+)\n/);
  if (!m) return null;
  const lines = text.slice(m[0].length).split('\n').map((l) => l.replace(/^\d+: ?/, ''));
  return { content: lines.join('\n') + '\n', startLine: Number(m[1]), numLines: lines.length, totalLines: Number(m[3]) };
}

// The folder the session's files share, when the conversation index has none.
function commonDir(paths) {
  const dirs = paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)).map((p) => path.dirname(p));
  if (!dirs.length) return null;
  let parts = dirs[0].split(path.sep);
  for (const d of dirs.slice(1)) {
    const q = d.split(path.sep);
    let k = 0;
    while (k < parts.length && k < q.length && parts[k] === q[k]) k++;
    parts = parts.slice(0, k);
  }
  return parts.join(path.sep) || path.sep;
}

const isResultStep = (s) => s.type !== 'USER_INPUT' && s.type !== 'PLANNER_RESPONSE' && s.type !== 'SYSTEM_MESSAGE';
const failedStatus = (s) => /ERROR|FAIL|CANCEL/i.test(String(s.status || ''));

// Parse one conversation into the transcript.mjs record shapes.
export function parseAgySession(file, { sidechain = false, relayPrompts = null } = {}) {
  const steps = readSteps(file);
  const sessionId = conversationId(file);
  const firstUser = steps.find((s) => s.type === 'USER_INPUT');
  if (firstUser && userRequestText(firstUser.content).trimStart().startsWith(SCORER_MARK)) return { file, cwd: null, sessionId, records: [] };
  const entry = conversationIndex().get(sessionId);
  // A subagent's steps are numbered from 0 too, so its ids carry its conversation id to stay
  // apart from the parent's (agy-hook.mjs records them the same way, in the parent's live log).
  const idOf = (n) => (entry?.parent ? `${sessionId}-step-${n}` : `step-${n}`);
  let cwd = entry?.cwd || null;
  if (!cwd) {
    const paths = steps.flatMap((s) => (s.tool_calls || []).map((c) => c.args?.Path ?? c.args?.TargetFile ?? c.args?.AbsolutePath));
    cwd = commonDir(paths);
  }
  const out = [];
  const pending = []; // tool_use records waiting for their result step, in call order
  let model = null;
  for (const s of steps) {
    const t = typeof s.created_at === 'string' ? new Date(s.created_at).toISOString() : null;
    if (s.type === 'USER_INPUT') {
      pending.length = 0;
      if (sidechain) continue;
      const k = classifyUserText(userRequestText(s.content), relayPrompts);
      if (k.relay) out.push({ kind: 'relay', t, text: k.relay, cwd });
      if (k.person && k.person.trim()) out.push({ kind: 'person', t, text: k.person, cwd });
      continue;
    }
    if (s.type === 'PLANNER_RESPONSE') {
      if (s.model) model = s.model;
      if (typeof s.content === 'string' && s.content.trim()) out.push({ kind: 'ai_text', t, text: s.content, model, cwd, msgId: `${sessionId}-step-${s.step_index}` });
      (s.tool_calls || []).forEach((c, n) => {
        const m = mapTool(c.name, c.args, cwd);
        const rec = { kind: 'tool_use', t, id: `${idOf(s.step_index)}-${n}`, name: m.name, input: m.input, cwd, agy: true };
        pending.push(rec);
        out.push(rec);
      });
      continue;
    }
    if (!isResultStep(s) || !pending.length) continue;
    const use = pending.shift();
    use.id = idOf(s.step_index);
    const text = resultText(s.content);
    const failed = failedStatus(s) || (use.name === 'Bash' && /^Command exited with code [1-9]/.test(text));
    let result = null;
    if (use.name === 'Read' && !failed) {
      const r = readResult(text);
      if (r) result = { file: { filePath: use.input.file_path, ...r } };
    } else if (use.name === 'Write' && /^Created file/i.test(text)) {
      result = { type: 'create' };
    } else if ((use.name === 'Edit' || use.name === 'MultiEdit') && !failed) {
      // the content before the edit, from the copy the live hook kept after it
      const after = readVersion(sessionId, use.id);
      const edits = use.name === 'Edit' ? [use.input] : use.input.edits;
      const before = after === null ? null : beforeEdits(after, edits);
      if (before !== null) result = { originalFile: before };
    }
    out.push({ kind: 'tool_result', t, id: use.id, isError: failed, text, result, agy: true });
  }
  return { file, cwd, sessionId, records: out };
}

// Whether a transcript's bytes show a tool call that names `basename` in its args. Mentions in
// prompts, replies and tool output do not count (see codex.mjs rolloutMayTouch).
export function agyMayTouch(buf, basename) {
  const needle = JSON.stringify(basename).slice(1, -1);
  const s = buf.toString('utf8');
  let i = s.indexOf(needle);
  while (i !== -1) {
    const a = s.lastIndexOf('\n', i) + 1;
    let b = s.indexOf('\n', i);
    if (b === -1) b = s.length;
    const line = s.slice(a, b);
    if (line.includes('"tool_calls"')) {
      try {
        const calls = JSON.parse(line).tool_calls;
        if (JSON.stringify(calls ?? '').includes(needle)) return true;
      } catch {
        // partial line
      }
    }
    i = s.indexOf(needle, b);
  }
  return false;
}
