// Local file copies for Claude Code edits and at turn boundaries (decided by Karl Wirth,
// December 17, 2026; nimbalyst-local/assessments/2026-12-17-local-markdown.md, options A and B).
//
// A. After every Claude Code Write, Edit or MultiEdit the live hook keeps the file as it is after
//    the edit, as it already did for Codex and Grok Build (codex.mjs saveVersion). Claude Code
//    leaves the pre-edit content (originalFile) out of most Edit results of larger files, so a hand
//    edit made before such an Edit could not be seen and became "unknown". The reader now undoes
//    the edit on the kept copy to get the content just before it (fillOriginalFile).
// B. At each prompt (UserPromptSubmit) and at the end of each reply (Stop), the hook keeps a copy of
//    every file this session's agent edited that the working-tree checkpoint taken at the same
//    moment does not cover (checkpoint.mjs: it covers what git sees), when it changed since the last
//    copy: files outside a git working tree, files git ignores (such as a folder listed in
//    .git/info/exclude), and files over the checkpoint's size limit. The reader turns them into
//    snapshot records (turnSnapshots), the same shape as Claude Code's file-history snapshots, so
//    hand edits are seen turn by turn instead of only as a net difference, and a change made after
//    an agent script is told apart from the script's own write. Files git sees get the same from
//    the checkpoints, which doc stamps read too (dtw.mjs).
//
// Everything stays on this machine under $DTW_HOME/live/files/<session>/ (mode 700/600), only for
// files inside the session's working folder, and is deleted with the session's other copies 7
// days after its newest file (codex.mjs pruneVersions). Nothing here reaches the server.
//
// Layout of a session folder (beside the per-edit copies named by tool id):
//   paths/<h>     one per file the agent edited: {"abs": "...", "h": "<sha256 of the last copy>"}
//                 (h = sha256 of the path; one file per path, so parallel hooks never race)
//   turn-<t>-<r>  a turn copy (raw bytes)
//   turns.jsonl   one line per turn copy: {"t": ISO time, "path": abs, "ref": "turn-...", "at": "prompt"|"stop"}
//
// Only node built-ins, codex.mjs and checkpoint.mjs are imported; the hook loads them anyway.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { versionsDir, saveVersion, readVersion, insideFolder } from './codex.mjs';
import { SECRET, CP_MAX_BYTES, hasSecretText } from './checkpoint.mjs';

const SAFE = /^[A-Za-z0-9_-]{1,100}$/;
// A turn copy reads every tracked file at each prompt and reply, so both are bounded to keep the
// hook fast: the most recently edited files, and files of ordinary document or source size.
export const TURN_MAX_PATHS = 200;
export const TURN_MAX_BYTES = 5 * 1024 * 1024;

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const sessionDir = (sid) => path.join(versionsDir(), sid);

function writePrivate(file, data, flag = 'w') {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, data, { mode: 0o600, flag });
}

// Remember that the agent edited `abs`, with the bytes it holds now, so turn copies cover it and
// do not copy it again unless it changes. Never throws.
export function rememberPath(sid, abs, data) {
  if (!SAFE.test(String(sid)) || typeof abs !== 'string' || !Buffer.isBuffer(data)) return false;
  try {
    writePrivate(path.join(sessionDir(sid), 'paths', sha(abs)), JSON.stringify({ abs, h: sha(data) }));
    return true;
  } catch {
    return false;
  }
}

// Option A, in the hook: the copy after a Claude Code edit, kept under its tool id, and the path
// remembered for turn copies. Only for a file inside the session's working folder.
export function keepEditCopy(input, data) {
  const sid = String(input?.session_id || '');
  const ref = input?.tool_use_id;
  const f = input?.tool_input?.file_path;
  if (!Buffer.isBuffer(data) || typeof f !== 'string' || typeof ref !== 'string' || !SAFE.test(ref)) return false;
  const abs = path.resolve(input.cwd || '/', f);
  // no copy of a file whose name or text looks like a secret (checkpoint.mjs)
  if (!insideFolder(input.cwd, abs) || SECRET.test(abs) || hasSecretText(data)) return false;
  const ok = saveVersion(sid, ref, data);
  rememberPath(sid, abs, data);
  return ok;
}

// The files this session's agent edited, most recently edited first: [{abs, h, file}].
function trackedPaths(sid) {
  const dir = path.join(sessionDir(sid), 'paths');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const file = path.join(dir, n);
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof j.abs === 'string') out.push({ abs: j.abs, h: j.h, file, m: fs.statSync(file).mtimeMs });
    } catch {
      // unreadable entry: skip
    }
  }
  return out.sort((a, b) => b.m - a.m).slice(0, TURN_MAX_PATHS);
}

// Of `paths`, the ones git sees in the working tree at `root`: tracked, or untracked and not
// ignored. These are the files a working-tree checkpoint covers (checkpoint.mjs). Empty on any
// failure, so a file is copied here rather than missed.
export function gitSees(root, paths) {
  const rels = new Map();
  for (const abs of paths) {
    const rel = path.relative(root, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) rels.set(rel.split(path.sep).join('/'), abs);
  }
  if (!rels.size) return new Set();
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...rels.keys()], { cwd: root, encoding: 'utf8', timeout: 2500, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.split('\x00').filter(Boolean).map((r) => rels.get(r)).filter(Boolean));
  } catch {
    return new Set();
  }
}

// The git working tree that covers `abs` for checkpoints, or null: the file must be one git sees.
export function gitRootFor(abs) {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: path.dirname(abs), encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!root) return null;
    const real = fs.realpathSync(root);
    let file = abs;
    try {
      file = fs.realpathSync(abs);
    } catch {
      // not there now
    }
    return gitSees(real, [file]).size ? real : null;
  } catch {
    return null;
  }
}

// Option B, in the hook at UserPromptSubmit and Stop: copy each tracked file that changed since
// its last copy, unless `checkpoint` (the working-tree checkpoint just taken, or null) covers it.
// Returns the number of copies made. Never throws.
export function copyTurn(input, now = new Date(), { checkpoint = null } = {}) {
  const sid = String(input?.session_id || '');
  if (!SAFE.test(sid)) return 0;
  const at = input.hook_event_name === 'Stop' ? 'stop' : 'prompt';
  const list = trackedPaths(sid).filter((p) => !SECRET.test(p.abs) && (!input.cwd || insideFolder(input.cwd, p.abs)));
  // Files the checkpoint covers: git sees them, and they are within its size limit.
  let covered = new Set();
  if (checkpoint && typeof checkpoint.root === 'string') {
    let root = checkpoint.root;
    try {
      root = fs.realpathSync(root);
    } catch {
      // keep it as given
    }
    const real = new Map(list.map((p) => {
      try {
        return [fs.realpathSync(p.abs), p.abs];
      } catch {
        return [p.abs, p.abs];
      }
    }));
    covered = new Set([...gitSees(root, [...real.keys()])].map((r) => real.get(r)));
  }
  let n = 0;
  for (const p of list) {
    try {
      const st = fs.statSync(p.abs);
      if (!st.isFile() || st.size > TURN_MAX_BYTES) continue;
      if (covered.has(p.abs) && st.size <= CP_MAX_BYTES) continue;
      const data = fs.readFileSync(p.abs);
      if (data.subarray(0, 8000).includes(0) || hasSecretText(data)) continue; // binary, or holds a key
      const h = sha(data);
      if (h === p.h) continue;
      const ref = `turn-${now.getTime()}-${crypto.randomBytes(4).toString('hex')}`;
      if (!saveVersion(sid, ref, data)) continue;
      fs.appendFileSync(path.join(sessionDir(sid), 'turns.jsonl'), JSON.stringify({ t: now.toISOString(), path: p.abs, ref, at }) + '\n', { mode: 0o600 });
      writePrivate(p.file, JSON.stringify({ abs: p.abs, h }));
      n++;
    } catch {
      // gone, unreadable, or the folder cannot be written: nothing to copy
    }
  }
  return n;
}

// ---------- reader ----------

// The turn copies of a session as snapshot records ({kind:'snapshot', t, path, backup}), which the
// evidence builder reads like Claude Code's file-history snapshots.
export function turnSnapshots(sid) {
  if (!SAFE.test(String(sid))) return [];
  let raw;
  try {
    raw = fs.readFileSync(path.join(sessionDir(sid), 'turns.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (typeof j.path !== 'string' || !SAFE.test(String(j.ref)) || Number.isNaN(Date.parse(j.t))) continue;
      out.push({ kind: 'snapshot', t: j.t, path: j.path, backup: path.join(sessionDir(sid), j.ref), turnCopy: j.at === 'stop' ? 'stop' : 'prompt' });
    } catch {
      // partial line
    }
  }
  return out;
}

// The content before a Claude Code Edit or MultiEdit, from the copy the hook kept after it. Only
// when the edits undo to exactly one answer: each old_string must occur once in the content before
// its edit (as Claude Code requires), and applying the edits again must give the copy back. Returns
// null otherwise (replace_all, an empty new_string, an ambiguous place, or no copy).
export function contentBefore(sid, use) {
  const edits = use?.name === 'Edit' ? [use.input || {}] : use?.name === 'MultiEdit' ? use.input?.edits : null;
  if (!Array.isArray(edits) || !edits.length) return null;
  if (edits.some((e) => !e || e.replace_all || typeof e.old_string !== 'string' || !e.old_string || typeof e.new_string !== 'string' || !e.new_string)) return null;
  const after = readVersion(sid, use.id);
  if (after === null) return null;
  let s = after;
  for (const e of [...edits].reverse()) {
    const i = s.indexOf(e.new_string);
    if (i === -1 || s.indexOf(e.new_string, i + 1) !== -1) return null; // missing or ambiguous
    s = s.slice(0, i) + e.old_string + s.slice(i + e.new_string.length);
  }
  let fwd = s;
  for (const e of edits) {
    const i = fwd.indexOf(e.old_string);
    if (i === -1 || fwd.indexOf(e.old_string, i + 1) !== -1) return null;
    fwd = fwd.slice(0, i) + e.new_string + fwd.slice(i + e.old_string.length);
  }
  return fwd === after ? s : null;
}

// Fill in originalFile on the results of a Claude Code session's Edit and MultiEdit calls that
// lack it, from the hook's copies. Changes the records in place; returns how many were filled.
export function fillOriginalFile(sid, records) {
  if (!SAFE.test(String(sid))) return 0;
  const uses = new Map();
  for (const r of records) if (r.kind === 'tool_use' && (r.name === 'Edit' || r.name === 'MultiEdit')) uses.set(r.id, r);
  if (!uses.size) return 0;
  let n = 0;
  for (const r of records) {
    if (r.kind !== 'tool_result' || r.isError || !uses.has(r.id)) continue;
    if (typeof r.result?.originalFile === 'string') continue;
    if (/^<tool_use_error>/.test(r.text || '')) continue;
    const before = contentBefore(sid, uses.get(r.id));
    if (before === null) continue;
    r.result = { ...(r.result || {}), originalFile: before, originalFromCopy: true };
    n++;
  }
  return n;
}
