// Reads Claude Code session transcripts (~/.claude/projects/<project>/<session>.jsonl) read-only
// and turns them into a flat, ordered list of normalized records. Codex rollouts are read by
// codex.mjs into the same shapes.
//
// Record shapes observed on disk (Claude Code 2.1.2xx-2.1.3xx):
//   {type:"user", message:{content: string | [blocks]}, isMeta?, isSidechain?, isCompactSummary?,
//    toolUseResult?, timestamp, cwd, sessionId}
//     - person prompts: content is a string, or an array of {type:"text"} / {type:"image"} blocks
//     - tool results:   content is [{type:"tool_result", tool_use_id, content}] plus toolUseResult
//                       (Edit/Write: {filePath, originalFile, content?, oldString, newString, ...};
//                        Read: {type:"text", file:{filePath, content, startLine, numLines, totalLines}})
//     - isMeta: text injected by the harness (skill bodies, hand-backs from other agents)
//     - isCompactSummary: the summary written when a conversation was compacted
//   {type:"assistant", message:{id, model, content:[{type:"text"} | {type:"tool_use", id, name, input} |
//    {type:"thinking"}]}, timestamp, cwd}
//   {type:"system", subtype:"compact_boundary" | ...}
//   many bookkeeping types (attachment, queue-operation, ai-title, ...) that are ignored.
// Subagents live in <session>/subagents/agent-*.jsonl with isSidechain:true; their "user"
// messages are prompts written by the main AI, never the person.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shellWrites } from './shell.mjs';
import { cleanPersonText, classifyUserText, canonText } from './text.mjs';
import { isCodexRollout, parseCodexRollout } from './codex.mjs';
import { isGrokSession, parseGrokSession } from './grok.mjs';
import { isAgySession, parseAgySession, agySubagentFiles } from './antigravity.mjs';
import { fillOriginalFile, turnSnapshots } from './filecopies.mjs';

export { cleanPersonText, classifyUserText, canonText };

export const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// Nimbalyst's wiki tools address a page by id (local-wiki://<id>), not by path. Their results
// name the file as it was at that moment ({wikiFolder, path}), so the path is taken from the
// result, never from the page's current location (pages get moved and renamed).
export const isWikiEdit = (name) => /(^|__)applyCollabDocEdit$/.test(name || '');
export const isWikiRead = (name) => /(^|__)readCollabDoc$/.test(name || '');

function wikiResultPath(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j.wikiFolder !== 'string' || typeof j.path !== 'string' || !j.path) return null;
  return path.resolve(j.wikiFolder, j.path);
}

export function fileHistoryDir() {
  return process.env.DTW_FILE_HISTORY || path.join(os.homedir(), '.claude', 'file-history');
}

export function readJsonl(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // partial last line of a live session; skip
    }
  }
  return out;
}

// Prompts AI sessions sent into other sessions, from tool calls in the given transcripts.
export const RELAY_TOOLS = /(spawn_session|send_prompt|create_session|^SendMessage)$/;
// Byte patterns of the tool_use blocks themselves (tool listings elsewhere mention the names too).
export const RELAY_NEEDLES = ['__spawn_session","input"', '__send_prompt","input"', '__create_session","input"', '"name":"SendMessage","input"'];
export function relayPromptsFrom(files) {
  const set = new Set();
  // Which session sent each prompt (December 21, 2026), so a session another one started can be
  // traced back to the session where the person did the thinking.
  set.senders = new Map();
  const needles = RELAY_NEEDLES.map((n) => Buffer.from(n));
  for (const f of files) {
    let buf;
    try {
      buf = fs.readFileSync(f);
    } catch {
      continue;
    }
    // Only parse the lines that contain a marker (files can be hundreds of MB).
    const starts = new Set();
    for (const n of needles) {
      for (let i = buf.indexOf(n); i !== -1; i = buf.indexOf(n, i + 1)) {
        const s0 = buf.lastIndexOf(10, i) + 1;
        starts.add(s0);
        const e = buf.indexOf(10, i);
        i = e === -1 ? buf.length : e;
      }
    }
    for (const s0 of starts) {
      let e = buf.indexOf(10, s0);
      if (e === -1) e = buf.length;
      let r;
      try {
        r = JSON.parse(buf.toString('utf8', s0, e));
      } catch {
        continue;
      }
      if (r.type !== 'assistant') continue;
      for (const b of blocksOf(r)) {
        if (b.type !== 'tool_use' || !RELAY_TOOLS.test(b.name || '')) continue;
        const p = b.input?.prompt ?? b.input?.message;
        if (typeof p === 'string' && p.trim()) {
          const k = canonText(p);
          set.add(k);
          if (!set.senders.has(k)) set.senders.set(k, new Set());
          set.senders.get(k).add(parentSessionOf(f));
        }
      }
    }
  }
  return set;
}

function blocksOf(rec) {
  const c = rec?.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

function toolResultText(block) {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return '';
}

// Parse one transcript file into normalized records:
//   {kind:'person', t, text}
//   {kind:'ai_text', t, text, model}
//   {kind:'tool_use', t, id, name, input}
//   {kind:'tool_result', t, id, isError, text, result}   (result = toolUseResult)
//   {kind:'subagent_report', t, text}
//   {kind:'relay', t, text}          (user-turn text written by another AI session)
//   {kind:'compact', t}
// `sidechain` is true for subagent files: their user turns are AI-written prompts and are dropped.
export function parseTranscript(file, { sidechain = false, relayPrompts = null } = {}) {
  if (isCodexRollout(file)) return parseCodexRollout(file, { sidechain, relayPrompts });
  if (isGrokSession(file)) return parseGrokSession(file, { sidechain, relayPrompts });
  if (isAgySession(file)) return parseAgySession(file, { sidechain, relayPrompts });
  const recs = readJsonl(file);
  const out = [];
  let cwd = null;
  let sessionId = null;
  for (const r of recs) {
    if (r.cwd && !cwd) cwd = r.cwd;
    if (r.sessionId && !sessionId) sessionId = r.sessionId;
    const t = r.timestamp || null;
    if (r.type === 'file-history-snapshot' && r.snapshot?.trackedFileBackups) {
      // Claude Code's file checkpoints: the file's content at backupTime, kept in
      // ~/.claude/file-history/<session>/<backupFileName>. Content evidence when present.
      const sid = sessionId || path.basename(file, '.jsonl');
      for (const [p, b] of Object.entries(r.snapshot.trackedFileBackups)) {
        if (b?.backupFileName) {
          out.push({ kind: 'snapshot', t: b.backupTime || r.snapshot.timestamp, path: p, backup: path.join(fileHistoryDir(), sid, b.backupFileName) });
        }
      }
      continue;
    }
    if (r.type === 'system' && r.subtype === 'compact_boundary') {
      out.push({ kind: 'compact', t, cwd: r.cwd });
      continue;
    }
    if (r.type === 'assistant') {
      for (const b of blocksOf(r)) {
        if (b.type === 'text' && b.text && b.text.trim()) {
          out.push({ kind: 'ai_text', t, text: b.text, model: r.message?.model, cwd: r.cwd, msgId: r.message?.id });
        } else if (b.type === 'tool_use') {
          out.push({ kind: 'tool_use', t, id: b.id, name: b.name, input: b.input || {}, cwd: r.cwd });
        }
      }
      continue;
    }
    if (r.type !== 'user') continue;
    const blocks = blocksOf(r);
    const results = blocks.filter((b) => b.type === 'tool_result');
    for (const b of results) {
      out.push({
        kind: 'tool_result',
        t,
        id: b.tool_use_id,
        isError: !!b.is_error,
        text: toolResultText(b),
        result: r.toolUseResult && typeof r.toolUseResult === 'object' ? r.toolUseResult : null,
      });
    }
    if (results.length) continue;
    if (r.isCompactSummary) {
      out.push({ kind: 'compact', t, cwd: r.cwd });
      continue;
    }
    if (r.isMeta) {
      // Hand-backs from background agents arrive as meta user records.
      const raw = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const m = raw.match(/<agent-message[^>]*>([\s\S]*?)<\/agent-message>/);
      if (m) out.push({ kind: 'subagent_report', t, text: m[1].trim() });
      continue;
    }
    if (sidechain || r.isSidechain) continue; // AI-written delegation prompts, not the person
    const parts = [];
    const relayed = [];
    for (const b of blocks) {
      if (b.type === 'text') {
        const c = classifyUserText(b.text, relayPrompts);
        if (c.person) parts.push(c.person);
        if (c.relay) relayed.push(c.relay);
      } else if (b.type === 'image') parts.push('[image attached]');
      else if (b.type === 'document') parts.push('[document attached]');
    }
    if (relayed.length) out.push({ kind: 'relay', t, text: relayed.join('\n\n'), cwd: r.cwd });
    const text = parts.join('\n\n').trim();
    const onlyAttachments = /^(\[(image|document) attached\]\s*)+$/.test(text);
    if (text && !(onlyAttachments && relayed.length)) out.push({ kind: 'person', t, text, cwd: r.cwd });
  }
  // Edits whose pre-edit content Claude Code did not record: rebuilt from the copy the live hook kept
  // after the edit, when it undoes to exactly one answer (filecopies.mjs, December 17, 2026).
  fillOriginalFile(sessionId || path.basename(file, '.jsonl'), out);
  // The file a wiki tool call read or changed, from its result.
  const wiki = new Map(out.filter((x) => x.kind === 'tool_use' && (isWikiEdit(x.name) || isWikiRead(x.name))).map((x) => [x.id, x]));
  if (wiki.size) {
    for (const x of out) {
      if (x.kind !== 'tool_result' || !wiki.has(x.id) || x.isError) continue;
      const p = wikiResultPath(x.text);
      if (p) wiki.get(x.id).wikiPath = p;
    }
  }
  return { file, cwd, sessionId, records: out };
}

// The subagent transcripts that belong to a session file.
export function subagentFiles(sessionFile) {
  if (isCodexRollout(sessionFile)) return []; // Codex subagent threads are separate rollouts
  if (isGrokSession(sessionFile)) return []; // Grok subagent tool calls are not read yet
  if (isAgySession(sessionFile)) return agySubagentFiles(sessionFile); // child conversations
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith('.jsonl')).map((n) => path.join(dir, n)).sort();
}

// The session file a subagent transcript belongs to.
export function parentSessionOf(file) {
  const m = file.match(/^(.*)\/subagents\/[^/]+\.jsonl$/);
  return m ? m[1] + '.jsonl' : file;
}

// Load a whole session: main transcript merged with its subagents' tool actions, ordered by time.
// Subagent records are tagged sub:true; their text is dropped (the report reaches the main
// transcript as the Agent tool's result), only their tool calls are kept.
export function loadSession(sessionFile, { relayPrompts = null } = {}) {
  const main = parseTranscript(sessionFile, { relayPrompts });
  const records = main.records.map((r, i) => ({ ...r, seq: i }));
  let seq = records.length;
  // Copies the live hook kept at each prompt and reply of this session, read as snapshots
  // (filecopies.mjs, December 17, 2026).
  if (main.sessionId) for (const r of turnSnapshots(main.sessionId)) records.push({ ...r, seq: seq++ });
  for (const sf of subagentFiles(sessionFile)) {
    const sub = parseTranscript(sf, { sidechain: true });
    for (const r of sub.records) {
      if (r.kind === 'tool_use' || r.kind === 'tool_result' || r.kind === 'snapshot') records.push({ ...r, sub: true, seq: seq++ });
    }
  }
  records.sort((a, b) => {
    const ta = a.t ? Date.parse(a.t) : 0;
    const tb = b.t ? Date.parse(b.t) : 0;
    return ta - tb || a.seq - b.seq;
  });
  return { file: sessionFile, cwd: main.cwd, sessionId: main.sessionId, records, ...(main.parentThread ? { parentThread: main.parentThread } : {}) };
}

// What an AI Bash command does to `absPath` (rules in shell.mjs):
//   null                         - it does not write this file (reads and mentions included)
//   {write: {content, append}}   - it writes this path; content is known when computable
//   {write: null, maybe: true}   - it runs a script or write we cannot resolve and names the
//                                  file, so it may have written it (never counts as producing)
const shellCache = new Map();
export function shellTouch(rec, absPath) {
  if (rec.kind !== 'tool_use' || rec.name !== 'Bash') return null;
  const cmd = rec.input?.command;
  if (typeof cmd !== 'string') return null;
  const named = cmd.includes(path.basename(absPath));
  const key = (rec.cwd || '') + '\0' + cmd;
  let r = shellCache.get(key);
  if (!r) {
    r = shellWrites(cmd, rec.cwd || '/');
    if (shellCache.size > 5000) shellCache.clear();
    shellCache.set(key, r);
  }
  if (named) {
    const w = r.writes.filter((x) => x.path === absPath);
    if (w.length) return { write: w[w.length - 1], maybe: false };
    if (r.opaque) return { write: null, maybe: true };
  }
  // A command that may rewrite any file in the tree (a formatter, a git operation, a commit that
  // runs hooks) counts for every file, named or not (December 17, 2026).
  if (r.broad) return { write: null, maybe: true, broad: true };
  return null;
}

// Absolute file paths a tool_use touches with a file-writing tool (including Nimbalyst wiki edits).
export function editedPath(rec) {
  if (rec.kind !== 'tool_use') return null;
  if (isWikiEdit(rec.name)) return rec.wikiPath || null;
  if (!FILE_TOOLS.has(rec.name)) return null;
  return rec.input.file_path || rec.input.notebook_path || null;
}

// The file a wiki tool call read, if it was a read that succeeded.
export function wikiReadPath(rec) {
  return rec.kind === 'tool_use' && isWikiRead(rec.name) ? rec.wikiPath || null : null;
}
