// Working-tree checkpoints (decided by Karl Wirth, December 17, 2026). Code a person types in
// their own editor used to earn nothing unless the agent later read or edited that file. At each
// turn boundary (the person's prompt, and the agent's Stop) the hook now notes which files of the
// git working tree differ from HEAD and keeps a copy of each one that changed since the checkpoint
// before. A file that differs between the agent's Stop and the person's next prompt changed while
// no agent tool was running: positive evidence of a change made outside the agent, also in a file
// the agent never wrote.
//
// Everything stays on this machine: $DTW_HOME/live/checkpoints/<session>/ (mode 600, deleted 90
// days after the session's last checkpoint, like the Codex file copies). Nothing about a checkpoint
// is recorded in the live chain and nothing reaches the server.
//
// Not copied: a file over CP_MAX_BYTES, a binary file, a file whose name looks like a secret, and a
// file git ignores. With more than CP_MAX_FILES changed files the checkpoint is marked partial and
// says nothing about the files it left out.
//
// At stamp time (checkpointRecords) a change between a Stop and the next prompt is the person's
// unless something says otherwise, in which case it is credited to nobody:
//   - HEAD moved in between (a checkout, a pull, a rebase), or the file went back to exactly its
//     committed content (a restore or a stash);
//   - the agent started a background command in the turn that ended at that Stop;
//   - more words were added than anyone types in that time (appwriting.mjs typedInTime).
// The tracker's own rules still apply on top (an agent shell command that may have written the
// file, a write by another session, formatting-only changes, other authors' lines).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { typedInTime, addedTokens, wordCount } from './appwriting.mjs';

export const CP_MAX_BYTES = 512 * 1024;
export const CP_MAX_FILES = 300;
const GIT_TIMEOUT_MS = 2500;
const SAFE = /^[A-Za-z0-9_-]{1,100}$/;
// Also used by filecopies.mjs, so both kinds of turn copy skip the same names.
export const SECRET = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?(\.[a-z]+)?)$|\.(pem|key|p12|pfx|keystore|jks)$/i;

export function checkpointDir() {
  return path.join(process.env.DTW_HOME || path.join(os.homedir(), '.didthework'), 'live', 'checkpoints');
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const sameState = (a, b) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

// Called by the hook at UserPromptSubmit and Stop. Returns the checkpoint it stored, or null when
// the session's folder is not in a git repository or anything fails (the hook never blocks).
export function takeCheckpoint(input, now = Date.now()) {
  const ev = input?.hook_event_name === 'UserPromptSubmit' ? 'prompt' : input?.hook_event_name === 'Stop' ? 'stop' : null;
  const sid = String(input?.session_id || '');
  const cwd = typeof input?.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : null;
  if (!ev || !cwd || !SAFE.test(sid)) return null;
  let root;
  let head = '';
  let status;
  try {
    root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    if (!root) return null;
    try {
      head = git(root, ['rev-parse', '--verify', '-q', 'HEAD']).trim();
    } catch {
      head = ''; // no commit yet
    }
    status = git(root, ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  } catch {
    return null;
  }
  const dir = path.join(checkpointDir(), sid);
  const index = readJson(path.join(dir, 'index.json'), { n: 0, stat: {}, last: null });
  const entries = status.split('\x00').filter((e) => e.length > 3).map((e) => ({ code: e.slice(0, 2), rel: e.slice(3) }));
  const partial = entries.length > CP_MAX_FILES;
  const files = {};
  const skipped = [];
  const blobs = [];
  const stat = {};
  for (const { code, rel } of entries.slice(0, CP_MAX_FILES)) {
    const abs = path.join(root, rel);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      if (code.includes('D')) files[rel] = 'gone';
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > CP_MAX_BYTES || SECRET.test(rel)) {
      skipped.push(rel);
      continue;
    }
    const known = index.stat?.[rel];
    if (known && known.mtime === st.mtimeMs && known.size === st.size) {
      stat[rel] = known;
      if (known.hash) files[rel] = known.hash;
      else skipped.push(rel);
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      skipped.push(rel);
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) {
      stat[rel] = { mtime: st.mtimeMs, size: st.size, hash: '' };
      skipped.push(rel);
      continue;
    }
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    stat[rel] = { mtime: st.mtimeMs, size: st.size, hash };
    files[rel] = hash;
    blobs.push({ hash, buf });
  }
  const last = index.last;
  const same = !!last && last.head === head && last.root === root && !partial && !last.partial && !skipped.length && !(last.skipped || []).length && sameState(last.files, files);
  const n = (index.n || 0) + 1;
  const cp = { v: 1, n, t: new Date(now).toISOString(), ev, root, head, ...(same ? { same: true } : { files, ...(skipped.length ? { skipped } : {}), ...(partial ? { partial: true } : {}) }) };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const b of blobs) {
      const f = path.join(dir, `b-${b.hash}`);
      if (!fs.existsSync(f)) fs.writeFileSync(f, b.buf, { mode: 0o600 });
    }
    fs.writeFileSync(path.join(dir, `${String(n).padStart(6, '0')}.json`), JSON.stringify(cp), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ n, stat, last: { head, root, files, skipped, partial } }), { mode: 0o600 });
  } catch {
    return null;
  }
  return cp;
}

// ---------- stamp time ----------

function realish(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// The checkpoints taken in `root`, by session: Map session id -> [checkpoint], oldest first, with
// `same` checkpoints filled in from the one before. Sessions whose folder was last written before
// `fromMs` are not read.
export function loadCheckpoints(root, fromMs = 0) {
  const out = new Map();
  const want = realish(root);
  let names = [];
  try {
    names = fs.readdirSync(checkpointDir());
  } catch {
    return out;
  }
  for (const sid of names) {
    if (!SAFE.test(sid)) continue;
    const dir = path.join(checkpointDir(), sid);
    let ents;
    try {
      if (fs.statSync(dir).mtimeMs < fromMs) continue;
      ents = fs.readdirSync(dir).filter((e) => /^\d{6,}\.json$/.test(e)).sort();
    } catch {
      continue;
    }
    const list = [];
    let prev = null;
    for (const e of ents) {
      const cp = readJson(path.join(dir, e), null);
      if (!cp || typeof cp.t !== 'string' || typeof cp.root !== 'string') {
        prev = null;
        continue;
      }
      if (cp.same) {
        // A gap in the numbering means the checkpoint this one refers to is missing.
        if (!prev || prev.n !== cp.n - 1) {
          prev = null;
          continue;
        }
        cp.files = prev.files;
        cp.skipped = prev.skipped;
        cp.partial = prev.partial;
      }
      cp.files = cp.files && typeof cp.files === 'object' ? cp.files : {};
      cp.dir = dir;
      prev = cp;
      if (realish(cp.root) === want) list.push(cp);
    }
    if (list.length) out.set(sid, list);
  }
  return out;
}

// The content of `abs` at a checkpoint: a string, or undefined when the checkpoint does not say.
// A file the checkpoint does not list was the same as at HEAD then (showFile reads it from git).
function stateAt(cp, abs, showFile, cache) {
  const rel = path.relative(realish(cp.root), realish(abs)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return undefined;
  const h = cp.files[rel];
  if (h === 'gone') return '';
  if (typeof h === 'string') {
    if (!/^[0-9a-f]{64}$/.test(h)) return undefined;
    try {
      return fs.readFileSync(path.join(cp.dir, `b-${h}`), 'utf8');
    } catch {
      return undefined;
    }
  }
  if (cp.partial || (cp.skipped || []).includes(rel)) return undefined;
  if (!cp.head) return '';
  const k = `${cp.head}\0${rel}`;
  if (!cache.has(k)) cache.set(k, showFile(cp.head, abs));
  return cache.get(k);
}

// Records to merge into each session's stream: Map session id -> [{kind: 'checkpoint', t, path,
// content, by}], one for every checkpoint at which a file of `files` was seen with content that
// differs from the checkpoint before, plus the one before it. `by` is set on a prompt checkpoint
// that directly follows a Stop of the same session: 'person' when the change between the two is
// the person's by the rules above, 'unknown' when it is credited to nobody.
// fileFrom: Map absPath -> start (ms) of that file's window; toMs: end of the window.
// sessions: the loaded sessions, to see background commands; showFile(rev, abs) reads git.
export function checkpointRecords(bysession, files, { fileFrom = null, fromMs = 0, toMs = Infinity, sessions = [], showFile }) {
  const out = new Map();
  const cache = new Map();
  for (const [sid, list] of bysession) {
    const recs = [];
    const session = sessions.find((s) => s.sessionId === sid);
    const background = (a, b) => !!session?.records.some((r) => r.kind === 'tool_use' && r.name === 'Bash' && r.input?.run_in_background && Date.parse(r.t) > a && Date.parse(r.t) <= b);
    for (const f of files) {
      const abs = path.resolve(f);
      const start = fileFrom?.get(abs) ?? fromMs;
      let prev = null; // {cp, content, sent}
      let turnStart = 0;
      for (const cp of list) {
        const t = Date.parse(cp.t);
        if (!(t >= start) || t > toMs) {
          prev = null;
          continue;
        }
        const content = stateAt(cp, abs, showFile, cache);
        if (content === undefined) {
          prev = null;
          continue;
        }
        const cur = { cp, content, sent: false };
        if (prev && prev.content !== content) {
          if (!prev.sent) recs.push({ kind: 'checkpoint', t: prev.cp.t, path: abs, content: prev.content, by: null });
          let by = null;
          if (cp.ev === 'prompt' && prev.cp.ev === 'stop' && prev.cp.n === cp.n - 1) {
            const committed = cp.head ? showFile(cp.head, abs) : '';
            const words = addedTokens(prev.content, content).reduce((s, run) => s + wordCount(run), 0);
            by = prev.cp.head !== cp.head || content === committed || background(turnStart, Date.parse(prev.cp.t)) || !typedInTime(words, t - Date.parse(prev.cp.t)) ? 'unknown' : 'person';
          }
          recs.push({ kind: 'checkpoint', t: cp.t, path: abs, content, by });
          cur.sent = true;
        } else if (prev) cur.sent = prev.sent;
        if (cp.ev === 'prompt') turnStart = t;
        prev = cur;
      }
    }
    if (recs.length) out.set(sid, recs.sort((a, b) => Date.parse(a.t) - Date.parse(b.t)));
  }
  return out;
}

// The times at which a session's checkpoints show a hand change of one of the files (`by` person),
// so a session in which the person only typed still counts as one that produced the change.
export function handTouches(records) {
  const out = new Map();
  for (const [sid, recs] of records) {
    const hits = recs.filter((r) => r.by === 'person').map((r) => ({ kind: 'checkpoint', t: r.t, path: r.path }));
    if (hits.length) out.set(sid, hits);
  }
  return out;
}
