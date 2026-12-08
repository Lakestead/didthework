// Builds the evidence package: a numbered, ordered list of events from the sessions that produced
// an artifact, and the file-version trackers used for Drafting and Editing.

import fs from 'node:fs';
import path from 'node:path';
import { FileTracker, diffLines } from './measures.mjs';
import { normalizeArtifact } from './score.mjs';
import { isFormTool, renderForm, renderAnswers } from './forms.mjs';
import { getSalt, sessionKey, contentHash } from './live.mjs';
import { editedPath, wikiReadPath, FILE_TOOLS, isWikiEdit, isWikiRead, shellTouch } from './transcript.mjs';
import { connectorNote, unwrapResult, resultFailed, sentText } from './connector.mjs';
import { insertStrings, addedTokens } from './appwriting.mjs';

const ms = (t) => (t ? Date.parse(t) : NaN);

function shortTool(name) {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[2]} (${m[1]})` : name;
}

function clip(s, n) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// Compact note for a tool call: what was done, to which file, how big. Never the tool's output.
export function toolNote(use, result, targets) {
  const i = use.input || {};
  const p = editedPath(use);
  const fileLabel = (fp) => (fp ? `${fp}${targets.has(path.resolve(fp)) ? ' [ARTIFACT]' : ''}` : '');
  if (isWikiEdit(use.name)) {
    const n = Array.isArray(i.replacements) ? i.replacements.length : 0;
    const what = typeof i.content === 'string' && i.content ? `rewrote the page (${i.content.length} chars)` : `${n} replacement${n === 1 ? '' : 's'}`;
    return `Wiki edit ${fileLabel(p) || i.filePath || ''} (${what})`;
  }
  if (isWikiRead(use.name)) return `Wiki read ${fileLabel(wikiReadPath(use)) || i.filePath || ''}`;
  switch (use.name) {
    case 'Write':
      return `Write ${fileLabel(p)} (${(i.content || '').length} chars)`;
    case 'Edit':
      return `Edit ${fileLabel(p)} (replaced ${(i.old_string || '').length} chars with ${(i.new_string || '').length} chars)`;
    case 'MultiEdit':
      return `MultiEdit ${fileLabel(p)} (${(i.edits || []).length} edits)`;
    case 'NotebookEdit':
      return `NotebookEdit ${fileLabel(p)}`;
    case 'Read': {
      const f = result?.file;
      const size = f?.content ? ` (${f.content.length} chars${f.totalLines ? `, ${f.totalLines} lines` : ''})` : '';
      return `Read ${fileLabel(i.file_path)}${size}`;
    }
    case 'Bash':
      return `Bash: ${clip(i.command, 200)}`;
    case 'WebSearch':
      return `WebSearch: ${clip(i.query, 200)}`;
    case 'WebFetch':
      return `WebFetch: ${clip(i.url, 200)}`;
    case 'Grep':
      return `Grep: ${clip(i.pattern, 120)}${i.path ? ' in ' + i.path : ''}`;
    case 'Glob':
      return `Glob: ${clip(i.pattern, 120)}`;
    case 'Agent':
    case 'Task':
      return `Delegated to a subagent: ${clip(i.description || i.subagent_type || '', 160)}`;
    default:
      return shortTool(use.name);
  }
}

// A change the person made to the artifact by hand, as an event the scorer can read: the lines
// they removed ("-") and the lines they wrote ("+"). `said` holds only the added lines, the text
// that is the person's own; `removed` the lines they took out. Null when nothing visible changed.
export const HAND_EDIT_CAP = 6000;
export function handEdit(file, beforeNorm, afterNorm) {
  const a = beforeNorm === '' ? [] : beforeNorm.split('\n');
  const b = afterNorm === '' ? [] : afterNorm.split('\n');
  const { pairs } = diffLines(a, b);
  const keptA = new Set(pairs.map((p) => p[0]));
  const keptB = new Set(pairs.map((p) => p[1]));
  const out = [];
  const added = [];
  const removed = [];
  let i = 0;
  let j = 0;
  const flush = (ia, jb) => {
    const rem = [];
    const add = [];
    for (; i < ia; i++) if (!keptA.has(i) && a[i].trim()) rem.push(a[i]);
    for (; j < jb; j++) if (!keptB.has(j) && b[j].trim()) add.push(b[j]);
    if (!rem.length && !add.length) return;
    if (out.length) out.push('');
    for (const l of rem) out.push(`- ${l}`);
    for (const l of add) out.push(`+ ${l}`);
    removed.push(...rem);
    added.push(...add);
  };
  for (const [pa, pb] of pairs) {
    flush(pa, pb);
    i = pa + 1;
    j = pb + 1;
  }
  flush(a.length, b.length);
  if (!out.length) return null;
  let body = out.join('\n');
  let said = added.join('\n');
  if (body.length > HAND_EDIT_CAP) {
    body = body.slice(0, HAND_EDIT_CAP) + `\n[… ${body.length - HAND_EDIT_CAP} more chars of this hand edit not shown …]`;
    said = said.slice(0, HAND_EDIT_CAP);
  }
  const head = `[The person changed ${path.basename(file)} [ARTIFACT] by hand, outside the AI. The change was made before this point in the record and is seen here. "-" lines were removed, "+" lines are what the person wrote.]`;
  return { text: `${head}\n${body}`, said, removed: removed.join('\n') };
}

// The hand edit, if any, between the last content the trackers knew and the final artifact. Uses
// the same rule as the final observation in finalize (a new turn, so a gap after an AI shell
// write is unknown, never the person's).
export function finalHandEdit(tr, finalRaw) {
  if (typeof tr.raw !== 'string' || tr.dirty || tr.lostReason === 'shell') return null;
  if (tr.kind === 'commit' && tr.steps.length === 0) return null;
  return handEdit(tr.path, normalizeArtifact(tr.raw), normalizeArtifact(finalRaw ?? ''));
}

// sessions: loaded sessions (see sessions.mjs), each with role 'producing' or 'related'.
// targets: Map(absPath -> {parentContent?}) files that make up the artifact.
// opts.kind: 'doc' | 'commit'; opts.window: {from, to} (ms) for commits;
// opts.cutAfterLastTouch: for docs, drop each producing session's records after its last change
// of the artifact; opts.related: {from, to} (ms) window for related sessions' records.
// opts.extraTouches: Map tool_use id -> target path, shell commands known to write the artifact
// (Office files written by scripts).
// opts.connector: an artifact in an outside app (sessions.mjs findConnectorSessions): {key, label,
// measured, touches, reads, invalidating}. Its writes become AI EDIT events; two reads of its text
// with no change by any agent between them that differ are a PERSON EDIT; when `measured` (a Slack
// message, whose every version is the text the tool sent) a tracker keyed by `key` is fed.
// Only producing sessions feed the file trackers (Drafting/Editing). Related sessions contribute
// person messages, AI text, subagent reports and relayed text, for Thinking and rounds.
export function buildEvents(sessions, targets, opts = {}) {
  const kind = opts.kind || 'doc';
  const conn = opts.connector || null;
  const extra = opts.extraTouches || null;
  const trackers = new Map();
  // With live recording on, AI write steps keep the salted hash of the rebuilt file so finalize can
  // check them against the hook's live records.
  // The hash is keyed per session since December 7, 2026 (live.mjs sessionKey), so it is made with
  // the key of the session whose record is being read (`current`, set as the stream is walked).
  const salt = getSalt({ create: false });
  const keys = new Map();
  let current = null;
  const keyOf = (si) => {
    if (!keys.has(si)) {
      const s = sessions[si - 1];
      keys.set(si, s ? sessionKey(s.sessionId || path.basename(s.file || '', '.jsonl'), salt) : salt);
    }
    return keys.get(si);
  };
  const mac = salt ? (raw) => contentHash(keyOf(current), raw) : null;
  for (const [p, info] of targets) trackers.set(p, new FileTracker(p, { kind, parentContent: info?.parentContent, mac }));
  if (conn?.measured) trackers.set(conn.key, new FileTracker(conn.key, { kind }));
  const touchesTarget = (use) => {
    if (conn && use.kind === 'tool_use' && conn.touches.has(use.id)) return conn.key;
    if (extra && use.kind === 'tool_use' && extra.has(use.id)) return extra.get(use.id);
    const p = editedPath(use);
    return p && targets.has(path.resolve(p)) ? path.resolve(p) : null;
  };
  // Hand edits in an outside app: the last text read per (member, tool), and how many calls that
  // may change the member had run by then.
  const gen = new Map();
  const snaps = new Map();
  // For an app whose versions cannot be rebuilt (appwriting.mjs): the text the agent's calls
  // carried in, the text added by hand between reads, and the last read of the artifact itself.
  const appTrace = conn && !conn.measured ? { inserts: [], handAdds: [], reads: [], last: null } : null;
  const connResult = (r, use) => {
    if (!conn || !use) return;
    const inv = conn.invalidating.get(r.id);
    if (inv !== undefined) gen.set(inv, (gen.get(inv) || 0) + 1);
    const member = conn.reads.get(r.id);
    if (member === undefined || resultFailed(r)) return;
    const text = normalizeArtifact(unwrapResult(r.text));
    const k = `${member}\0${use.name}`;
    const prev = snaps.get(k);
    const g = gen.get(member) || 0;
    snaps.set(k, { text, g });
    if (appTrace && member === conn.id) appTrace.last = { text, g };
    // What the doc said at each read, so a phrase already in the doc is never taken as dictated.
    if (appTrace && appTrace.reads[appTrace.reads.length - 1]?.text !== text) appTrace.reads.push({ t: ms(r.t), text });
    if (!prev || prev.g !== g || prev.text === text) return;
    if (appTrace) appTrace.handAdds.push(...addedTokens(prev.text, text));
    const label = member === conn.id ? conn.label : `${conn.label} it was copied from`;
    const h = handEdit(label, prev.text, text);
    if (h) push({ ...base(r), who: 'person', kind: 'person_edit', file: conn.key, ...h });
  };
  const shellTargets = (use) => {
    const out = [];
    for (const p of targets.keys()) {
      const st = shellTouch(use, p);
      if (st) out.push({ path: p, ...st });
    }
    return out;
  };

  // Merge records of all sessions into one stream, ordered by time.
  const stream = [];
  sessions.forEach((s, si) => {
    let recs = s.records;
    const related = s.role === 'related';
    if (related) {
      const w = s.window || opts.related;
      // Forms and their answers are kept too: a decision made in a form is the person's input.
      const formIds = new Set(recs.filter((r) => r.kind === 'tool_use' && !r.sub && isFormTool(r.name)).map((r) => r.id));
      recs = recs.filter((r) => ['person', 'ai_text', 'relay', 'subagent_report', 'compact'].includes(r.kind) || ((r.kind === 'tool_use' || r.kind === 'tool_result') && formIds.has(r.id)));
      if (w) recs = recs.filter((r) => !(ms(r.t) < w.from || ms(r.t) > w.to));
    } else if (opts.window) {
      recs = recs.filter((r) => {
        const t = ms(r.t);
        return !(t < opts.window.from || t > opts.window.to);
      });
    } else if (opts.cutAfterLastTouch) {
      let lastIdx = -1;
      let lastId = null;
      recs.forEach((r, i) => {
        if (touchesTarget(r) || shellTargets(r).some((x) => x.write)) {
          lastIdx = i;
          lastId = r.id;
        }
      });
      const resIdx = recs.findIndex((r, i) => i > lastIdx && r.kind === 'tool_result' && r.id === lastId);
      const cut = Math.max(lastIdx, resIdx);
      // Records after the cut are not evidence, but still feed the trackers (a Read or snapshot
      // after the last change, and the person's next message, settle who made that change).
      recs = recs.map((r, i) => (i > cut ? { ...r, hidden: true } : r));
    }
    recs.forEach((r, k) => stream.push({ ...r, session: si + 1, related, order: si * 1e7 + k }));
  });
  stream.sort((a, b) => (ms(a.t) || 0) - (ms(b.t) || 0) || a.order - b.order);

  const events = [];
  const pending = new Map(); // tool_use id -> {use, event, note, shell}
  const hiddenUses = new Map();
  let last = null;
  const push = (ev) => {
    ev.n = events.length + 1;
    events.push(ev);
    last = ev;
    return ev;
  };
  const base = (r) => ({ t: r.t, session: r.session, ...(r.related ? { related: true } : {}) });
  // Run something that may observe a file; if it shows a change the person made by hand, add it
  // to the record as a PERSON EDIT event.
  const watch = (tr, r, fn) => {
    const k = tr.steps.length;
    const prev = tr.raw;
    fn();
    const st = tr.steps[k];
    if (!st || !st.outside || st.actor !== 'person' || typeof prev !== 'string') return;
    const h = handEdit(tr.path, normalizeArtifact(prev), st.after);
    if (h) push({ ...base(r), who: 'person', kind: 'person_edit', file: tr.path, ...h });
  };

  for (const r of stream) {
    current = r.session;
    if (r.hidden) {
      if (r.kind === 'person') for (const tr of trackers.values()) tr.personTurn();
      else if (r.kind === 'snapshot' || r.kind === 'tool_use' || r.kind === 'tool_result') trackOnly(r);
      continue;
    }
    if (r.kind === 'person') {
      push({ ...base(r), who: 'person', kind: 'person', text: r.text });
      if (!r.related) for (const tr of trackers.values()) tr.personTurn();
    } else if (r.kind === 'ai_text') {
      if (last && last.kind === 'ai_text' && last.session === r.session) last.text += '\n\n' + r.text;
      else push({ ...base(r), who: 'ai', kind: 'ai_text', text: r.text, model: r.model });
    } else if (r.kind === 'snapshot') {
      const fp = path.resolve(r.path);
      if (trackers.has(fp)) {
        try {
          const content = fs.readFileSync(r.backup, 'utf8');
          watch(trackers.get(fp), r, () => trackers.get(fp).observe(content, ms(r.t)));
        } catch {
          // backup file gone
        }
      }
    } else if (r.kind === 'tool_use' && !r.sub && isFormTool(r.name)) {
      const ev = push({ ...base(r), who: 'ai', kind: 'ai_form', text: renderForm(r) });
      pending.set(r.id, { use: r, event: ev, note: '', writes: [], form: true });
    } else if (r.kind === 'tool_use' && conn && conn.touches.has(r.id)) {
      const info = conn.touches.get(r.id);
      const note = (r.sub ? '(subagent) ' : '') + connectorNote(r, info.role, { source: info.source });
      const ev = push({ ...base(r), who: 'ai', kind: 'ai_edit', text: note, file: conn.key });
      pending.set(r.id, { use: r, event: ev, note, writes: [], conn: info });
    } else if (r.kind === 'tool_use') {
      const shell = r.name === 'Bash' ? shellTargets(r) : [];
      const writes = shell.filter((x) => x.write);
      const maybes = shell.filter((x) => !x.write && x.maybe);
      for (const m of maybes) trackers.get(m.path).markDirty();
      const target = touchesTarget(r) || (writes[0] && writes[0].path);
      let note = (r.sub ? '(subagent) ' : '') + toolNote(r, null, targets);
      if (writes.length) note += ` [writes ARTIFACT ${writes.map((x) => path.basename(x.path)).join(', ')}]`;
      else if (extra?.has(r.id)) note += ` [writes ARTIFACT ${path.basename(extra.get(r.id))}]`;
      else if (maybes.length) note += ` [may change ARTIFACT ${maybes.map((x) => path.basename(x.path)).join(', ')}]`;
      let ev;
      if (target) ev = push({ ...base(r), who: 'ai', kind: 'ai_edit', text: note, file: target });
      else if (last && last.kind === 'ai_tools' && last.session === r.session) {
        last.text += '\n' + note;
        ev = last;
      } else ev = push({ ...base(r), who: 'ai', kind: 'ai_tools', text: note });
      pending.set(r.id, { use: r, event: ev, note, writes });
    } else if (r.kind === 'tool_result') {
      const p = pending.get(r.id);
      connResult(r, p?.use);
      if (!p) continue;
      pending.delete(r.id);
      const { use } = p;
      if (p.conn) {
        if (resultFailed(r)) p.event.text += ' (failed)';
        else if (appTrace) for (const text of insertStrings(use.input)) appTrace.inserts.push({ t: ms(use.t), text });
        else if (conn.measured && trackers.has(conn.key)) {
          const text = sentText(use);
          const tr = trackers.get(conn.key);
          if (text === null) tr.lose();
          else watch(tr, r, () => tr.aiStep(text, ms(r.t) || ms(use.t), p.event.n));
        }
        continue;
      }
      if (p.form) {
        const a = renderAnswers(use, r, p.event.n);
        if (!a) p.event.text += '\n(The person closed the form without answering.)';
        else {
          push({ ...base(r), who: 'person', kind: 'person_form', text: a.text, typed: a.typed });
          if (!r.related) for (const tr of trackers.values()) tr.personTurn();
        }
        continue;
      }
      if (use.name === 'Read' && r.result?.file && p.event.kind === 'ai_tools') {
        // fill in the size now that the result is known
        const better = (use.sub ? '(subagent) ' : '') + toolNote(use, r.result, targets);
        p.event.text = p.event.text.replace(p.note, better);
      }
      const failed = r.isError || /^<tool_use_error>/.test(r.text || '');
      if (isWikiEdit(use.name)) {
        const target = touchesTarget(use);
        if (target && !failed) watch(trackers.get(target), r, () => trackers.get(target).wikiWrite(use, ms(r.t) || ms(use.t), p.event.n));
        if (target && failed) p.event.text += ' (failed)';
      } else if (FILE_TOOLS.has(use.name) && use.name !== 'NotebookEdit') {
        const target = touchesTarget(use);
        if (target && !failed) watch(trackers.get(target), r, () => trackers.get(target).aiWrite(use, r.result, ms(r.t) || ms(use.t), p.event.n));
        if (target && failed) p.event.text += ' (failed)';
      } else if (use.name === 'Bash' && p.writes.length) {
        // A failed command may still have written; treat it the same.
        for (const w of p.writes) trackers.get(w.path).shellWrite(w.write, ms(r.t) || ms(use.t), p.event.n);
      } else if (use.name === 'Read' && r.result?.file?.content !== undefined) {
        const f = r.result.file;
        const fp = path.resolve(f.filePath || use.input?.file_path || '');
        const full = (f.startLine ?? 1) <= 1 && (!f.totalLines || f.numLines >= f.totalLines);
        if (trackers.has(fp) && full) watch(trackers.get(fp), r, () => trackers.get(fp).observe(f.content, ms(r.t), p.event.n));
      } else if ((use.name === 'Agent' || use.name === 'Task') && !use.sub && r.text && r.text.trim()) {
        push({ ...base(r), who: 'ai', kind: 'subagent_report', text: r.text.trim() });
      }
    } else if (r.kind === 'relay') {
      push({ ...base(r), who: 'ai', kind: 'relay', text: r.text });
    } else if (r.kind === 'subagent_report') {
      push({ ...base(r), who: 'ai', kind: 'subagent_report', text: r.text });
    } else if (r.kind === 'compact') {
      push({ ...base(r), who: 'system', kind: 'system', text: 'Context was compacted here (an AI-written summary replaced earlier turns; not shown).' });
    }
  }
  function trackOnly(r) {
    if (r.kind === 'snapshot') {
      const fp = path.resolve(r.path);
      if (trackers.has(fp)) {
        try {
          const content = fs.readFileSync(r.backup, 'utf8');
          watch(trackers.get(fp), r, () => trackers.get(fp).observe(content, ms(r.t)));
        } catch {
          // backup gone
        }
      }
    } else if (r.kind === 'tool_use') {
      if (r.name === 'Bash') for (const x of shellTargets(r)) if (!x.write && x.maybe) trackers.get(x.path).markDirty();
      hiddenUses.set(r.id, r);
    } else if (r.kind === 'tool_result') {
      const use = hiddenUses.get(r.id);
      connResult(r, use);
      if (use?.name === 'Read' && r.result?.file?.content !== undefined) {
        const f = r.result.file;
        const fp = path.resolve(f.filePath || use.input?.file_path || '');
        const full = (f.startLine ?? 1) <= 1 && (!f.totalLines || f.numLines >= f.totalLines);
        if (trackers.has(fp) && full) watch(trackers.get(fp), r, () => trackers.get(fp).observe(f.content, ms(r.t)));
      }
    }
  }
  // Pending shell writes whose result never arrived (session ended) still count.
  for (const p of pending.values()) for (const w of p.writes || []) trackers.get(w.path).shellWrite(w.write, ms(p.use.t), p.event.n);
  const app = appTrace ? { inserts: appTrace.inserts, handAdds: appTrace.handAdds, reads: appTrace.reads, lastRead: appTrace.last ? { text: appTrace.last.text, clean: (gen.get(conn.id) || 0) === appTrace.last.g } : null } : null;
  return { events, trackers, app };
}

// Hand edits made after the last time the record saw each file, found by comparing with the final
// artifact. finals: Map or object absPath -> final content. Appends PERSON EDIT events.
export function addFinalHandEdits(events, trackers, finals) {
  const get = (p) => (finals instanceof Map ? finals.get(p) : finals[p]);
  const lastOwn = [...events].reverse().find((e) => !e.related);
  for (const tr of trackers.values()) {
    const fin = get(tr.path);
    if (typeof fin !== 'string') continue;
    const h = finalHandEdit(tr, fin);
    if (!h) continue;
    events.push({ t: lastOwn?.t ?? null, session: lastOwn?.session ?? 1, who: 'person', kind: 'person_edit', file: tr.path, final: true, n: events.length + 1, ...h });
  }
  return events;
}

// ---------- rendering and chunking ----------

const LABEL = {
  person: 'PERSON',
  person_form: 'PERSON FORM ANSWERS',
  person_edit: 'PERSON EDIT',
  ai_form: 'AI FORM',
  ai_text: 'AI',
  ai_tools: 'AI TOOL ACTIONS',
  ai_edit: 'AI EDIT',
  subagent_report: 'AI SUBAGENT REPORT',
  relay: 'AI RELAYED (written by another AI session, arrived as a user turn)',
  system: 'SYSTEM',
};

// Wrap at spaces so no line is longer than `width` (keeps the Read tool from cutting lines).
// Quote verification collapses whitespace, so wrapping never breaks a quote.
export function wrap(text, width = 1000) {
  return String(text)
    .split('\n')
    .map((line) => {
      if (line.length <= width) return line;
      const out = [];
      let rest = line;
      while (rest.length > width) {
        let k = rest.lastIndexOf(' ', width);
        if (k < width / 2) k = width;
        out.push(rest.slice(0, k));
        rest = rest.slice(k).replace(/^ /, '');
      }
      out.push(rest);
      return out.join('\n');
    })
    .join('\n');
}

export function renderEvent(ev, aiCap) {
  let text = ev.text;
  if (ev.who !== 'person' && aiCap && text.length > aiCap) {
    const head = text.slice(0, Math.floor(aiCap * 0.7));
    const tail = text.slice(-Math.floor(aiCap * 0.3));
    text = `${head}\n[… ${text.length - head.length - tail.length} chars of AI text omitted for size …]\n${tail}`;
  }
  const when = ev.t ? ev.t.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '';
  return `[E${ev.n}] ${LABEL[ev.kind] || ev.kind} · ${when} · session ${ev.session}${ev.related ? " (related session, no edits)" : ""}\n${wrap(text)}\n`;
}

// Render all events, shrinking AI text (never person text) until the total fits `maxChars`,
// then split into ordered chunks of at most `chunkChars` / `chunkLines`.
export function renderChunks(events, { maxChars = 600_000, chunkChars = 80_000, chunkLines = 1800 } = {}) {
  const caps = [0, 8000, 3000, 1200, 400];
  let rendered;
  let cap = 0;
  for (cap of caps) {
    rendered = events.map((e) => renderEvent(e, cap || undefined));
    const total = rendered.reduce((s, r) => s + r.length, 0);
    if (total <= maxChars) break;
  }
  const chunks = [];
  let cur = [];
  let chars = 0;
  let lines = 0;
  for (const r of rendered) {
    const l = r.split('\n').length;
    if (cur.length && (chars + r.length > chunkChars || lines + l > chunkLines)) {
      chunks.push(cur.join('\n'));
      cur = [];
      chars = 0;
      lines = 0;
    }
    cur.push(r);
    chars += r.length;
    lines += l;
  }
  if (cur.length) chunks.push(cur.join('\n'));
  return { chunks, aiCap: cap || null, totalChars: rendered.reduce((s, r) => s + r.length, 0) };
}

export function writePackage(dir, { events, chunks, artifactText, meta }) {
  // The run folder holds conversation excerpts, so the folder (mode 700) and its files (mode 600)
  // are private even when the didthework folder was made with a looser mode (December 7, 2026).
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const names = chunks.map((c, i) => `evidence-${String(i + 1).padStart(2, '0')}.md`);
  chunks.forEach((c, i) => fs.writeFileSync(path.join(dir, names[i]), c, { mode: 0o600 }));
  fs.writeFileSync(path.join(dir, 'artifact.txt'), wrap(artifactText), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify(events, null, 1), { mode: 0o600 });
  const personCount = events.filter((e) => e.who === 'person' && e.kind !== 'person_edit').length;
  const index = [
    `# didthework evidence package`,
    ``,
    `Artifact: ${meta.label} (${meta.kind})`,
    `Sessions: ${meta.sessions} that changed the artifact${meta.related ? `, plus ${meta.related} related session(s) with no edits (their events are marked "related session, no edits")` : ''}. Events: ${events.length} (E1 to E${events.length}). Person messages: ${personCount}.`,
    meta.aiCap ? `Long AI texts were shortened to about ${meta.aiCap} chars for size. Person messages are always complete.` : `Nothing was shortened.`,
    ``,
    `Read these files in order, completely:`,
    ...names.map((n) => `- ${path.join(dir, n)}`),
    ``,
    `Final artifact (${meta.kind === 'commit' ? 'the commit patch' : 'the document text'}): ${path.join(dir, 'artifact.txt')}`,
    ``,
    // The scorer only reads (December 7, 2026): the agent that launched it saves its reply here.
    `Your reply is saved by the agent that launched you to: ${path.join(dir, 'scorer-output.json')}`,
    ``,
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'INDEX.md'), index, { mode: 0o600 });
  return names;
}
