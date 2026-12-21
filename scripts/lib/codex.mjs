// Codex support: reads Codex session files ("rollouts", ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl,
// older ones compressed as .jsonl.zst) read-only and turns them into the same normalized records
// transcript.mjs produces for Claude Code, so scoring, measures and the live check run unchanged.
//
// Rollout lines are {timestamp, type, payload}. Codex 0.16x writes one `event_msg` with
// payload.type "item_completed" per finished step; payload.item.type is one of
//   UserMessage    {content: [{type:"text", text} | {type:"image"|"localImage", ...}]}
//   AgentMessage   {id, content: [{type:"Text", text}], phase: "commentary" | "final_answer"}
//   CommandExecution {id, command: [shell, "-lc", cmd] | string, cwd: "file:///...", exit_code, aggregated_output, status}
//   FileChange     {id, status, changes: {<abs path>: {type:"add", content} |
//                                          {type:"update", unified_diff, move_path} | {type:"delete", ...}}}
//   McpToolCall    {id, server, tool, arguments, result}
//   WebSearch, Reasoning, ImageView, CollabAgentToolCall, ... (ignored or noted)
// Older rollouts have no item_completed events: person and AI text come from event_msg
// user_message / agent_message, shell calls from response_item function_call "shell", and edits
// from response_item custom_tool_call "apply_patch" (the patch text).
//
// File edits map to the Claude Code tools the rest of the plugin knows:
//   add    -> Write {file_path, content}           (result {type:"create"})
//   update -> Edit / MultiEdit {file_path, old_string, new_string} per hunk
//             (old = context and removed lines, new = context and added lines)
//   delete -> nothing (the file is gone; later observations still count)
// One Codex edit call can change several files. Each file gets its own tool id, the call id
// suffixed with the file's rank among the call's paths sorted, so the live hook (which sees the
// patch text) and this reader (which sees FileChange) name each file's edit the same way.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { cleanPersonText, classifyUserText } from './text.mjs';

export function codexSessionsDir() {
  return process.env.DTW_CODEX_SESSIONS || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
}

export function isCodexRollout(file) {
  return /(^|\/)rollout-[^/]*\.jsonl(\.zst)?$/.test(file);
}

// Raw bytes of a rollout, decompressing .zst. null when unreadable (or no zstd in this Node).
export function readRolloutBytes(file) {
  let b;
  try {
    b = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (!file.endsWith('.zst')) return b;
  if (typeof zlib.zstdDecompressSync !== 'function') return null;
  try {
    return zlib.zstdDecompressSync(b);
  } catch {
    return null;
  }
}

export function readRollout(file) {
  const b = readRolloutBytes(file);
  if (!b) return [];
  const out = [];
  for (const line of b.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // partial last line of a live session
    }
  }
  return out;
}

// All rollout files under the sessions dir (YYYY/MM/DD).
export function allRollouts(root = codexSessionsDir()) {
  const out = [];
  const walk = (dir, depth) => {
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && isCodexRollout(e.name)) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

export function rolloutById(id, root = codexSessionsDir()) {
  return allRollouts(root).find((f) => path.basename(f).replace(/\.jsonl(\.zst)?$/, '').endsWith(id)) || null;
}

// ---------- edits ----------

// Hunk lines (" ctx", "-old", "+new", "\ No newline at end of file") -> {old_string, new_string}.
export function hunkToEdit(lines) {
  const oldL = [];
  const newL = [];
  let lastOld = null;
  let lastNew = null;
  for (const l of lines) {
    if (l.startsWith('\\')) {
      // the previous line has no newline at the end of the file
      if (lastOld !== null && lastOld === oldL.length - 1) oldL[lastOld] = oldL[lastOld].replace(/\n$/, '');
      if (lastNew !== null && lastNew === newL.length - 1) newL[lastNew] = newL[lastNew].replace(/\n$/, '');
      continue;
    }
    const tag = l[0];
    const text = l.slice(1) + '\n';
    if (tag === ' ' || tag === undefined) {
      oldL.push(text);
      newL.push(text);
      lastOld = oldL.length - 1;
      lastNew = newL.length - 1;
    } else if (tag === '-') {
      oldL.push(text);
      lastOld = oldL.length - 1;
      lastNew = null;
    } else if (tag === '+') {
      newL.push(text);
      lastNew = newL.length - 1;
      lastOld = null;
    }
  }
  return { old_string: oldL.join(''), new_string: newL.join('') };
}

// A unified diff ("@@ -a,b +c,d @@" hunks) -> [{start, lines}] (start = old line number).
export function unifiedHunks(diff) {
  const hunks = [];
  let cur = null;
  for (const l of String(diff || '').split('\n')) {
    const m = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      cur = { start: Number(m[1]), oldCount: m[2] === undefined ? 1 : Number(m[2]), lines: [] };
      hunks.push(cur);
    } else if (cur && /^[ +\-\\]/.test(l)) cur.lines.push(l);
    else if (cur && l === '') cur.lines.push(' '); // an empty context line can lose its space
  }
  // a trailing empty line from the final "\n" is not context
  for (const h of hunks) while (h.lines.length && h.lines[h.lines.length - 1] === ' ' && countOld(h) > h.oldCount) h.lines.pop();
  return hunks;
}

function countOld(h) {
  return h.lines.filter((l) => l[0] === ' ' || l[0] === '-').length;
}

// The patch text Codex's apply_patch takes:
//   *** Begin Patch / *** Add File: p (+lines) / *** Update File: p [*** Move to: q] (@@ hunks)
//   / *** Delete File: p / *** End of File / *** End Patch
// -> [{path, op, content?, hunks?, moveTo?}] in patch order, paths as written.
export function parsePatch(text) {
  const files = [];
  let cur = null;
  let hunk = null;
  for (const l of String(text || '').split('\n')) {
    let m;
    if ((m = l.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/))) {
      cur = { path: m[2].trim(), op: m[1].toLowerCase() };
      if (cur.op === 'add') cur.lines = [];
      if (cur.op === 'update') cur.hunks = [];
      files.push(cur);
      hunk = null;
    } else if (cur && (m = l.match(/^\*\*\* Move to: (.+)$/))) {
      cur.moveTo = m[1].trim();
    } else if (/^\*\*\* (Begin Patch|End Patch|End of File)/.test(l)) {
      if (/End Patch/.test(l)) cur = null;
    } else if (cur && cur.op === 'add') {
      if (l.startsWith('+')) cur.lines.push(l.slice(1));
    } else if (cur && cur.op === 'update') {
      if (l.startsWith('@@')) {
        hunk = { lines: [] };
        cur.hunks.push(hunk);
      } else if (/^[ +\-\\]/.test(l) || l === '') {
        if (!hunk) {
          hunk = { lines: [] };
          cur.hunks.push(hunk);
        }
        hunk.lines.push(l === '' ? ' ' : l);
      }
    }
  }
  for (const f of files) {
    if (f.op === 'add') {
      f.content = f.lines.length ? f.lines.join('\n') + '\n' : '';
      delete f.lines;
    }
    if (f.op === 'update') for (const h of f.hunks) while (h.lines.length && h.lines[h.lines.length - 1] === ' ') h.lines.pop();
  }
  return files;
}

// Per-file tool ids for one edit call: the call id when it changed one file, else the call id
// suffixed with the file's rank among the call's absolute paths sorted.
export function fileToolIds(callId, absPaths) {
  const uniq = [...new Set(absPaths)];
  if (uniq.length === 1) return new Map([[uniq[0], callId]]);
  const sorted = [...uniq].sort();
  return new Map(sorted.map((p, i) => [p, `${callId}-${i + 1}`]));
}

// Synthetic Claude Code style tool calls for one file's change.
function editUses(id, absPath, change, t, cwd) {
  if (change.op === 'add') return [{ kind: 'tool_use', t, id, name: 'Write', input: { file_path: absPath, content: change.content ?? '' }, cwd, codex: true }];
  if (change.op !== 'update') return [];
  const target = change.moveTo ? path.resolve(cwd || '/', change.moveTo) : absPath;
  const edits = change.hunks.map((h) => hunkToEdit(h.lines));
  // A hunk with no old lines inserts into an empty file: the new text is the whole file.
  if (edits.length === 1 && edits[0].old_string === '' && change.wholeFile) {
    return [{ kind: 'tool_use', t, id, name: 'Write', input: { file_path: target, content: edits[0].new_string }, cwd, codex: true }];
  }
  if (edits.length === 1) return [{ kind: 'tool_use', t, id, name: 'Edit', input: { file_path: target, ...edits[0] }, cwd, codex: true }];
  return [{ kind: 'tool_use', t, id, name: 'MultiEdit', input: { file_path: target, edits }, cwd, codex: true }];
}

// FileChange.changes -> [{abs, op, content?, hunks?, moveTo?}]
function fromFileChange(changes, cwd) {
  const out = [];
  for (const [p, c] of Object.entries(changes || {})) {
    const abs = path.resolve(cwd || '/', p);
    if (c?.type === 'add') out.push({ abs, op: 'add', content: typeof c.content === 'string' ? c.content : '' });
    else if (c?.type === 'update') {
      const hunks = unifiedHunks(c.unified_diff);
      const wholeFile = hunks.length === 1 && hunks[0].start === 0 && hunks[0].oldCount === 0;
      out.push({ abs, op: 'update', hunks, moveTo: c.move_path || null, wholeFile });
    } else if (c?.type === 'delete') out.push({ abs, op: 'delete' });
  }
  return out;
}

function fromPatch(text, cwd) {
  return parsePatch(text).map((f) => ({ ...f, abs: path.resolve(cwd || '/', f.path) }));
}

// The tool_use/tool_result pairs for one edit call (a FileChange item or an apply_patch call).
export function editRecords(callId, files, { t, cwd, ok = true, text = '', sessionId = null }) {
  const ids = fileToolIds(callId, files.map((f) => f.abs));
  const out = [];
  for (const f of files) {
    const id = ids.get(f.abs);
    const uses = editUses(id, f.abs, f, t, cwd);
    for (const u of uses) {
      out.push(u);
      let result = u.name === 'Write' && f.op === 'add' ? { type: 'create' } : null;
      if (ok && (u.name === 'Edit' || u.name === 'MultiEdit') && sessionId) {
        // the content before the edit, from the copy the live hook kept after it
        const after = readVersion(sessionId, id);
        const edits = u.name === 'Edit' ? [u.input] : u.input.edits;
        const before = after === null ? null : beforeEdits(after, edits);
        if (before !== null) result = { originalFile: before };
      }
      out.push({ kind: 'tool_result', t, id, isError: !ok, text, result, codex: true });
    }
  }
  return out;
}

// ---------- rollout parsing ----------

function fileUrlPath(p) {
  if (typeof p !== 'string') return null;
  if (p.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(p).pathname);
    } catch {
      return p.slice(7);
    }
  }
  return p;
}

function shellCommand(cmd) {
  if (Array.isArray(cmd)) {
    if (cmd.length >= 3 && /(^|\/)(ba|z|da|k)?sh$/.test(cmd[0]) && /^-\w*c$/.test(cmd[1])) return cmd.slice(2).join(' ');
    return cmd.join(' ');
  }
  return typeof cmd === 'string' ? cmd : '';
}

function personFromContent(content, relayPrompts) {
  const parts = [];
  const relayed = [];
  for (const c of Array.isArray(content) ? content : []) {
    if ((c.type === 'text' || c.type === 'input_text') && typeof c.text === 'string') {
      const k = classifyUserText(c.text, relayPrompts);
      if (k.person) parts.push(k.person);
      if (k.relay) relayed.push(k.relay);
    } else if (/image/i.test(c.type || '')) parts.push('[image attached]');
  }
  return { text: parts.join('\n\n').trim(), relay: relayed.join('\n\n') };
}

function pushPerson(out, { text, relay }, t, cwd) {
  if (relay) out.push({ kind: 'relay', t, text: relay, cwd });
  const onlyAttachments = /^(\[(image|document) attached\]\s*)+$/.test(text);
  if (text && !(onlyAttachments && relay)) out.push({ kind: 'person', t, text, cwd });
}

// Parse one rollout into the transcript.mjs record shapes. `sidechain` drops person text (a
// rollout written for a subagent thread holds prompts from the parent AI, not the person).
export function parseCodexRollout(file, { sidechain = false, relayPrompts = null } = {}) {
  const lines = readRollout(file);
  const out = [];
  let cwd = null;
  let sessionId = null;
  let model = null;
  // A child agent Codex started itself (spawn_agent) names its parent thread (December 21, 2026).
  let parentThread = null;
  const modern = lines.some((r) => r.type === 'event_msg' && r.payload?.type === 'item_completed');
  const editResults = new Map(); // older rollouts: apply_patch call id -> its tool_result records
  const legacyEdit = (callId, recs) => {
    out.push(...recs);
    editResults.set(callId, recs.filter((x) => x.kind === 'tool_result'));
  };
  for (const r of lines) {
    const p = r.payload || {};
    const t = r.timestamp || null;
    if (r.type === 'session_meta') {
      sessionId = sessionId || p.session_id || p.id || null;
      cwd = cwd || p.cwd || null;
      if (p.source && typeof p.source === 'object' && p.source.subagent) sidechain = true;
      const pt = p.source?.subagent?.thread_spawn?.parent_thread_id;
      if (typeof pt === 'string' && /^[0-9a-f-]{36}$/i.test(pt)) parentThread = pt;
      continue;
    }
    if (r.type === 'turn_context') {
      if (p.cwd) cwd = p.cwd;
      if (p.model) model = p.model;
      continue;
    }
    if (r.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_settings?.model) {
      model = p.thread_settings.model;
      continue;
    }
    if (r.type === 'event_msg' && (p.type === 'context_compacted' || p.type === 'compacted')) {
      out.push({ kind: 'compact', t, cwd });
      continue;
    }
    if (r.type === 'compacted') {
      out.push({ kind: 'compact', t, cwd });
      continue;
    }
    if (modern) {
      if (r.type !== 'event_msg' || p.type !== 'item_completed' || !p.item) continue;
      const it = p.item;
      switch (it.type) {
        case 'UserMessage':
          if (!sidechain) pushPerson(out, personFromContent(it.content, relayPrompts), t, cwd);
          break;
        case 'AgentMessage': {
          const text = (it.content || []).filter((c) => typeof c.text === 'string').map((c) => c.text).join('\n\n');
          if (text.trim()) out.push({ kind: 'ai_text', t, text, model, cwd, msgId: it.id });
          break;
        }
        case 'CommandExecution': {
          const ccwd = fileUrlPath(it.cwd) || cwd;
          out.push({ kind: 'tool_use', t, id: it.id, name: 'Bash', input: { command: shellCommand(it.command) }, cwd: ccwd, codex: true });
          const failed = it.status && it.status !== 'completed';
          out.push({ kind: 'tool_result', t, id: it.id, isError: !!failed || (typeof it.exit_code === 'number' && it.exit_code !== 0), text: String(it.aggregated_output ?? it.stdout ?? ''), result: null, codex: true });
          break;
        }
        case 'FileChange': {
          const ok = !it.status || it.status === 'completed';
          out.push(...editRecords(it.id, fromFileChange(it.changes, cwd), { t, cwd, ok, text: String(it.stdout || it.stderr || ''), sessionId }));
          break;
        }
        case 'McpToolCall': {
          const name = `mcp__${it.server || 'mcp'}__${it.tool || 'tool'}`;
          out.push({ kind: 'tool_use', t, id: it.id, name, input: it.arguments && typeof it.arguments === 'object' ? it.arguments : {}, cwd, codex: true });
          const rc = it.result?.content;
          const text = Array.isArray(rc) ? rc.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : '';
          out.push({ kind: 'tool_result', t, id: it.id, isError: !!it.result?.isError || (it.status && it.status !== 'completed'), text, result: null, codex: true });
          break;
        }
        case 'WebSearch':
          out.push({ kind: 'tool_use', t, id: it.id, name: 'WebSearch', input: { query: it.query || '' }, cwd, codex: true });
          break;
        default:
          break;
      }
      continue;
    }
    // older rollouts
    if (r.type === 'event_msg' && p.type === 'user_message') {
      if (!sidechain) {
        const content = [{ type: 'text', text: String(p.message || '') }];
        for (const _ of p.images || []) content.push({ type: 'image' });
        pushPerson(out, personFromContent(content, relayPrompts), t, cwd);
      }
      continue;
    }
    if (r.type === 'event_msg' && p.type === 'agent_message') {
      if (typeof p.message === 'string' && p.message.trim()) out.push({ kind: 'ai_text', t, text: p.message, model, cwd });
      continue;
    }
    if (r.type === 'response_item' && p.type === 'function_call' && (p.name === 'shell' || p.name === 'container.exec' || p.name === 'exec_command')) {
      let args = {};
      try {
        args = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments || {};
      } catch {
        args = {};
      }
      const cmd = shellCommand(args.command ?? args.cmd);
      const m = cmd.match(/apply_patch\s+<<\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\1/);
      if (m) legacyEdit(p.call_id, editRecords(p.call_id, fromPatch(m[2], args.workdir || cwd), { t, cwd: args.workdir || cwd, sessionId }));
      else out.push({ kind: 'tool_use', t, id: p.call_id, name: 'Bash', input: { command: cmd }, cwd: args.workdir || cwd, codex: true });
      continue;
    }
    // A tool call that starts or prompts another session (Nimbalyst spawn_session, send_prompt,
    // create_session), kept with the same name the newer McpToolCall items get, so the session
    // that started another can be found whichever host it ran in.
    if (r.type === 'response_item' && p.type === 'function_call' && /(spawn_session|send_prompt|create_session)$/.test(p.name || '')) {
      let args = {};
      try {
        args = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments || {};
      } catch {
        args = {};
      }
      const ns = String(p.namespace || '').replace(/_+$/, '');
      out.push({ kind: 'tool_use', t, id: p.call_id, name: p.name.startsWith('mcp__') || !ns ? p.name : `${ns}__${p.name}`, input: args && typeof args === 'object' ? args : {}, cwd, codex: true });
      continue;
    }
    if (r.type === 'response_item' && p.type === 'custom_tool_call' && p.name === 'apply_patch') {
      legacyEdit(p.call_id, editRecords(p.call_id, fromPatch(p.input, cwd), { t, cwd, sessionId }));
      continue;
    }
    if (r.type === 'response_item' && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')) {
      const text = typeof p.output === 'string' ? p.output : '';
      const isError = /"exit_code":\s*[1-9]|^Exit code: [1-9]/.test(text);
      const edits = editResults.get(p.call_id);
      if (edits) {
        // the edit's results were added with the call; the output only says whether it applied
        for (const res of edits) Object.assign(res, { isError, text });
        continue;
      }
      out.push({ kind: 'tool_result', t, id: p.call_id, isError, text, result: null, codex: true });
    }
  }
  if (!sessionId) {
    const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/);
    if (m) sessionId = m[1];
  }
  return { file, cwd, sessionId, records: out, ...(parentThread ? { parentThread } : {}) };
}

// ---------- cheap prefilter ----------

// Whether a rollout's bytes show an edit or a shell command that names `basename`. Mentions in
// prompts, replies and tool output do not count. Used to skip the full parse of the many
// sessions that only mention a common file name.
export function rolloutMayTouch(buf, basename) {
  const needle = JSON.stringify(basename).slice(1, -1);
  const s = buf.toString('utf8');
  let i = s.indexOf(needle);
  while (i !== -1) {
    const a = s.lastIndexOf('\n', i) + 1;
    let b = s.indexOf('\n', i);
    if (b === -1) b = s.length;
    const line = s.slice(a, b);
    if (lineTouches(line, basename)) return true;
    i = s.indexOf(needle, b);
  }
  return false;
}

function lineTouches(line, basename) {
  if (!/"type":\s*"(item_completed|function_call|custom_tool_call)"/.test(line)) return false;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    return false;
  }
  const p = r.payload || {};
  const it = p.item;
  if (it?.type === 'FileChange') return Object.keys(it.changes || {}).some((k) => path.basename(k) === basename || Object.values(it.changes).some((c) => c?.move_path && path.basename(c.move_path) === basename));
  if (it?.type === 'CommandExecution') return shellCommand(it.command).includes(basename);
  if (p.type === 'function_call') return String(p.arguments || '').includes(basename);
  if (p.type === 'custom_tool_call') return String(p.input || '').includes(basename);
  return false;
}

// ---------- local file versions ----------
// Claude Code records each file's content before an edit (originalFile), which shows hand edits
// made between AI edits. Codex does not, so the live hook keeps the file as it was right after
// each Codex edit, on this machine only: $DTW_HOME/live/files/<session>/<tool id>. Reversing the
// edit's exact diff on that copy gives the content just before the edit.

export function versionsDir() {
  return path.join(process.env.DTW_HOME || path.join(os.homedir(), '.didthework'), 'live', 'files');
}

const SAFE = /^[A-Za-z0-9_-]{1,100}$/;

export function saveVersion(sessionId, ref, data) {
  if (!SAFE.test(sessionId) || !SAFE.test(ref) || typeof data === 'string') return false;
  try {
    const dir = path.join(versionsDir(), sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ref), data, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// The copies are deleted 7 days after a session's last edit (December 20, 2026, Karl Wirth; 90
// days from December 7): they hold the full text of every file an agent edited, and a stamp of
// that work is made within days.
// A session's folder goes as a whole once its newest file is that old. Called when dtw prunes old
// run folders and at session start, so it never throws and looks at each folder only once.
export const VERSIONS_KEEP_DAYS = 7;
export const OFFICE_KEEP_DAYS = 90;

// `root` is another folder of per-session copies kept the same way (Office snapshots,
// officesnap.mjs, December 17, 2026).
export function pruneVersions(now = Date.now(), root = versionsDir(), days = VERSIONS_KEEP_DAYS) {
  let removed = 0;
  try {
    const cutoff = now - days * 86400_000;
    for (const name of fs.readdirSync(root)) {
      try {
        const dir = path.join(root, name);
        // A folder changed since the cutoff got a file since then, so it stays without a look inside.
        if (!SAFE.test(name) || fs.lstatSync(dir).mtimeMs >= cutoff) continue;
        const files = fs.readdirSync(dir);
        if (files.some((f) => fs.lstatSync(path.join(dir, f)).mtimeMs >= cutoff)) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch {
        // not a folder, or gone already
      }
    }
  } catch {
    // no copies yet
  }
  return removed;
}

// True when a file lies inside the session's working folder. The hook copies only those
// (December 7, 2026): a patch that names a file elsewhere on the disk is still recorded as a hash,
// but its bytes are not copied into the didthework folder.
export function insideFolder(folder, abs) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || typeof abs !== 'string') return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(folder), real(abs));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function readVersion(sessionId, ref) {
  if (!SAFE.test(String(sessionId)) || !SAFE.test(String(ref))) return null;
  try {
    return fs.readFileSync(path.join(versionsDir(), sessionId, ref), 'utf8');
  } catch {
    return null;
  }
}

// The content before an edit, from the content after it: undo the edits last to first.
export function beforeEdits(after, edits) {
  let s = after;
  for (const e of [...edits].reverse()) {
    if (!e.new_string) return null; // a pure deletion with no context cannot be located
    const i = s.indexOf(e.new_string);
    if (i === -1) return null;
    s = s.slice(0, i) + e.old_string + s.slice(i + e.new_string.length);
  }
  return s;
}

// ---------- live hook ----------

// File events for a Codex PostToolUse of apply_patch: one per file the patch names, with the
// same tool id the reader gives that file's edit. -> [{abs, ref}]
export function patchFileRefs(toolUseId, patchText, cwd) {
  const files = fromPatch(patchText, cwd);
  const ids = fileToolIds(toolUseId, files.map((f) => f.abs));
  return files.map((f) => ({ abs: f.op === 'update' && f.moveTo ? path.resolve(cwd || '/', f.moveTo) : f.abs, ref: ids.get(f.abs) }));
}

// Re-export for callers that only need the cleaner.
export { cleanPersonText };
