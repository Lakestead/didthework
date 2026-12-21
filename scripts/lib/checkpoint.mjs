// Working-tree checkpoints (decided by Karl Wirth, December 17, 2026). Code a person types in
// their own editor used to earn nothing unless the agent later read or edited that file. At each
// turn boundary (the person's prompt, and the agent's Stop) the hook now notes which files of the
// git working tree differ from HEAD and keeps a copy of each one that changed since the checkpoint
// before. A file that differs between the agent's Stop and the person's next prompt changed while
// no agent tool was running: positive evidence of a change made outside the agent, also in a file
// the agent never wrote.
//
// What is kept (plugin 0.28.0, decided by Karl Wirth, December 20, 2026): no readable code. For
// each changed file the checkpoint keeps a fingerprint: for every clause of every line, 8 bytes
// of a keyed hash of it (HMAC-SHA256 with the session's key), its word count and its length. At stamp time the file as it
// stood at a checkpoint is rebuilt from lines whose text is known from somewhere else (the commit
// or document being stamped, the git history, and what the session's own record holds); a line
// whose text is known from nowhere is stood in for by made-up words of the same size. So Writing
// credit in the final text is by whole clauses: a clause the person typed that something later
// changed, with no record of how it read before, earns nothing there, while its size still
// counts as an edit.
// Before this, 0.25.0 to 0.27.0 kept a full copy of each changed file.
//
// Where: inside the repository's own git folder, <git common dir>/didthework/checkpoints/<session>.jsonl,
// mode 600, deleted CP_KEEP_DAYS days after the session's last checkpoint, and the oldest sessions
// first when a repository's fingerprints pass CP_CAP_BYTES. $DTW_HOME/live/checkpoint-repos.json
// lists the repositories that hold them, so `dtw checkpoints purge` can delete them all.
//
// The hash chain (0.28.0): each checkpoint has a keyed hash of what it lists (manifestHash), which
// the hook stores as the `ref` of the prompt or response record it writes at the same moment. At
// stamp time a checkpoint whose hash is not in the session's intact chain is not read, so a
// checkpoint cannot be added or changed after the fact.
//
// Not fingerprinted: a file over CP_MAX_BYTES, a binary file, a file whose name looks like a
// secret, and a file git ignores. With more than CP_MAX_FILES changed files the checkpoint is
// marked partial and says nothing about the files it left out. A checkpoint that takes longer
// than CP_BUDGET_MS is given up, so the hook always has time to write the chain record.
//
// At stamp time (checkpointRecords) a change between a Stop and the next prompt is the person's
// unless something says otherwise, in which case it is credited to nobody:
//   - HEAD moved in between (a checkout, a pull, a rebase), or the file went back to exactly its
//     committed content (a restore or a stash);
//   - the agent used a tool between the two, or left a shell job running at any earlier point of
//     the session (run_in_background, nohup, setsid, disown or a trailing "&"), other than a
//     server, watcher or test run;
//   - more words were added than anyone types in that time (appwriting.mjs typedInTime).
// The tracker's own rules still apply on top (an agent shell command that may have written the
// file, a write by another session, formatting-only changes, other authors' lines).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { typedInTime, addedTokens, wordCount } from './appwriting.mjs';
import { recordingKey, sessionKey, getSalt } from './live.mjs';

export const CP_MAX_BYTES = 512 * 1024;
export const CP_MAX_FILES = 1000;
// Changed entries looked at in one checkpoint; binary and large files among them cost one stat each.
export const CP_MAX_ENTRIES = 5000;
export const CP_KEEP_DAYS = 30;
export const CP_CAP_BYTES = 200 * 1024 * 1024;
export const CP_BUDGET_MS = 1500;
const PRUNE_EVERY_MS = 24 * 3600_000;
const SAFE = /^[A-Za-z0-9_-]{1,100}$/;
// Also used by filecopies.mjs, so both kinds of turn copy skip the same names.
export const SECRET = /(^|\/)(\.env(\..*)?|\.dev\.vars|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.htpasswd|kubeconfig|token\.json|service[-_]?account[^/]*\.json|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?(\.[a-z]+)?)$|\.(pem|key|p12|pfx|keystore|jks|tfvars|tfstate)$/i;
// Text that looks like a key or token: a private key block, the fixed prefixes of common
// providers' keys, and a long quoted value assigned to a name such as api_key, secret or token.
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bxox[abprs]-[A-Za-z0-9-]{20,}|\b[sr]k_live_[A-Za-z0-9]{20,}|\bsk-ant-[A-Za-z0-9_-]{20,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}\b|(?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["'][A-Za-z0-9+/_=-]{32,}["']/;
export function hasSecretText(buf) {
  return SECRET_TEXT.test(Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf ?? ''));
}

const home = () => process.env.DTW_HOME || path.join(os.homedir(), '.didthework');
// Where plugin 0.25.0 to 0.27.0 kept checkpoints. Nothing is written there now; what is left is
// deleted (pruneCheckpoints, purgeCheckpoints).
export function legacyCheckpointDir() {
  return path.join(home(), 'live', 'checkpoints');
}
const registryFile = () => path.join(home(), 'live', 'checkpoint-repos.json');

function git(cwd, args, timeout) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: Math.max(100, Math.floor(timeout)), maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

// A file named .gz is gzip-compressed JSON: the lists of file names compress about ten times.
function readJson(file, fallback) {
  try {
    const buf = fs.readFileSync(file);
    return JSON.parse(file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, value) {
  const text = JSON.stringify(value);
  fs.writeFileSync(file, file.endsWith('.gz') ? zlib.gzipSync(text) : text, { mode: 0o600 });
}
const CP_FILE = /^\d{6,}\.json(\.gz)?$/;

// Each session's checkpoints are one file, <store>/<session>.jsonl (plugin 0.30.0, decided by Karl
// Wirth, December 21, 2026), one line per checkpoint appended in order. A line that lists every
// file is gzip-compressed and stored as {"z": base64}; a line of changes is plain JSON. A
// checkpoint that could not be finished leaves {"n": N, "gap": true}, so the one after it is never
// read as following the one before. Plugin 0.29.0 kept a folder per session with a file per
// checkpoint; those are still read and deleted, never written.
const SESSION_FILE = /^([A-Za-z0-9_-]{1,100})\.jsonl$/;
const sessionFile = (store, sid) => path.join(store, `${sid}.jsonl`);
function readSession(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const o = JSON.parse(line);
      out.push(typeof o?.z === 'string' ? JSON.parse(zlib.gunzipSync(Buffer.from(o.z, 'base64')).toString('utf8')) : o);
    } catch {
      out.push({ gap: true }); // a torn line: what follows cannot build on it
    }
  }
  return out;
}
function encodeLine(cp) {
  return `${cp.files ? JSON.stringify({ z: zlib.gzipSync(JSON.stringify(cp)).toString('base64') }) : JSON.stringify(cp)}\n`;
}
// A session's checkpoints as stored, oldest first, from either layout.
function storedCheckpoints(store, name) {
  const m = SESSION_FILE.exec(name);
  if (m) return readSession(path.join(store, name));
  let ents = [];
  try {
    ents = fs.readdirSync(path.join(store, name)).filter((e) => CP_FILE.test(e)).sort();
  } catch {
    return [];
  }
  return ents.map((e) => readJson(path.join(store, name, e), null) || { gap: true });
}
// The session id a store entry belongs to, or null.
const sessionOf = (name) => SESSION_FILE.exec(name)?.[1] || (SAFE.test(name) ? name : null);
// Expand stored changes into full file lists, in order. A gap, or a change record whose
// predecessor is missing, yields null in its place.
function expand(list) {
  const out = [];
  let prev = null;
  for (const raw of list) {
    const cp = raw && typeof raw === 'object' ? { ...raw } : null;
    if (!cp || cp.gap || cp.v !== 4 || typeof cp.t !== 'string' || typeof cp.root !== 'string') {
      prev = null;
      out.push(null);
      continue;
    }
    if (!cp.files) {
      if (!prev || prev.n !== cp.n - 1) {
        prev = null;
        out.push(null);
        continue;
      }
      cp.files = { ...prev.files, ...(cp.set && typeof cp.set === 'object' ? cp.set : {}) };
      for (const rel of Array.isArray(cp.del) ? cp.del : []) delete cp.files[rel];
    }
    cp.files = cp.files && typeof cp.files === 'object' ? cp.files : {};
    prev = cp;
    out.push(cp);
  }
  return out;
}

// The working tree that holds `cwd` and the folder its checkpoints go in, or null outside a git
// working tree.
export function checkpointStore(cwd, timeout = 2500) {
  try {
    const [root, common] = git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir'], timeout).split('\n');
    if (!root || !common) return null;
    return { root, store: path.join(path.resolve(cwd, common), 'didthework', 'checkpoints') };
  } catch {
    return null;
  }
}

function readRegistry() {
  const list = readJson(registryFile(), []);
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && path.isAbsolute(x) && x.endsWith(path.join('didthework', 'checkpoints'))) : [];
}

function noteStore(store) {
  try {
    const list = readRegistry();
    if (list.includes(store)) return;
    fs.mkdirSync(path.dirname(registryFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(registryFile(), JSON.stringify([...list, store]), { mode: 0o600 });
  } catch {
    // the copies still expire on their own
  }
}

function dirSize(dir) {
  let n = 0;
  try {
    const st = fs.statSync(dir);
    if (st.isFile()) return st.size;
    for (const e of fs.readdirSync(dir)) n += fs.statSync(path.join(dir, e)).size;
  } catch {
    // gone
  }
  return n;
}

// A repository's fingerprints are shared by its sessions (plugin 0.29.0): <store>/.fp/f-<hash>,
// keyed with one key for the repository, so a file that did not change is stored once however
// many sessions see it. Each session's folder holds only its checkpoints, which name them.
const fpDir = (store) => path.join(store, '.fp');
export function repoKey(store, { create = true } = {}) {
  const salt = getSalt({ create });
  return salt ? crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update(`checkpoint-fp:${store}`).digest('hex') : null;
}

// The fingerprints a session's checkpoints name.
function namedBy(store, name, into) {
  for (const cp of storedCheckpoints(store, name)) for (const h of [...Object.values(cp?.files || {}), ...Object.values(cp?.set || {})]) into.add(h);
}

// One repository's fingerprints: sessions whose folder was last written more than CP_KEEP_DAYS
// days ago are deleted, then the oldest sessions until the rest fits CP_CAP_BYTES (never `keep`),
// then every shared fingerprint no remaining checkpoint names.
export function pruneStore(store, now = Date.now(), keep = '') {
  let removed = 0;
  let list = [];
  try {
    list = fs.readdirSync(store).filter((n) => sessionOf(n)).map((n) => ({ n, sid: sessionOf(n), dir: path.join(store, n), m: fs.statSync(path.join(store, n)).mtimeMs }));
  } catch {
    return 0;
  }
  const rm = (s) => {
    try {
      fs.rmSync(s.dir, { recursive: true, force: true });
      removed++;
      s.gone = true;
    } catch {
      // try again next time
    }
  };
  const cutoff = now - CP_KEEP_DAYS * 86400_000;
  const live = [];
  for (const s of list) (s.m < cutoff && s.sid !== keep ? rm(s) : live.push(s));
  const sweep = () => {
    const named = new Set();
    for (const s of live) if (!s.gone) namedBy(store, s.n, named);
    let ents = [];
    try {
      ents = fs.readdirSync(fpDir(store));
    } catch {
      return;
    }
    for (const e of ents) {
      const f = path.join(fpDir(store), e);
      try {
        // one written in the last hour may belong to a checkpoint that is being written now
        if (!named.has(e.slice(2)) && now - fs.statSync(f).mtimeMs > 3600_000) fs.rmSync(f, { force: true });
      } catch {
        // gone already
      }
    }
  };
  sweep();
  let total = dirSize(fpDir(store));
  for (const s of live) total += s.size = dirSize(s.dir);
  let cut = false;
  for (const s of live.sort((a, b) => a.m - b.m)) {
    if (total <= CP_CAP_BYTES) break;
    if (s.sid === keep) continue;
    rm(s);
    total -= s.size;
    cut = true;
  }
  if (cut) sweep();
  return removed;
}

// Every repository's copies, and what an earlier plugin left in the home folder. Called at session
// start and before a stamp; never throws.
export function pruneCheckpoints(now = Date.now()) {
  let removed = 0;
  try {
    fs.rmSync(legacyCheckpointDir(), { recursive: true, force: true });
    const kept = [];
    for (const store of readRegistry()) {
      if (!fs.existsSync(store)) continue;
      removed += pruneStore(store, now);
      kept.push(store);
    }
    if (fs.existsSync(registryFile())) fs.writeFileSync(registryFile(), JSON.stringify(kept), { mode: 0o600 });
  } catch {
    // never fail the caller
  }
  return removed;
}

// `dtw checkpoints purge`: delete every copy in every repository. Returns how many repositories
// held copies.
export function purgeCheckpoints() {
  let n = 0;
  fs.rmSync(legacyCheckpointDir(), { recursive: true, force: true });
  for (const store of readRegistry()) {
    if (!fs.existsSync(store)) continue;
    fs.rmSync(store, { recursive: true, force: true });
    try {
      fs.rmdirSync(path.dirname(store));
    } catch {
      // the folder holds something else
    }
    n++;
  }
  try {
    fs.rmSync(registryFile(), { force: true });
  } catch {
    // nothing to remove
  }
  return n;
}

// `dtw checkpoints`: the repositories that hold copies and how much room they take.
export function checkpointStats() {
  return readRegistry().filter((s) => fs.existsSync(s)).map((store) => {
    let sessions = [];
    try {
      sessions = fs.readdirSync(store).filter((n) => sessionOf(n));
    } catch {
      // gone
    }
    return { store, sessions: sessions.length, bytes: sessions.reduce((sum, n) => sum + dirSize(path.join(store, n)), dirSize(fpDir(store)) + dirSize(store)) };
  });
}

// The keyed hash of what a checkpoint lists (HMAC-SHA256 hex, the same form as live.mjs
// contentHash). The hook stores it as the `ref` of the chain record written at the same moment.
export function manifestHash(key, cp) {
  const files = Object.keys(cp.files || {}).sort().map((k) => [k, cp.files[k]]);
  const body = JSON.stringify(['cp1', cp.n, cp.t, cp.ev, cp.root, cp.head, files, [...(cp.skipped || [])].sort(), !!cp.partial]);
  return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(body).digest('hex');
}

// A file's fingerprint: one flag byte (1 when the text ends with a line break), then 12 bytes per
// piece of a line: 8 bytes of HMAC-SHA256(key, piece), the piece's word count (255 at most), its
// count of characters that are not spaces (65,535 at most), and 1 when it ends its line.
// A line is cut into pieces after each . ! ? ; : or , that a space follows, and a piece of more
// than SEG_WORDS words is cut again, so a change to one clause of a long paragraph leaves the
// other clauses known. Pieces are never single words: a list of keyed word hashes could be read
// back by counting how often each occurs.
const FP_REC = 12;
export const SEG_WORDS = 12;
const splitLines = (text) => {
  const lines = String(text).split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};
export function segmentsOf(line) {
  const out = [];
  for (const part of line.split(/(?<=[.!?;:,]\s)/)) {
    const lead = /^\s*/.exec(part)[0];
    const words = part.slice(lead.length).match(/\S+\s*/g) || [];
    if (words.length <= SEG_WORDS) {
      out.push(part);
      continue;
    }
    for (let k = 0; k < words.length; k += SEG_WORDS) out.push((k ? '' : lead) + words.slice(k, k + SEG_WORDS).join(''));
  }
  return out.length ? out : [''];
}
export const lineHash = (key, piece) => crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(piece, 'utf8').digest().subarray(0, 8);
export function fingerprint(key, text) {
  const recs = [];
  for (const line of splitLines(text)) {
    const segs = segmentsOf(line);
    segs.forEach((seg, i) => recs.push({ seg, end: i === segs.length - 1 }));
  }
  const out = Buffer.alloc(1 + recs.length * FP_REC);
  out[0] = String(text).endsWith('\n') ? 1 : 0;
  recs.forEach(({ seg, end }, i) => {
    const at = 1 + i * FP_REC;
    lineHash(key, seg).copy(out, at);
    const chars = seg.replace(/\s+/g, '').length;
    out[at + 8] = Math.min(255, Math.max(chars ? 1 : 0, wordCount(seg)));
    out.writeUInt16BE(Math.min(65535, chars), at + 9);
    out[at + 11] = end ? 1 : 0;
  });
  return out;
}
// -> {nl, lines: [{h: hex, w: words, c: characters, end}]}, one entry per piece
function readFingerprint(buf) {
  const lines = [];
  for (let i = 1; i + FP_REC <= buf.length; i += FP_REC) lines.push({ h: buf.toString('hex', i, i + 8), w: buf[i + 8], c: buf.readUInt16BE(i + 9), end: buf[i + 11] === 1 });
  return { nl: buf[0] === 1, lines };
}

// A piece whose text is known from nowhere is stood in for by made-up words of the same count and
// total length, in 16 letters no source text uses, the same words every time for the same line.
// So a change the person typed and later removed still counts by its size (Editing), and the
// stand-in is never shown: PLACEHOLDER_RUN finds it wherever text reaches the scorer.
const PH = [...'\u0180\u0181\u0182\u0183\u0184\u0185\u0186\u0187\u0188\u0189\u018a\u018b\u018c\u018d\u018e\u018f'];
export const PLACEHOLDER_RUN = /[\u0180-\u018f]+(?:[ \t]+[\u0180-\u018f]+)*/g;
export function placeholderLine({ h, w, c }) {
  if (!w || !c) return '';
  let stream = '';
  for (let i = 0; stream.length < c; i++) stream += [...crypto.createHash('sha256').update(`${h}:${i}`).digest('hex')].map((x) => PH[parseInt(x, 16)]).join('');
  const words = Math.min(w, c);
  const base = Math.floor(c / words);
  const out = [];
  let at = 0;
  for (let k = 0; k < words; k++) {
    const len = k === words - 1 ? c - at : base;
    out.push(stream.slice(at, at + len));
    at += len;
  }
  return out.join(' ');
}
// For text shown to the scorer: each stand-in becomes a short note.
export const hidePlaceholders = (text) => String(text).replace(PLACEHOLDER_RUN, (m) => `[${m.split(/[ \t]+/).length} words whose text was not kept]`);
// For text the person may be quoted from: lines that are stand-ins are dropped.
export const dropPlaceholders = (text) => String(text).split('\n').filter((l) => !/[\u0180-\u018f]/.test(l)).join('\n');

const sameState = (a, b) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

// Called by the hook at UserPromptSubmit and Stop. Returns the checkpoint it stored (with `mh`,
// its manifest hash, when `key` is given), or null when the session's folder is not in a git
// repository, the time ran out, or anything fails (the hook never blocks).
export function takeCheckpoint(input, now = Date.now(), { key = null, budgetMs = CP_BUDGET_MS } = {}) {
  const started = Date.now();
  const left = () => budgetMs - (Date.now() - started);
  const ev = input?.hook_event_name === 'UserPromptSubmit' ? 'prompt' : input?.hook_event_name === 'Stop' ? 'stop' : null;
  const sid = String(input?.session_id || '');
  const cwd = typeof input?.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : null;
  if (!ev || !cwd || !SAFE.test(sid)) return null;
  const where = checkpointStore(cwd, left());
  if (!where) return null;
  const { root, store } = where;
  let fpKey;
  let sessKey = key;
  try {
    sessKey = sessKey || recordingKey(sid);
    fpKey = repoKey(store);
  } catch {
    return null;
  }
  if (!fpKey) return null;
  const file = sessionFile(store, sid);
  const stored = readSession(file);
  const expanded = expand(stored);
  const lastFull = expanded[expanded.length - 1] || null;
  const index = { n: stored.reduce((m, c) => Math.max(m, Number.isInteger(c?.n) ? c.n : 0), 0), last: lastFull && { head: lastFull.head, root: lastFull.root, files: lastFull.files, partial: !!lastFull.partial } };
  // What each file's fingerprint was when last read, for every session of this working tree.
  const statFile = path.join(store, `.stat-${crypto.createHash('sha256').update(root).digest('hex').slice(0, 16)}.json`);
  const seen = readJson(statFile, {});
  // A checkpoint that cannot be finished leaves a hole in the numbering, so the one after it is
  // never read as directly following the one before.
  const giveUp = () => {
    try {
      // What was fingerprinted before the time ran out is kept, so the next checkpoint has less
      // to do and a large project gets its first full checkpoint after a few turns.
      saveWork();
      if (fs.existsSync(file)) fs.appendFileSync(file, `${JSON.stringify({ n: (index.n || 0) + 1, gap: true })}\n`, { mode: 0o600 });
    } catch {
      // the transcript check at stamp time still applies
    }
    return null;
  };
  const blobs = [];
  const stat = {};
  const saveWork = (merge = true) => {
    if (blobs.length) fs.mkdirSync(fpDir(store), { recursive: true, mode: 0o700 });
    for (const b of blobs) {
      const f = path.join(fpDir(store), `f-${b.hash}`);
      if (!fs.existsSync(f)) fs.writeFileSync(f, b.buf, { mode: 0o600 });
    }
    const next = merge ? { ...(seen || {}), ...stat } : stat;
    if (blobs.length || Object.keys(next).length !== Object.keys(seen || {}).length) {
      const tmp = `${statFile}.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(tmp, statFile);
    }
  };
  let head = '';
  let status;
  try {
    try {
      head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'], left()).trim();
    } catch {
      head = ''; // no commit yet
    }
    if (left() <= 0) return giveUp();
    status = git(root, ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], left());
  } catch {
    return giveUp();
  }
  const entries = status.split('\x00').filter((e) => e.length > 3).map((e) => ({ code: e.slice(0, 2), rel: e.slice(3) }));
  let partial = entries.length > CP_MAX_ENTRIES;
  let printed = 0;
  const files = {};
  const skipped = [];
  // A file left out is listed as 'skip', so the checkpoint says nothing about it.
  const skip = (rel) => {
    files[rel] = 'skip';
    skipped.push(rel);
  };
  for (const { code, rel } of entries.slice(0, CP_MAX_ENTRIES)) {
    if (left() <= 0) return giveUp();
    // CP_MAX_FILES fingerprinted files at most; the checkpoint says nothing about the rest.
    if (printed >= CP_MAX_FILES) {
      partial = true;
      break;
    }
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
      skip(rel);
      continue;
    }
    const known = seen?.[rel];
    if (known && known.mtime === st.mtimeMs && known.size === st.size) {
      stat[rel] = known;
      if (known.hash) {
        files[rel] = known.hash;
        printed++;
      } else skip(rel);
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      skip(rel);
      continue;
    }
    if (buf.subarray(0, 8000).includes(0)) {
      stat[rel] = { mtime: st.mtimeMs, size: st.size, hash: '' };
      skip(rel);
      continue;
    }
    // Only the fingerprint is kept, named by its own hash, which the checkpoint lists.
    const fp = fingerprint(fpKey, buf.toString('utf8'));
    const hash = crypto.createHash('sha256').update(fp).digest('hex');
    stat[rel] = { mtime: st.mtimeMs, size: st.size, hash };
    files[rel] = hash;
    printed++;
    blobs.push({ hash, buf: fp });
  }
  const last = index.last;
  const same = !!last && last.head === head && last.root === root && !partial && !last.partial && sameState(last.files, files);
  const n = (index.n || 0) + 1;
  const full = { v: 4, n, t: new Date(now).toISOString(), ev, root, head, files, ...(partial ? { partial: true } : {}) };
  // Stored as what changed since the checkpoint before, when there is one in the same tree.
  let cp = full;
  if (last && last.root === root && last.files) {
    const set = {};
    for (const [rel, h] of Object.entries(files)) if (last.files[rel] !== h) set[rel] = h;
    const del = Object.keys(last.files).filter((rel) => !(rel in files));
    const { files: _all, ...rest } = full;
    cp = { ...rest, set, del };
  }
  try {
    const fresh = !fs.existsSync(store);
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    if (fresh) noteStore(store);
    saveWork(false);
    // One write, so a line is never split between two checkpoints.
    fs.appendFileSync(file, encodeLine(cp), { mode: 0o600 });
    // Old sessions of this repository are deleted about once a day.
    const mark = path.join(store, '.pruned');
    let due = true;
    try {
      due = Date.now() - fs.statSync(mark).mtimeMs > PRUNE_EVERY_MS;
    } catch {
      // never pruned
    }
    if (due) {
      fs.writeFileSync(mark, '', { mode: 0o600 });
      pruneStore(store, Date.now(), sid);
    }
  } catch {
    return null;
  }
  return { ...full, ...(skipped.length ? { skipped } : {}), ...(same ? { same: true } : {}), mh: manifestHash(sessKey, full) };
}

// ---------- stamp time ----------

// Does a shell tool call leave a job running after it returns? run_in_background, nohup, setsid,
// disown, or an "&" that is not part of "&&", a redirect or a quoted string. A server, a watcher,
// a wait or a test run is left out: it stays up for a long time and does not write source files.
const QUIET_JOB = /^\s*(?:sleep\b|tail\s+-[a-zA-Z]*f|python3?\s+-m\s+http\.server|npx\s+(?:serve|http-server)\b|wrangler\s+dev\b|vite(?:\s|$)|next\s+dev\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|test)\b|node\s+--test\b|pytest\b|vitest\b|jest\b|cargo\s+test\b|go\s+test\b)/;
export function leftRunning(input) {
  const cmd = input?.command;
  if (typeof cmd !== 'string') return false;
  const bare = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  const detached = /(^|[\s;&|(])(nohup|setsid|disown)(\s|$)/.test(bare) || /&/.test(bare.replace(/&&|\d*>&\d*|&>>?|\|&/g, ' '));
  if (!input.run_in_background && !detached) return false;
  const last = bare.split(/&&|;|\n/).map((x) => x.trim()).filter(Boolean).pop() || '';
  return !(QUIET_JOB.test(last.replace(/^(?:nohup|setsid)\s+/, '')) && !/\s(-u|--update\w*|--write)\b/.test(last));
}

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
// vouch (dtw.mjs): session id -> {key, refs} from the session's intact live chain, or null. When
// given, a checkpoint is read only if its manifest hash is one of the chain's refs, so a
// checkpoint written or changed after the fact counts for nothing.
export function loadCheckpoints(root, fromMs = 0, { vouch = null } = {}) {
  const out = new Map();
  const want = realish(root);
  const store = checkpointStore(root)?.store;
  let names = [];
  try {
    names = fs.readdirSync(store);
  } catch {
    return out;
  }
  for (const name of names) {
    const sid = sessionOf(name);
    if (!sid) continue;
    let v = null;
    if (vouch) {
      try {
        v = vouch(sid);
      } catch {
        v = null;
      }
      if (!v?.key || !v.refs?.size) continue;
    }
    const key = repoKey(store, { create: false });
    if (!key) continue;
    try {
      if (fs.statSync(path.join(store, name)).mtimeMs < fromMs) continue;
    } catch {
      continue;
    }
    const list = out.get(sid) || [];
    for (const cp of expand(storedCheckpoints(store, name))) {
      if (!cp) continue;
      if (v && !v.refs.has(manifestHash(v.key, cp))) continue;
      cp.dir = fpDir(store);
      cp.key = key;
      if (realish(cp.root) === want) list.push(cp);
    }
    // A session that spans the upgrade has checkpoints in both layouts.
    list.sort((x, y) => Date.parse(x.t) - Date.parse(y.t));
    if (list.length) out.set(sid, list);
  }
  return out;
}

// The file `abs` as it stood at a checkpoint: {content, fp} or undefined when the checkpoint does
// not say. A file the checkpoint does not list was the same as at HEAD then (showFile reads it from
// git). A listed file is rebuilt from its fingerprint: each line whose keyed hash is the hash of a
// known line (`dict`: Map hex -> text, for this checkpoint's key) is put back, and a line known
// from nowhere is stood in for by placeholderLine. `fp` is the fingerprint's lines, null for a file read from git.
function stateAt(cp, abs, showFile, cache, dict) {
  const rel = path.relative(realish(cp.root), realish(abs)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return undefined;
  const h = cp.files[rel];
  if (h === 'gone') return { content: '', fp: null };
  if (typeof h === 'string') {
    if (!/^[0-9a-f]{64}$/.test(h)) return undefined;
    const k = `fp\0${cp.dir}\0${h}`;
    if (!cache.has(k)) {
      let fp;
      try {
        const buf = fs.readFileSync(path.join(cp.dir, `f-${h}`));
        // the fingerprint must be the bytes the checkpoint's hash names
        fp = crypto.createHash('sha256').update(buf).digest('hex') === h ? readFingerprint(buf) : undefined;
      } catch {
        fp = undefined;
      }
      cache.set(k, fp);
    }
    const fp = cache.get(k);
    if (!fp) return undefined;
    const known = dict(cp.key);
    let content = '';
    fp.lines.forEach((l, i) => {
      const text = known.get(l.h);
      content += text ?? placeholderLine(l) + (l.end || !l.c ? '' : ' ');
      if (l.end && (i < fp.lines.length - 1 || fp.nl)) content += '\n';
    });
    return { content, fp };
  }
  if (cp.partial || (cp.skipped || []).includes(rel)) return undefined;
  if (!cp.head) return { content: '', fp: null };
  const k = `${cp.head}\0${rel}`;
  if (!cache.has(k)) cache.set(k, showFile(cp.head, abs));
  const content = cache.get(k);
  return content === undefined ? undefined : { content, fp: null };
}

// Text of the file that a session's own record holds: what its tools wrote, replaced and read back.
function recordTexts(sessions, abs) {
  const out = [];
  const ids = new Set();
  for (const s of sessions) {
    for (const r of s.records || []) {
      if (r.kind === 'tool_use') {
        const f = r.input?.file_path || r.input?.notebook_path;
        if (typeof f !== 'string' || path.resolve(r.cwd || '/', f) !== abs) continue;
        ids.add(r.id);
        for (const e of [r.input, ...(Array.isArray(r.input.edits) ? r.input.edits : [])]) {
          for (const k of ['content', 'old_string', 'new_string']) if (typeof e?.[k] === 'string') out.push(e[k]);
        }
      } else if (r.kind === 'tool_result' && ids.has(r.id)) {
        for (const k of ['originalFile', 'content']) if (typeof r.result?.[k] === 'string') out.push(r.result[k]);
        if (typeof r.result?.file?.content === 'string') out.push(r.result.file.content);
      }
    }
  }
  return out;
}

// Records to merge into each session's stream: Map session id -> [{kind: 'checkpoint', t, path,
// content, by}], one for every checkpoint at which a file of `files` was seen with content that
// differs from the checkpoint before, plus the one before it. `by` is set on a prompt checkpoint
// that directly follows a Stop of the same session: 'person' when the change between the two is
// the person's by the rules above, 'unknown' when it is credited to nobody.
// fileFrom: Map absPath -> start (ms) of that file's window; toMs: end of the window.
// sessions: the loaded sessions, to see background commands; showFile(rev, abs) reads git.
// known(abs): texts of the file known apart from the checkpoints (the stamped version, its parent).
export function checkpointRecords(bysession, files, { fileFrom = null, fromMs = 0, toMs = Infinity, sessions = [], showFile, known = () => [] }) {
  const out = new Map();
  const cache = new Map();
  for (const [sid, list] of bysession) {
    const recs = [];
    const session = sessions.find((s) => s.sessionId === sid);
    const uses = (session?.records || []).filter((r) => r.kind === 'tool_use').map((r) => ({ t: Date.parse(r.t), job: leftRunning(r.input) }));
    // a shell job the agent left running at any point of the session up to the Stop
    const background = (stop) => uses.some((u) => u.job && u.t <= stop);
    // an agent tool call between the Stop and the prompt (a background agent, a scheduled wake-up)
    const active = (stop, prompt) => uses.some((u) => u.t > stop && u.t < prompt);
    for (const f of files) {
      const abs = path.resolve(f);
      const start = fileFrom?.get(abs) ?? fromMs;
      // Every known line of this file, by its keyed hash, for each session key in use.
      let texts = null;
      const dicts = new Map();
      const dict = (key) => {
        if (!dicts.has(key)) {
          texts = texts || [...known(abs), ...recordTexts(sessions, abs)].filter((x) => typeof x === 'string');
          const m = new Map();
          for (const text of texts) for (const line of splitLines(text)) for (const seg of segmentsOf(line)) m.set(lineHash(key, seg).toString('hex'), seg);
          dicts.set(key, m);
        }
        return dicts.get(key);
      };
      const withHead = (key, head) => {
        const m = dict(key);
        const k = `head\0${key}\0${head}`;
        if (head && !cache.has(k)) {
          cache.set(k, true);
          const text = showFile(head, abs);
          if (typeof text === 'string') for (const line of splitLines(text)) for (const seg of segmentsOf(line)) m.set(lineHash(key, seg).toString('hex'), seg);
        }
        return m;
      };
      let prev = null; // {cp, content, sent}
      for (const cp of list) {
        const t = Date.parse(cp.t);
        if (!(t >= start) || t > toMs) {
          prev = null;
          continue;
        }
        const st = stateAt(cp, abs, showFile, cache, (key) => withHead(key, cp.head));
        if (st === undefined) {
          prev = null;
          continue;
        }
        const content = st.content;
        const cur = { cp, content, fp: st.fp, sent: false };
        if (prev && prev.content !== content) {
          if (!prev.sent) recs.push({ kind: 'checkpoint', t: prev.cp.t, path: abs, content: prev.content, by: null });
          let by = null;
          if (cp.ev === 'prompt' && prev.cp.ev === 'stop' && prev.cp.n === cp.n - 1) {
            const committed = cp.head ? showFile(cp.head, abs) : '';
            const words = addedTokens(prev.content, content).reduce((s, run) => s + wordCount(run), 0);
            const stop = Date.parse(prev.cp.t);
            by = prev.cp.head !== cp.head || content === committed || background(stop) || active(stop, t) || !typedInTime(words, t - stop) ? 'unknown' : 'person';
          }
          recs.push({ kind: 'checkpoint', t: cp.t, path: abs, content, by });
          cur.sent = true;
        } else if (prev) cur.sent = prev.sent;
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
