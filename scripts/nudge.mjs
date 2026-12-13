#!/usr/bin/env node
// didthework doc nudge (Claude Code, and Antigravity through agy-hook.mjs). Separate from hook.mjs
// so live recording stays silent.
//
// PostToolUse on Write, Edit, MultiEdit: if the file is a document, add the characters written to
// a per-session tally under $DTW_HOME/nudge/<session>.json. Nothing is printed.
//
// Stop: if a document crossed the "finished doc" bar since the last nudge, print a Stop-hook block
// decision whose reason asks the agent to offer scoring once. Rules that keep it from nagging:
//   - only when the person is registered and has not turned nudges off (dtw nudge off, DTW_NUDGE=0)
//   - only document files, not hidden folders, temp folders, memory or instruction files
//   - a doc counts when it was created with at least NEW_MIN chars, or when the chars written to it
//     since the last nudge reach max(EDIT_MIN, EDIT_SHARE of its size)
//   - never on a Stop that a Stop hook already continued (stop_hook_active)
//   - not when the agent's last message already mentions didthework (the skill asked)
//   - at most MAX_NUDGES per session; the reason tells the agent to stay quiet if the person declined
// Always exits 0 and never throws into the session.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDirectly } from './lib/main.mjs';
import { readConfigQuiet, dtwHome, SESSION_ID_RE } from './lib/live.mjs';

export const NEW_MIN = 800;
export const EDIT_MIN = 1500;
export const EDIT_SHARE = 0.4;
export const MAX_NUDGES = 2;

const DOC_EXT = new Set(['.md', '.markdown', '.mdx', '.txt', '.html', '.htm']);
const SKIP_NAMES = new Set(['claude.md', 'memory.md', 'agents.md', 'readme.md', 'changelog.md', 'skill.md', 'license.md', 'contributing.md']);
const SKIP_DIRS = new Set(['node_modules', 'memory', 'tmp', 'temp']);

export function nudgeEnabled(cfg = readConfigQuiet()) {
  if (process.env.DTW_NUDGE === '0') return false;
  return !!(cfg && (cfg.token || cfg.secrets_in_keychain) && cfg.nudge !== false);
}

// Tests write docs under the temp folder, so they turn this off.
export const opts = { skipTemp: true };
const tempRoots = () => [os.tmpdir(), safeReal(os.tmpdir()), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];

export function isDocPath(abs) {
  const base = path.basename(abs).toLowerCase();
  if (!DOC_EXT.has(path.extname(base))) return false;
  if (SKIP_NAMES.has(base) || base.endsWith('.mockup.html')) return false;
  if (opts.skipTemp && tempRoots().some((r) => abs.startsWith(r + path.sep))) return false;
  if (abs.startsWith(dtwHome() + path.sep)) return false;
  const dirs = path.dirname(abs).split(path.sep).filter(Boolean);
  return !dirs.some((d) => d.startsWith('.') || SKIP_DIRS.has(d.toLowerCase()));
}

function safeReal(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const stateFile = (sid) => path.join(dtwHome(), 'nudge', `${sid}.json`);

export function readState(sid) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(sid), 'utf8'));
    return { files: s.files && typeof s.files === 'object' ? s.files : {}, nudges: Number(s.nudges) || 0 };
  } catch {
    return { files: {}, nudges: 0 };
  }
}

function writeState(sid, s) {
  fs.mkdirSync(path.dirname(stateFile(sid)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile(sid), JSON.stringify(s), { mode: 0o600 });
}

// Characters a file-writing tool call put into the file.
export function writtenChars(toolName, ti = {}) {
  const len = (s) => (typeof s === 'string' ? s.length : 0);
  if (toolName === 'Write') return len(ti.content);
  if (toolName === 'Edit') return len(ti.new_string);
  if (toolName === 'MultiEdit') return (Array.isArray(ti.edits) ? ti.edits : []).reduce((n, e) => n + len(e?.new_string), 0);
  return 0;
}

function fileSize(abs) {
  try {
    return fs.statSync(abs).size;
  } catch {
    return -1;
  }
}

export function qualifies(f, size) {
  if (size < 0) return false;
  if (f.created && size >= NEW_MIN) return true;
  return f.chars >= Math.max(EDIT_MIN, EDIT_SHARE * size);
}

export function reasonFor(files) {
  const names = files.map((f) => `\`${path.basename(f)}\``).join(', ');
  const one = files.length === 1;
  return [
    `didthework: ${one ? 'a document was' : 'documents were'} written this session (${names}).`,
    'If the person already declined didthework scoring in this session, if you already asked about this doc, or if the doc is a rough draft still in progress, end your turn now with no further message.',
    `Otherwise ask one short question and stop: "Want me to score ${names} with didthework? It reads the sessions behind it and costs tokens."`,
    'Do not score unless they say yes. If they do, follow the didthework stamp-on-doc skill.',
  ].join(' ');
}

// Returns the JSON to print on stdout, or '' for nothing.
export function handle(raw) {
  if (!nudgeEnabled()) return '';
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return '';
  }
  const sid = input?.session_id;
  if (typeof sid !== 'string' || !SESSION_ID_RE.test(sid)) return '';
  const ev = input.hook_event_name;

  if (ev === 'PostToolUse') {
    const f = input.tool_input?.file_path;
    if (typeof f !== 'string' || !f) return '';
    const abs = path.resolve(input.cwd || '/', f);
    if (!isDocPath(abs)) return '';
    const chars = writtenChars(input.tool_name, input.tool_input);
    if (!chars) return '';
    const s = readState(sid);
    const cur = s.files[abs] || { chars: 0, created: false };
    cur.chars += chars;
    if (input.tool_name === 'Write' && input.tool_response?.type === 'create') cur.created = true;
    s.files[abs] = cur;
    writeState(sid, s);
    return '';
  }

  if (ev === 'Stop') {
    if (input.stop_hook_active) return '';
    const s = readState(sid);
    const ready = Object.entries(s.files).filter(([abs, f]) => qualifies(f, fileSize(abs))).map(([abs]) => abs);
    if (!ready.length) return '';
    for (const abs of ready) s.files[abs] = { chars: 0, created: false };
    const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
    const skillAsked = /didthework/i.test(last);
    if (!skillAsked && s.nudges < MAX_NUDGES) s.nudges += 1;
    else {
      writeState(sid, s);
      return '';
    }
    writeState(sid, s);
    return JSON.stringify({ decision: 'block', reason: reasonFor(ready) });
  }
  return '';
}

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  try {
    const out = handle(raw);
    if (out) process.stdout.write(out + '\n');
  } catch {
    // never fail the session
  }
}

if (runDirectly(import.meta.url)) {
  main();
  process.exit(0);
}
