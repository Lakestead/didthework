// Live recording: a hash-chained log per Claude Code session, written by the hooks, sent to the
// site in the background, and compared with the saved transcripts at finalize.
//
// Files under $DTW_HOME/live/ (never any text, only salted hashes):
//   salt                 random 32-byte key for the content hashes (mode 600), made on first use
//   <session>.jsonl      one record per line: {seq, type, t, sha256, prev_hash, ref, path, h}
//   <session>.head       {"seq": n, "h": "..."} of the last record
//   <session>.sent       last seq the site accepted
//   <session>.wire       the random-looking id this session's chain is sent to the site under
//   <session>.key2       marks a session whose content hashes use its own key (sessionKey below)
//   <session>.gaps       one line per event a hook could not record
//   <session>.lock/      short-lived lock while appending
//   .sender.lock/        held by the background sender
//
// Only node built-ins and text.mjs are imported so the hooks start fast.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { classifyUserText, canonText } from './text.mjs';
import { readConfig, apiBase } from './api.mjs';
import { noteLatest, noteDeletion } from './onboard.mjs';

export const ZERO_HASH = '0'.repeat(64);
export const LIVE_TYPES = ['session_start', 'prompt', 'response', 'file', 'tool'];
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const dtwHome = () => process.env.DTW_HOME || path.join(os.homedir(), '.didthework');
export const liveDir = () => path.join(dtwHome(), 'live');
const p = (sid, ext) => path.join(liveDir(), `${sid}${ext}`);

export function readConfigQuiet() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dtwHome(), 'config.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Recording is on when the person is registered and has not turned it off.
export function liveEnabled(cfg = readConfigQuiet()) {
  if (process.env.DTW_LIVE === '0') return false;
  return !!(cfg && (cfg.token || cfg.secrets_in_keychain) && cfg.live !== false);
}

export function getSalt({ create = true } = {}) {
  const f = path.join(liveDir(), 'salt');
  try {
    const s = fs.readFileSync(f, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(s)) return s;
  } catch {
    // none yet
  }
  if (!create) return null;
  fs.mkdirSync(liveDir(), { recursive: true, mode: 0o700 });
  const s = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(f, s + '\n', { mode: 0o600, flag: 'wx' });
    return s;
  } catch {
    // another hook made it first
    return fs.readFileSync(f, 'utf8').trim();
  }
}

// The key for one session's content hashes (December 7, 2026, Karl Wirth). Every hash used to be
// keyed by the one salt of this computer, so the same short prompt or the same file gave the same
// hash in every session, and the site could tell that two sessions held the same thing. A session
// whose log starts under this version is keyed by HMAC-SHA256(salt, "session:" + session id)
// instead. A small file beside the log, <session>.key2, says so. A log that an earlier version
// started has no such file and keeps the computer's salt, so the hashes already in it still match.
const hasKeyMark = (sid) => {
  try {
    return fs.statSync(p(sid, '.key2')).isFile();
  } catch {
    return false;
  }
};
const deriveKey = (salt, sid) => crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update(`session:${sid}`).digest('hex');

// For readers (the live check, the version check): the key this session's hashes were made with.
export function sessionKey(sid, salt = getSalt({ create: false })) {
  if (!salt) return null;
  return hasKeyMark(sid) ? deriveKey(salt, sid) : salt;
}

// For the hook, before it hashes an event: the same key, and for a session with no log yet the
// mark is written first, so the log and its mark begin together. If the mark cannot be written
// the session stays on the computer's salt, which every reader then also picks.
export function recordingKey(sid, salt = getSalt()) {
  if (hasKeyMark(sid)) return deriveKey(salt, sid);
  if (fs.existsSync(p(sid, '.jsonl'))) return salt;
  try {
    fs.mkdirSync(liveDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p(sid, '.key2'), '2\n', { mode: 0o600, flag: 'wx' });
  } catch {
    // another hook of the same session wrote it first, or the folder cannot be written
  }
  return hasKeyMark(sid) ? deriveKey(salt, sid) : salt;
}

// Salted content hash (HMAC-SHA256 hex). The site never sees the salt, so it cannot test guesses
// such as "ok" against a hash; the plugin, which has the salt, compares at finalize. `salt` is
// the session's key (sessionKey or recordingKey above), 64 hex characters.
export function contentHash(salt, data) {
  return crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex');
}

const ATTACH = /\[(image|document) attached\]/g;

// What a prompt is hashed as: the person's own text, cleaned the same way the transcript reader
// cleans it, attachment markers removed, whitespace collapsed.
export function promptCanon(text) {
  return canonText(classifyUserText(String(text ?? '')).person.replace(ATTACH, ''));
}
// The same for a person message already cleaned by the transcript reader.
export function personCanon(text) {
  return canonText(String(text ?? '').replace(ATTACH, ''));
}
export const responseCanon = (text) => canonText(text);

// What a connector (MCP) call is hashed as: JSON of [tool name, input] with object keys sorted at
// every level, so the hook's tool_input and the transcript's tool_use input give the same bytes.
// Only the request is hashed, never the result (a read's result can be the whole document).
function sortedJson(v) {
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${sortedJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
export const toolCanon = (name, input) => sortedJson([String(name || ''), input ?? {}]);
export const isConnectorTool = (name) => /^mcp__/.test(String(name || ''));

// Record hash: SHA-256 hex of JSON.stringify([seq, type, t, sha256, prev_hash, ref, path]).
// Must match site/src/live.js.
export function recordHash(r) {
  return crypto.createHash('sha256').update(JSON.stringify([r.seq, r.type, r.t, r.sha256, r.prev_hash, r.ref || '', r.path || ''])).digest('hex');
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(dir, fn, { waitMs = 60, staleMs = 5000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs > staleMs) {
          fs.rmSync(dir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) return { locked: false };
      sleepMs(3);
    }
  }
  try {
    return { locked: true, value: fn() };
  } finally {
    try {
      fs.rmdirSync(dir);
    } catch {
      // already gone
    }
  }
}

export function readHead(sid) {
  try {
    const h = JSON.parse(fs.readFileSync(p(sid, '.head'), 'utf8'));
    if (Number.isInteger(h.seq) && typeof h.h === 'string') return h;
  } catch {
    // fall back to the log
  }
  const recs = readLog(sid);
  const last = recs[recs.length - 1];
  return last ? { seq: last.seq, h: last.h } : { seq: 0, h: ZERO_HASH };
}

export function readLog(sid) {
  let raw;
  try {
    raw = fs.readFileSync(p(sid, '.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      out.push({ broken: true });
    }
  }
  return out;
}

export function readSent(sid) {
  try {
    const n = Number(fs.readFileSync(p(sid, '.sent'), 'utf8').trim());
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function writeSent(sid, n) {
  // Private like the rest of the live folder, even when it was made with a looser mode (December 7, 2026).
  fs.writeFileSync(p(sid, '.sent'), String(n) + '\n', { mode: 0o600 });
}

// The id a session's chain goes to the site under (December 7, 2026): a keyed hash of the session
// id with this computer's salt, so the site never sees the app's own session id, and its rows do
// not name the account. A session an older plugin already sent under its own id keeps that id.
export function wireId(sid) {
  try {
    const w = fs.readFileSync(p(sid, '.wire'), 'utf8').trim();
    if (SESSION_ID_RE.test(w)) return w;
  } catch {
    // none yet
  }
  if (readSent(sid) > 0) return sid;
  const w = crypto.createHmac('sha256', Buffer.from(getSalt(), 'hex')).update(`chain:${sid}`).digest('base64url').slice(0, 32);
  try {
    fs.writeFileSync(p(sid, '.wire'), w + '\n', { mode: 0o600 });
  } catch {
    // it is the same value next time
  }
  return w;
}

export function noteGap(sid, reason) {
  try {
    fs.mkdirSync(liveDir(), { recursive: true, mode: 0o700 });
    fs.appendFileSync(p(sid, '.gaps'), JSON.stringify({ t: new Date().toISOString(), reason }) + '\n', { mode: 0o600 });
  } catch {
    // nothing more we can do
  }
}

// Append one record. Returns the record, or null when the lock could not be taken (noted as a gap).
export function appendRecord(sid, { type, sha256, ref = '', pathHash = '' }, now = new Date()) {
  if (!SESSION_ID_RE.test(sid)) return null;
  fs.mkdirSync(liveDir(), { recursive: true, mode: 0o700 });
  const res = withLock(p(sid, '.lock'), () => {
    const head = readHead(sid);
    const r = { seq: head.seq + 1, type, t: now.toISOString(), sha256, prev_hash: head.h, ref: ref || '', path: pathHash || '' };
    r.h = recordHash(r);
    fs.appendFileSync(p(sid, '.jsonl'), JSON.stringify(r) + '\n', { mode: 0o600 });
    fs.writeFileSync(p(sid, '.head'), JSON.stringify({ seq: r.seq, h: r.h }), { mode: 0o600 });
    return r;
  });
  if (!res.locked) {
    noteGap(sid, `could not record a ${type} event`);
    return null;
  }
  return res.value;
}

export function listSessions() {
  try {
    return fs.readdirSync(liveDir()).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6));
  } catch {
    return [];
  }
}

export function readGaps(sid) {
  try {
    return fs.readFileSync(p(sid, '.gaps'), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

// Check a local chain: contiguous seq from 1, each prev_hash = previous h, each h recomputes.
// `reason` says where, for the report on this computer; `fixed` is the sentence with no numbers
// in it that may go to the site (December 7, 2026).
export function checkChain(recs) {
  let prev = { seq: 0, h: ZERO_HASH };
  for (const r of recs) {
    if (r.broken) return { ok: false, reason: 'a live record is unreadable', fixed: 'A live record is unreadable.' };
    if (r.seq !== prev.seq + 1) return { ok: false, reason: `the live record skips from ${prev.seq} to ${r.seq}`, fixed: 'The live record skips a record.' };
    if (r.prev_hash !== prev.h || recordHash(r) !== r.h) return { ok: false, reason: `the live record breaks at ${r.seq}`, fixed: 'The live record is broken.' };
    prev = r;
  }
  return { ok: true, head: prev };
}

export function liveStats() {
  const sessions = listSessions();
  let total = 0;
  let sent = 0;
  let gaps = 0;
  let last = null;
  for (const sid of sessions) {
    const h = readHead(sid);
    total += h.seq;
    sent += Math.min(readSent(sid), h.seq);
    gaps += readGaps(sid);
    try {
      const m = fs.statSync(p(sid, '.jsonl')).mtime.toISOString();
      if (!last || m > last) last = m;
    } catch {
      // gone
    }
  }
  return { sessions: sessions.length, total, sent, queued: total - sent, gaps, last };
}

// ---------------- sending ----------------

// How long a record may wait before the site witnesses a head that covers it (December 2, 2026,
// Karl Wirth: "build option 1 with a 5 minute window"). The site counts a record as late after 15
// minutes, so five leaves room for a slow network or a sleeping machine.
export function liveWindowMs() {
  const n = Number(process.env.DTW_LIVE_WINDOW_MS);
  return process.env.DTW_LIVE_WINDOW_MS !== undefined && Number.isFinite(n) && n >= 0 ? n : 5 * 60 * 1000;
}

async function postHeads(token, heads, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(apiBase() + '/api/live/head', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ heads }),
      signal: ctl.signal,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

// Ask the site to witness the newest hash of every session that has records it has not covered.
// The records themselves stay here; a stamp sends the ones it needs. `.sent` holds the seq of the
// last head the site accepted. Returns { sent, failed, errors }, where `sent` counts the records
// newly covered. Never throws.
export async function flushLive({ timeoutMs = 5000, batch = 100 } = {}) {
  const out = { sent: 0, failed: 0, errors: [] };
  if (!liveEnabled(readConfigQuiet())) return out;
  // The token may be in the Keychain; only the sender needs it, so hooks never touch the Keychain.
  const cfg = readConfig();
  if (!cfg?.token) return out;
  const pending = [];
  for (const sid of listSessions()) {
    const was = readSent(sid);
    const head = readHead(sid);
    if (head.seq > was) pending.push({ sid, session_id: wireId(sid), seq: head.seq, h: head.h, was });
  }
  for (let i = 0; i < pending.length; i += batch) {
    const part = pending.slice(i, i + batch);
    try {
      const r = await postHeads(cfg.token, part.map(({ session_id, seq, h }) => ({ session_id, seq, h })), timeoutMs);
      if (r.status === 200 && r.data?.latest) noteLatest(r.data.latest);
      if (r.status === 200 && r.data && typeof r.data === 'object') noteDeletion(r.data.delete_after || null);
      if (r.status !== 200 || !Array.isArray(r.data?.accepted)) {
        out.failed++;
        out.errors.push(`${r.status} ${r.data?.error || ''}`.trim());
        break;
      }
      const bySid = new Map(part.map((p) => [p.session_id, p]));
      for (const a of r.data.accepted) {
        const p = bySid.get(a.session_id);
        if (!p || a.seq !== p.seq) continue;
        writeSent(p.sid, p.seq);
        out.sent += p.seq - p.was;
      }
      // The site holds a later or different head for the session, so this chain can never be
      // witnessed. Stop offering it; a stamp of that session will be Self-scored.
      for (const c of r.data.conflicts || []) {
        const p = bySid.get(c.session_id);
        if (!p) continue;
        writeSent(p.sid, p.seq);
        noteGap(p.sid, `the site holds a different live record (at ${c.have})`);
        out.errors.push(`${p.sid}: the site holds a different live record`);
      }
    } catch (e) {
      out.failed++;
      out.errors.push(e.name === 'AbortError' ? 'timed out' : e.message);
      break;
    }
  }
  return out;
}

// The records a stamp sends for one session: from the first up to the last head the site
// witnessed, which is at or after `count`. null when the site has not witnessed that far.
export function recordsForStamp(sid, count) {
  const upTo = readSent(sid);
  if (upTo < count) return null;
  return readLog(sid)
    .filter((r) => !r.broken && r.seq <= upTo)
    .map(({ seq, type, t, sha256, prev_hash, h, ref, path: pth }) => ({ seq, type, t, sha256, prev_hash, h, ref: ref || '', path: pth || '' }));
}

// Run the sender in the background unless one is already running.
export async function spawnSender(script) {
  const lock = path.join(liveDir(), '.sender.lock');
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < 60_000) return false;
  } catch {
    // no sender running
  }
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  return true;
}

function anyUnsent() {
  return listSessions().some((sid) => readSent(sid) < readHead(sid).seq);
}

// When the oldest record no head covers yet was written (ms), or null when there is none.
function oldestUnsent() {
  let oldest = null;
  for (const sid of listSessions()) {
    const sent = readSent(sid);
    if (sent >= readHead(sid).seq) continue;
    const first = readLog(sid).find((r) => !r.broken && r.seq === sent + 1);
    const t = first ? Date.parse(first.t) : NaN;
    if (!Number.isNaN(t) && (oldest === null || t < oldest)) oldest = t;
    else if (Number.isNaN(t) && oldest === null) oldest = 0;
  }
  return oldest;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The background sender. It waits until the oldest uncovered record is one window old, sends the
// heads, and goes again while records keep arriving, so a session's last records are witnessed
// even when no further hook fires. It keeps its lock fresh while it waits, and checks once more
// after releasing it, so a record appended while it was finishing is never left behind.
export async function runSender() {
  const lock = path.join(liveDir(), '.sender.lock');
  for (let round = 0; round < 24; round++) {
    try {
      fs.mkdirSync(lock);
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs < 60_000) return;
        fs.rmSync(lock, { recursive: true, force: true });
        fs.mkdirSync(lock);
      } catch {
        return;
      }
    }
    const touch = setInterval(() => {
      try {
        const now = new Date();
        fs.utimesSync(lock, now, now);
      } catch {
        // lock gone: the wait below still ends
      }
    }, 15_000);
    let r = { failed: 0, sent: 0 };
    try {
      const oldest = oldestUnsent();
      if (oldest !== null) {
        const wait = Math.min(liveWindowMs(), Math.max(0, oldest + liveWindowMs() - Date.now()));
        if (wait) await sleep(wait);
        r = await flushLive();
      }
    } finally {
      clearInterval(touch);
      try {
        fs.rmdirSync(lock);
      } catch {
        // gone
      }
    }
    if (!anyUnsent() || r.failed) return;
  }
}
