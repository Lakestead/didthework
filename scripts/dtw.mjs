#!/usr/bin/env node
// didthework CLI. Node 24, ES modules, no dependencies.
//
//   dtw register <handle>
//   dtw prepare <file> [--label TEXT] [--work-kind KIND] [--session ID ...] [--no-related]
//               [--folder DIR ...] [--with-sources]   earlier sessions that wrote the documents these
//               sessions read, or files under DIR, are listed as candidates; --with-sources adds them
//   dtw prepare --commit [SHA] [--label TEXT] [--work-kind KIND] [--session ID ...] [--no-related]
//   dtw prepare --pr N|URL | --range BASE..HEAD   a pull request or branch: every commit in it
//   dtw prepare <app link or id> [--type gdoc|gsheet|gslides|gdrive|m365|slack] --text <export file>
//                                                 an artifact in an outside app (connector tools)
//               [--revisions FILE] [--comments FILE]   a Google file's revision and comment lists, as a
//                                                 connector returned them (read locally, never sent)
//   dtw finalize <run-id> <scorer-output.json> [--dry-run] [--label TEXT] [--work-kind KIND]
//                [--replaces ID | --no-replaces] [--model ID]
//   dtw targets [set <work_kind> <thinking> <doing>]   kept on this machine
//   dtw name "Karl Wirth"                              kept on this machine, sent with each stamp
//   dtw check [github | clear]     check your name: sign in to your GitHub account, and your marks then
//                                   show it. The check is kept on this machine.
//   dtw check email <address> then dtw check code <code>
//                                   Team plan: prove you work at your company, and your marks show its
//                                   name for 30 days. Only for domains whose company has a Team plan.
//   dtw sign <id> [--print] [--wait [SECONDS]]
//   dtw line <id>
//   dtw mark <id> [--format text|markdown|html|slack]
//                 the signed mark: its link (didthework.com/v#...) carries the scores signed by
//                 didthework, checked in the reader's browser.
//   dtw trends                      your stamps, trends and targets, as a page built on this machine
//   dtw migrate                     copy stamps made before plugin 0.11.0 home, then delete them from the site
//   dtw export [file]               back up stamps, name and targets (no token) to ~/.didthework/backups
//                                   unless a file is named; dtw import <file> restores
//   dtw keychain                    move the token from config.json into the macOS Keychain
//   dtw summary <run-id> <file>     optional: the person's own summary, judged per key claim
//   dtw live [on|off|flush]
//   dtw nudge [on|off]
//   dtw checkpoints [on|off|purge]
//   dtw status
//   dtw setup                        what is left to set up on this computer, with the exact commands
//   dtw help [--codex]               how to use didthework, in plain words
//   dtw update [--force]             download the newest version from your download link and reinstall it
//   dtw open
//   dtw rotate                      new account token; signs out every browser, voids old sign-in links
//   dtw delete-account [handle]     delete the account on the site (asks for the handle to confirm);
//                                   --lost-passkey starts a seven-day wait when the only passkey is lost
//
// Privacy: conversation text and artifact text stay on this machine, and so do your stamps: the site
// keeps nothing per stamp (November 28, 2026). It computes the scores, signs the mark, hands back a
// sealed ticket and forgets. The only network calls are POST /api/register, POST /api/stamps (the
// contract payload: score inputs with the measures as shares, a document's word count, hashes,
// live chain heads, the scorer version, your name; no label, kind of work or item summaries, and
// since December 7, 2026 no commit id, session or round counts, model name or prompt hash), POST /api/live/head (the newest hash of each live chain, about every five minutes), GET /api/sign/result/<id> (a signed
// mark, collected once), GET /api/me (handle and passkeys), DELETE /api/me (dtw delete-account),
// POST /api/rotate, POST /api/session/code (a one-time sign-in code), /api/check/* (name checks),
// GET /api/plugin and the signed download (dtw update), and GET and DELETE /api/legacy (dtw migrate).
// Every call goes to https://didthework.com and nowhere else. The ticket, key claims and label go to the browser in the sign link's
// # fragment, which browsers never send to a server; only the ticket and the claims you tick are
// sent when signing.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkNotes, checkNotices, savedChecks, listChecks, checkEmail, checkCode, checkGithub, checkClear, forgetChecks } from './lib/check.mjs';
import { runDirectly } from './lib/main.mjs';
import { setupSteps, helpText, update as updatePlugin, installedVersion, readState, newer, noteDeletion } from './lib/onboard.mjs';
import { findDocSessions, findCommitSessions, findRelatedSessions, explicitSessions, startingSessions, findConnectorSessions, findSourceSessions } from './lib/sessions.mjs';
import { parseRef, classify, TYPES } from './lib/connector.mjs';
import { isOfficeFile, officeText, officeTextVariants, officeNotes, exportText } from './lib/office.mjs';
import { parseRevisions, revisionIndex, parseComments, personComments } from './lib/appextras.mjs';
import { buildEvents, addFinalHandEdits, addReviewEvents, addFinalAppEdit, addNoteEvents, agentStrings, renderChunks, writePackage } from './lib/evidence.mjs';
import { FileTracker, measureFile, addMeasures, verifyVersions } from './lib/measures.mjs';
import { verifyOutput, confirmRounds, cleanKeyClaims, verifyUnderstanding, verifySummary, SUMMARY_LEVEL, LEVEL_NAMES, canon, parseAgentJson } from './lib/verify.mjs';
import { EDITING_FLOOR, computeScores, scaleMeasures, understandingScore, hashArtifact, hashLoose, sha256Hex, scoreLine, trailer, applyScoreLine, normalizeArtifact, fmt, statusWord } from './lib/score.mjs';
import { checkLive, LIVE_REASONS } from './lib/livecheck.mjs';
import { attributeSheet } from './lib/sheetwriting.mjs';
import { attributeApp, addedTokens, typedInTime, wordCount, dropSlideHeads } from './lib/appwriting.mjs';
import { flushLive, liveStats, liveEnabled, readLog, recordsForStamp, wireId, readConfigQuiet, sessionKey, checkChain } from './lib/live.mjs';
import { dtwHome, apiBase, readConfig, writeConfig, checkHandle, request, keychainOn } from './lib/api.mjs';
import { checkMark, cleanMark, refusal } from './lib/markcheck.mjs';
import { pruneVersions, versionsDir, OFFICE_KEEP_DAYS } from './lib/codex.mjs';
import { snapDir, loadSnapshots } from './lib/officesnap.mjs';
import { loadCheckpoints, checkpointRecords, handTouches, pruneCheckpoints, purgeCheckpoints, checkpointStats, CP_KEEP_DAYS } from './lib/checkpoint.mjs';
import { gitRootFor } from './lib/filecopies.mjs';
import * as G from './lib/git.mjs';
import { trendsPage } from './lib/trends.mjs';
import { agentFile } from './lib/files.mjs';

export const SCORER_VERSION = '0.6.0';
// Stamp ids: 7 characters before November 26, 2026, 12 since.
const ID_RE = /^[0-9A-Za-z]{6,12}$/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCORER_FILE = agentFile('scorer');

function die(msg, code = 1) {
  process.stderr.write(`dtw: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (['label', 'work-kind', 'replaces', 'model', 'max-chars', 'format', 'text', 'revisions', 'comments', 'type', 'pr', 'range'].includes(k)) {
        flags[k] = v;
        i++;
      } else if (k === 'session' || k === 'folder' || k === 'me') {
        (flags[k] ||= []).push(v);
        i++;
      } else if (k === 'wait') {
        flags.wait = v && /^\d+$/.test(v) ? (i++, Number(v)) : 300;
      } else if (k === 'commit') {
        flags.commit = v && !v.startsWith('--') ? (i++, v) : 'HEAD';
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

// A run id never leaves the work folder (December 7, 2026).
const workDir = (id) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(String(id)) || String(id).includes('..')) die('that run id is not valid');
  return path.join(dtwHome(), 'work', String(id));
};
const recordsDir = () => path.join(dtwHome(), 'records');
const WORK_KEEP_DAYS = 7;

// Evidence packages hold conversation excerpts. A saved stamp's package is deleted at once; one never
// saved is deleted after a week (November 28, 2026, Karl Wirth: the Mac is now the vault).
function pruneWork() {
  // The copies of files an agent edited (live/files) go after 7 days (December 20, 2026).
  pruneVersions();
  pruneVersions(Date.now(), snapDir(), OFFICE_KEEP_DAYS);
  pruneCheckpoints();
  const root = path.join(dtwHome(), 'work');
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - WORK_KEEP_DAYS * 86400_000;
  for (const n of names) {
    try {
      if (fs.statSync(path.join(root, n)).mtimeMs < cutoff) fs.rmSync(path.join(root, n), { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

function newRunId() {
  const d = new Date();
  const s = d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${s}-${crypto.randomBytes(3).toString('hex')}`;
}

// tool_use id -> salted file hash, from the live logs of the producing sessions (null if none).
function liveFileRecords(sessions) {
  const recs = new Map();
  let any = false;
  for (const s of sessions || []) {
    const log = readLog(s.sessionId || path.basename(s.file, '.jsonl'));
    if (log.length) any = true;
    for (const r of log) if (r.type === 'file' && r.ref) recs.set(r.ref, r.sha256);
  }
  return any ? recs : null;
}

function trackerToJson(tr) {
  return { path: tr.path, kind: tr.kind, other: tr.other ? { added: [...tr.other.added], removed: [...tr.other.removed] } : null, raw: tr.raw === undefined ? '__undefined__' : tr.raw, baseline: tr.baseline ?? null, steps: tr.steps, dirty: tr.dirty, dirtyTurn: tr.dirtyTurn ?? null, turn: tr.turn ?? 0, lostReason: tr.lostReason ?? null };
}

function trackerFromJson(j) {
  const tr = new FileTracker(j.path, { kind: j.kind, other: j.other || null });
  tr.raw = j.raw === '__undefined__' ? undefined : j.raw;
  tr.baseline = j.baseline === null ? undefined : j.baseline;
  tr.steps = j.steps;
  tr.dirty = j.dirty;
  tr.lostReason = j.lostReason ?? null;
  tr.dirtyTurn = j.dirtyTurn ?? null;
  tr.turn = j.turn ?? 0;
  return tr;
}

export function spanDays(events) {
  const ts = events.map((e) => Date.parse(e.t)).filter((x) => !Number.isNaN(x));
  if (!ts.length) return 0;
  const day = (x) => {
    const d = new Date(x);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
  };
  return day(Math.max(...ts)) - day(Math.min(...ts)) + 1;
}

// ---------------- prepare ----------------

export const RELATED_DAYS = 30;

// Related sessions: thinking done in sessions that never changed the artifact. Automatic
// discovery (unless noRelated) plus explicit ids. They feed Thinking and rounds, never measures.
function addRelated(producing, { names, paths, noRelated, sessionIds, extraHit = null, fileFrom = null }) {
  const firsts = producing.map((s) => Date.parse(s.firstTouch)).filter((x) => !Number.isNaN(x));
  const lasts = producing.map((s) => Date.parse(s.lastTouch)).filter((x) => !Number.isNaN(x));
  const from = Math.min(...firsts) - RELATED_DAYS * 86_400_000;
  const to = Math.max(...lasts);
  const window = { from, to };
  const related = noRelated ? [] : findRelatedSessions({ producing, names, paths, from, to, relayPrompts: producing.relayPrompts, extraHit, fileFrom });
  const explicit = explicitSessions(sessionIds || [], [...producing, ...related], producing.relayPrompts).map((s) => ({ ...s, window: { from: 0, to } }));
  const taken = new Set([...related, ...explicit].map((s) => s.file));
  const starters = noRelated ? [] : startingSessions(producing, producing.relayPrompts).filter((s) => !taken.has(s.file));
  return { related: [...related, ...explicit, ...starters], window };
}

// An app link or id given where a file is expected: not an existing file, and parseable.
export function appRefFor(spec, type, cwd = process.cwd()) {
  if (!spec) return null;
  if (!type && fs.existsSync(path.resolve(cwd, spec))) return null;
  return parseRef(spec, type || null);
}

// Each file's own window for a commit or pull request (December 17, 2026). A file's window starts
// when the history before this change last changed that file, and never later than the old single
// window did (the base commit's time), so work done before a newer commit on the base branch still
// counts after a rebase, a squash or a merge of the base into the branch. A file with no earlier
// history (a new file), or one untouched for a long time, reaches back RELATED_DAYS at most, or to
// the base commit when that is older.
function fileWindows(root, base, files, baseTime, to) {
  const floor = Math.min(baseTime, to - RELATED_DAYS * 86_400_000);
  const fileFrom = new Map(files.map((f) => [path.resolve(f), base ? Math.max(G.lastTouchTime(root, base, f) ?? 0, floor) : 0]));
  return { fileFrom, from: files.length ? Math.min(...fileFrom.values()) : baseTime };
}

// Working-tree checkpoints for a commit or pull request (checkpoint.mjs). `find` gives the hand
// changes that make a session count; `merge` adds the checkpoints to the found sessions' records.
// revs: the commits that hold the stamped text and the text before it. Their lines, and the file
// as it is on disk, are what a checkpoint's fingerprint is rebuilt from (checkpoint.mjs).
function checkpointsFor(root, files, fileFrom, earliest, to, revs = []) {
  const known = new Map();
  const showFile = (rev, abs) => {
    if (!known.has(rev)) known.set(rev, G.git(root, ['cat-file', '-e', `${rev}^{commit}`], { allowFail: true }) !== null);
    return known.get(rev) ? G.showFile(root, rev, abs) : undefined;
  };
  // Only checkpoints the session's live chain vouches for are read (checkpoint.mjs manifestHash).
  const vouch = (sid) => {
    const log = readLog(sid);
    const key = sessionKey(sid);
    if (!key || !log.length || !checkChain(log).ok) return null;
    return { key, refs: new Set(log.filter((r) => (r.type === 'prompt' || r.type === 'response') && r.ref).map((r) => r.ref)) };
  };
  const all = loadCheckpoints(root, earliest, { vouch });
  const knownTexts = (abs) => {
    const out = [...revs, 'HEAD'].filter(Boolean).map((rev) => showFile(rev, abs));
    try {
      out.push(fs.readFileSync(abs, 'utf8'));
    } catch {
      // not on disk now
    }
    return out;
  };
  const records = (sessions) => checkpointRecords(all, files, { fileFrom, toMs: to, sessions, showFile, known: knownTexts });
  return {
    hand: all.size ? handTouches(records([])) : null,
    merge(sessions) {
      if (!all.size) return;
      const recs = records(sessions);
      for (const s of sessions) if (recs.has(s.sessionId)) s.records = [...s.records, ...recs.get(s.sessionId)];
    },
  };
}

// Where the evidence starts for a commit or pull request: at the base commit's time, as before,
// or earlier when a producing session first changed one of the files before that (inside the
// file's own window), in which case it starts at the person's message that led to that change.
// The files' windows can reach back 30 days, and the conversation about earlier commits in
// between is not evidence for this one.
function evidenceFrom(sessions, baseTime) {
  let from = baseTime;
  for (const s of sessions) {
    const t0 = Date.parse(s.firstTouch);
    if (!(t0 < from)) continue;
    const asked = s.records.filter((r) => r.kind === 'person' && Date.parse(r.t) <= t0).map((r) => Date.parse(r.t));
    from = Math.min(from, asked.length ? Math.max(...asked) : t0);
  }
  return from;
}

// Whose commits are the stamping person's (December 17, 2026, Karl Wirth: a pull request stamp
// covers the whole pull request, and other people's and bots' changes are credited to nobody).
// The person's addresses: `git config user.email`, addresses given with --me, and the GitHub
// no-reply addresses of the signed-in GitHub CLI account (asked only when a commit uses one).
// When no commit of the range carries any of them, the address on the most commits is taken as the
// person's and the report says so. Not the person's: a merge commit (it brings the base branch's
// lines), a commit by another author or a bot, and a commit with a human co-author who is not the
// person (an applied review suggestion). A co-author line naming an AI tool changes nothing: what
// the agent wrote is already in the session record.
const AI_COAUTHOR = /claude|anthropic|copilot|codex|openai|cursor|gemini|grok|devin|aider|\[bot\]/i;
export function authorship(root, commits, extra = [], { assume = true } = {}) {
  const mine = new Set([G.configEmail(root), ...extra.map((e) => String(e).toLowerCase())].filter(Boolean));
  const plain = commits.filter((c) => c.parents.length <= 1);
  if (plain.some((c) => !mine.has(c.email) && /users\.noreply\.github\.com$/.test(c.email))) {
    const login = G.ghLogin(root).toLowerCase();
    if (login) for (const c of plain) if (c.email === `${login}@users.noreply.github.com` || c.email.endsWith(`+${login}@users.noreply.github.com`)) mine.add(c.email);
  }
  let assumed = '';
  if (assume && plain.length && !plain.some((c) => mine.has(c.email))) {
    const n = new Map();
    for (const c of plain) if (!/\[bot\]/i.test(c.name + c.email)) n.set(c.email, (n.get(c.email) || 0) + 1);
    assumed = [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    if (assumed) mine.add(assumed);
  }
  const others = [];
  for (const c of commits) {
    let why = '';
    if (c.parents.length > 1) why = 'a merge';
    else if (/\[bot\]/i.test(c.name + c.email)) why = `by the bot ${c.name}`;
    else if (!mine.has(c.email)) why = `by ${c.name}`;
    else {
      const co = c.coauthors.find((a) => !mine.has(a.email) && !AI_COAUTHOR.test(a.name + ' ' + a.email));
      if (co) why = `co-authored by ${co.name}`;
    }
    if (why) others.push({ sha: c.sha, why });
  }
  return { mine: [...mine], assumed, others };
}

// The export each Google type is stamped from (December 17, 2026): .docx keeps every tab and leaves
// out headers, footers and comments, as for a Word file.
const GOOGLE_EXPORT = { gdoc: '.docx', gsheet: '.xlsx', gslides: '.pptx' };

// The names the person goes by on their marks, to recognize their account in a revision list or a
// comment list.
function personNames() {
  const cfg = readConfigQuiet() || {};
  return [cfg.name].filter(Boolean);
}

// When each successful connector write or create of the artifact finished (ms).
function agentWriteTimes(sessions, touches) {
  const out = [];
  for (const s of sessions) for (const r of s.records || []) if (r.kind === 'tool_result' && touches.has(r.id) && r.t) out.push(Date.parse(r.t));
  return out.filter(Number.isFinite);
}

// May the text added after the agent's last clean read count for the person? Not when it is more
// than anyone could have typed since that read, or when another account saved the document since.
// For a sheet measured cell by cell, `lateCells` lists the cells changed since that read.
function lastReadAddsOk(lastRead, finalText, revisions, now = Date.now(), lateCells = null) {
  if (!lastRead?.clean || typeof lastRead.text !== 'string') return { ok: true };
  const words = lateCells
    ? lateCells.reduce((n, c) => n + Math.max(1, wordCount(c.slice(c.indexOf(': ') + 2))), 0)
    : addedTokens(lastRead.text, normalizeArtifact(finalText ?? '')).reduce((n, run) => n + wordCount(run), 0);
  if (!words) return { ok: true };
  if (!typedInTime(words, now - lastRead.t)) return { ok: false, why: `${words} words appeared in less time than anyone could type them` };
  if (revisions?.otherBetween(lastRead.t, now)) return { ok: false, why: 'the revision history shows another account saved the document since' };
  return { ok: true };
}

export function prepare({ file, commit, app, appType, textFile, revisionsFile = null, commentsFile = null, pr, range, label, workKind, maxChars, noRelated = false, sessionIds = [], folders = [], withSources = false, me = [], cwd = process.cwd() }) {
  pruneWork();
  const runId = newRunId();
  const dir = workDir(runId);
  let sessions;
  let targets;
  let artifactText;
  let kind;
  let manifestExtra = {};
  let timelineExtra = {};
  let built;
  let related = [];
  let candidates = [];
  let relWindow;
  let finals = null; // final content per tracker, for hand edits after the record last saw it
  let reviewPr = null; // a pull request number: its review comments are read after the events
  let hashText = null; // commits and pull requests: the patch whose SHA-256 is the artifact hash

  if (app) {
    // An artifact in an outside app, written through connector tools.
    kind = 'doc';
    const ref = typeof app === 'string' ? parseRef(app, appType) : app;
    if (!ref) throw new Error(`not a link or id dtw can read: ${app}. Give a Google Docs, Sheets, Slides, Drive, Microsoft 365 or Slack link, or add --type ${Object.keys(TYPES).join('|')}`);
    const T = TYPES[ref.type];
    const found = findConnectorSessions(ref);
    sessions = found.sessions;
    if (!sessions.length) throw new Error(`no Claude Code or Codex session created, changed or read this ${T.label} (${ref.id}) through a connector, so there is nothing to score`);
    // A document the agent only read or reviewed (December 17, 2026): Writing is n/a.
    const review = !!found.reviewOnly;
    ({ related, window: relWindow } = addRelated(sessions, {
      names: ref.needles,
      paths: [],
      noRelated,
      sessionIds,
      extraHit: (r) => r.kind === 'tool_use' && classify(r, '', ref).role === 'read',
    }));
    const connector = { key: ref.key, id: ref.id, label: `the ${T.label}`, measured: T.measured, touches: found.touches, reads: found.reads, invalidating: found.invalidating };
    // One export format per Google type (decided by Karl Wirth, December 17, 2026): the same Doc
    // exported as plain text and as .docx hashes differently (plain text keeps the footer).
    const wantExt = GOOGLE_EXPORT[ref.type];
    if (wantExt && textFile && path.extname(textFile).toLowerCase() !== wantExt) throw new Error(`export the ${T.label} as ${wantExt} (a download through the connector) and pass that file with --text; other formats give a different hash`);
    // The revision list and the comments, listed by the agent with the person's connector.
    const names = personNames();
    let revisions = null;
    if (revisionsFile) {
      const rf = path.resolve(cwd, revisionsFile);
      if (!fs.existsSync(rf)) throw new Error(`no such file: ${rf}`);
      revisions = revisionIndex(parseRevisions(rf), { agentWriteTimes: agentWriteTimes(sessions, found.touches), names });
    }
    built = buildEvents([...sessions, ...related], new Map(), { kind, cutAfterLastTouch: true, related: relWindow, connector, revisions, cutIds: review ? new Set(sessions.flatMap((s) => s.readIds || [])) : null });
    let text;
    let textFrom;
    if (textFile) {
      const tf = path.resolve(cwd, textFile);
      if (!fs.existsSync(tf)) throw new Error(`no such file: ${tf}`);
      text = exportText(tf);
      textFrom = tf;
    } else if (T.measured && typeof built.trackers.get(ref.key)?.raw === 'string') {
      text = built.trackers.get(ref.key).raw;
      textFrom = 'the last version sent in the record';
    } else if (wantExt) throw new Error(`export the ${T.label} as ${wantExt} with the connector (a download) and pass that file with --text <file>`);
    else throw new Error(`export the ${T.label}'s current text to a file with the connector (for example a plain-text, .docx, .xlsx or .pptx download) and pass it with --text <file>`);
    if (!normalizeArtifact(text)) throw new Error(`the text in ${textFrom} is empty`);
    if (T.measured) finals = new Map([[ref.key, text]]);
    artifactText = normalizeArtifact(text);
    manifestExtra = {
      source: 'app',
      app: { type: ref.type, id: ref.id, key: ref.key, label: T.label, members: found.members.map((m) => ({ id: m.id, until: Number.isFinite(m.until) ? new Date(m.until).toISOString() : null, via: m.via })) },
      text_from: textFrom,
      artifact_key: ref.key,
      measured: review ? false : T.measured,
      ...(review ? { review_only: true, trust_note: LIVE_REASONS.noSession } : {}),
      // The connector calls that created or changed it, checked against the live record's `tool`
      // records at finalize (plugin 0.12.0; older sessions have none, so they stay Self-scored).
      live_tools: [...found.touches.keys()],
    };
    // Text added after the agent's last clean read counts for the person unless it appeared faster
    // than anyone types or another account saved the document since (December 17, 2026).
    // A Google Sheet the session wrote or read cell by cell: the cells changed since the last read.
    // An Excel workbook exported from Microsoft 365 is measured the same way (plugin 0.26.0).
    const byCell = ref.type === 'gsheet' || path.extname(textFrom).toLowerCase() === '.xlsx';
    const bySheet = byCell && built.app && (built.app.writes.length || built.app.cellReads.length) ? attributeSheet({ finalText: text, writes: built.app.writes, reads: built.app.cellReads }) : null;
    const lastReadOk = built.app ? lastReadAddsOk(built.app.lastRead, text, revisions, Date.now(), bySheet?.late) : true;
    if (built.app && !lastReadOk.ok) {
      const lastOwn = [...built.events].reverse().find((e) => !e.related);
      built.events.push({ t: lastOwn?.t ?? null, session: lastOwn?.session ?? 1, who: 'system', kind: 'system', n: built.events.length + 1, text: `Text was added to the ${T.label} after the agent last read it, but ${lastReadOk.why}. It counts for nobody, not as the person's.` });
    }
    timelineExtra = { app_text: text, ...(built.app && !review ? { app_trace: { ...built.app, lastReadOk: lastReadOk.ok, ...(byCell ? { byCell: true } : {}) } } : {}) };
    // Text the person added after the agent's last clean read reaches the scorer too.
    if (bySheet && lastReadOk.ok && bySheet.late.length) {
      const lastOwn = [...built.events].reverse().find((e) => !e.related);
      const shown = bySheet.late.slice(0, 60);
      const more = bySheet.late.length > shown.length ? `\n[… ${bySheet.late.length - shown.length} more cells not shown …]` : '';
      built.events.push({ t: lastOwn?.t ?? null, session: lastOwn?.session ?? 1, who: 'person', kind: 'person_edit', file: ref.key, final: true, n: built.events.length + 1, text: `[The person changed the ${T.label} [ARTIFACT] by hand, outside the AI, after the agent last read it. "+" lines are the cells as the person left them.]\n${shown.map((c) => `+ ${c}`).join('\n')}${more}`, said: shown.join('\n'), removed: '' });
    } else if (built.app && lastReadOk.ok && !bySheet) addFinalAppEdit(built.events, { label: `the ${T.label}`, key: ref.key, lastRead: built.app.lastRead, finalText: text });
    // The person's own comments on the document, listed by the agent (December 17, 2026).
    if (commentsFile) {
      const cf = path.resolve(cwd, commentsFile);
      if (!fs.existsSync(cf)) throw new Error(`no such file: ${cf}`);
      const mine = personComments(parseComments(cf), [...names, ...(revisions?.personNames || [])]);
      addNoteEvents(built.events, mine, { label: `the ${T.label}`, key: ref.key, agentText: agentStrings(sessions) });
    }
    if (revisions) manifestExtra.revisions = { count: revisions.count, person_known: revisions.known };
    // Comments and speaker notes in an exported .docx or .pptx, as evidence for the scorer only.
    if (textFile && isOfficeFile(textFrom)) {
      try {
        addNoteEvents(built.events, officeNotes(textFrom), { label: `the ${T.label}`, key: ref.key, agentText: agentStrings(sessions) });
      } catch {
        // an export whose comments cannot be read still stamps
      }
    }
    label = label ?? (textFile ? path.basename(textFile).replace(/\.[^.]+$/, '').replace(/_[0-9a-f]{6,}$/, '') : T.label);
    workKind = workKind ?? T.workKind;
  } else if (file) {
    kind = 'doc';
    const abs = path.resolve(cwd, file);
    if (!fs.existsSync(abs)) throw new Error(`no such file: ${abs}`);
    const office = isOfficeFile(abs);
    sessions = findDocSessions(abs);
    if (!sessions.length) throw new Error(`no Claude Code or Codex session ${office ? 'ran a script that wrote or read' : 'edited'} ${abs}, so there is nothing to score`);
    // An Office file the agent only read or reviewed (December 17, 2026): its reads end the
    // evidence, none of them is an edit, and Writing is n/a.
    const review = !!sessions.reviewOnly;
    // Office files are written by scripts: their versions cannot be rebuilt, so no tracker.
    targets = office ? new Map() : new Map([[abs, {}]]);
    const extraTouches = office && !review ? new Map(sessions.flatMap((s) => (s.touchIds || []).map((id) => [id, abs]))) : null;
    const cutIds = review ? new Set(sessions.flatMap((s) => s.readIds || [])) : null;
    // The hook's local snapshots of the file's text (officesnap.mjs), from the producing sessions.
    const snaps = office ? loadSnapshots(sessions.map((s) => s.sessionId).filter(Boolean), abs) : null;
    const snapCount = snaps?.size || 0;
    // Earlier sessions that wrote the documents these sessions read (or files under --folder).
    // They are offered, and added only with --with-sources or --session.
    const lastTouch = Math.max(...sessions.map((s) => Date.parse(s.lastTouch)).filter((x) => !Number.isNaN(x)));
    const absFolders = folders.map((f) => path.resolve(cwd, f));
    const found = noRelated && !absFolders.length ? [] : findSourceSessions({ producing: sessions, artifactPaths: [abs], folders: absFolders, before: lastTouch, relayPrompts: sessions.relayPrompts });
    const wanted = withSources ? [...new Set([...sessionIds, ...found.map((c) => c.sessionId)])] : sessionIds;
    ({ related, window: relWindow } = addRelated(sessions, { names: [path.basename(abs), abs], paths: [abs], noRelated, sessionIds: wanted }));
    const taken = new Set(related.map((s) => s.file));
    candidates = found.filter((c) => !taken.has(c.file));
    // Working-tree checkpoints of a document git sees (December 17, 2026): the same turn-boundary
    // observations commits get. A document git does not see (outside a repository, or ignored)
    // has the hook's turn copies instead (filecopies.mjs), which loadSession adds to the sessions.
    if (!office) {
      const gitRoot = gitRootFor(abs);
      if (gitRoot) {
        const firsts = sessions.map((s) => Date.parse(s.firstTouch)).filter((x) => !Number.isNaN(x));
        const fileAbs = fs.realpathSync(abs);
        checkpointsFor(gitRoot, [fileAbs], null, firsts.length ? Math.min(...firsts) : 0, Date.now()).merge(sessions);
        // checkpoint records name the file by its real path; the tracker uses `abs`
        if (fileAbs !== abs) for (const s of sessions) s.records = s.records.map((r) => (r.kind === 'checkpoint' && r.path === fileAbs ? { ...r, path: abs } : r));
      }
    }
    built = buildEvents([...sessions, ...related], targets, { kind, cutAfterLastTouch: true, related: relWindow, extraTouches, cutIds, ...(snaps?.size ? { officeSnaps: { snaps, path: abs } } : {}) });
    const raw = office ? officeText(abs) : fs.readFileSync(abs, 'utf8');
    artifactText = normalizeArtifact(raw);
    let officeTrace = null;
    if (built.office) {
      // Text in the file now beyond the last snapshot was added by hand after it.
      const last = built.office.last;
      if (last !== null && last !== artifactText) {
        const lastOwn = [...built.events].reverse().find((e) => !e.related);
        built.office.handAdds.push(...built.office.personAdds(abs, last, artifactText, { t: lastOwn?.t ?? null, session: lastOwn?.session ?? 1, final: true }));
      }
      // Writing is measured from the snapshots only when the agent wrote the file; a file it only
      // read keeps Writing n/a, with the text already in it unknown. A workbook is measured cell
      // by cell (plugin 0.26.0).
      if (!review && built.office.inserts.length) officeTrace = { inserts: built.office.inserts, handAdds: built.office.handAdds, reads: [], lastRead: null, ...(built.office.byCell ? { byCell: true, writes: built.office.writes, cellReads: built.office.cellReads } : {}) };
    }
    // The person's own comments and speaker notes, as evidence for the scorer only.
    if (office) {
      try {
        addNoteEvents(built.events, officeNotes(abs), { label: path.basename(abs), key: abs, agentText: agentStrings(sessions) });
      } catch {
        // a file whose comments cannot be read still stamps
      }
    }
    manifestExtra = office
      ? { file: abs, source: 'office', measured: false, artifact_key: `doc:${abs}`, trust_note: review ? LIVE_REASONS.noSession : LIVE_REASONS.scripts, ...(review ? { review_only: true } : {}), ...(officeTrace ? { snapshots: snapCount } : {}) }
      : { file: abs };
    if (office) timelineExtra = { app_text: raw, ...(officeTrace ? { app_trace: officeTrace } : {}) };
    else finals = new Map([[abs, raw]]);
    label = label ?? path.basename(abs);
    workKind = workKind ?? 'doc';
  } else if (pr || range) {
    kind = 'commit';
    const root = G.repoRoot(cwd);
    let base;
    let head;
    let info = null;
    if (pr) {
      info = G.prInfo(root, String(pr).match(/\/pull\/(\d+)/)?.[1] ?? pr);
      base = info.baseRefOid;
      head = info.headRefOid;
    } else {
      const m = String(range).match(/^(.+?)\.\.\.?(.*)$/);
      if (!m) throw new Error('usage: --range <base>..<head>');
      base = m[1];
      head = m[2] || 'HEAD';
    }
    let headSha;
    try {
      headSha = G.resolveSha(root, head);
      base = G.resolveSha(root, base);
    } catch {
      throw new Error(`the commits of this ${pr ? 'pull request' : 'range'} are not in ${root}; fetch the branch first`);
    }
    const mb = G.mergeBase(root, base, headSha);
    if (mb === headSha) throw new Error('the range has no commits');
    const to = G.commitInfo(root, headSha).time + 2 * 60_000;
    const files = G.rangeFiles(root, mb, headSha);
    // The branch's own commits, and the commit it first grew from: after the base branch was
    // merged into it, the merge base is the newer base commit, but the work began at the fork.
    const commits = G.rangeCommits(root, mb, headSha);
    const fork = commits[0]?.parents[0] || mb;
    const baseTime = Math.min(G.commitInfo(root, mb).time, G.commitInfo(root, fork).time);
    const { fileFrom, from: earliest } = fileWindows(root, fork, files, baseTime, to);
    const cps = checkpointsFor(root, files, fileFrom, earliest, to, [headSha, fork, mb]);
    sessions = findCommitSessions(root, files, earliest, to, fileFrom, cps.hand);
    if (!sessions.length) throw new Error(`no Claude Code or Codex session in ${root} touched the files of this ${pr ? 'pull request' : 'range'} while it was being written`);
    cps.merge(sessions);
    const from = evidenceFrom(sessions, baseTime);
    const who = authorship(root, commits, me);
    const otherLines = who.others.map((c) => G.commitLines(root, c.sha));
    const otherOf = (f) => {
      const o = { added: [], removed: [] };
      for (const m of otherLines) {
        const l = m.get(path.resolve(f)) || m.get(f);
        if (!l) continue;
        o.added.push(...l.added);
        o.removed.push(...l.removed);
      }
      return o.added.length || o.removed.length ? o : null;
    };
    const scopeParents = Object.fromEntries(files.map((f) => [path.resolve(f), G.showFile(root, mb, f)]));
    targets = new Map(files.map((f) => [path.resolve(f), { parentContent: G.showFile(root, fork, f), other: otherOf(f) }]));
    reviewPr = info ? info.number : null;
    ({ related, window: relWindow } = addRelated(sessions, {
      names: [...files.flatMap((f) => [path.relative(root, f), f]), ...(info ? [info.url, `#${info.number}`].filter(Boolean) : [])],
      paths: files.map((f) => path.resolve(f)),
      fileFrom,
      noRelated,
      sessionIds,
    }));
    built = buildEvents([...sessions, ...related], targets, { kind, window: { from, to }, fileFrom, related: relWindow });
    hashText = G.rangePatch(root, mb, headSha);
    const body = String(info?.body || '').trim();
    artifactText = body ? `Pull request description:\n${body}\n\n${hashText}` : hashText;
    manifestExtra = {
      source: pr ? 'pr' : 'range',
      repo: root,
      sha: headSha,
      parent: mb,
      subject: info?.title || '',
      window: { from, to },
      pr: info ? { number: info.number, url: info.url, base: info.baseRefName, head: info.headRefName } : null,
      artifact_key: info ? `pr:${root}#${info.number}` : `range:${root}:${mb}..${headSha}`,
      authors: { mine: who.mine, assumed: who.assumed, commits: commits.length, others: who.others.map((c) => ({ sha: c.sha.slice(0, 10), why: c.why })) },
    };
    timelineExtra = {
      finals: Object.fromEntries(files.map((f) => [path.resolve(f), G.showFile(root, headSha, f)])),
      parents: scopeParents,
    };
    finals = timelineExtra.finals;
    label = label ?? (info?.title || `${path.basename(root)} ${mb.slice(0, 7)}..${headSha.slice(0, 7)}`).slice(0, 120);
    workKind = workKind ?? 'pull request';
  } else {
    kind = 'commit';
    const root = G.repoRoot(cwd);
    const sha = G.resolveSha(root, commit || 'HEAD');
    const info = G.commitInfo(root, sha);
    if (info.parents.length > 1) throw new Error('merge commits are not scored');
    const parent = info.parents[0] || null;
    const to = info.time + 2 * 60_000; // clock slack
    const files = G.changedFiles(root, sha);
    const baseTime = parent ? G.commitInfo(root, parent).time : 0;
    const { fileFrom, from: earliest } = fileWindows(root, parent, files, baseTime, to);
    const cps = checkpointsFor(root, files, fileFrom, earliest, to, [sha, parent]);
    sessions = findCommitSessions(root, files, earliest, to, fileFrom, cps.hand);
    if (!sessions.length) throw new Error(`no Claude Code or Codex session in ${root} touched the files of ${sha.slice(0, 10)} between the previous commit and this one`);
    cps.merge(sessions);
    const from = evidenceFrom(sessions, baseTime);
    // A commit by another author, or with a human co-author who is not the person (an applied
    // review suggestion), is credited to nobody, as in a pull request (December 17, 2026). Checked
    // only when the person's address is known; nothing is assumed from a single commit.
    const one = [G.commitMeta(root, sha)];
    const who = G.configEmail(root) || me.length ? authorship(root, one, me, { assume: false }) : { mine: [], assumed: '', others: [] };
    const otherLines = who.others.length ? G.commitLines(root, sha) : null;
    const otherOf = (f) => otherLines?.get(path.resolve(f)) || otherLines?.get(f) || null;
    targets = new Map(files.map((f) => [path.resolve(f), { parentContent: parent ? G.showFile(root, parent, f) : '', other: otherOf(f) }]));
    ({ related, window: relWindow } = addRelated(sessions, {
      names: files.flatMap((f) => [path.relative(root, f), f]),
      paths: files.map((f) => path.resolve(f)),
      fileFrom,
      noRelated,
      sessionIds,
    }));
    built = buildEvents([...sessions, ...related], targets, { kind, window: { from, to }, fileFrom, related: relWindow });
    artifactText = G.commitPatch(root, sha);
    hashText = artifactText;
    manifestExtra = { repo: root, sha, parent, subject: info.subject, window: { from, to }, ...(who.others.length ? { authors: { mine: who.mine, assumed: '', commits: 1, others: who.others.map((c) => ({ sha: c.sha.slice(0, 10), why: c.why })) } } : {}) };
    timelineExtra = {
      finals: Object.fromEntries(files.map((f) => [path.resolve(f), G.showFile(root, sha, f)])),
      parents: Object.fromEntries([...targets].map(([f, v]) => [f, v.parentContent])),
    };
    finals = timelineExtra.finals;
    label = label ?? info.subject.slice(0, 120);
    workKind = workKind ?? 'code';
  }

  const { events, trackers } = built;
  // Changes the person made by hand after the record last saw each file.
  if (finals) addFinalHandEdits(events, trackers, finals);
  // A pull request: the person's own review comments, read through the GitHub CLI.
  let reviewComments = 0;
  if (reviewPr !== null) {
    const login = G.ghLogin(G.repoRoot(cwd));
    const texts = login ? G.prReviewTexts(G.repoRoot(cwd), reviewPr).filter((c) => c.login === login) : [];
    reviewComments = texts.length;
    addReviewEvents(events, texts);
  }
  const { chunks, aiCap, totalChars } = renderChunks(events, { maxChars: maxChars ? Number(maxChars) : undefined });
  const names = writePackage(dir, { events, chunks, artifactText, meta: { label, kind, sessions: sessions.length, related: related.length, aiCap } });
  const evidenceChars = totalChars + artifactText.length;
  const manifest = {
    run_id: runId,
    kind,
    label: String(label).slice(0, 120),
    work_kind: String(workKind).slice(0, 30),
    created: new Date().toISOString(),
    sessions: sessions.map((s) => ({ file: s.file, sessionId: s.sessionId, cwd: s.cwd, touches: s.touches, shellTouches: s.shellTouches, firstTouch: s.firstTouch, lastTouch: s.lastTouch })),
    related_sessions: related.map((s) => ({ file: s.file, sessionId: s.sessionId, cwd: s.cwd, explicit: !!s.explicit, ...(s.startedBy ? { started_producing: true } : {}), mentions: s.touches, firstMention: s.firstTouch, lastMention: s.lastTouch })),
    candidate_sessions: candidates,
    events: events.length,
    person_messages: events.filter((e) => e.who === 'person' && e.kind !== 'person_edit' && e.kind !== 'person_review' && e.kind !== 'person_comment').length,
    review_comments: reviewComments,
    form_answers: events.filter((e) => e.kind === 'person_form').length,
    hand_edits: events.filter((e) => e.kind === 'person_edit').length,
    comments: events.filter((e) => e.kind === 'person_comment').length,
    chunks: names,
    ai_text_cap: aiCap,
    evidence_chars: evidenceChars,
    est_tokens: Math.round(evidenceChars / 4),
    ...manifestExtra,
  };
  // Files in the run folder hold conversation excerpts, so they are private (mode 600) even when
  // the didthework folder was made with a looser mode (December 7, 2026).
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'timeline.json'),
    JSON.stringify({ trackers: [...trackers.values()].map(trackerToJson), artifact: kind === 'commit' ? hashText : undefined, ...timelineExtra }),
    { mode: 0o600 },
  );
  return { dir, manifest };
}

// ---------------- summary at stamp time ----------------

const claimsKey = (claims) => sha256Hex(JSON.stringify(claims));

// dtw summary <run-id> <file with the person's summary, verbatim>. Needs a dry run first (the key
// claims come from the scorer). Writes the package the summary-judge agent reads.
function summary(runId, textFile) {
  const dir = workDir(runId);
  let dry;
  try {
    dry = readJson(path.join(dir, 'record.dry-run.json'));
  } catch {
    die(`no dry run for ${runId}. Run: dtw finalize ${runId} <scorer-output.json> --dry-run`);
  }
  const claims = Array.isArray(dry.key_claims) ? dry.key_claims : [];
  if (!claims.length) die('this run has no key claims, so there is nothing for a summary to cover.');
  let text;
  try {
    text = fs.readFileSync(path.resolve(textFile), 'utf8');
  } catch {
    die(`cannot read ${textFile}`);
  }
  text = text.replace(/\r\n/g, '\n').trim();
  if (canon(text).length < 40) die('the summary is too short to judge, so write a few sentences in your own words.');
  if (text.length > 6000) die('the summary is longer than 6,000 characters. A few sentences are enough.');
  const out = path.join(dir, 'summary-output.json');
  fs.rmSync(out, { force: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ text, claims_key: claimsKey(claims), created: new Date().toISOString() }, null, 2), { mode: 0o600 });
  const index = [
    '# didthework summary package',
    '',
    `Final artifact: ${path.join(dir, 'artifact.txt')}`,
    // The judge only reads (December 7, 2026): the agent that launched it saves its reply here.
    `Your reply is saved by the agent that launched you to: ${out}`,
    '',
    '## Key claims',
    '',
    ...claims.map((c, i) => `${i}. ${c}`),
    '',
    "## The person's summary (verbatim)",
    '',
    '<<<SUMMARY',
    text,
    'SUMMARY>>>',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'SUMMARY.md'), index, { mode: 0o600 });
  process.stdout.write(`Summary saved (${text.length} characters, ${claims.length} key claims to check).\nSummary package: ${path.join(dir, 'SUMMARY.md')}\nSUMMARY_INDEX=${path.join(dir, 'SUMMARY.md')}\nSUMMARY_OUTPUT=${out}\nNext, launch the summary judge with only the SUMMARY.md path, save its reply unchanged to the SUMMARY_OUTPUT path, and then run finalize again.\n`);
}

// The saved summary and the judge's output, only if the judge ran on this summary and the key
// claims are the ones it was shown.
function readSummary(dir, keyClaims) {
  try {
    const s = readJson(path.join(dir, 'summary.json'));
    if (s.claims_key !== claimsKey(keyClaims)) return null;
    const out = path.join(dir, 'summary-output.json');
    if (fs.statSync(out).mtimeMs < fs.statSync(path.join(dir, 'summary.json')).mtimeMs) return null;
    return { text: String(s.text || ''), judge: parseAgentJson(fs.readFileSync(out, 'utf8')) };
  } catch {
    return null;
  }
}

// ---------------- finalize ----------------

function scorerPromptHash() {
  try {
    return sha256Hex(fs.readFileSync(SCORER_FILE, 'utf8'));
  } catch {
    return '';
  }
}

function findEarlierRecord(key) {
  let best = null;
  try {
    for (const f of fs.readdirSync(recordsDir())) {
      if (!f.endsWith('.json')) continue;
      const r = readJson(path.join(recordsDir(), f));
      if (r.artifact_key === key && r.id && (!best || r.created > best.created)) best = r;
    }
  } catch {
    // no records yet
  }
  return best;
}

export function computeRun(runId, output, opts = {}) {
  const dir = workDir(runId);
  const manifest = readJson(path.join(dir, 'manifest.json'));
  const events = readJson(path.join(dir, 'events.json'));
  const timeline = readJson(path.join(dir, 'timeline.json'));

  const v = verifyOutput(output, events);
  // Pasted-text credit only from producing sessions: related sessions never touch the measures.
  // From a form only the text the person typed counts, never an option they picked; a hand edit is
  // already measured as editing.
  const personPool = events
    .filter((e) => e.who === 'person' && !e.related && e.kind !== 'person_edit' && e.kind !== 'person_review' && e.kind !== 'person_comment')
    .map((e) => ({ t: Date.parse(e.t), text: e.kind === 'person_form' ? e.typed || '' : e.text }))
    .filter((m) => m.text);

  let artifactText;
  let artifactHash;
  let appWriting = null;
  const perFile = [];
  let changedSincePrepare = false;
  const fileRecs = opts.noLive ? null : liveFileRecords(manifest.sessions);
  const versions = { checked: 0, verified: 0, unverified: 0 };
  const checkVersions = (tr) => {
    if (!fileRecs) return;
    const v = verifyVersions(tr, fileRecs);
    for (const k of Object.keys(versions)) versions[k] += v[k];
  };
  if (manifest.source === 'app' || manifest.source === 'office') {
    // The text exported at prepare (an outside app) or extracted from the Office file then.
    const text = timeline.app_text ?? '';
    artifactText = text;
    artifactHash = hashArtifact(text);
    if (manifest.source === 'office' && fs.existsSync(manifest.file)) {
      try {
        changedSincePrepare = normalizeArtifact(officeText(manifest.file)).replace(/\s+/g, '') !== normalizeArtifact(text).replace(/\s+/g, '');
      } catch {
        changedSincePrepare = true;
      }
    }
    if (manifest.measured && timeline.trackers.length) {
      const tr = trackerFromJson(timeline.trackers[0]);
      tr.personTurn();
      tr.observe(text, Date.now(), null, { final: true });
      perFile.push({ file: manifest.app?.key || manifest.file, ...measureFile(tr, text, personPool) });
    } else if (timeline.app_trace) {
      // Google Docs, Sheets, Slides, Microsoft 365: who wrote the text that is there now, traced
      // from the agent's own edits (appwriting.mjs). Editing is not measured in these apps.
      const tr = timeline.app_trace;
      const others = [
        ...events.filter((e) => e.who === 'ai' && e.text).map((e) => ({ t: Date.parse(e.t), text: e.text })),
        ...tr.inserts,
        ...(tr.reads || []),
      ];
      // A Google Sheet is measured cell by cell when the session wrote or read its cells
      // (sheetwriting.mjs, December 17, 2026).
      // An Excel workbook too, from Microsoft 365 or local snapshots (plugin 0.26.0).
      if ((tr.byCell || manifest.app?.type === 'gsheet') && (tr.writes?.length || tr.cellReads?.length)) {
        // The changed cells' text stays out of the stamp record (the events already show them).
        const { late, ...bySheet } = attributeSheet({ finalText: text, writes: tr.writes, reads: tr.cellReads, persons: personPool, afterLastReadOk: tr.lastReadOk !== false });
        appWriting = bySheet;
      } else if (path.extname(String(manifest.text_from || manifest.file || '')).toLowerCase() === '.pptx') {
        // A deck: the slide headings office.mjs adds are layout and count for nobody (plugin 0.26.0).
        const d = dropSlideHeads;
        appWriting = attributeApp({
          finalText: d(normalizeArtifact(text)),
          inserts: tr.inserts.map((x) => ({ ...x, text: d(x.text) })),
          persons: personPool,
          handAdds: tr.handAdds.map(d),
          lastRead: tr.lastRead ? { ...tr.lastRead, text: d(tr.lastRead.text) } : null,
          others: others.map((x) => ({ ...x, text: d(x.text) })),
          afterLastReadOk: tr.lastReadOk !== false,
        });
      } else appWriting = attributeApp({ finalText: normalizeArtifact(text), inserts: tr.inserts, persons: personPool, handAdds: tr.handAdds, lastRead: tr.lastRead, others, afterLastReadOk: tr.lastReadOk !== false });
      if (appWriting.measured) perFile.push({ file: manifest.app?.key || manifest.file, drafting: appWriting.drafting, editing: { person: 0, ai: 0, unknown: 0 } });
    }
  } else if (manifest.kind === 'doc') {
    const current = fs.readFileSync(manifest.file, 'utf8');
    artifactText = current;
    artifactHash = hashArtifact(current);
    const prepared = fs.readFileSync(path.join(dir, 'artifact.txt'), 'utf8');
    changedSincePrepare = prepared.replace(/\s+/g, '') !== normalizeArtifact(current).replace(/\s+/g, '');
    const tr = trackerFromJson(timeline.trackers[0]);
    tr.personTurn(); // the final file is seen after the session: a new turn
    tr.observe(current, Date.now(), null, { final: true });
    checkVersions(tr);
    perFile.push({ file: manifest.file, ...measureFile(tr, current, personPool) });
  } else {
    artifactText = timeline.artifact;
    artifactHash = sha256Hex(timeline.artifact); // contract: commit patch text, no normalization
    for (const tj of timeline.trackers) {
      const tr = trackerFromJson(tj);
      const fin = timeline.finals[tj.path] ?? '';
      tr.personTurn();
      tr.observe(fin, manifest.window.to, null, { final: true });
      checkVersions(tr);
      perFile.push({ file: tj.path, ...measureFile(tr, fin, personPool, { scopeFromParent: timeline.parents[tj.path] ?? '' }) });
    }
  }
  const sum = addMeasures(perFile);

  const research = { person: 0, ai: 0 };
  for (const it of v.items) if (it.category === 'research') research[it.by]++;
  const measures = {
    research,
    drafting: { person: sum.drafting.person, ai: sum.drafting.ai },
    editing: { person: sum.editing.person, ai: sum.editing.ai },
  };
  const items = v.items
    .filter((i) => i.category !== 'research')
    .map(({ category, by, weight, turning_point, summary }) => ({ category, by, weight, turning_point, summary }));
  const r = confirmRounds(v.rounds, events);
  const counts = { sessions: manifest.sessions.length + (manifest.related_sessions?.length || 0), rounds: r.rounds, key_rounds: r.key_rounds, span_days: spanDays(events) };
  // Word count of the doc, used by the site only to flag a Final signed faster than it can be read.
  if (manifest.kind === 'doc') counts.words = normalizeArtifact(artifactText).split(/\s+/).filter(Boolean).length;
  const targetPaths = manifest.kind === 'doc' ? [manifest.file].filter(Boolean) : timeline.trackers.map((t) => t.path);
  // The reason for a Self-scored claim is always one of the fixed sentences in LIVE_REASONS
  // (December 7, 2026): it goes to the site, so it names no session. A note saved by an earlier
  // prepare that is not one of them is replaced by the sentence for script-written files, the
  // only note there has been.
  const fixedReasons = new Set(Object.values(LIVE_REASONS));
  const checked = opts.noLive ? { claimed: 'self', reason: LIVE_REASONS.off, sessions: [] } : manifest.trust_note ? { claimed: 'self', reason: fixedReasons.has(manifest.trust_note) ? manifest.trust_note : LIVE_REASONS.scripts, sessions: [] } : checkLive(manifest.sessions, targetPaths, { toolIds: manifest.live_tools });
  // Which session failed, and where, stays on this computer: in the report and the local record.
  const liveDetail = checked.detail || '';
  let live = { claimed: checked.claimed, reason: checked.reason, sessions: checked.sessions };
  // A version rebuilt from the transcript that differs from what the hook committed live means the
  // transcript does not match the live record, so the stamp cannot claim Recorded Live.
  if (live.claimed === 'live' && versions.unverified > 0) {
    live = { claimed: 'self', reason: LIVE_REASONS.versionMismatch, sessions: [] };
  }

  const artifactKey = manifest.artifact_key || (manifest.kind === 'doc' ? `doc:${manifest.file}` : `commit:${artifactHash}`);
  let replaces = '';
  if (opts.replaces) replaces = String(opts.replaces);
  else if (!opts.noReplaces) replaces = findEarlierRecord(artifactKey)?.id || '';

  const payload = {
    kind: manifest.kind,
    label: String(opts.label ?? manifest.label ?? '').slice(0, 120),
    work_kind: String(opts.workKind ?? manifest.work_kind ?? '').slice(0, 30),
    artifact_hash: artifactHash,
    // Docs only (November 27, 2026): the loose hash a reader's pasted copy is also compared with.
    ...(manifest.kind === 'doc' ? { artifact_hash_loose: hashLoose(artifactText) } : {}),
    artifact_ref: manifest.kind === 'commit' ? manifest.sha : '',
    replaces,
    items,
    measures,
    counts,
    scorer: { version: SCORER_VERSION, prompt_hash: scorerPromptHash(), model: String(opts.model || output?.model || 'unknown') },
    live,
  };
  // Understanding: only the level of each key claim is sent, never the claim or the quote.
  const keyClaims = cleanKeyClaims(output?.key_claims);
  const understanding = verifyUnderstanding(output, events, v);
  // Optional summary at stamp time (dtw summary + the summary-judge agent): raises a claim the
  // person's own summary states correctly to Engaged, never higher. Used only when the judge
  // judged the summary that is on disk, against the key claims of this scorer output.
  understanding.summary = keyClaims.map(() => 0);
  understanding.summaryRejected = [];
  const saved = opts.noSummary ? null : readSummary(dir, keyClaims);
  if (saved) {
    const vs = verifySummary(saved.judge, saved.text, keyClaims, events, artifactText);
    understanding.summaryRejected = vs.rejected;
    understanding.summaryUsed = true;
    for (const c of vs.matched) {
      if (understanding.levels[c] < SUMMARY_LEVEL) {
        understanding.levels[c] = SUMMARY_LEVEL;
        understanding.summary[c] = 1;
      }
    }
  }
  // A stamp that relies on a review comment is Self-scored (December 17, 2026, Karl Wirth): the
  // comment was written on GitHub, where the live record does not reach. It relies on one when a
  // key claim's level would be lower without the review comments.
  const isReview = (e) => events.find((x) => x.n === e.event)?.kind === 'person_review';
  understanding.fromReview = understanding.levels.map((lv, c) => {
    const rest = understanding.evidence.filter((e) => e.claim === c && !isReview(e));
    const without = Math.max(0, ...rest.map((e) => e.level), understanding.raised?.includes(c) && rest.some((e) => e.kind === 'origin') && rest.length > 1 ? 3 : 0, understanding.summary[c] ? SUMMARY_LEVEL : 0);
    return understanding.evidence.some((e) => e.claim === c && isReview(e)) && without < lv ? 1 : 0;
  });
  if (understanding.fromReview.some(Boolean) && payload.live.claimed === 'live') payload.live = { claimed: 'self', reason: LIVE_REASONS.review, sessions: [] };
  payload.understanding = { claims: keyClaims.length, levels: understanding.levels };
  if (understanding.summary.some(Boolean)) payload.understanding.summary = understanding.summary;
  // Scored from the measures as the site receives them (score.mjs scaleMeasure, December 7, 2026),
  // so a dry run shows the scores the site will compute. The exact counts stay in the record.
  const scores = { ...computeScores(items, scaleMeasures(measures)), understanding: understandingScore(understanding.levels) };
  return {
    manifest,
    payload,
    liveDetail,
    scores,
    verified: v,
    rounds: r,
    unknown: { drafting: sum.drafting.unknown, editing: sum.editing.unknown },
    checkpoint: perFile.reduce((sum, f) => sum + (f.checkpoint || 0), 0),
    nobody: perFile.reduce((acc, f) => ({ format: acc.format + (f.nobody?.format || 0) + (f.nobody?.['format+other'] || 0), other: acc.other + (f.nobody?.other || 0) }), { format: 0, other: 0 }),
    appWriting,
    versions: fileRecs ? versions : null,
    perFile,
    artifactKey,
    artifactText,
    changedSincePrepare,
    keyClaims,
    understanding,
  };
}

function report(res, line) {
  const s = res.scores;
  const out = [];
  out.push(`Artifact: ${res.payload.label} (${res.payload.kind})`);
  const mf = res.manifest || {};
  if (mf.app) {
    const src = mf.app.members.slice(1).map((m) => `${m.id} (before ${m.until?.slice(0, 16).replace('T', ' ')} UTC)`);
    out.push(`Source: ${mf.app.label} ${mf.app.id}${src.length ? `, copied from ${src.join(', copied from ')}` : ''}. Text from ${mf.text_from}.`);
  }
  if (mf.pr) out.push(`Pull request #${mf.pr.number} ${mf.pr.url} (${mf.pr.head} into ${mf.pr.base})`);
  const aw = res.appWriting;
  const office = mf.source === 'office';
  if (aw?.measured) out.push(`Writing is measured from ${office ? 'snapshots of the file taken on this machine after each agent command' : aw.by === 'cell' ? "the cells the agent wrote and read, cell by cell" : "the agent's own edits"}: ${Math.round((100 * aw.traced) / aw.total)}% of the ${aw.by === 'cell' ? 'cell text' : 'text'} is traced (person ${aw.drafting.person} chars, AI ${aw.drafting.ai}, unknown ${aw.drafting.unknown}, not sent). ${office ? 'The file is written by scripts' : `Edits in the ${mf.app?.label || 'app'} are made by position`}, so editing is not measured.`);
  else if (mf.measured === false) out.push(`Writing is n/a because ${mf.review_only ? 'the agent only read or reviewed it, so the text already in it is not traced' : aw ? `${aw.reason}, which is too little to score (never guessed)` : office ? 'the file was written by scripts and no snapshots of it were taken on this machine, so its versions cannot be rebuilt' : `edits in the ${mf.app?.label || 'app'} are made by position, so its versions cannot be rebuilt`}, and drafting and editing are not measured.`);
  out.push(`Thinking ${fmt(s.thinking)}: Direction ${fmt(s.direction)} · Insights ${fmt(s.insights)} · Questions ${fmt(s.questions)}`);
  out.push(`${res.payload.kind === 'commit' ? 'Building' : 'Writing'} ${fmt(s.doing)}: Research ${fmt(s.research)} · Drafting ${fmt(s.drafting)} · Editing ${fmt(s.editing)}`);
  const m = res.payload.measures;
  out.push(`Measures: research person ${m.research.person} / ai ${m.research.ai}; drafting chars person ${m.drafting.person} / ai ${m.drafting.ai} (unknown ${res.unknown.drafting}, not sent); editing chars person ${m.editing.person} / ai ${m.editing.ai} (unknown ${res.unknown.editing}, not sent)`);
  if (res.payload.kind === 'commit') {
    // Text with no record is credited to nobody (CONTRACT.md); say how much and why, so a low or
    // n/a Building score can be read.
    const u = res.unknown;
    if (u.drafting > 0) out.push(`No record: ${u.drafting} characters this ${mf.source ? 'pull request' : 'commit'} adds have no agent record (typed before the agent touched the file, or in a file no session wrote, and not seen to change between two turns). They are credited to nobody, and nothing shows who typed them.`);
    if (res.checkpoint) out.push(`Typed between turns: ${res.checkpoint} characters changed between the agent's stop and your next message, with no agent tool running. They are credited to you from the working-tree checkpoints kept on this machine, which hold fingerprints of the files and no text. The record cannot tell typing from pasting.`);
    if (res.nobody?.format) out.push(`Formatting: ${res.nobody.format} characters of quote, comma, semicolon and bracket changes made outside the agent are credited to nobody (a formatter or a pre-commit hook makes such changes).`);
    const a = mf.authors;
    if (a?.others?.length) out.push(`Other authors: ${a.others.length} of ${a.commits} commits are credited to nobody (${a.others.slice(0, 6).map((c) => `${c.sha.slice(0, 7)} ${c.why}`).join('; ')}${a.others.length > 6 ? '; …' : ''}).`);
    if (a?.assumed) out.push(`Your commits: none carries your git address, so the commits by ${a.assumed} are taken as yours. Name your addresses with --me <address> at prepare to change this.`);
    if (s.editing == null && m.editing.person + m.editing.ai > 0) out.push(`Editing is n/a: fewer than ${EDITING_FLOOR} edited characters, which is too little to score.`);
    if (mf.review_comments) out.push(`Review comments: ${mf.review_comments} of your own on the pull request are in the record${res.understanding?.fromReview?.some(Boolean) ? ', and Understanding relies on one, so the stamp is Self-scored' : ''}.`);
  } else if (s.editing == null && m.editing.person + m.editing.ai > 0) out.push(`Editing is n/a: fewer than ${EDITING_FLOOR} edited characters, which is too little to score.`);
  const tp = res.payload.items.filter((i) => i.turning_point);
  out.push(`Turning points: person ${tp.filter((i) => i.by === 'person').length} of ${tp.length}`);
  if (res.versions && res.versions.checked) {
    const v = res.versions;
    out.push(`Versions: ${v.verified} of ${v.checked} agent edits match their live record${v.unverified ? ` (${v.unverified} do not; later outside changes count as unknown)` : ''}`);
  }
  const c = res.payload.counts;
  out.push(`Rounds: ${c.rounds}, key ${c.key_rounds}. Sessions: ${c.sessions}. Span: ${c.span_days} day(s).`);
  out.push(`Trust: ${res.payload.live?.claimed === 'live' ? 'Recorded Live (every producing session matches its live record; the site confirms on submit)' : `Self-scored (${res.payload.live?.reason || 'no live record'}${res.liveDetail ? ` ${res.liveDetail}.` : ''})`}`);
  const u = res.understanding || { levels: [], evidence: [], rejected: [] };
  const shown = u.levels.filter((l) => l > 0).length;
  out.push(`Understanding ${fmt(s.understanding)}: ${s.understanding == null ? 'not shown in the record (no evidence is not a low score, because reading on your own leaves no record)' : `evidence on ${shown} of ${u.levels.length} key claims, ${u.levels.reduce((a, l) => a + l, 0)} of ${3 * u.levels.length} points`}`);
  out.push(`Key claims (they stay on this machine, and you tick the ones you stand behind when signing): ${res.keyClaims.length ? '' : 'none'}`);
  for (const [i, c] of res.keyClaims.entries()) {
    out.push(`  - ${c} [${LEVEL_NAMES[u.levels[i] || 0]}${u.summary?.[i] ? ', from your summary' : ''}${u.raised?.includes(i) ? ', your idea and you came back to it' : ''}]`);
    for (const e of u.evidence.filter((x) => x.claim === i)) out.push(`      ${e.kind} E${e.event}: "${e.quote.replace(/\s+/g, ' ').slice(0, 140)}"`);
  }
  for (const r of u.rejected) out.push(`  rejected understanding evidence ${r.index} (${r.entry?.kind}, claim ${r.entry?.claim}): ${r.reasons.join('; ')}`);
  if (u.summaryUsed) out.push(`  Summary at stamp time: ${u.summary.filter(Boolean).length} claim(s) raised to Engaged (a summary never earns Demonstrated).`);
  for (const r of u.summaryRejected || []) out.push(`  rejected summary match ${r.index} (claim ${r.entry?.claim}): ${r.reasons.join('; ')}`);
  out.push(`Items accepted: ${res.verified.items.length}. Rejected: ${res.verified.rejected.length}.`);
  for (const r of res.verified.rejected) out.push(`  rejected item ${r.index} (${r.item?.category}/${r.item?.by}, E${r.item?.event}): ${r.reasons.join('; ')}`);
  for (const p of res.verified.roundProblems) out.push(`  ignored round: ${p.reason}`);
  if (res.changedSincePrepare) out.push('Warning: the document changed since prepare, so the hash covers the current text and the events cover the prepared history.');
  out.push('Items:');
  for (const i of res.verified.items) out.push(`  [${i.category}] ${i.by} w${i.weight}${i.turning_point ? ' TURNING POINT' : ''} E${i.event}: ${i.summary}`);
  if (line) out.push('', line);
  return out.join('\n');
}

// What the site needs to score and sign a stamp, and nothing more (November 28, 2026): the label,
// the kind of work, the stamp it replaces and the item summaries stay in the local record.
// Less again since December 7, 2026 (Karl Wirth). These also stay in the local record only: the
// commit id (`artifact_ref`); the scorer's model and prompt hash (the version still goes, because
// the mark shows it); the session, round, key round and day counts (the word count of a document
// still goes, for the quick approval flag); and the exact measures, which are sent scaled to the
// two shares the site scores from (score.mjs scaleMeasure). The live claim carries only its three
// fields, and its reason is one of the fixed sentences in livecheck.mjs.
export function serverPayload(payload, name) {
  const { label, work_kind, replaces, show_items, items, artifact_ref, scorer, counts, measures, live, ...rest } = payload;
  return {
    ...rest,
    items: (items || []).map(({ category, by, weight, turning_point }) => ({ category, by, weight, turning_point })),
    measures: scaleMeasures(measures),
    ...(Number.isInteger(counts?.words) ? { counts: { words: counts.words } } : {}),
    scorer: { version: String(scorer?.version || '') },
    ...(live ? { live: { claimed: live.claimed, reason: live.reason || '', sessions: live.sessions || [] } } : {}),
    ...(name ? { name } : {}),
  };
}

// The mark in an answer from the site, checked before anything is saved or written into the
// person's work (December 7, 2026, lib/markcheck.mjs). `expect` is what this computer knows about
// the stamp: { id, kind, hash, names }. Stops with a clear message when a check fails.
function checkedMark(d, expect) {
  const c = checkMark(d, expect);
  if (!c.ok) die(refusal(c.reason));
  return cleanMark(d, c.statement);
}

const ID_OK = (id) => typeof id === 'string' && /^[0-9A-Za-z]{6,12}$/.test(id);
const CREATED_OK = (c) => typeof c === 'string' && /^[0-9T:.Z+-]{8,40}$/.test(c);

function recordFile(created, id) {
  // Both come from the site or an import; neither may name a path outside records/.
  if (!ID_OK(id) || !CREATED_OK(created)) die('the stamp id or date is not valid');
  return path.join(recordsDir(), `${String(created).replace(/[:.]/g, '-')}-${id}.json`);
}

function saveRecordAt(file, record) {
  fs.mkdirSync(recordsDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(record, null, 2), { mode: 0o600 });
}

async function finalize(runId, outFile, flags) {
  // The scorer's reply, saved unchanged by the agent that launched it (December 7, 2026).
  let output;
  try {
    output = parseAgentJson(fs.readFileSync(path.resolve(outFile), 'utf8'));
  } catch (e) {
    die(`cannot read the scorer's output in ${outFile} (${e.message}). Save the scorer's reply to that file unchanged and run finalize again.`);
  }
  const res = computeRun(runId, output, {
    label: flags.label,
    workKind: flags['work-kind'],
    replaces: flags.replaces,
    noReplaces: flags['no-replaces'],
    model: flags.model,
    noLive: flags['no-live'],
    noSummary: flags['no-summary'],
  });
  const dir = workDir(runId);
  const record = {
    created: new Date().toISOString(),
    run_id: runId,
    artifact_key: res.artifactKey,
    file: res.manifest.file,
    source: res.manifest.source || res.manifest.kind,
    app: res.manifest.app || null,
    writes_line: res.manifest.kind === 'doc' && !res.manifest.source,
    repo: res.manifest.repo,
    sha: res.manifest.sha,
    payload: res.payload,
    local_scores: res.scores,
    unknown: res.unknown,
    ...(res.appWriting ? { app_writing: res.appWriting } : {}),
    versions: res.versions,
    ...(res.liveDetail ? { live_detail: res.liveDetail } : {}),
    per_file: res.perFile,
    rounds_detail: res.rounds.detail,
    verified_items: res.verified.items,
    rejected_items: res.verified.rejected,
    key_claims: res.keyClaims,
    understanding: res.understanding,
  };
  const cfg = readConfig();
  const sent = serverPayload(res.payload, cfg?.name);

  if (flags['dry-run']) {
    const placeholder = `${apiBase()}/v#<signed statement>`;
    const who = { name: cfg?.name || (cfg?.handle ? `@${cfg.handle}` : ''), status: statusWord(null) };
    const line = res.payload.kind === 'commit' ? trailer(res.scores, placeholder, res.payload.counts, who) : scoreLine(res.scores, placeholder, 'doc', res.payload.counts, who);
    fs.writeFileSync(path.join(dir, 'record.dry-run.json'), JSON.stringify({ ...record, dry_run: true }, null, 2), { mode: 0o600 });
    process.stdout.write('DRY RUN: nothing was sent and no file was changed.\n\nPayload that would be POSTed to ' + apiBase() + '/api/stamps (the site keeps none of it):\n');
    process.stdout.write(JSON.stringify(sent, null, 2) + '\n\n');
    process.stdout.write(report(res, line) + '\n');
    return;
  }

  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  // The site must already hold the live chain the stamp points to.
  // The site must have witnessed the head of each live chain the stamp points to. The stamp then
  // carries those sessions' records, which the site checks against what it witnessed and forgets.
  // Saved name checks go along as sealed notes; the site writes the ones that hold into the mark.
  const notes = checkNotes(cfg);
  let body = notes.length ? { ...sent, checks: notes } : sent;
  if (res.payload.live?.claimed === 'live') {
    await flushLive();
    body = { ...body, live: { ...sent.live, sessions: sent.live.sessions.map((s) => ({ ...s, session_id: wireId(s.session_id), records: recordsForStamp(s.session_id, s.count) ?? undefined })) } };
  }
  const resp = await request('POST', '/api/stamps', { body, token: cfg.token });
  if (!resp.ok) die(`POST /api/stamps failed (${resp.status}): ${JSON.stringify(resp.data)}`);
  const d = resp.data || {};
  const id = d.id;
  // Nothing from the answer is saved, and nothing is written into the work, until its mark checks
  // out: signed by didthework, about this text, this kind of work, this id and this name.
  if (!ID_OK(id)) die(refusal('the stamp id is not valid'));
  const mark = checkedMark(d, { id, kind: res.payload.kind, hash: res.payload.artifact_hash, names: [cfg.name, cfg.handle ? `@${cfg.handle}` : ''].filter(Boolean) });
  const server = d.scores && typeof d.scores === 'object' ? d.scores : {};
  const mismatch = Object.keys(res.scores).filter((k) => server[k] !== undefined && server[k] !== res.scores[k]);
  const scores = Object.keys(server).length ? { ...res.scores, ...server } : res.scores;
  record.id = id;
  record.stamped_at = d.created_at || record.created;
  record.checks = d.checks || [];
  record.server_scores = server;
  record.trust = d.trust || null;
  record.name = mark.statement.name;
  record.status = null;
  record.restamp = Number.isInteger(d.restamp) ? d.restamp : 1;
  record.ticket = d.ticket || null;
  record.mark = mark;
  const file = recordFile(record.created, id);
  saveRecordAt(file, record);
  // The record now holds everything later commands need; the evidence package goes.
  fs.rmSync(dir, { recursive: true, force: true });
  // The stamp this one replaces is marked locally; the site never knew about either link.
  if (res.payload.replaces) {
    const old = findRecord(res.payload.replaces);
    if (old) saveRecordAt(old.path, { ...old.record, superseded_by: id });
  }

  let line;
  if (res.payload.kind === 'doc') {
    line = mark.line || scoreLine(scores, mark.proof, 'doc', res.payload.counts, { name: record.name, status: statusWord(null) });
    if (record.writes_line) {
      const text = fs.readFileSync(res.manifest.file, 'utf8');
      fs.writeFileSync(res.manifest.file, applyScoreLine(text, line));
    }
  } else {
    line = mark.trailer || trailer(scores, mark.proof, res.payload.counts, { name: record.name, status: statusWord(null) });
    record.badge = saveBadge(record, res.manifest.repo);
    if (record.badge) saveRecordAt(file, record);
  }
  process.stdout.write(report({ ...res, scores }, line) + '\n');
  if (record.trust) process.stdout.write(`\nThe site set the trust level to ${record.trust.level === 'live' ? 'Recorded Live' : 'Self-scored'}${record.trust.reason ? ` (${record.trust.reason})` : ''}.\n`);
  if (record.restamp > 1) process.stdout.write(`\nThis is stamp ${record.restamp} of this exact text, and the mark says so.\n`);
  for (const n of checkNotices(cfg, d)) process.stdout.write(`\n${n}\n`);
  if (mismatch.length) process.stdout.write(`\nNote: the site computed different values for ${mismatch.join(', ')}; the site's values are shown.\n`);
  if (record.writes_line) process.stdout.write(`\nScore line written to the end of ${res.manifest.file} (status "Not signed" until you sign).\n`);
  else if (res.payload.kind === 'doc') process.stdout.write(`\nNothing was written into ${res.manifest.app ? `the ${res.manifest.app.label}` : res.manifest.file}. To place the mark there, print it with: dtw mark ${id} --format html (or text)\n`);
  else process.stdout.write(`\nSign first, then run "dtw line ${id}" to print the trailer with your status and add it.\n`);
  if (record.badge) process.stdout.write(`\nBadge saved as ${record.badge.file}. For the README:\n${record.badge.markdown}\n`);
  process.stdout.write(`\nSaved on this machine only (${file}), and the site kept nothing about it. Readers see the scores only through the mark in the work, whose link carries them signed by didthework, and their browser checks them without contacting didthework. To see all your stamps, run dtw trends\n`);
  process.stdout.write(`\nNot signed yet. To sign, run dtw sign ${id}\n(it opens the sign page in your browser, where you pick a status, tick the key claims you stand behind and sign with your passkey)\nSIGN_ID=${id}\n`);
}

// ---------------- name, sign, line, live ----------------

function findRecord(id) {
  try {
    for (const f of fs.readdirSync(recordsDir())) {
      if (f.endsWith(`-${id}.json`)) return { path: path.join(recordsDir(), f), record: readJson(path.join(recordsDir(), f)) };
    }
  } catch {
    // none
  }
  return null;
}

function allRecords() {
  let files = [];
  try {
    files = fs.readdirSync(recordsDir()).filter((f) => f.endsWith('.json')).sort();
  } catch {
    // none
  }
  return files.map((f) => readJson(path.join(recordsDir(), f))).filter((r) => r && r.id);
}

// A stamp of yours on this machine, with its mark; dies with what to do when there is none.
function needRecord(id) {
  const found = findRecord(id);
  if (!found) die(`no stamp ${id} on this machine. Stamps live only on the computer that made them (${recordsDir()}); to bring them here, run dtw export there and dtw import <file> here.`);
  if (!found.record.mark?.proof) die(`stamp ${id} was made before plugin 0.11.0, so run dtw migrate. If you already ran it on another computer, run dtw export there and dtw import <file> here.`);
  return found;
}

// The name rule, the same one the site applies (December 7, 2026, Karl Wirth), so a name cannot
// pass for part of a mark: no separators or symbols, no invisible characters, no mix of alphabets
// that makes one letter look like another, and none of the words a mark itself uses.
const NAME_RULE = 'A name is 1 to 60 characters, made of letters from one alphabet, digits, spaces and . \' \u2019 - , and it may not contain "didthework", "signed" or "checked".';
const SCRIPTS = 'Adlam Ahom Anatolian_Hieroglyphs Arabic Armenian Avestan Balinese Bamum Bassa_Vah Batak Bengali Bhaiksuki Bopomofo Brahmi Braille Buginese Buhid Canadian_Aboriginal Carian Caucasian_Albanian Chakma Cham Cherokee Chorasmian Coptic Cuneiform Cypriot Cypro_Minoan Cyrillic Deseret Devanagari Dives_Akuru Dogra Duployan Egyptian_Hieroglyphs Elbasan Elymaic Ethiopic Garay Georgian Glagolitic Gothic Grantha Greek Gujarati Gunjala_Gondi Gurmukhi Gurung_Khema Han Hangul Hanifi_Rohingya Hanunoo Hatran Hebrew Hiragana Imperial_Aramaic Inscriptional_Pahlavi Inscriptional_Parthian Javanese Kaithi Kannada Katakana Kawi Kayah_Li Kharoshthi Khitan_Small_Script Khmer Khojki Khudawadi Kirat_Rai Lao Latin Lepcha Limbu Linear_A Linear_B Lisu Lycian Lydian Mahajani Makasar Malayalam Mandaic Manichaean Marchen Masaram_Gondi Medefaidrin Meetei_Mayek Mende_Kikakui Meroitic_Cursive Meroitic_Hieroglyphs Miao Modi Mongolian Mro Multani Myanmar Nabataean Nag_Mundari Nandinagari New_Tai_Lue Newa Nko Nushu Nyiakeng_Puachue_Hmong Ogham Ol_Chiki Ol_Onal Old_Hungarian Old_Italic Old_North_Arabian Old_Permic Old_Persian Old_Sogdian Old_South_Arabian Old_Turkic Old_Uyghur Oriya Osage Osmanya Pahawh_Hmong Palmyrene Pau_Cin_Hau Phags_Pa Phoenician Psalter_Pahlavi Rejang Runic Samaritan Saurashtra Sharada Shavian Siddham SignWriting Sinhala Sogdian Sora_Sompeng Soyombo Sundanese Sunuwar Syloti_Nagri Syriac Tagalog Tagbanwa Tai_Le Tai_Tham Tai_Viet Takri Tamil Tangsa Tangut Telugu Thaana Thai Tibetan Tifinagh Tirhuta Todhri Toto Tulu_Tigalari Ugaritic Vai Vithkuqi Wancho Warang_Citi Yezidi Yi Zanabazar_Square'.split(' ');
let scriptTests = null;
// The script of one letter: its Unicode script name, '' for Common and Inherited (they belong to
// every script), 'Other' for a script this version of Node does not know by name.
function scriptOf(ch) {
  if (/^[\p{Script=Common}\p{Script=Inherited}]$/u.test(ch)) return '';
  if (!scriptTests) {
    scriptTests = [];
    for (const name of SCRIPTS) {
      try {
        scriptTests.push([name, new RegExp(`^\\p{Script=${name}}$`, 'u')]);
      } catch {
        // a script newer than this Node
      }
    }
  }
  for (const [name, re] of scriptTests) if (re.test(ch)) return name;
  return 'Other';
}

// null when the name (whitespace already collapsed) is allowed, else the sentence to show.
export function nameProblem(n) {
  const chars = [...String(n)];
  if (chars.length < 1 || chars.length > 60) return NAME_RULE;
  if (/\p{Cf}/u.test(n) || !/^[\p{L}\p{M}\p{Nd} .'\u2019,-]+$/u.test(n) || !/\p{L}/u.test(n)) return NAME_RULE;
  // Japanese names mix kanji with kana, and Chinese text mixes Han with Bopomofo, so those count
  // as one alphabet, as on the site.
  const eastAsian = (sc) => (['Han', 'Hiragana', 'Katakana', 'Bopomofo'].includes(sc) ? 'Han' : sc);
  const scripts = new Set(chars.filter((c) => /\p{L}/u.test(c)).map(scriptOf).filter(Boolean).map(eastAsian));
  if (scripts.size > 1) return NAME_RULE;
  if (/didthework|signed|checked/i.test(String(n).normalize('NFKC'))) return NAME_RULE;
  return null;
}

function setName(name) {
  const cfg = readConfig();
  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  const n = String(name || '').replace(/\s+/g, ' ').trim();
  if (!n) die('usage: dtw name "Your Name"');
  const bad = nameProblem(n);
  if (bad) die(bad);
  writeConfig({ ...cfg, name: n });
  process.stdout.write(`Name set to ${n}. It is kept on this machine and goes on stamps you make from now on.\n`);
}

function b64url(s) {
  return Buffer.from(s, 'utf8').toString('base64url');
}

// The sign link. Signs in through /login#t=<token>, then goes on to /sign; the stamp's sealed ticket,
// its key claims and its label ride in the # fragment, which the browser never sends to a server.
// `code` is a one-time sign-in code from the site (it works once, for two minutes), so the link
// never carries the account token. `key` is the key the site stores the signed result under until
// this machine collects it; the site does not keep the key.
export function signLink(base, code, ticket, claims, label, key = '') {
  const c = claims && claims.length ? `&c=${b64url(JSON.stringify(claims))}` : '';
  const l = label ? `&l=${b64url(JSON.stringify(String(label)))}` : '';
  const e = key ? `&e=${key}` : '';
  return `${base}/login#s=${code}&next=/sign&k=${ticket}${c}${l}${e}`;
}

// A one-time sign-in code for a link this machine is about to open or print.
async function signInCode(token) {
  let r;
  try {
    r = await request('POST', '/api/session/code', { token });
  } catch (e) {
    die(`could not reach ${apiBase()} for a sign-in link (${e.message})`);
  }
  if (!r.ok || typeof r.data?.code !== 'string') die(`could not get a sign-in link (${r.status}): ${JSON.stringify(r.data)}`);
  return r.data.code;
}

// The signed result as the site held it: encrypted with the key from the sign link (AES-256-GCM,
// the tag is the last 16 bytes), or plain from before plugin 0.16.0. null when it cannot be read.
export function openHeldResult(d, key) {
  if (!d?.enc) return d;
  if (!key) return null;
  try {
    const ct = Buffer.from(d.ct, 'base64url');
    const dec = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), Buffer.from(d.iv, 'base64url'));
    dec.setAuthTag(ct.subarray(ct.length - 16));
    return JSON.parse(Buffer.concat([dec.update(ct.subarray(0, ct.length - 16)), dec.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  return import('node:child_process').then(({ spawn }) => {
    try {
      const ch = spawn(cmd, args, { stdio: 'ignore', detached: true });
      ch.on('error', () => {});
      ch.unref();
      return true;
    } catch {
      return false;
    }
  });
}

// Collect a signed result from the site (it holds one for a day, until collected) and keep it in
// the local record. Returns true when there was one.
async function collectSigned(found) {
  const cfg = readConfig();
  if (!cfg?.token || found.record.status) return false;
  let r;
  try {
    r = await request('GET', `/api/sign/result/${found.record.id}`, { token: cfg.token });
  } catch {
    return false; // offline: the local record is used as it is
  }
  if (!r.ok) return false;
  const d = openHeldResult(r.data, found.record.result_key);
  if (!d?.status) return false;
  // The signed result is checked like the stamp's first answer before the record changes
  // (December 7, 2026): the mark must be signed by didthework and be about this stamp.
  const rec = found.record;
  if (!['sketch', 'draft', 'final'].includes(d.status)) die(refusal('the status is not Sketch, Draft or Final'));
  const mark = checkedMark(d, { id: rec.id, kind: rec.payload?.kind, hash: rec.payload?.artifact_hash, names: [rec.name, cfg.name, cfg.handle ? `@${cfg.handle}` : ''].filter(Boolean) });
  if (mark.statement.status !== d.status) die(refusal('the mark does not carry the status that was signed'));
  delete found.record.result_key;
  Object.assign(found.record, {
    status: d.status,
    claims: d.claims || [],
    quick_approval: !!d.quick_approval,
    signed_at: d.signed_at || null,
    signature: d.signature || null,
    mark,
    ticket: null,
  });
  saveRecordAt(found.path, found.record);
  return true;
}

// README badge (decided by Karl Wirth, November 27, 2026): a picture saved in the repository, so
// viewing the README never contacts didthework. Returns { file, markdown } or null.
function saveBadge(record, repo) {
  const m = record.mark || {};
  if (!repo || !fs.existsSync(repo) || !m.badge_svg || !m.proof) return null;
  const dir = path.join(repo, '.didthework');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'badge.svg');
  fs.writeFileSync(file, m.badge_svg.endsWith('\n') ? m.badge_svg : m.badge_svg + '\n');
  return { file, markdown: `[![didthework](.didthework/badge.svg)](${m.proof})` };
}

// git commit --amend arguments for the two trailer lines.
// Single-quoted, so nothing in the trailer (it carries the name) is run or expanded by the shell.
function trailerArgs(t) {
  return String(t).split('\n').map((l) => `--trailer '${l.replace(/'/g, `'\\''`)}'`).join(' ');
}

// Does an Office file still give the hash it was stamped with? The current extraction is tried
// first, then the one plugins before 0.23.0 used, so a mark made then still checks (December 17,
// 2026, Karl Wirth).
export function officeMatchesHash(file, hash) {
  try {
    return officeTextVariants(file).some((t) => hashArtifact(t) === hash);
  } catch {
    return false;
  }
}

// Rewrite the score line (doc) or print the trailer (commit) from the local record, after picking
// up a signature made since.
async function refreshLine(id) {
  const found = needRecord(id);
  await collectSigned(found);
  const rec = found.record;
  const m = rec.mark;
  const kind = rec.payload?.kind;
  if (kind === 'doc' && rec.file && rec.writes_line !== false && !isOfficeFile(rec.file) && fs.existsSync(rec.file)) {
    const text = fs.readFileSync(rec.file, 'utf8');
    fs.writeFileSync(rec.file, applyScoreLine(text, m.line));
    if (hashArtifact(text) !== rec.payload.artifact_hash) process.stdout.write(`Warning: ${rec.file} changed since it was stamped; the line now points to a stamp of an earlier version.\n`);
    process.stdout.write(`${m.line}\nScore line updated in ${rec.file}\n`);
  } else if (kind === 'commit') {
    process.stdout.write(`${m.trailer}\nAdd it with: git commit --amend --no-edit ${trailerArgs(m.trailer)}\n`);
    const b = saveBadge(rec, rec.repo);
    if (b) process.stdout.write(`Badge updated in ${b.file}. For the README:\n${b.markdown}\n`);
  } else {
    process.stdout.write(`${m.line}\n`);
    if (kind === 'doc' && rec.file && isOfficeFile(rec.file) && fs.existsSync(rec.file) && !officeMatchesHash(rec.file, rec.payload?.artifact_hash)) {
      process.stdout.write(`Warning: ${rec.file} changed since it was stamped; the mark is for an earlier version.\n`);
    }
    if (rec.app || rec.source === 'office') process.stdout.write(`If the mark is already placed, replace it with: dtw mark ${id} --format html (or text)\n`);
  }
  rec.line = m.line;
  saveRecordAt(found.path, rec);
  return rec;
}

async function sign(id, flags) {
  if (!ID_RE.test(id || '')) die('usage: dtw sign <id> [--print] [--wait [seconds]]');
  const cfg = readConfig();
  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  const found = needRecord(id);
  await collectSigned(found);
  const rec = found.record;
  if (rec.status) die(`stamp ${id} is already signed (${statusWord(rec.status)}). To change it, stamp again.`);
  if (rec.superseded_by) die(`a newer stamp (${rec.superseded_by}) replaces ${id}; sign the newer one.`);
  if (!rec.ticket) die(`stamp ${id} has no sign ticket on this machine, so run dtw migrate`);
  const claims = rec.key_claims || [];
  // The key the signed result is stored under stays in the local record until it is collected.
  if (!rec.result_key) {
    rec.result_key = crypto.randomBytes(32).toString('base64url');
    saveRecordAt(found.path, rec);
  }
  const link = signLink(apiBase(), await signInCode(cfg.token), rec.ticket, claims, rec.payload?.label, rec.result_key);
  if (flags.print) {
    process.stdout.write(`${link}\n(This link works once and expires in two minutes.)\n`);
  } else {
    await openInBrowser(link);
    process.stdout.write(`Opened the sign page for ${id} in your browser${claims.length ? ` with ${claims.length} key claim${claims.length === 1 ? '' : 's'} to tick` : ''}.\n`);
  }
  if (!flags.wait) {
    process.stdout.write(`After signing, run: dtw line ${id}\n`);
    return;
  }
  const until = Date.now() + flags.wait * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 3000));
    if (await collectSigned(found)) {
      process.stdout.write(`Signed: ${statusWord(found.record.status)}${found.record.quick_approval ? ', quick approval' : ''}.\n`);
      await refreshLine(id);
      return;
    }
  }
  process.stdout.write(`Not signed yet. When you have signed, run: dtw line ${id}\n`);
}

// dtw checkpoints [on|off|purge]: the working-tree checkpoints (checkpoint.mjs). `off` stops the
// hook taking them, `purge` deletes every fingerprint in every repository on this computer and
// (decided by Karl Wirth, December 20, 2026) the readable copies in the home folder too: the
// copies of files agents edited and the text of Office files.
function checkpoints(sub) {
  const cfg = readConfig();
  if (sub === 'off' || sub === 'on') {
    if (!cfg) die('not registered. Run: dtw register <handle>');
    writeConfig({ ...cfg, checkpoints: sub === 'on' });
    process.stdout.write(sub === 'on' ? 'Checkpoints on.\n' : 'Checkpoints off. Code you type between turns is credited to nobody from now on. Fingerprints already kept stay until they expire; delete them, and the copies of edited files, with: dtw checkpoints purge\n');
    return;
  }
  if (sub === 'purge') {
    const n = purgeCheckpoints();
    let copies = 0;
    for (const dir of [versionsDir(), snapDir()]) {
      try {
        copies += fs.readdirSync(dir).length;
      } catch {
        // none kept
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
    process.stdout.write(`Deleted the checkpoint fingerprints in ${n} ${n === 1 ? 'repository' : 'repositories'}, and the copies of edited files and Office file text from ${copies} ${copies === 1 ? 'session' : 'sessions'}. Work done before now gets no credit for hand edits in later stamps.\n`);
    return;
  }
  if (sub) die('usage: dtw checkpoints [on | off | purge]');
  const stats = checkpointStats();
  process.stdout.write(`Checkpoints: ${cfg?.token ? (cfg.checkpoints === false ? 'off' : 'on') : 'off until you register'}. Only fingerprints of changed files are kept (keyed hashes, no text), inside each repository's .git folder for ${CP_KEEP_DAYS} days.\n`);
  for (const s of stats) process.stdout.write(`  ${path.dirname(path.dirname(s.store))}: ${s.sessions} ${s.sessions === 1 ? 'session' : 'sessions'}, ${(s.bytes / 1024 / 1024).toFixed(1)} MB\n`);
  if (!stats.length) process.stdout.write('  None are kept right now.\n');
  process.stdout.write('usage: dtw checkpoints on | off | purge\n');
}

async function live(sub) {
  const cfg = readConfig();
  if (sub === 'off' || sub === 'on') {
    if (!cfg) die('not registered. Run: dtw register <handle>');
    writeConfig({ ...cfg, live: sub === 'on' });
    process.stdout.write(`Live recording ${sub === 'on' ? 'on' : 'off'}.\n`);
    return;
  }
  if (sub === 'flush') {
    const r = await flushLive();
    process.stdout.write(`The site witnessed ${r.sent} more record(s).${r.failed ? ` Failed: ${r.errors.join('; ')}` : ''}\n`);
    return;
  }
  process.stdout.write('usage: dtw live on | off | flush\n');
}

async function nudge(sub) {
  const cfg = readConfig();
  if (sub !== 'on' && sub !== 'off') {
    process.stdout.write(`Doc nudge: ${cfg?.token ? (cfg.nudge === false ? 'off' : 'on') : 'off until you register'}. usage: dtw nudge on | off\n`);
    return;
  }
  if (!cfg) die('not registered. Run: dtw register <handle>');
  writeConfig({ ...cfg, nudge: sub === 'on' });
  process.stdout.write(`Doc nudge ${sub}. ${sub === 'on' ? 'After a document is written, the agent offers once to score it.' : 'The agent will not be reminded to offer scoring.'}\n`);
}

// ---------------- small commands ----------------

async function register(handle) {
  const bad = checkHandle(handle);
  if (bad) die(bad);
  const resp = await request('POST', '/api/register', { body: { handle } });
  if (resp.status === 409) die(`handle "${handle}" is taken`);
  if (!resp.ok || !resp.data?.token) die(`register failed (${resp.status}): ${JSON.stringify(resp.data)}`);
  const p = writeConfig({ handle: resp.data.handle || handle, token: resp.data.token });
  process.stdout.write(`Registered as ${resp.data.handle || handle}, and your token is saved to ${p} (mode 600).\nNext, run dtw open and add a passkey so you can sign stamps.\nYou agree to the terms (${apiBase()}/terms) when you add your passkey.\n`);
}

// Targets are kept on this machine (November 28, 2026).
function targets(pos) {
  const cfg = readConfig();
  if (!cfg) die('not registered. Run: dtw register <handle>');
  const current = cfg.targets || {};
  if (pos[0] === 'set') {
    const [, wk, th, dn] = pos;
    const t = Number(th);
    const d = Number(dn);
    if (!wk || wk.length > 30 || !Number.isInteger(t) || !Number.isInteger(d) || t < 0 || t > 5 || d < 0 || d > 5) die('usage: dtw targets set <work_kind> <thinking 0-5> <doing 0-5>');
    writeConfig({ ...cfg, targets: { ...current, [wk]: { thinking: t, doing: d } } });
    process.stdout.write(`Target for ${wk}: Thinking ${t} · Doing ${d} (kept on this machine)\n`);
    return;
  }
  const keys = Object.keys(current);
  if (!keys.length) process.stdout.write('No targets set. For example, run dtw targets set plan 4 2\n');
  for (const k of keys) process.stdout.write(`${k}: Thinking ${current[k].thinking} · Doing ${current[k].doing}\n`);
}

function recordScores(r) {
  return r.server_scores?.thinking !== undefined ? r.server_scores : r.local_scores || {};
}

function status() {
  {
    const v = installedVersion();
    const latest = readState().latest;
    process.stdout.write(`Plugin: ${v}${latest && newer(latest, v) ? `, and ${latest} is available (dtw update)` : ''}\n`);
  }
  const cfg = readConfig();
  process.stdout.write(`API: ${apiBase()}\n`);
  process.stdout.write(cfg?.handle ? `Registered as ${cfg.handle}\n` : 'Not registered. Run: dtw register <handle>\n');
  if (cfg?.handle) process.stdout.write(cfg.name ? `Name on stamps: ${cfg.name}\n` : 'Name on stamps: not set. Run: dtw name "Your Name"\n');
  if (cfg?.handle) process.stdout.write(`Name check: ${savedChecks(cfg).map((c) => `${c.t === 'github' ? `github.com/${c.v}` : `${c.v} (${c.dom})`} until ${c.valid_until}`).join(', ') || 'none (dtw check github)'}\n`);
  const ls = liveStats();
  const on = liveEnabled(cfg);
  process.stdout.write(`Live recording: ${on ? 'on' : cfg?.token ? 'off (dtw live on)' : 'off until you register'}. ${ls.sessions} session(s), ${ls.total} event(s): ${ls.sent} sent, ${ls.queued} queued${ls.gaps ? `, ${ls.gaps} gap(s) reported` : ''}${ls.last ? `. Last event ${ls.last.slice(0, 16).replace('T', ' ')} UTC` : ''}.\n`);
  if (cfg?.token) process.stdout.write(`Doc nudge: ${cfg.nudge === false ? 'off (dtw nudge on)' : 'on (dtw nudge off to stop)'}.\n`);
  if (on && !ls.total) process.stdout.write('  No events yet. The hooks start recording in Claude Code and Codex sessions opened after the plugin was installed.\n');
  const recs = allRecords().slice(-10);
  process.stdout.write(`Stamps on this machine: ${recs.length ? '' : 'none'}\n`);
  for (const r of recs) {
    const s = recordScores(r);
    process.stdout.write(`  ${String(r.stamped_at || r.created).slice(0, 10)} ${r.id} ${r.payload.kind} ${r.payload.label}: Thinking ${fmt(s.thinking)} · ${r.payload.kind === 'commit' ? 'Building' : 'Writing'} ${fmt(s.doing)} · ${statusWord(r.status || null)}\n`);
  }
  if (allRecords().some((r) => !r.mark?.proof)) process.stdout.write('Some stamps were made before plugin 0.11.0 and are still on the site. Run: dtw migrate\n');
  if (recs.length) process.stdout.write('All stamps, trends and targets: dtw trends\n');
  const last = cfg?.last_export ? Date.parse(cfg.last_export) : 0;
  if (recs.length && Date.now() - last > 30 * 86400_000) process.stdout.write(`Your stamps live only on this computer${last ? `, and the last backup was on ${cfg.last_export.slice(0, 10)}` : ' and have no backup'}, so run dtw export\n`);
}

// Delete the account on the site. The handle is typed again so it cannot happen by accident. The
// stamps, records and marks on this computer stay; only the token and saved name checks go.
async function deleteAccount(typed, flags = {}) {
  const cfg = readConfig();
  if (!cfg?.token) die('not registered, so there is no account to delete');
  if (typed !== cfg.handle) die(`This deletes your didthework account @${cfg.handle} for good: your passkeys and name checks go, the handle can never be registered again, and you would start over with a new handle. Marks you already made keep working, and your stamps stay on this computer. To go ahead, run: dtw delete-account ${cfg.handle}`);
  const lost = flags['lost-passkey'] === true;
  const r = await request('DELETE', '/api/me', { body: { confirm: cfg.handle, ...(lost ? { lost_passkey: true } : {}) }, token: cfg.token });
  // An account with a passkey is deleted on its account page, where the passkey confirms it
  // (December 7, 2026, Karl Wirth), so a token that got out cannot delete the account. Nothing on
  // this computer changes until the site no longer knows the token.
  if (r.status === 403 && r.data?.need_passkey === true) {
    process.stdout.write(`This account has a passkey, so the deletion is confirmed on your account page. Run dtw open, choose Delete account there, then run dtw delete-account ${cfg.handle} again to clear this computer. If you have lost your only passkey, run dtw delete-account ${cfg.handle} --lost-passkey, and the account is deleted after seven days.\n`);
    return;
  }
  // A lost only passkey (December 12, 2026, Karl Wirth): the site waits seven days and then deletes
  // the account, and until then a passkey of the account can stop it on the account page.
  if (r.status === 202 && r.data?.pending === true && typeof r.data.delete_after === 'string') {
    noteDeletion(r.data.delete_after);
    const day = r.data.delete_after.slice(0, 10);
    process.stdout.write(`@${cfg.handle} is set to be deleted on ${day}. Until then the account works as before, and a passkey of the account can stop the deletion on the account page (dtw open). After ${day}, run dtw delete-account ${cfg.handle} again to clear this computer.\n`);
    return;
  }
  // 401: the token no longer works, which is what the site answers once the account was deleted
  // on the account page. This computer is cleared the same way as after a deletion made here.
  const gone = r.status === 401;
  if (!r.ok && !gone) die(`the account was not deleted (${r.status}): ${r.data?.error || 'no answer from the site'}`);
  const { token, pending_token, checks, github_check, ...rest } = readConfig();
  writeConfig({ ...rest, deleted: new Date().toISOString() }, { remove: ['token', 'pending_token'] });
  noteDeletion(null);
  if (gone) process.stdout.write(`The site no longer knows @${cfg.handle}, so the account was already deleted. The token and saved name checks were cleared from this computer, and your stamps and records are still in ${dtwHome()}. To use didthework again, run dtw register <a new handle>.\n`);
  else process.stdout.write(`Deleted @${cfg.handle} from didthework.com. Your stamps and records are still in ${dtwHome()}. To use didthework again, run dtw register <a new handle>.\n`);
}

// Replace the account token. The new token is made here and saved as pending before the request,
// so a lost response never locks you out: running dtw rotate again finishes it.
async function rotate() {
  const cfg = readConfig();
  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  const next = cfg.pending_token || crypto.randomBytes(32).toString('base64url');
  writeConfig({ ...cfg, pending_token: next });
  let r = await request('POST', '/api/rotate', { body: { new_token: next }, token: cfg.token });
  if (r.status === 401) {
    // An earlier rotation may have gone through without its answer arriving.
    const check = await request('GET', '/api/me', { token: next });
    if (check.ok) r = { ok: true };
  }
  if (!r.ok) die(`rotate failed (${r.status}): ${r.data?.error || ''}. Your old token still works; run dtw rotate again.`);
  const { pending_token, ...rest } = readConfig();
  writeConfig({ ...rest, token: next }, { remove: ['pending_token'] });
  process.stdout.write('New token saved, so every browser session is signed out and old sign-in links no longer work. To sign in again, run dtw open\n');
  if (forgetChecks()) process.stdout.write('Your name checks were cancelled with the old token. Run dtw check github to redo them.\n');
}

async function check(pos) {
  if (!readConfig()?.token) die('not registered. Run: dtw register <handle>');
  const say = (t) => process.stdout.write(`${t}\n`);
  const [sub, arg] = pos;
  if (!sub) say(listChecks());
  else if (sub === 'email' && arg) say(await checkEmail(arg));
  else if (sub === 'code' && arg) say(await checkCode(pos.slice(1).join('')));
  else if (sub === 'github') say(await checkGithub({ say, code: arg ? pos.slice(1).join('') : undefined }));
  else if (sub === 'clear') say(await checkClear());
  else die('usage: dtw check | check github | check github <code> | check email <work address> | check code <code> | check clear');
}

async function open() {
  const cfg = readConfig();
  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  process.stdout.write(`${apiBase()}/login#s=${await signInCode(cfg.token)}\n(This link opens your account page with your handle and passkeys. It works once and expires in two minutes.)\n`);
}

// Your stamps, trends and targets as a page built on this machine. Nothing is fetched.
async function trends(flags) {
  const cfg = readConfig() || {};
  const file = path.join(dtwHome(), 'trends.html');
  fs.mkdirSync(dtwHome(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, trendsPage({ records: allRecords(), targets: cfg.targets || {}, name: cfg.name || (cfg.handle ? `@${cfg.handle}` : '') }), { mode: 0o600 });
  if (!flags.print) await openInBrowser(pathToFileURL(file).href);
  process.stdout.write(`${flags.print ? 'Wrote' : 'Opened'} ${file}, built from the stamps on this machine, and nothing was sent or fetched.\n`);
}

// Copy stamps made before plugin 0.11.0 home from the site, then delete them there, with the old
// targets and name. Safe to run again: the site deletes only after everything is saved here.
async function migrate() {
  const cfg = readConfig();
  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  const r = await request('GET', '/api/legacy', { token: cfg.token });
  if (!r.ok) die(`GET /api/legacy failed (${r.status}): ${r.data?.error || ''}`);
  const { stamps = [], targets: oldTargets = {}, name = '' } = r.data || {};
  let merged = 0;
  let added = 0;
  // Every stamp is checked before the first one is saved (December 7, 2026): its id and date are
  // safe to use in a file name, and its mark is signed by didthework and is about that stamp.
  if (!Array.isArray(stamps)) die(refusal('the list of stamps is not a list'));
  const marks = new Map();
  for (const s of stamps) {
    if (!s || !ID_OK(s.id) || !CREATED_OK(s.created_at)) die(refusal('a stamp id or date is not valid'));
    marks.set(s.id, checkedMark(s, { id: s.id, kind: s.kind, hash: s.artifact_hash, names: [s.name, cfg.name, cfg.handle ? `@${cfg.handle}` : ''].filter(Boolean) }));
  }
  for (const s of stamps) {
    const found = findRecord(s.id);
    const keep = {
      id: s.id,
      stamped_at: s.created_at,
      server_scores: s.scores,
      trust: s.trust,
      name: s.name,
      status: s.status || null,
      claims: s.claims || [],
      quick_approval: !!s.quick_approval,
      signed_at: s.signed_at || null,
      signature: s.signature || null,
      ticket: s.ticket || null,
      mark: marks.get(s.id),
      ...(s.superseded_by ? { superseded_by: s.superseded_by } : {}),
    };
    if (found) {
      saveRecordAt(found.path, { ...found.record, ...keep });
      merged++;
    } else {
      saveRecordAt(recordFile(s.created_at, s.id), {
        created: s.created_at,
        migrated: true,
        payload: { kind: s.kind, label: s.label || '', work_kind: s.work_kind || '', artifact_hash: s.artifact_hash, artifact_ref: s.artifact_ref || '', replaces: s.replaces || '', counts: s.counts },
        local_scores: s.scores,
        ...keep,
      });
      added++;
    }
  }
  const now = readConfig();
  writeConfig({
    ...now,
    ...(Object.keys(now.targets || {}).length || !Object.keys(oldTargets).length ? {} : { targets: oldTargets }),
    ...(now.name || !name ? {} : { name }),
  });
  // Only the stamps saved above are deleted from the site, by id.
  const saved = stamps.map((s) => s.id).filter((id) => findRecord(id)?.record?.mark?.proof);
  const del = await request('DELETE', '/api/legacy', { token: cfg.token, body: { ids: saved } });
  if (!del.ok) die(`saved ${saved.length} stamp(s) here, but deleting them from the site failed (${del.status}). Run dtw migrate again.`);
  const left = del.data?.left ?? 0;
  process.stdout.write(`Copied ${saved.length} stamp(s) to this machine (${merged} updated, ${added} new) and deleted ${del.data?.deleted ?? 0} from the site${left ? `; ${left} not saved here are still on the site, run dtw migrate again` : ', with your old targets and name, and the site now keeps no stamps of yours'}.\nThese stamps now live only on this computer, so if you use another computer, run dtw export here and dtw import <file> there.\n`);
}

// Move the token from config.json into the macOS Keychain. Explicit, because a didthework plugin
// older than 0.11.0 (for example a Codex install not yet updated) reads only the file.
function moveToKeychain() {
  if (!keychainOn()) die('the Keychain is used only on macOS with the default ~/.didthework folder');
  const cfg = readConfig();
  if (!cfg?.token) die('not registered. Run: dtw register <handle>');
  writeConfig(cfg, { toKeychain: true });
  const back = readConfig();
  if (back?.token !== cfg.token) die('the Keychain did not return the token; it is still in config.json');
  process.stdout.write('Your token is now in the macOS Keychain (service didthework) and no longer in config.json. Every didthework install on this computer, in Claude Code and in Codex, must be 0.11.0 or newer; an older one will act as if you are not registered.\n');
}

// A backup of everything that lives only here: stamp records, name and targets. The token is left
// out (dtw open and a new token via dtw rotate cover a lost one). Without a file name it goes to
// the backups folder inside the didthework folder (mode 700), no longer to the Desktop
// (December 7, 2026, Karl Wirth): the backup holds labels and key claims, and the Desktop is often
// synced to a cloud drive or shown on a shared screen.
function exportBackup(file) {
  const cfg = readConfig() || {};
  const day = new Date().toISOString().slice(0, 10);
  let out;
  if (file) out = path.resolve(file);
  else {
    const dir = path.join(dtwHome(), 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    out = path.join(dir, `didthework-backup-${day}.json`);
  }
  const records = allRecords();
  const data = { format: 'didthework-backup', version: 1, created: new Date().toISOString(), handle: cfg.handle || '', name: cfg.name || '', targets: cfg.targets || {}, records };
  fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(out, 0o600);
  if (cfg.handle) writeConfig({ ...cfg, last_export: data.created });
  process.stdout.write(`Saved ${records.length} stamp(s), your name and targets to ${out} (mode 600, no token). It holds your labels and key claims, so keep it private.\n`);
}

// An absolute path to a file (or folder) that exists on this computer.
function isPath(p, kind) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
  try {
    const st = fs.statSync(p);
    return kind === 'folder' ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

function importBackup(file) {
  if (!file) die('usage: dtw import <backup file>');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch {
    die(`cannot read ${file}`);
  }
  if (data?.format !== 'didthework-backup' || !Array.isArray(data.records)) die(`${file} is not a didthework backup`);
  let added = 0;
  let updated = 0;
  let kept = 0;
  let skipped = 0;
  let dropped = 0;
  const cfg = readConfig();
  // A backup is a file from somewhere else, so each record is checked before it is trusted
  // (December 7, 2026). Its id and date must be safe to use in a file name. Its file and repo are
  // kept only when they exist on this computer, because dtw line writes the score line into the
  // one and the badge into the other. Its mark must be signed by didthework and be about that
  // record, else the record comes in without the mark.
  for (const raw of data.records) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !ID_OK(raw.id) || (raw.created !== undefined && !CREATED_OK(raw.created))) {
      skipped++;
      continue;
    }
    const r = { ...raw };
    if (!isPath(r.file, 'file')) delete r.file;
    if (!isPath(r.repo, 'folder')) delete r.repo;
    if (r.mark !== undefined) {
      const names = [r.name, data.name, cfg?.name, data.handle ? `@${data.handle}` : '', cfg?.handle ? `@${cfg.handle}` : ''].filter((x) => typeof x === 'string' && x);
      const c = checkMark(r.mark, { id: r.id, kind: r.payload?.kind, hash: r.payload?.artifact_hash, names });
      if (c.ok) r.mark = cleanMark(r.mark, c.statement);
      else {
        delete r.mark;
        delete r.line;
        delete r.badge;
        dropped++;
      }
    }
    const found = findRecord(r.id);
    if (!found) {
      const when = [r.created, r.stamped_at].find((x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(x)) || new Date().toISOString();
      saveRecordAt(recordFile(when, r.id), r);
      added++;
    } else if (!found.record.status && r.status) {
      saveRecordAt(found.path, { ...found.record, ...r });
      updated++;
    } else kept++;
  }
  if (cfg) {
    writeConfig({
      ...cfg,
      ...(cfg.name || !data.name ? {} : { name: data.name }),
      ...(Object.keys(cfg.targets || {}).length || !Object.keys(data.targets || {}).length ? {} : { targets: data.targets }),
    });
  }
  process.stdout.write(`Imported ${added} stamp(s), updated ${updated} that were signed since, kept ${kept} already here.${skipped ? ` Skipped ${skipped} record(s) whose id or date is not valid.` : ''}${dropped ? ` Dropped the mark from ${dropped} stamp(s) because it is not signed by didthework or does not match its record, so stamp that work again to get a mark.` : ''}\n`);
}

// ---------------- main ----------------

// Print the mark for a stamp in a format the agent can place somewhere: plain text, Markdown
// (pull requests, READMEs), inline-styled HTML (email, Google Docs) or Slack mrkdwn.
async function mark(id, format) {
  const formats = ['text', 'markdown', 'html', 'slack'];
  if (!formats.includes(format)) die(`unknown format "${format}"; use one of: ${formats.join(', ')}`);
  const found = needRecord(id);
  await collectSigned(found);
  const m = found.record.mark;
  if (!m.marks || typeof m.marks[format] !== 'string') die('This stamp has no mark in that format.');
  process.stdout.write(`${m.marks[format]}\n`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  try {
    if (cmd === 'register') {
      if (!pos[0]) die('usage: dtw register <handle>');
      await register(pos[0]);
    } else if (cmd === 'prepare') {
      if (!pos[0] && !flags.commit && !flags.pr && !flags.range) die('usage: dtw prepare <file> | <app link> --text <export> | --commit [sha] | --pr <n> | --range <base>..<head>');
      const app = flags.commit || flags.pr || flags.range ? null : appRefFor(pos[0], flags.type);
      const { dir, manifest } = prepare({
        file: flags.commit || flags.pr || flags.range || app ? null : pos[0],
        app,
        textFile: flags.text,
        revisionsFile: flags.revisions || null,
        commentsFile: flags.comments || null,
        pr: flags.pr,
        range: flags.range,
        commit: flags.commit,
        label: flags.label,
        workKind: flags['work-kind'],
        maxChars: flags['max-chars'],
        noRelated: !!flags['no-related'],
        sessionIds: flags.session || [],
        me: flags.me || [],
        folders: flags.folder || [],
        withSources: !!flags['with-sources'],
      });
      const lines = [
        `Prepared ${manifest.kind} "${manifest.label}"${manifest.app ? ` from ${manifest.app.label} ${manifest.app.id}` : manifest.pr ? ` (pull request #${manifest.pr.number})` : ''}`,
        ...(manifest.app && manifest.app.members.length > 1 ? [`Copy chain: ${manifest.app.members.map((m, i) => (i ? `copied from ${m.id}, edits before ${m.until?.slice(0, 16).replace('T', ' ')} UTC count` : m.id)).join('; ')}`] : []),
        ...(manifest.measured === false
          ? [
              manifest.review_only
                ? 'The agent only read or reviewed it, so Writing will be n/a, and Thinking and Understanding are still scored.'
                : manifest.source === 'app'
                  ? 'Writing will be measured from the text the agent\'s own edits carried in, when at least half of the text can be traced; otherwise it is n/a.'
                  : manifest.snapshots
                    ? `Writing will be measured from ${manifest.snapshots} snapshot(s) of the file taken on this machine, when at least half of the text can be traced; otherwise it is n/a.`
                    : 'Writing will be n/a because versions cannot be rebuilt, and Thinking and Understanding are still scored.',
            ]
          : []),
        ...(manifest.trust_note ? [`Trust will be Self-scored: ${manifest.trust_note}`] : []),
        manifest.review_only ? `Sessions that read or reviewed it: ${manifest.sessions.length}` : `Producing sessions (changed the artifact): ${manifest.sessions.length}`,
        ...manifest.sessions.map((s) => `  ${s.sessionId || path.basename(s.file)}  ${s.firstTouch?.slice(0, 16)} to ${s.lastTouch?.slice(0, 16)}  (${s.touches} edits${s.shellTouches ? `, ${s.shellTouches} by shell` : ''})`),
        `Related sessions (no edits, so they count for Thinking and rounds only): ${manifest.related_sessions.length}`,
        ...manifest.related_sessions.map((s) => `  ${s.sessionId || path.basename(s.file)}  ${s.explicit ? '(--session)' : s.started_producing ? '(started a producing session)' : `${s.firstMention?.slice(0, 16)} to ${s.lastMention?.slice(0, 16)}  (${s.mentions} mentions or reads)`}`),
        ...(manifest.candidate_sessions?.length
          ? [
              `Earlier sessions NOT included (they wrote documents these sessions read${(flags.folder || []).length ? ', or files in the folder you named' : ''}): ${manifest.candidate_sessions.length}`,
              ...manifest.candidate_sessions.slice(0, 20).map((c) => `  ${c.sessionId}  ${c.firstTouch?.slice(0, 10)} to ${c.lastTouch?.slice(0, 10)}  (${c.personMessages} person messages; edited ${c.files.join(', ')})`),
              ...(manifest.candidate_sessions.length > 20 ? [`  and ${manifest.candidate_sessions.length - 20} more`] : []),
              'Ask the person whether the thinking behind this work started in any of them. To include some, run prepare again with --session <id> for each, or --with-sources for all of them.',
            ]
          : []),
        `Events: ${manifest.events} (person messages: ${manifest.person_messages}, of which form answers: ${manifest.form_answers}; hand edits: ${manifest.hand_edits}${manifest.comments ? `; comments in the document: ${manifest.comments}` : ''})`,
        `Evidence: ${manifest.evidence_chars} chars in ${manifest.chunks.length} chunk(s), about ${manifest.est_tokens.toLocaleString('en-US')} tokens for the scorer to read${manifest.ai_text_cap ? ` (long AI texts shortened to ~${manifest.ai_text_cap} chars)` : ''}`,
        `Evidence package: ${path.join(dir, 'INDEX.md')}`,
        `RUN_ID=${manifest.run_id}`,
      ];
      process.stdout.write(lines.join('\n') + '\n');
    } else if (cmd === 'finalize') {
      if (pos.length < 2) die('usage: dtw finalize <run-id> <scorer-output.json> [--dry-run]');
      await finalize(pos[0], pos[1], flags);
    } else if (cmd === 'targets') targets(pos);
    else if (cmd === 'status') status();
    else if (cmd === 'setup') process.stdout.write(`${await setupSteps()}\n`);
    else if (cmd === 'help') process.stdout.write(`${helpText({ codex: !!flags.codex })}\n`);
    else if (cmd === 'update') await updatePlugin({ force: !!flags.force });
    else if (cmd === 'name') setName(pos.join(' '));
    else if (cmd === 'sign') await sign(pos[0], flags);
    else if (cmd === 'line') {
      if (!ID_RE.test(pos[0] || '')) die('usage: dtw line <id>');
      await refreshLine(pos[0]);
    } else if (cmd === 'mark') {
      if (!ID_RE.test(pos[0] || '')) die('usage: dtw mark <id> [--format text|markdown|html|slack]');
      await mark(pos[0], flags.format || 'text');
    } else if (cmd === 'share' || cmd === 'unshare') {
      die('sharing was removed on November 27, 2026, so a stamp is visible only to you and readers check its scores through the signed mark. To print the mark, run dtw mark <id>');
    } else if (cmd === 'summary') {
      if (!pos[0] || !pos[1]) die('usage: dtw summary <run-id> <file with your summary>');
      summary(pos[0], pos[1]);
    } else if (cmd === 'live') await live(pos[0]);
    else if (cmd === 'nudge') await nudge(pos[0]);
    else if (cmd === 'checkpoints') checkpoints(pos[0]);
    else if (cmd === 'open') await open();
    else if (cmd === 'check') await check(pos);
    else if (cmd === 'rotate') await rotate();
    else if (cmd === 'delete-account') await deleteAccount(pos[0], flags);
    else if (cmd === 'trends') await trends(flags);
    else if (cmd === 'migrate') await migrate();
    else if (cmd === 'export') exportBackup(pos[0]);
    else if (cmd === 'keychain') moveToKeychain();
    else if (cmd === 'import') importBackup(pos[0]);
    else {
      process.stdout.write('usage: dtw setup | help | update | register <handle> | name "Your Name" | check [github|email <address>|code <code>|clear] | prepare <file> | prepare <app link> --text <export> | prepare --commit [sha] | prepare --pr <n> | finalize <run-id> <output.json> [--dry-run] | summary <run-id> <file> | sign <id> | line <id> | mark <id> [--format text|markdown|html|slack] | live on|off|flush | nudge on|off | targets [set k t d] | status | open | rotate | delete-account | trends | migrate | export [file] | import <file> | keychain\n');
      if (cmd) process.exit(1);
    }
  } catch (e) {
    die(e.message);
  }
}

if (runDirectly(import.meta.url)) main();
