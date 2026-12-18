// At finalize: does every producing session's saved transcript agree with its live log?
//
// Rule (CONTRACT.md "Live trust level"). For each producing session:
//   1. A live log exists for the session, its chain is intact (seq 1..n, prev_hash links, h
//      recomputes) and no hook reported a gap.
//   2. Every person message in the main transcript has a live `prompt` record with the same
//      salted hash, in the same order (extra live prompts, such as relayed ones, are allowed).
//      A message that is only a one-line slash command or a "! shell" line is exempt.
//   3. For each turn (a matched person message up to the next one) that has live `response`
//      records, the turn's last AI text in the transcript (or all text blocks of its last AI
//      message, joined) hashes to one of them. Turns with no live response (interrupted) and
//      turns with no AI text are skipped.
//   4. Every successful Write/Edit/MultiEdit/NotebookEdit of the artifact (main session and its
//      subagents) has a live `file` record with the same tool_use id; for Write, the record's hash
//      equals the hash of the written content.
//   4b. The reverse of 4 (December 7, 2026): every live `file` record of the artifact's own file
//      belongs to a successful edit of the artifact in the saved session with the same tool_use
//      id, so an edit cut out of the transcript afterward is noticed.
//   5. For an artifact in an outside app: every connector call that created or changed it (main
//      session and its subagents) has a live `tool` record with the same tool_use id, whose hash
//      equals the salted hash of the tool name and input (live.mjs toolCanon).
// Related sessions are not checked (they never change the artifact). Any failure makes the claim
// "self" with a plain reason. The site separately checks it holds the chain head and count.

import path from 'node:path';
import { parseTranscript, subagentFiles, FILE_TOOLS } from './transcript.mjs';
import { readLog, readGaps, checkChain, getSalt, sessionKey, contentHash, personCanon, responseCanon, toolCanon } from './live.mjs';

// Every reason the plugin can give for a Self-scored claim (December 7, 2026, Karl Wirth). The
// reason goes to the site and into the signed ticket, so each one is a fixed sentence with no
// session id, number or other text from this computer in it. The site keeps a reason only when
// it is one of these (site/src/live.js PLUGIN_LIVE_REASONS; a test compares the two lists). Which
// session failed, and where, is kept in `detail`, for the printed report and the local record.
export const LIVE_REASONS = {
  noRecording: 'No live recording on this machine.',
  review: 'Evidence came from review comments, which the live record does not cover.',
  noSession: 'No producing session.',
  noLog: 'A session has no live record.',
  unreadable: 'A live record is unreadable.',
  skips: 'The live record skips a record.',
  broken: 'The live record is broken.',
  gap: 'The hooks reported a gap.',
  message: 'A message has no matching live record.',
  reply: 'An AI reply does not match its live record.',
  editNoRecord: 'An edit of the artifact has no live record.',
  writeMismatch: 'A write of the artifact does not match its live record.',
  connectorNoRecord: 'A connector edit of the artifact has no live record.',
  connectorMismatch: 'A connector edit of the artifact does not match its live record.',
  editMissing: 'An edit in the live record is missing from the saved session.',
  versionMismatch: 'An edit of the artifact does not match its live record.',
  off: 'Live check turned off.',
  scripts: 'The file was written by scripts, which the live record does not cover.',
};

export function isLocalCommand(text) {
  const t = String(text || '').trim();
  return /^\/[\w:.-]+(\s[^\n]*)?$/.test(t) || /^! /.test(t);
}

function shortId(sid) {
  return String(sid || '').slice(0, 8);
}

export function checkSession({ file, sessionId }, targetPaths, salt, toolIds = null) {
  const sid = sessionId || path.basename(file, '.jsonl');
  const no = (reason, detail = '') => ({ ok: false, reason, detail: `Session ${shortId(sid)}${detail ? `: ${detail}` : ''}` });
  const log = readLog(sid);
  if (!log.length) return no(LIVE_REASONS.noLog);
  const chain = checkChain(log);
  if (!chain.ok) return no(chain.fixed, chain.reason);
  if (readGaps(sid)) return no(LIVE_REASONS.gap);

  const main = parseTranscript(file).records;
  // The key this session's hashes were made with: its own key when its log began under plugin
  // 0.19.0 or later, the computer's salt for a log an earlier version began (live.mjs sessionKey).
  const key = sessionKey(sid, salt);
  const H = (s) => contentHash(key, s);

  // 2. person messages, in order
  const prompts = log.filter((r) => r.type === 'prompt');
  // Bare slash commands ("/model opus") and shell-mode lines ("! ls") are handled by Claude Code
  // itself and may not pass through UserPromptSubmit, so they are not required to match. They
  // still mark turn boundaries in the transcript but carry no prompt record.
  const persons = main.map((r, i) => ({ r, i })).filter(({ r }) => r.kind === 'person' && !isLocalCommand(r.text));
  const matched = [];
  let j = 0;
  for (const { r, i } of persons) {
    const h = H(personCanon(r.text));
    while (j < prompts.length && prompts[j].sha256 !== h) j++;
    if (j >= prompts.length) return no(LIVE_REASONS.message);
    matched.push({ index: i, seq: prompts[j].seq });
    j++;
  }

  // 3. turn-final AI text
  for (let k = 0; k < matched.length; k++) {
    const from = matched[k];
    const to = matched[k + 1];
    const live = log.filter((r) => r.type === 'response' && r.seq > from.seq && (!to || r.seq < to.seq)).map((r) => r.sha256);
    if (!live.length) continue;
    // The turn ends at the next person message of any kind. A slash command ends it too, even
    // though it needs no prompt record: a host that sends the command to the model (Grok Build
    // runs "/didthework:dtw stamp" as a turn) would otherwise have that turn's text read as the
    // end of the turn before it.
    let end = to ? to.index : main.length;
    for (let i = from.index + 1; i < end; i++) if (main[i].kind === 'person') end = i;
    const texts = main.slice(from.index + 1, end).filter((r) => r.kind === 'ai_text');
    if (!texts.length) continue;
    const last = texts[texts.length - 1];
    const sameMsg = last.msgId ? texts.filter((t) => t.msgId === last.msgId).map((t) => t.text).join('\n\n') : last.text;
    const candidates = [H(responseCanon(last.text)), H(responseCanon(sameMsg))];
    if (!candidates.some((c) => live.includes(c))) return no(LIVE_REASONS.reply);
  }

  // 4. edits of the artifact
  const fileRecs = new Map(log.filter((r) => r.type === 'file' && r.ref).map((r) => [r.ref, r]));
  const all = [...main];
  for (const sf of subagentFiles(file)) all.push(...parseTranscript(sf, { sidechain: true }).records);
  const failed = new Set(all.filter((r) => r.kind === 'tool_result' && r.isError).map((r) => r.id));
  // Edits the measures leave out because their result says they did not apply (the same test as
  // evidence.mjs), and the tool_use ids of every edit of the artifact, for 4b.
  const notApplied = new Set(all.filter((r) => r.kind === 'tool_result' && (r.isError || /^<tool_use_error>/.test(r.text || ''))).map((r) => r.id));
  const applied = new Set();
  const refused = new Set();
  for (const r of all) {
    if (r.kind !== 'tool_use' || !FILE_TOOLS.has(r.name)) continue;
    const f = r.input?.file_path || r.input?.notebook_path;
    if (!f || !targetPaths.has(path.resolve(r.cwd || '/', f))) continue;
    (notApplied.has(r.id) ? refused : applied).add(r.id);
    if (failed.has(r.id)) continue;
    const rec = fileRecs.get(r.id);
    if (!rec) return no(LIVE_REASONS.editNoRecord);
    if (r.name === 'Write' && typeof r.input.content === 'string' && rec.sha256 !== H(r.input.content)) {
      return no(LIVE_REASONS.writeMismatch);
    }
  }

  // 4b. The reverse (December 7, 2026, Karl Wirth). Step 4 starts from the saved session, so an
  // AI edit, or a whole turn, deleted from the transcript afterward left nothing to compare, and
  // the text that edit wrote was then counted as the person's. The live record cannot be edited
  // that way, so every `file` record of the artifact's own file must belong to an edit of the
  // artifact that the saved session shows as applied, with the same tool_use id. In Codex the id
  // of an edit that changed several files carries the file's rank ("<call id>-2"); the rollout
  // reader gives the edit the same id, so the ids are compared as they are.
  // Two records are let through because no applied edit stands behind them in an honest session:
  // one made when the file was not there after the call (a Codex patch that deleted or moved it,
  // which the reader does not turn into an edit), and one for an edit the session shows as failed
  // when the file's bytes are the same as in the record before it, since a failed edit leaves the
  // file as it was. An edit marked failed whose record shows new bytes did change the file.
  const targetHashes = new Set([...targetPaths].map((t) => H(t)));
  const gone = H('missing');
  const lastBytes = new Map();
  for (const rec of log) {
    if (rec.type !== 'file' || !targetHashes.has(rec.path)) continue;
    const before = lastBytes.get(rec.path);
    lastBytes.set(rec.path, rec.sha256);
    if (rec.sha256 === gone || applied.has(rec.ref)) continue;
    if (refused.has(rec.ref) && before !== undefined && before === rec.sha256) continue;
    return no(LIVE_REASONS.editMissing);
  }

  // 5. connector calls that created or changed an artifact in an outside app
  if (toolIds?.size) {
    const toolRecs = new Map(log.filter((r) => r.type === 'tool' && r.ref).map((r) => [r.ref, r]));
    for (const r of all) {
      if (r.kind !== 'tool_use' || !toolIds.has(r.id) || failed.has(r.id)) continue;
      const rec = toolRecs.get(r.id);
      if (!rec) return no(LIVE_REASONS.connectorNoRecord);
      if (rec.sha256 !== H(toolCanon(r.name, r.input))) return no(LIVE_REASONS.connectorMismatch);
    }
  }
  return { ok: true, session_id: sid, count: chain.head.seq, head: chain.head.h };
}

// sessions: manifest.sessions (producing only). targetPaths: absolute artifact paths.
// -> { claimed: 'live'|'self', reason, sessions: [{session_id, count, head}] }, and for a "self"
// claim that names a session, `detail` ("Session 1a2b3c4d: the live record skips from 3 to 5"),
// which stays on this computer.
export function checkLive(sessions, targetPaths, { toolIds = null } = {}) {
  const salt = getSalt({ create: false });
  if (!salt) return { claimed: 'self', reason: LIVE_REASONS.noRecording, sessions: [] };
  const targets = new Set([...targetPaths].map((p) => path.resolve(p)));
  const out = [];
  for (const s of sessions) {
    const r = checkSession(s, targets, salt, toolIds ? new Set(toolIds) : null);
    if (!r.ok) return { claimed: 'self', reason: r.reason, detail: r.detail, sessions: [] };
    out.push({ session_id: r.session_id, count: r.count, head: r.head });
  }
  if (!out.length) return { claimed: 'self', reason: LIVE_REASONS.noSession, sessions: [] };
  return { claimed: 'live', reason: '', sessions: out };
}
