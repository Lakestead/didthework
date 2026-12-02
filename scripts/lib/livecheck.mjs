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
//   5. For an artifact in an outside app: every connector call that created or changed it (main
//      session and its subagents) has a live `tool` record with the same tool_use id, whose hash
//      equals the salted hash of the tool name and input (live.mjs toolCanon).
// Related sessions are not checked (they never change the artifact). Any failure makes the claim
// "self" with a plain reason. The site separately checks it holds the chain head and count.

import path from 'node:path';
import { parseTranscript, subagentFiles, FILE_TOOLS } from './transcript.mjs';
import { readLog, readGaps, checkChain, getSalt, contentHash, personCanon, responseCanon, toolCanon } from './live.mjs';

export function isLocalCommand(text) {
  const t = String(text || '').trim();
  return /^\/[\w:.-]+(\s[^\n]*)?$/.test(t) || /^! /.test(t);
}

function shortId(sid) {
  return String(sid || '').slice(0, 8);
}

export function checkSession({ file, sessionId }, targetPaths, salt, toolIds = null) {
  const sid = sessionId || path.basename(file, '.jsonl');
  const log = readLog(sid);
  if (!log.length) return { ok: false, reason: `No live record for session ${shortId(sid)}.` };
  const chain = checkChain(log);
  if (!chain.ok) return { ok: false, reason: `Session ${shortId(sid)}: ${chain.reason}.` };
  if (readGaps(sid)) return { ok: false, reason: `Session ${shortId(sid)}: the hooks reported a gap.` };

  const main = parseTranscript(file).records;
  const H = (s) => contentHash(salt, s);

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
    if (j >= prompts.length) return { ok: false, reason: `Session ${shortId(sid)}: a message has no matching live record.` };
    matched.push({ index: i, seq: prompts[j].seq });
    j++;
  }

  // 3. turn-final AI text
  for (let k = 0; k < matched.length; k++) {
    const from = matched[k];
    const to = matched[k + 1];
    const live = log.filter((r) => r.type === 'response' && r.seq > from.seq && (!to || r.seq < to.seq)).map((r) => r.sha256);
    if (!live.length) continue;
    const texts = main.slice(from.index + 1, to ? to.index : main.length).filter((r) => r.kind === 'ai_text');
    if (!texts.length) continue;
    const last = texts[texts.length - 1];
    const sameMsg = last.msgId ? texts.filter((t) => t.msgId === last.msgId).map((t) => t.text).join('\n\n') : last.text;
    const candidates = [H(responseCanon(last.text)), H(responseCanon(sameMsg))];
    if (!candidates.some((c) => live.includes(c))) return { ok: false, reason: `Session ${shortId(sid)}: an AI reply does not match its live record.` };
  }

  // 4. edits of the artifact
  const fileRecs = new Map(log.filter((r) => r.type === 'file' && r.ref).map((r) => [r.ref, r]));
  const all = [...main];
  for (const sf of subagentFiles(file)) all.push(...parseTranscript(sf, { sidechain: true }).records);
  const failed = new Set(all.filter((r) => r.kind === 'tool_result' && r.isError).map((r) => r.id));
  for (const r of all) {
    if (r.kind !== 'tool_use' || !FILE_TOOLS.has(r.name) || failed.has(r.id)) continue;
    const f = r.input?.file_path || r.input?.notebook_path;
    if (!f || !targetPaths.has(path.resolve(r.cwd || '/', f))) continue;
    const rec = fileRecs.get(r.id);
    if (!rec) return { ok: false, reason: `Session ${shortId(sid)}: an edit of the artifact has no live record.` };
    if (r.name === 'Write' && typeof r.input.content === 'string' && rec.sha256 !== H(r.input.content)) {
      return { ok: false, reason: `Session ${shortId(sid)}: a write of the artifact does not match its live record.` };
    }
  }

  // 5. connector calls that created or changed an artifact in an outside app
  if (toolIds?.size) {
    const toolRecs = new Map(log.filter((r) => r.type === 'tool' && r.ref).map((r) => [r.ref, r]));
    for (const r of all) {
      if (r.kind !== 'tool_use' || !toolIds.has(r.id) || failed.has(r.id)) continue;
      const rec = toolRecs.get(r.id);
      if (!rec) return { ok: false, reason: `Session ${shortId(sid)}: a connector edit of the artifact has no live record.` };
      if (rec.sha256 !== H(toolCanon(r.name, r.input))) return { ok: false, reason: `Session ${shortId(sid)}: a connector edit of the artifact does not match its live record.` };
    }
  }
  return { ok: true, session_id: sid, count: chain.head.seq, head: chain.head.h };
}

// sessions: manifest.sessions (producing only). targetPaths: absolute artifact paths.
// -> { claimed: 'live'|'self', reason, sessions: [{session_id, count, head}] }
export function checkLive(sessions, targetPaths, { toolIds = null } = {}) {
  const salt = getSalt({ create: false });
  if (!salt) return { claimed: 'self', reason: 'No live recording on this machine.', sessions: [] };
  const targets = new Set([...targetPaths].map((p) => path.resolve(p)));
  const out = [];
  for (const s of sessions) {
    const r = checkSession(s, targets, salt, toolIds ? new Set(toolIds) : null);
    if (!r.ok) return { claimed: 'self', reason: r.reason, sessions: [] };
    out.push({ session_id: r.session_id, count: r.count, head: r.head });
  }
  if (!out.length) return { claimed: 'self', reason: 'No producing session.', sessions: [] };
  return { claimed: 'live', reason: '', sessions: out };
}
