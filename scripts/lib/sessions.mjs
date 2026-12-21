// Finds the Claude Code, Codex, Grok Build and Antigravity sessions that produced an artifact.
// Read-only on ~/.claude/projects, ~/.codex/sessions, ~/.grok/sessions and
// ~/.gemini/antigravity-cli.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonText } from './text.mjs';
import { loadSession, editedPath, wikiReadPath, parentSessionOf, shellTouch, relayPromptsFrom, RELAY_NEEDLES, RELAY_TOOLS } from './transcript.mjs';
import { allRollouts, codexSessionsDir, isCodexRollout, readRolloutBytes, rolloutById, rolloutMayTouch } from './codex.mjs';
import { allGrokSessions, grokSessionsDir, isGrokSession, grokSessionById, grokSiblings, grokMayTouch } from './grok.mjs';
import { allAgySessions, agyBrainDir, isAgySession, agySessionById, agySiblings, agyMayTouch, agyParentOf } from './antigravity.mjs';
import { classify, sameTypeRef, resultFailed, unwrapResult, isTextRead } from './connector.mjs';
import { isOfficeFile } from './office.mjs';

export function projectsDir() {
  return process.env.DTW_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects');
}

function realish(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// All transcript files (main and subagent) under the projects dir.
function allTranscripts(root) {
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
      if (e.isDirectory() && depth < 3 && e.name !== 'tool-results' && e.name !== 'memory') walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

// Which transcript files contain each needle (raw bytes). A plain Node byte scan: about 3
// seconds for 6 GB of transcripts here, where BSD grep took 35. `minMtime` skips files last
// written before that time. Codex rollouts can be filtered further: `codex.minMtime` skips older
// ones, and `codex.check(bytes)` must accept a rollout that contains a needle.
function scan(files, needles, minMtime = 0, codex = {}) {
  const bufs = needles.map((n) => Buffer.from(n, 'utf8'));
  const hits = needles.map(() => []);
  for (const f of files) {
    const isCodex = isCodexRollout(f) || isGrokSession(f) || isAgySession(f);
    const floor = Math.max(minMtime, isCodex ? codex.minMtime || 0 : 0);
    if (floor) {
      try {
        if (fs.statSync(f).mtimeMs < floor) continue;
      } catch {
        continue;
      }
    }
    const b = readBytes(f);
    if (!b) continue;
    const found = bufs.map((n) => b.includes(n));
    if (isCodex && codex.check && found.some(Boolean) && !codex.check(b, f)) continue;
    found.forEach((hit, i) => {
      if (hit) hits[i].push(f);
    });
  }
  return hits;
}

const jsonEnc = (s) => JSON.stringify(s).slice(1, -1);

// A transcript's bytes (Codex rollouts may be zstd-compressed). null when unreadable.
function readBytes(f) {
  if (isCodexRollout(f)) return readRolloutBytes(f);
  try {
    return fs.readFileSync(f);
  } catch {
    return null;
  }
}

// Claude Code transcripts plus Codex rollouts, Grok Build session logs and Antigravity transcripts.
function allSessionFiles() {
  return [...allTranscripts(projectsDir()), ...allRollouts(codexSessionsDir()), ...allGrokSessions(grokSessionsDir()), ...allAgySessions(agyBrainDir())];
}

// Candidate session files for `needles`, and the prompts AI sessions sent into other sessions
// (so a "user" turn that is really a relayed AI prompt is not taken for the person's words).
// A relay into a session is sent by a session that was still being written after the receiving
// session began, so only transcripts modified since the earliest candidate began are scanned.
function candidatesAndRelays(needles, codex = {}) {
  const all = allSessionFiles();
  const cands = new Set(scan(all, needles.map(jsonEnc), 0, codex).flat());
  let start = Infinity;
  for (const f of sessionFilesFor(cands)) {
    try {
      const st = fs.statSync(f);
      start = Math.min(start, st.birthtimeMs || st.ctimeMs);
    } catch {
      // gone
    }
  }
  if (!Number.isFinite(start)) return { cands, relayPrompts: new Set() };
  // A session of any host can start or prompt another (December 21, 2026): Claude Code
  // transcripts are matched on the raw tool-call line, and Codex, Grok Build and Antigravity
  // sessions are read with their own readers, which name an MCP call mcp__<server>__<tool>.
  const claude = (f) => !isCodexRollout(f) && !isGrokSession(f) && !isAgySession(f);
  const since = start - 3_600_000;
  const relayFiles = scan(all.filter(claude), RELAY_NEEDLES, since).flat();
  const otherFiles = scan(all.filter((f) => !claude(f)), OTHER_RELAY_NEEDLES, since, { minMtime: since }).flat();
  return { cands, relayPrompts: relaysIn([...new Set([...relayFiles, ...otherFiles])]) };
}

// The prompts the sessions in `files` sent into other sessions, with who sent each
// (relayPrompts.senders), for sessions of any host.
export function relaysIn(files) {
  const claude = (f) => !isCodexRollout(f) && !isGrokSession(f) && !isAgySession(f);
  const set = relayPromptsFrom(files.filter(claude));
  addOtherRelays(set, files.filter((f) => !claude(f)));
  return set;
}

// Raw bytes that show a session-starting call in a Codex, Grok Build or Antigravity session.
const OTHER_RELAY_NEEDLES = ['spawn_session', 'send_prompt', 'create_session', 'SendMessage'];
function addOtherRelays(set, files) {
  if (!set.senders) set.senders = new Map();
  for (const f of files) {
    let s;
    try {
      s = loadSession(f);
    } catch {
      continue;
    }
    const from = isAgySession(f) ? agyParentOf(f) : f;
    for (const r of s.records) {
      if (r.kind !== 'tool_use' || !RELAY_TOOLS.test(String(r.name || '').split('__').pop())) continue;
      const p = r.input?.prompt ?? r.input?.message;
      if (typeof p !== 'string' || !p.trim()) continue;
      const k = canonText(p);
      set.add(k);
      if (!set.senders.has(k)) set.senders.set(k, new Set());
      set.senders.get(k).add(from);
    }
  }
}

function sessionFilesFor(candidates) {
  const set = new Set();
  for (const f of candidates) {
    const parent = isAgySession(f) ? agyParentOf(f) : parentSessionOf(f);
    if (fs.existsSync(parent)) set.add(parent);
  }
  return [...set].sort();
}

function sameFile(a, b) {
  return a === b || realish(a) === realish(b);
}


function summarize(s, touches, role = 'producing') {
  const shell = touches.filter((r) => r.name === 'Bash').length;
  return { ...s, role, touches: touches.length, shellTouches: shell, firstTouch: touches[0].t, lastTouch: touches[touches.length - 1].t };
}

// Content of `absPath` that a record shows, if any: full Read result, pre-edit originalFile,
// file-history snapshot.
export function observedContent(r, absPath, uses) {
  if (r.kind === 'snapshot' && r.path === absPath) {
    try {
      return fs.readFileSync(r.backup, 'utf8');
    } catch {
      return undefined;
    }
  }
  if (r.kind !== 'tool_result' || !r.result) return undefined;
  const use = uses.get(r.id);
  if (!use) return undefined;
  if (use.name === 'Read' && r.result.file && path.resolve(r.result.file.filePath || use.input?.file_path || '') === absPath) {
    const f = r.result.file;
    const full = (f.startLine ?? 1) <= 1 && (!f.totalLines || f.numLines >= f.totalLines);
    return full && typeof f.content === 'string' ? f.content : undefined;
  }
  if (editedPath(use) && path.resolve(editedPath(use)) === absPath && typeof r.result.originalFile === 'string') return r.result.originalFile;
  return undefined;
}

// A shell write counts as producing unless content evidence shows it changed nothing: the file
// content observed just before and just after the command (in the same session) is identical.
// Without evidence on both sides, the write evidence alone counts.
function confirmedShellWrites(s, absPath, shellRecs) {
  const uses = new Map(s.records.filter((r) => r.kind === 'tool_use').map((r) => [r.id, r]));
  const obs = [];
  s.records.forEach((r, i) => {
    const c = observedContent(r, absPath, uses);
    if (c !== undefined) obs.push({ i, c });
  });
  const norm = (x) => x.replace(/\r\n/g, '\n').replace(/\s+$/gm, '');
  return shellRecs.filter((rec) => {
    const tw = shellTouch(rec, absPath)?.write;
    const idx = s.records.indexOf(rec);
    const before = [...obs].reverse().find((o) => o.i < idx);
    if (tw && typeof tw.content === 'string' && !tw.append) return !before || norm(before.c) !== norm(tw.content);
    const after = obs.find((o) => o.i > idx);
    if (before && after) return norm(before.c) !== norm(after.c);
    return true;
  });
}

function producingTouches(s, absList) {
  const tool = [];
  const shell = [];
  for (const r of s.records) {
    const p = editedPath(r);
    if (p) {
      if (absList.some((a) => sameFile(p, a))) tool.push(r);
      continue;
    }
    if (r.kind === 'tool_use' && r.name === 'Bash' && absList.some((a) => shellTouch(r, a)?.write)) shell.push(r);
  }
  return { tool, shell };
}

// Office files (.docx, .xlsx, .pptx) cannot be written with the file tools: the agent writes them
// with scripts. A successful shell command counts as producing when it names the file and runs
// something that may write it, or runs a script that this session wrote and whose text names the
// file. Reads (unzip -l, ls) are not writes.
function officeTouches(s, absList) {
  const base = path.basename(absList[0]);
  const scripts = new Set();
  for (const r of s.records) {
    if (r.kind === 'tool_use' && r.name === 'Write' && typeof r.input?.content === 'string' && r.input.content.includes(base)) scripts.add(path.basename(r.input.file_path || ''));
  }
  scripts.delete('');
  const failed = new Set(s.records.filter((r) => r.kind === 'tool_result' && r.isError).map((r) => r.id));
  const out = [];
  for (const r of s.records) {
    if (r.kind !== 'tool_use' || r.name !== 'Bash' || failed.has(r.id)) continue;
    const cmd = String(r.input?.command || '');
    const st = absList.map((a) => shellTouch(r, a)).find((x) => x && !x.broad);
    if (st && (st.write || st.maybe)) out.push(r);
    else if ([...scripts].some((sc) => cmd.includes(sc))) out.push(r);
  }
  return out;
}

// Sessions whose Write/Edit/MultiEdit/NotebookEdit calls (including subagents') touched
// `docPath`, plus sessions with a shell command that writes it (shell.mjs) and is not contradicted
// by content evidence. Reads and mentions do not count.
export function findDocSessions(docPath) {
  const abs = path.resolve(docPath);
  const office = isOfficeFile(abs);
  const real = realish(abs);
  const absList = real !== abs ? [abs, real] : [abs];
  // Prefilter on the file name: shell edits often name the file relative to a `cd`.
  // Codex sessions that only mention the name (very common for names like plan.md) are skipped
  // before the full parse: one of their edits or shell commands must name the file.
  const mayTouch = (b, f) => (isGrokSession(f) ? grokMayTouch(b, path.basename(abs)) : isAgySession(f) ? agyMayTouch(b, path.basename(abs)) : rolloutMayTouch(b, path.basename(abs)));
  const { cands, relayPrompts } = candidatesAndRelays([path.basename(abs)], office ? {} : { check: mayTouch });
  const out = [];
  for (const sf of sessionFilesFor(cands)) {
    const s = loadSession(sf, { relayPrompts });
    const { tool, shell } = producingTouches(s, absList);
    const ok = office ? officeTouches(s, absList) : absList.flatMap((a) => confirmedShellWrites(s, a, shell));
    const touches = [...new Set([...tool, ...ok])].sort((x, y) => s.records.indexOf(x) - s.records.indexOf(y));
    if (touches.length) out.push({ ...summarize(s, touches), ...(office ? { touchIds: touches.map((r) => r.id) } : {}) });
  }
  out.relayPrompts = relayPrompts;
  if (office && !out.length) return reviewSessions(abs, cands, relayPrompts);
  return sortByFirst(out);
}

// An Office file the person wrote and the agent only read or reviewed can be stamped too (decided
// by Karl Wirth, December 17, 2026): Writing is n/a and the text already in it stays unknown.
// The sessions are those whose agent read the file: a Read of it, or a shell command that names
// it (pandoc report.docx -t markdown, a python -c that opens it). Each is marked reviewOnly, and
// readIds names the calls that read it.
function reviewSessions(abs, cands, relayPrompts) {
  const out = [];
  const base = path.basename(abs);
  const dir = path.dirname(abs);
  for (const sf of sessionFilesFor(cands)) {
    const s = loadSession(sf, { relayPrompts });
    const failed = new Set(s.records.filter((r) => r.kind === 'tool_result' && r.isError).map((r) => r.id));
    const hits = s.records.filter((r) => {
      if (r.kind !== 'tool_use' || failed.has(r.id)) return false;
      if (r.name === 'Read') return path.resolve(r.cwd || '/', r.input?.file_path || '') === abs;
      if (r.name !== 'Bash' || typeof r.input?.command !== 'string') return false;
      const cmd = r.input.command;
      return cmd.includes(abs) || (cmd.includes(base) && (cmd.includes(dir) || r.cwd === dir));
    });
    if (hits.length) out.push({ ...summarize(s, hits), reviewOnly: true, readIds: hits.map((r) => r.id) });
  }
  out.relayPrompts = relayPrompts;
  out.reviewOnly = out.length > 0;
  return sortByFirst(out);
}

function sortByFirst(list) {
  const extra = list.relayPrompts;
  const sorted = list.sort((a, b) => Date.parse(a.firstTouch || 0) - Date.parse(b.firstTouch || 0));
  sorted.relayPrompts = extra;
  return sorted;
}

// Sessions with cwd inside `repoRoot`, active between `fromMs` and `toMs`, that changed any of
// `files` (absolute paths) inside that window, with file tools or shell writes.
// fileFrom (December 17, 2026): optional Map of absolute path -> start of that file's own window.
// A change of a file counts from that file's start, so work done before the newest commit of the
// base branch still counts after a rebase, a squash or a merge of the base into the branch.
// hand (December 17, 2026): optional Map of session id -> [{t}] hand changes of the files that the
// session's working-tree checkpoints show (checkpoint.mjs). A session in which the person only
// typed, and the agent changed none of the files, still counts.
export function findCommitSessions(repoRoot, files, fromMs, toMs, fileFrom = null, hand = null) {
  const rootReal = realish(repoRoot);
  const inside = (p) => {
    if (!p) return false;
    const r = realish(p);
    return r === rootReal || r.startsWith(rootReal + path.sep) || p === repoRoot || p.startsWith(repoRoot + path.sep);
  };
  // A Codex session last written before the window cannot have changed anything in it.
  const { cands, relayPrompts } = candidatesAndRelays([...new Set([repoRoot, rootReal])], { minMtime: fromMs });
  const absList = [...new Set(files.flatMap((f) => [path.resolve(f), realish(f)]))];
  const out = [];
  for (const sf of sessionFilesFor(cands)) {
    const s = loadSession(sf, { relayPrompts });
    if (!s.records.some((r) => inside(r.cwd)) && !inside(s.cwd)) continue;
    const startOf = (r) => {
      if (!fileFrom) return fromMs;
      const p = editedPath(r);
      const hit = files.filter((f) => (p ? sameFile(p, path.resolve(f)) || sameFile(p, realish(f)) : shellTouch(r, path.resolve(f))?.write || shellTouch(r, realish(f))?.write));
      const starts = hit.map((f) => fileFrom.get(path.resolve(f))).filter((x) => x !== undefined);
      return starts.length ? Math.min(...starts) : fromMs;
    };
    const inWin = (r) => {
      const t = r.t ? Date.parse(r.t) : NaN;
      return t >= startOf(r) && t <= toMs;
    };
    const { tool, shell } = producingTouches(s, absList);
    const ok = new Set(absList.flatMap((a) => confirmedShellWrites(s, a, shell.filter((r) => shellTouch(r, a)?.write))));
    const typed = (hand?.get(s.sessionId) || []).filter((h) => Date.parse(h.t) <= toMs);
    const touches = [...[...tool, ...shell.filter((r) => ok.has(r))].filter(inWin), ...typed].sort((x, y) => Date.parse(x.t) - Date.parse(y.t));
    if (touches.length) out.push(summarize(s, touches));
  }
  out.relayPrompts = relayPrompts;
  return sortByFirst(out);
}

// ---------- related sessions ----------

// A session file by id, anywhere under the projects dir.
export function sessionFileById(id) {
  const root = projectsDir();
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    dirs = [];
  }
  for (const d of dirs) {
    const f = path.join(root, d, `${id}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return rolloutById(id) || grokSessionById(id) || agySessionById(id);
}

// Sessions that shaped the artifact without changing it: in the same project folders as the
// producing sessions, a PERSON message names the artifact (`names`: basename, path, repo-relative
// path) or the AI read it (`paths`), at a time within [from, to]. Producing sessions excluded.
// fileFrom (commits and ranges): Map path -> the time the file was last committed before this
// change. A session counts for a file only from then on, because that is when this change to it
// was written (December 21, 2026: a project's changelog drew in sessions from two weeks before).
export function findRelatedSessions({ producing, names, paths, from, to, relayPrompts = null, extraHit = null, fileFrom = null }) {
  // A submodule in a commit is a folder, not a file: its name ("mac", "ios") is no evidence that a
  // message was about this work, and reading inside it is not reading the change (December 21,
  // 2026: in one project every message that "named" a file of one commit had named a submodule).
  const isDir = (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const folders = paths.filter(isDir);
  paths = paths.filter((p) => !folders.includes(p));
  names = names.filter((n) => n && !folders.some((d) => n === d || d.endsWith(`${path.sep}${n}`) || d.endsWith(`/${n}`)));
  if (!names.length && !paths.length) return [];
  const since = (p) => Math.max(from, fileFrom?.get(p) ?? from);
  const fileOfName = (n) => paths.find((p) => p === n || p.endsWith(`${path.sep}${n}`) || p.endsWith(`/${n}`));
  const after = (r, p) => Date.parse(r.t) >= (p ? since(p) : from);
  const exclude = new Set(producing.map((s) => s.file));
  const own = (f) => isGrokSession(f) || isAgySession(f);
  const dirs = [...new Set(producing.filter((s) => !own(s.file)).map((s) => path.dirname(s.file)))];
  const files = [...new Set(producing.filter((s) => own(s.file)).flatMap((s) => (isGrokSession(s.file) ? grokSiblings(s.file) : agySiblings(s.file))))];
  for (const d of dirs) {
    let ents = [];
    try {
      ents = fs.readdirSync(d);
    } catch {
      continue;
    }
    for (const e of ents) if (e.endsWith('.jsonl') || isCodexRollout(e)) files.push(path.join(d, e));
  }
  // Sessions of the other hosts in the same project (December 21, 2026): a person may think in
  // Codex about work a Claude Code session wrote, or the other way round. Claude Code keeps a
  // project's sessions in a folder named after its path; the others are matched on their working
  // folder after loading.
  const cwds = [...new Set(producing.map((s) => s.cwd).filter(Boolean).map(realish))];
  const sameProject = (cwd) => {
    if (!cwd) return false;
    const c = realish(cwd);
    return cwds.some((p) => c === p || c.startsWith(p + path.sep) || p.startsWith(c + path.sep));
  };
  for (const c of cwds) {
    const d = path.join(projectsDir(), c.replace(/[^A-Za-z0-9-]/g, '-'));
    if (dirs.includes(d)) continue;
    try {
      for (const e of fs.readdirSync(d)) if (e.endsWith('.jsonl')) files.push(path.join(d, e));
    } catch {
      // no Claude Code sessions in this folder
    }
  }
  const otherHost = new Set();
  for (const f of [...allRollouts(codexSessionsDir()), ...allGrokSessions(grokSessionsDir()), ...allAgySessions(agyBrainDir())]) {
    if (files.includes(f)) continue;
    files.push(f);
    otherHost.add(f);
  }
  const needles = [...new Set([...names, ...paths.map((p) => path.basename(p))])].map((n) => Buffer.from(jsonEnc(n)));
  const out = [];
  for (const f of files) {
    if (exclude.has(f)) continue;
    try {
      if (fs.statSync(f).mtimeMs < from) continue;
      const b = readBytes(f);
      if (!b || !needles.some((n) => b.includes(n))) continue;
    } catch {
      continue;
    }
    const s = loadSession(f, { relayPrompts });
    // Codex files its sessions by date, not by project, so its folder says nothing about the project.
    if ((otherHost.has(f) || isCodexRollout(f)) && !sameProject(s.cwd) && !s.records.some((r) => sameProject(r.cwd))) continue;
    const pathSet = new Set(paths);
    const hits = s.records.filter((r) => {
      const t = r.t ? Date.parse(r.t) : NaN;
      if (!(t >= from && t <= to)) return false;
      if (r.kind === 'person') return names.some((n) => namesInText(r.text, n) && after(r, fileOfName(n)));
      if (extraHit && extraHit(r)) return true;
      if (r.kind === 'tool_use' && r.name === 'Read') {
        const p = path.resolve(r.input?.file_path || '');
        return pathSet.has(p) && after(r, p);
      }
      if (wikiReadPath(r)) return pathSet.has(wikiReadPath(r)) && after(r, wikiReadPath(r));
      if (r.kind === 'tool_use' && r.name === 'Bash' && typeof r.input?.command === 'string') {
        // the AI looked at it through the shell (cat, grep, ...): the command names the path, or
        // names the file in its directory
        const cmd = r.input.command;
        return paths.some((p) => (cmd.includes(p) || (cmd.includes(path.basename(p)) && (cmd.includes(path.dirname(p)) || r.cwd === path.dirname(p)))) && after(r, p));
      }
      return false;
    });
    if (!hits.length) continue;
    // A session with no message from the person in the window adds nothing to Thinking, only
    // text for the scorer to read (December 21, 2026: in one project these were sessions another
    // session started; the session that started one is added by startingSessions instead).
    const inWin = (r) => {
      const t = r.t ? Date.parse(r.t) : NaN;
      return t >= from && t <= to;
    };
    if (!s.records.some((r) => r.kind === 'person' && inWin(r))) continue;
    out.push(summarize(s, hits, 'related'));
  }
  return sortByFirst(out);
}

// Does `text` name `n` as a whole word: "Changes.md" in "see Changes.md," but "mac" not in
// "machine" and "ios" not in "scenarios".
export function namesInText(text, n) {
  const word = /[\p{L}\p{N}_]/u;
  for (let i = text.indexOf(n); i !== -1; i = text.indexOf(n, i + 1)) {
    const before = i > 0 ? text[i - 1] : '';
    const after = text[i + n.length] || '';
    if (!(before && word.test(before) && word.test(n[0])) && !(after && word.test(after) && word.test(n[n.length - 1]))) return true;
  }
  return false;
}

// The sessions that started the producing sessions (December 21, 2026, decided by Karl Wirth): a
// session another session started (Nimbalyst spawn_session or send_prompt, a SendMessage) has only
// an AI-written prompt, and the person's thinking is in the session that sent it. Each sender is
// added as a related session, and its own sender in turn, up to `depth` levels.
export function startingSessions(producing, relayPrompts, depth = 3) {
  const senders = relayPrompts?.senders || new Map();
  const have = new Set(producing.map((s) => s.file));
  const out = [];
  const keys = [...senders.keys()];
  const sentBy = (text) => {
    const c = canonText(text);
    const found = new Set();
    for (const k of keys) {
      const head = k.slice(0, 200);
      if (c === k || (head.length >= 40 && c.includes(head))) for (const f of senders.get(k)) found.add(f);
    }
    return found;
  };
  let level = producing;
  for (let d = 0; d < depth && level.length; d++) {
    const next = [];
    for (const s of level) {
      // A child agent the host started itself and that names its parent (Codex spawn_agent).
      const parent = s.parentThread ? rolloutById(s.parentThread) : null;
      if (parent && !have.has(parent) && fs.existsSync(parent)) {
        have.add(parent);
        const p = loadSession(parent, { relayPrompts });
        const ts = p.records.map((x) => x.t).filter(Boolean);
        const started = { ...p, role: 'related', startedBy: true, touches: 0, shellTouches: 0, firstTouch: ts[0], lastTouch: ts[ts.length - 1] };
        out.push(started);
        next.push(started);
      }
      for (const r of s.records) {
        if (r.kind !== 'relay') continue;
        for (const f of sentBy(r.text)) {
          if (have.has(f) || !fs.existsSync(f)) continue;
          have.add(f);
          const p = loadSession(f, { relayPrompts });
          const ts = p.records.map((x) => x.t).filter(Boolean);
          const started = { ...p, role: 'related', startedBy: true, touches: 0, shellTouches: 0, firstTouch: ts[0], lastTouch: ts[ts.length - 1] };
          out.push(started);
          next.push(started);
        }
      }
    }
    level = next;
  }
  return out;
}

// Load sessions named with --session as related sessions (ignored if already producing).
export function explicitSessions(ids, producing, relayPrompts = null) {
  const have = new Set(producing.map((s) => s.sessionId || path.basename(s.file).replace(/\.jsonl(\.zst)?$/, '')));
  const out = [];
  for (const id of ids) {
    if (have.has(id)) continue;
    const f = sessionFileById(id);
    if (!f) throw new Error(`no session ${id} under ${projectsDir()}, ${codexSessionsDir()}, ${grokSessionsDir()} or ${agyBrainDir()}`);
    const s = loadSession(f, { relayPrompts });
    const ts = s.records.map((r) => r.t).filter(Boolean);
    out.push({ ...s, role: 'related', explicit: true, touches: 0, shellTouches: 0, firstTouch: ts[0], lastTouch: ts[ts.length - 1] });
    have.add(id);
  }
  return out;
}

// ---------- earlier sessions worth offering ----------
// Thinking often happens in sessions that never name the artifact: they wrote the plans and notes
// the producing sessions later read. These are offered to the person, never added on their own
// (December 1, 2026, Karl Wirth: the home page stamp missed six design sessions this way).

const SOURCE_EXT = new Set(['.md', '.mdx', '.txt', '.rst', '.html', '.htm', '.docx']);
// Hidden folders hold tool state (evidence packages, caches), never the person's documents.
const SOURCE_SKIP_DIR = /[\\/](node_modules|memory|tool-results|\.[^\\/]+)[\\/]/;
const SOURCE_SKIP_NAME = new Set(['CLAUDE.md', 'MEMORY.md', 'AGENTS.md', 'SKILL.md']);
const GENERIC_DIR = new Set(['documents', 'downloads', 'projects', 'templates', 'resources', 'examples', 'articles', 'meetings', 'proposals', 'research', 'planning', 'personal']);

function isSourceDoc(p, allowTemp = false) {
  if (!path.isAbsolute(p) || !SOURCE_EXT.has(path.extname(p).toLowerCase())) return false;
  if (SOURCE_SKIP_NAME.has(path.basename(p)) || SOURCE_SKIP_DIR.test(p)) return false;
  if (allowTemp) return true;
  const tmp = realish(os.tmpdir());
  return !(p.startsWith(tmp + path.sep) || p.startsWith('/tmp/') || p.startsWith('/private/tmp/') || p.startsWith('/var/folders/'));
}

const DOC_NAME = /[\w.@%+ -]*[\w)]\.(?:md|mdx|txt|rst|html|htm|docx)\b/gi;

// Document paths a shell command names: absolute paths (quoted or not), and document names
// relative to the command's folder or to a folder the command names. Only files that exist count.
function shellDocPaths(cmd, cwd) {
  const out = new Set();
  const dirs = new Set(cwd ? [cwd] : []);
  const abs = [...cmd.matchAll(/["'](\/[^"'\n]+)["']/g), ...cmd.matchAll(/(?:^|[\s=(])(\/[^\s"'`<>|;&()]+)/g)].map((m) => m[1].replace(/[.,:]+$/, ''));
  for (const p of abs) {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) dirs.add(p);
    else out.add(p);
  }
  for (const m of cmd.matchAll(DOC_NAME)) {
    const name = m[0].trim().split(/\s+/).pop();
    if (!name || name.startsWith('/')) continue;
    for (const d of dirs) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) out.add(p);
    }
  }
  return [...out];
}

// Documents the producing sessions read, with the Read tool or a shell command, most-read first.
// The artifact itself, instruction and memory files, temp and hidden folders and code are left out.
export function sourceFilesOf(producing, artifactPaths, { max = 60, allowTemp = false } = {}) {
  const skip = new Set(artifactPaths.flatMap((a) => [a, realish(a)]));
  const count = new Map();
  const seen = new Map();
  for (const s of producing) {
    for (const r of s.records) {
      if (r.kind !== 'tool_use') continue;
      let paths = [];
      if (r.name === 'Read' && typeof r.input?.file_path === 'string') paths = [path.resolve(r.input.file_path)];
      else if (r.name === 'Bash' && typeof r.input?.command === 'string') {
        const key = (r.cwd || '') + '\0' + r.input.command;
        if (!seen.has(key)) seen.set(key, shellDocPaths(r.input.command, r.cwd));
        paths = seen.get(key);
      }
      for (const p of paths) {
        if (skip.has(p) || !isSourceDoc(p, allowTemp)) continue;
        count.set(p, (count.get(p) || 0) + 1);
      }
    }
  }
  return [...count.entries()].sort((x, y) => y[1] - x[1]).slice(0, max).map(([p]) => p);
}

// Claude Code sessions, in any project, that edited one of the source documents or a file under
// one of `folders` with the file tools, up to `before`. Sessions in `exclude` are left out.
// Returns [{file, sessionId, firstTouch, lastTouch, edits, personMessages, files}] by date.
export function findSourceSessions({ producing, artifactPaths, folders = [], before = Infinity, exclude = [], relayPrompts = null, maxLoad = 80, allowTemp = false }) {
  const sources = new Set(sourceFilesOf(producing, artifactPaths, { allowTemp }));
  const dirs = folders.map((f) => realish(path.resolve(f)));
  if (!sources.size && !dirs.length) return [];
  // One needle per folder keeps the byte scan fast: the folders of the source documents, plus
  // the folders the person named.
  const needleDirs = [...new Set([...[...sources].map((p) => path.dirname(p)), ...dirs])].slice(0, 24);
  // A folder that was moved keeps its name: "<folder>/<file>" also matches a session that wrote
  // the same file at the old location. Only for folder names distinctive enough to mean something.
  const tails = new Set();
  const tailOf = (p) => path.basename(path.dirname(p)) + path.sep + path.basename(p);
  const distinctive = (d) => path.basename(d).length >= 8 && !GENERIC_DIR.has(path.basename(d).toLowerCase());
  for (const p of sources) if (distinctive(path.dirname(p))) tails.add(tailOf(p));
  for (const d of dirs.filter(distinctive)) {
    try {
      for (const e of fs.readdirSync(d).slice(0, 400)) if (SOURCE_EXT.has(path.extname(e).toLowerCase())) tails.add(path.basename(d) + path.sep + e);
    } catch {
      // unreadable folder: nothing to add
    }
  }
  const movedNeedles = [...new Set([...tails].map((t) => path.sep + t.split(path.sep)[0] + path.sep))].slice(0, 12);
  const needles = [...needleDirs.map((d) => d + path.sep), ...movedNeedles].map(jsonEnc);
  const hits = scan(allTranscripts(projectsDir()), needles).flat();
  const skip = new Set([...producing, ...exclude].map((s) => s.file));
  const skipArtifact = new Set(artifactPaths.flatMap((a) => [a, realish(a)]));
  const inFolder = (p) => dirs.some((d) => p.startsWith(d + path.sep));
  const out = [];
  // Many sessions only mention a folder in passing. Load the ones that name it most, so a busy
  // folder does not push the sessions that worked in it past the limit.
  const bufs = needles.map((n) => Buffer.from(n, 'utf8'));
  const weight = (f) => {
    const b = readBytes(f);
    if (!b) return 0;
    let n = 0;
    for (const nd of bufs) for (let i = b.indexOf(nd); i !== -1 && n < 500; i = b.indexOf(nd, i + nd.length)) n++;
    return n;
  };
  const ranked = sessionFilesFor(new Set(hits))
    .filter((x) => !skip.has(x))
    .map((f) => [f, weight(f)])
    .sort((x, y) => y[1] - x[1])
    .slice(0, maxLoad)
    .map(([f]) => f);
  for (const f of ranked) {
    let s;
    try {
      s = loadSession(f, { relayPrompts });
    } catch {
      continue;
    }
    const wrote = (r) => {
      const e = editedPath(r);
      if (e) return path.resolve(e);
      if (r.kind !== 'tool_use' || r.name !== 'Bash' || typeof r.input?.command !== 'string') return null;
      // a shell write (heredoc, redirect, tee) of one of the source documents
      for (const src of sources) if (r.input.command.includes(path.basename(src)) && shellTouch(r, src)?.write) return src;
      return null;
    };
    const edits = [];
    for (const r of s.records) {
      const p = wrote(r);
      if (!p || skipArtifact.has(p)) continue;
      const t = r.t ? Date.parse(r.t) : NaN;
      if ((sources.has(p) || inFolder(p) || inFolder(realish(p)) || tails.has(tailOf(p))) && !(t > before)) edits.push({ t: r.t, p });
    }
    const personMessages = s.records.filter((r) => r.kind === 'person').length;
    // a session with no message from the person holds none of their thinking
    if (!edits.length || !personMessages) continue;
    out.push({
      file: s.file,
      sessionId: s.sessionId || path.basename(f, '.jsonl'),
      firstTouch: edits[0].t,
      lastTouch: edits[edits.length - 1].t,
      edits: edits.length,
      personMessages,
      files: [...new Set(edits.map((e) => path.basename(e.p)))].slice(0, 4),
    });
  }
  return out.sort((x, y) => Date.parse(x.firstTouch || 0) - Date.parse(y.firstTouch || 0));
}

// ---------- artifacts in outside apps (connector tools) ----------

// Sessions whose connector (MCP) calls created or changed the artifact `ref` (connector.mjs),
// following copies back to their source: a session that changed the source before the copy was
// made produced text that is in the artifact. Returns the producing sessions plus, for the
// evidence package:
//   touches: Map tool_use id -> {member, role, source}   (writes and creations, within each
//            member's window)
//   reads:   Map tool_use id -> member                   (reads whose result is the text)
//   invalidating: Map tool_use id -> member, calls that may change it (writes, creations, metadata)
//   members: [{id, until, via}]                          (the artifact, then each source)
export function findConnectorSessions(ref, { maxDepth = 6 } = {}) {
  const members = [{ id: ref.id, until: Infinity, via: null }];
  const touches = new Map();
  const reads = new Map();
  const invalidating = new Map();
  const loaded = new Map();
  const bySession = new Map();
  const readsBySession = new Map();
  let relayPrompts = new Set();
  for (let k = 0; k < members.length && k <= maxDepth; k++) {
    const m = members[k];
    const mref = k === 0 ? ref : sameTypeRef(ref, m.id);
    const cr = candidatesAndRelays(mref.needles);
    for (const p of cr.relayPrompts) relayPrompts.add(p);
    for (const sf of sessionFilesFor(cr.cands)) {
      if (!loaded.has(sf)) loaded.set(sf, loadSession(sf, { relayPrompts: cr.relayPrompts }));
      const s = loaded.get(sf);
      const results = new Map(s.records.filter((r) => r.kind === 'tool_result').map((r) => [r.id, r]));
      for (const r of s.records) {
        if (r.kind !== 'tool_use') continue;
        const res = results.get(r.id);
        const c = classify(r, res ? unwrapResult(res.text) : '', mref);
        if (!c.role) continue;
        const t = r.t ? Date.parse(r.t) : NaN;
        if (t > m.until) continue;
        if (c.role === 'write' || c.role === 'create' || c.role === 'meta') invalidating.set(r.id, m.id);
        if (c.role === 'read' && res && !resultFailed(res) && isTextRead(r)) reads.set(r.id, m.id);
        if (c.role === 'read' && k === 0 && res && !resultFailed(res)) {
          if (!readsBySession.has(sf)) readsBySession.set(sf, []);
          readsBySession.get(sf).push(r);
        }
        if ((c.role === 'write' || c.role === 'create') && res && !resultFailed(res)) {
          touches.set(r.id, { member: m.id, role: c.role, source: k > 0 });
          if (!bySession.has(sf)) bySession.set(sf, []);
          bySession.get(sf).push(r);
          if (c.role === 'create' && c.parent && !members.some((x) => x.id === c.parent)) members.push({ id: c.parent, until: t, via: m.id });
        }
      }
    }
  }
  const out = [];
  for (const [sf, recs] of bySession) {
    const s = loaded.get(sf);
    const sorted = [...new Set(recs)].sort((x, y) => s.records.indexOf(x) - s.records.indexOf(y));
    out.push(summarize(s, sorted));
  }
  // No agent call created or changed it, but agents read it: the person wrote it and the agent only
  // reviewed it (decided by Karl Wirth, December 17, 2026). Those sessions are returned, marked
  // reviewOnly, so it can be stamped with Writing n/a.
  let reviewOnly = false;
  if (!out.length) {
    for (const [sf, recs] of readsBySession) {
      const s = loaded.get(sf);
      const sorted = [...new Set(recs)].sort((x, y) => s.records.indexOf(x) - s.records.indexOf(y));
      out.push({ ...summarize(s, sorted), reviewOnly: true, readIds: sorted.map((r) => r.id) });
    }
    reviewOnly = out.length > 0;
  }
  out.relayPrompts = relayPrompts;
  const sessions = sortByFirst(out);
  return { sessions, touches, reads, invalidating, members, reviewOnly };
}
