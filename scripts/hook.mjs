#!/usr/bin/env node
// didthework live recording hook for Claude Code, Codex and Grok Build (SessionStart,
// UserPromptSubmit, Stop, PostToolUse on file-writing tools: Write, Edit, MultiEdit, NotebookEdit
// in Claude Code, apply_patch in Codex, write and search_replace in Grok Build, and on connector
// (MCP) tools in Claude Code). Records a salted hash of each event in a hash chain under
// $DTW_HOME/live/ and hands sending to a detached background process.
// On Bash (PostToolUse) it records nothing in the chain: it keeps a local snapshot of the text of
// Office files the command wrote or showed changed (officesnap.mjs).
// At UserPromptSubmit and Stop it also takes a working-tree checkpoint (checkpoint.mjs): a copy of
// each changed file of the git working tree, kept inside the repository's own git folder. A keyed
// hash of what the checkpoint lists is the `ref` of the prompt or response record written then.
//
// Rules: print nothing (UserPromptSubmit stdout would reach the model), never block, always exit 0,
// do nothing at all when the person is not registered or has turned recording off.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDirectly } from './lib/main.mjs';
import { sessionNote } from './lib/onboard.mjs';
import {
  liveEnabled, readConfigQuiet, recordingKey, contentHash, promptCanon, responseCanon, toolCanon, isConnectorTool, appendRecord, readSent, readHead, spawnSender, noteGap, SESSION_ID_RE, MAX_FILE_BYTES,
} from './lib/live.mjs';
import { patchFileRefs, saveVersion, insideFolder, pruneVersions, OFFICE_KEEP_DAYS } from './lib/codex.mjs';
import { GROK_FILE_TOOLS } from './lib/grok.mjs';
import { snapshotAfterShell, snapDir } from './lib/officesnap.mjs';
import { takeCheckpoint, pruneCheckpoints } from './lib/checkpoint.mjs';
import { keepEditCopy, rememberPath, copyTurn } from './lib/filecopies.mjs';

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', ...GROK_FILE_TOOLS]);
// Claude Code edits whose file is copied after the edit (filecopies.mjs, December 17, 2026).
const CC_COPY_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const SENDER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'live-send.mjs');

// The last assistant text in a transcript, read from its tail. Fallback for Stop when the hook
// input has no last_assistant_message.
export function lastAssistantText(transcriptPath) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"assistant"')) continue;
      let r;
      try {
        r = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (r.type !== 'assistant' || r.isSidechain) continue;
      const c = r.message?.content;
      const texts = (Array.isArray(c) ? c : []).filter((b) => b.type === 'text' && b.text).map((b) => b.text);
      if (texts.length) return texts.join('\n\n');
    }
  } catch {
    // unreadable
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return '';
}

export function eventFor(input, salt) {
  const ev = input.hook_event_name;
  if (ev === 'SessionStart') return { type: 'session_start', sha256: contentHash(salt, String(input.source || '')) };
  if (ev === 'UserPromptSubmit') return { type: 'prompt', sha256: contentHash(salt, promptCanon(input.prompt)) };
  if (ev === 'Stop') {
    // Grok Build fires Stop again when it shuts down, with no reply: nothing new to record
    if (typeof input.last_assistant_message !== 'string' && input.reason === 'shutdown') return null;
    const text = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : lastAssistantText(input.transcript_path);
    return { type: 'response', sha256: contentHash(salt, responseCanon(text)) };
  }
  if (ev === 'PostToolUse' && FILE_TOOLS.has(input.tool_name)) {
    const f = input.tool_input?.file_path || input.tool_input?.notebook_path;
    if (typeof f !== 'string' || !f) return null;
    const abs = path.resolve(input.cwd || '/', f);
    const ref = typeof input.tool_use_id === 'string' && REF_RE.test(input.tool_use_id) ? input.tool_use_id : '';
    return fileEvent(abs, ref, salt);
  }
  // A connector call (Google Docs, Slack, Microsoft 365 and any other MCP server): a salted hash
  // of the tool name and its input, so a stamp of an artifact in an outside app can be checked
  // against the record. Reads are recorded too; the hook cannot tell which document a call names.
  if (ev === 'PostToolUse' && isConnectorTool(input.tool_name)) {
    const ref = typeof input.tool_use_id === 'string' && REF_RE.test(input.tool_use_id) ? input.tool_use_id : '';
    if (!ref) return null;
    return { type: 'tool', sha256: contentHash(salt, toolCanon(input.tool_name, input.tool_input)), ref };
  }
  return null;
}

const REF_RE = /^[A-Za-z0-9_-]{1,100}$/;

function readForHash(abs) {
  try {
    const st = fs.statSync(abs);
    return st.size <= MAX_FILE_BYTES ? fs.readFileSync(abs) : `too-large:${st.size}`;
  } catch {
    return 'missing';
  }
}

function fileEvent(abs, ref, salt, data = readForHash(abs)) {
  return { type: 'file', sha256: contentHash(salt, data), ref, pathHash: contentHash(salt, abs) };
}

// All records for one hook call. Codex's apply_patch can change several files in one call: one
// file record per file, each with the tool id the Codex reader gives that file's edit. Codex
// keeps no pre-edit content, so a local copy of each edited file is kept too (codex.mjs,
// "local file versions"); it never leaves the machine.
export function eventsFor(input, salt) {
  if (input.hook_event_name === 'PostToolUse' && input.tool_name === 'apply_patch') {
    const patch = typeof input.tool_input === 'string' ? input.tool_input : input.tool_input?.command ?? input.tool_input?.input ?? input.tool_input?.patch;
    if (typeof patch !== 'string' || typeof input.tool_use_id !== 'string') return [];
    return patchFileRefs(input.tool_use_id, patch, input.cwd || '/')
      .filter((f) => REF_RE.test(f.ref))
      .map((f) => {
        const data = readForHash(f.abs);
        // Only a file inside the session's working folder is copied (December 7, 2026).
        if (Buffer.isBuffer(data) && insideFolder(input.cwd, f.abs)) {
          saveVersion(String(input.session_id || ''), f.ref, data);
          rememberPath(String(input.session_id || ''), f.abs, data);
        }
        return fileEvent(f.abs, f.ref, salt, data);
      });
  }
  // Claude Code often leaves the content before an Edit out of its transcript: keep the file as it
  // is after the edit, read once for both the hash and the copy (filecopies.mjs, option A).
  if (input.hook_event_name === 'PostToolUse' && CC_COPY_TOOLS.has(input.tool_name)) {
    const f = input.tool_input?.file_path;
    if (typeof f !== 'string' || !f) return [];
    const abs = path.resolve(input.cwd || '/', f);
    const ref = typeof input.tool_use_id === 'string' && REF_RE.test(input.tool_use_id) ? input.tool_use_id : '';
    const data = readForHash(abs);
    if (ref) keepEditCopy(input, data);
    return [fileEvent(abs, ref, salt, data)];
  }
  const one = eventFor(input, salt);
  // Grok Build keeps no pre-edit content either: keep the file as it is after the edit, on this
  // machine only, so the reader can undo the edit and see hand edits made before it.
  if (one && one.ref && input.hook_event_name === 'PostToolUse' && GROK_FILE_TOOLS.has(input.tool_name)) {
    const f = input.tool_input?.file_path;
    const abs = typeof f === 'string' ? path.resolve(input.cwd || '/', f) : null;
    const data = abs ? readForHash(abs) : null;
    // As for Codex, only a file inside the session's working folder is copied.
    if (Buffer.isBuffer(data) && insideFolder(input.cwd, abs)) {
      saveVersion(String(input.session_id || ''), one.ref, data);
      rememberPath(String(input.session_id || ''), abs, data);
    }
  }
  return one ? [one] : [];
}

export async function handle(raw) {
  const cfg = readConfigQuiet();
  let cp = null;
  if (!liveEnabled(cfg)) return 'off';
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return 'bad-input';
  }
  const sid = input?.session_id;
  if (typeof sid !== 'string' || !SESSION_ID_RE.test(sid)) return 'no-session';
  // Old copies of files Codex edited are deleted at session start (December 7, 2026). It reads one
  // folder listing, and nothing it does can fail the hook.
  if (input.hook_event_name === 'SessionStart') {
    try {
      pruneVersions();
      pruneVersions(Date.now(), snapDir(), OFFICE_KEEP_DAYS);
      pruneCheckpoints();
    } catch {
      // never fail the session
    }
  }
  // Turn boundaries (December 17, 2026). A working-tree checkpoint covers the files git sees
  // (checkpoint.mjs); the files this session's agent edited that it does not cover (outside a git
  // working tree, ignored by git, or too large for it) get a turn copy (filecopies.mjs). Both are
  // taken before the event is recorded, so a prompt's copies are done before the agent can write
  // anything. Kept on this machine only.
  if (input.hook_event_name === 'UserPromptSubmit' || input.hook_event_name === 'Stop') {
    try {
      // `dtw checkpoints off` (or DTW_CHECKPOINTS=0) turns them off. The checkpoint gives up after
      // 1.5 seconds, so the chain record below is always written.
      // Grok Build's second Stop at shutdown writes no chain record, so it takes no checkpoint.
      const shutdown = input.hook_event_name === 'Stop' && typeof input.last_assistant_message !== 'string' && input.reason === 'shutdown';
      if (!shutdown && process.env.DTW_CHECKPOINTS !== '0' && cfg.checkpoints !== false) cp = takeCheckpoint(input, Date.now(), { key: recordingKey(sid) });
    } catch {
      // never fail the session
    }
    try {
      copyTurn(input, new Date(), { checkpoint: cp });
    } catch {
      // never fail the session
    }
  }
  // Office files a shell command wrote or showed changed: their text is kept on this machine
  // (officesnap.mjs, December 17, 2026). Nothing about it is recorded in the live chain.
  if (input.hook_event_name === 'PostToolUse' && input.tool_name === 'Bash') {
    try {
      return snapshotAfterShell(input).length ? 'office' : 'ignored';
    } catch {
      return 'ignored';
    }
  }
  let evs;
  try {
    // The session's own key (December 7, 2026): a session that starts now does not share hashes
    // with any other session, and one already under way keeps the key its log began with.
    evs = eventsFor(input, recordingKey(sid));
  } catch {
    noteGap(sid, `could not hash a ${input.hook_event_name} event`);
    return 'gap';
  }
  if (!evs.length) return 'ignored';
  // The checkpoint taken at this prompt or reply is tied to the chain: its keyed hash is the
  // record's ref (checkpoint.mjs manifestHash), so it cannot be added or changed afterwards.
  if (cp?.mh && evs.length === 1 && (evs[0].type === 'prompt' || evs[0].type === 'response') && !evs[0].ref) evs[0].ref = cp.mh;
  for (const ev of evs) if (!appendRecord(sid, ev)) return 'gap';
  if (process.env.DTW_LIVE_NO_SEND !== '1' && readSent(sid) < readHead(sid).seq) await spawnSender(SENDER);
  return 'recorded';
}

// At session start, at most one short note for the agent: set didthework up, or update it
// (onboard.mjs). This is the only time the hook prints anything, and only in that event, whose
// output Claude Code adds to the session's context.
export function sessionStartOutput(raw) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return '';
  }
  if (input?.hook_event_name !== 'SessionStart' || process.env.DTW_LIVE === '0') return '';
  const codex = typeof input.transcript_path === 'string' && input.transcript_path.includes(`${path.sep}.codex${path.sep}`);
  const note = sessionNote(readConfigQuiet(), { codex });
  return note ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: note } }) : '';
}

async function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  try {
    const out = sessionStartOutput(raw);
    if (out) process.stdout.write(out + '\n');
  } catch {
    // never fail the session
  }
  try {
    await handle(raw);
  } catch {
    // never fail the session
  }
}

if (runDirectly(import.meta.url)) {
  main().finally(() => process.exit(0));
}
