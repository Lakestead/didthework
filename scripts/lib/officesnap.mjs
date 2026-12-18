// Local snapshots of Office files (decided by Karl Wirth, December 17, 2026). An agent writes a
// .docx, .xlsx or .pptx with scripts, so its versions cannot be rebuilt from the session, and a
// hand edit in Word or Excel used to be invisible. After each agent shell command that names an
// Office file, or that runs a script, the hook stores the extracted text of each Office file in
// the session's working folder that changed since its last snapshot. The text stays on this
// machine (mode 600, deleted 90 days after the session's last snapshot, like Codex file copies)
// and nothing about it reaches the server.
//
// Each snapshot says whether the agent wrote the file in that command (`write`):
//   - the command writes it by name (shell.mjs: redirects, cp, pandoc -o, a python .save(...));
//   - or the file was saved within RECENT_MS of the hook (RECENT_OPAQUE_MS when the command runs a
//     script whose writes cannot be named), so the command most likely wrote it.
// Otherwise the change happened before the command ran, with no agent write: the person's.
// The windows err towards the agent: a hand save just before an agent command counts as the
// agent's, never the other way round.
//
// At stamp time (snapshotTrace): text a write snapshot added beyond the snapshot before it is the
// agent's; text a snapshot without a write added is the person's (a PERSON EDIT); text in the final
// file beyond the last snapshot is the person's too.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isOfficeFile, officeText } from './office.mjs';
import { shellWrites, lexShell } from './shell.mjs';
import { insideFolder } from './codex.mjs';

export const RECENT_MS = 60_000;
export const RECENT_OPAQUE_MS = 600_000;
export const SNAP_MAX_BYTES = 20 * 1024 * 1024;
const SAFE = /^[A-Za-z0-9_-]{1,100}$/;
const OFFICE_NAME = /\.(docx|xlsx|pptx)\b/i;
const SCRIPTISH = /(^|[\s;&|(])(python3?(\.\d+)?|node|ruby|perl|deno|bun|php|bash|sh|zsh|make|npm|npx|uv|poetry|pnpm|yarn)(\s|$)/;

export function snapDir() {
  return path.join(process.env.DTW_HOME || path.join(os.homedir(), '.didthework'), 'live', 'office');
}

// The folders a command may act in: its working folder and every folder it changes to.
function commandDirs(cmd, cwd) {
  const dirs = [cwd];
  for (const st of lexShell(cmd)) {
    if ((st.words[0] === 'cd' || st.words[0] === 'pushd') && st.words[1] && !st.words[1].includes('$')) {
      dirs.push(path.resolve(dirs[dirs.length - 1], st.words[1].replace(/^~(?=\/|$)/, os.homedir())));
    }
  }
  return [...new Set(dirs)];
}

function namedOffice(cmd, dirs) {
  const out = new Set();
  for (const m of cmd.matchAll(/[^\s'"=(,;|&<>]+\.(?:docx|xlsx|pptx)(?![\w.])/gi)) {
    const name = m[0].replace(/^~(?=\/)/, os.homedir());
    for (const d of dirs) {
      const abs = path.resolve(d, name);
      if (fs.existsSync(abs)) {
        out.add(abs);
        break;
      }
    }
  }
  return out;
}

function recentOffice(dirs, since) {
  const out = new Set();
  for (const d of dirs) {
    let ents = [];
    try {
      ents = fs.readdirSync(d);
    } catch {
      continue;
    }
    for (const e of ents) {
      if (!isOfficeFile(e) || e.startsWith('~$')) continue;
      const abs = path.join(d, e);
      try {
        if (fs.statSync(abs).mtimeMs >= since) out.add(abs);
      } catch {
        // gone
      }
    }
  }
  return out;
}

function readIndex(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  } catch {
    return {};
  }
}

// Called by the hook after a Bash command. Returns the snapshots it stored ([] when none).
export function snapshotAfterShell(input, now = Date.now()) {
  if (input?.hook_event_name !== 'PostToolUse' || input.tool_name !== 'Bash') return [];
  const cmd = input.tool_input?.command;
  const sid = String(input.session_id || '');
  const ref = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : null;
  if (typeof cmd !== 'string' || !cwd || !SAFE.test(sid) || !SAFE.test(ref)) return [];
  const named = OFFICE_NAME.test(cmd);
  if (!named && !SCRIPTISH.test(cmd)) return [];
  const sw = shellWrites(cmd, cwd);
  const dirs = commandDirs(cmd, cwd);
  const files = named ? namedOffice(cmd, dirs) : new Set();
  for (const w of sw.writes) if (isOfficeFile(w.path) && fs.existsSync(w.path)) files.add(w.path);
  if (sw.opaque) for (const f of recentOffice(dirs, now - RECENT_OPAQUE_MS)) files.add(f);
  if (!files.size) return [];
  const dir = path.join(snapDir(), sid);
  const index = readIndex(dir);
  const out = [];
  for (const abs of files) {
    // Only a file inside the session's working folder is kept, as for Codex copies.
    if (!insideFolder(cwd, abs)) continue;
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > SNAP_MAX_BYTES) continue;
    const prev = index[abs];
    if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) continue;
    let text;
    try {
      text = officeText(abs);
    } catch {
      continue;
    }
    const byName = sw.writes.some((w) => w.path === abs);
    const write = byName || st.mtimeMs >= now - (sw.opaque ? RECENT_OPAQUE_MS : RECENT_MS);
    out.push({ path: abs, write, text, t: new Date(now).toISOString() });
    index[abs] = { mtime: st.mtimeMs, size: st.size };
  }
  if (!out.length) return [];
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${ref}.json`), JSON.stringify(out), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index), { mode: 0o600 });
  } catch {
    return [];
  }
  return out;
}

// The snapshots of `abs` the given sessions stored: Map tool_use id -> snapshot.
export function loadSnapshots(sessionIds, abs) {
  const out = new Map();
  const want = new Set([abs]);
  try {
    want.add(fs.realpathSync(abs));
  } catch {
    // only the given path
  }
  for (const sid of sessionIds) {
    if (!SAFE.test(String(sid || ''))) continue;
    const dir = path.join(snapDir(), sid);
    let ents = [];
    try {
      ents = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of ents) {
      if (!e.endsWith('.json') || e === 'index.json') continue;
      try {
        const snaps = JSON.parse(fs.readFileSync(path.join(dir, e), 'utf8'));
        const hit = Array.isArray(snaps) ? snaps.find((s) => want.has(s.path) && typeof s.text === 'string') : null;
        if (hit) out.set(e.slice(0, -5), { write: !!hit.write, text: hit.text, t: hit.t });
      } catch {
        // unreadable
      }
    }
  }
  return out;
}

// ---------- .pptx slide order and .xlsx cells (plugin 0.26.0) ----------

// The slides of a .pptx text (office.mjs: "## Slide <n>" and its paragraphs), as their bodies.
export function slideBodies(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (/^## Slide \d+$/.test(line)) out.push([]);
    else if (out.length) out[out.length - 1].push(line);
  }
  return out.map((b) => b.join('\n'));
}
const withHeads = (bodies) => bodies.map((b, i) => `## Slide ${i + 1}${b ? `\n${b}` : ''}`).join('\n');

// Did the person move slides between two versions? Slides whose text is the same in both are
// matched; when they come in another order, the slides were moved. `aligned` is the earlier text
// with its slides put in the later order, so a diff against it shows only the text that changed:
// moving a slide adds no text and earns no Writing credit, only a PERSON EDIT for the scorer.
export function slideMoves(prev, next) {
  const a = slideBodies(prev);
  const b = slideBodies(next);
  if (!a.length || !b.length) return { moved: false, aligned: prev, order: [] };
  const used = new Set();
  const matched = []; // index in a for each slide of b, or -1
  for (const body of b) {
    const k = a.findIndex((x, i) => !used.has(i) && x === body && body.trim());
    if (k >= 0) used.add(k);
    matched.push(k);
  }
  const seq = matched.filter((k) => k >= 0);
  const moved = seq.some((k, i) => i > 0 && k < seq[i - 1]);
  if (!moved) return { moved: false, aligned: prev, order: [] };
  // The earlier slides in the later order; slides not matched keep their old place among them.
  const rest = a.map((x, i) => i).filter((i) => !used.has(i));
  const bodies = matched.map((k) => (k >= 0 ? a[k] : rest.length ? a[rest.shift()] : ''));
  for (const i of rest) bodies.push(a[i]);
  const first = (s) => s.split('\n').find((l) => l.trim()) || '(no text)';
  return { moved: true, aligned: withHeads(bodies), order: b.map((body, i) => `${i + 1}. ${first(body)}`) };
}

// The cells of a .xlsx text as sheetwriting.mjs reads them ({sheet, ref, value}, a formula as
// its formula text), for the snapshots of a local workbook.
export function xlsxCells(text) {
  const out = [];
  let sheet = '';
  for (const line of String(text ?? '').split('\n')) {
    const h = /^## Sheet: (.*)$/.exec(line);
    if (h) {
      sheet = h[1];
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 2 || !/^[A-Z]{1,3}\d+$/.test(parts[0])) continue;
    out.push({ sheet, ref: parts[0], value: parts.length >= 3 && parts[1].startsWith('=') ? parts[1] : parts.slice(1).join('\t') });
  }
  return out;
}
