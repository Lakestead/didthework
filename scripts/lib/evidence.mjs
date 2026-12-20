// Builds the evidence package: a numbered, ordered list of events from the sessions that produced
// an artifact, and the file-version trackers used for Drafting and Editing.

import { hidePlaceholders, dropPlaceholders } from './checkpoint.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { FileTracker, diffLines, splitOutside, tokenize, versionRuns } from './measures.mjs';
import { normalizeArtifact } from './score.mjs';
import { isFormTool, renderForm, renderAnswers } from './forms.mjs';
import { getSalt, sessionKey, contentHash } from './live.mjs';
import { editedPath, wikiReadPath, FILE_TOOLS, isWikiEdit, isWikiRead, shellTouch } from './transcript.mjs';
import { connectorNote, unwrapResult, resultFailed, sentText } from './connector.mjs';
import { writeCells, readCells } from './sheetwriting.mjs';
import { slideMoves, xlsxCells } from './officesnap.mjs';
import { insertStrings, addedTokens, ownInsert, SHORT_MIN, stripComments, looseText, wordChars, wordCount, typedInTime } from './appwriting.mjs';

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
  // Lines a checkpoint knows only by fingerprint are never shown or quoted (checkpoint.mjs).
  let body = hidePlaceholders(out.join('\n'));
  let said = dropPlaceholders(added.join('\n'));
  if (body.length > HAND_EDIT_CAP) {
    body = body.slice(0, HAND_EDIT_CAP) + `\n[… ${body.length - HAND_EDIT_CAP} more chars of this hand edit not shown …]`;
    said = said.slice(0, HAND_EDIT_CAP);
  }
  const head = `[The person changed ${path.basename(file)} [ARTIFACT] by hand, outside the AI. The change was made before this point in the record and is seen here. "-" lines were removed, "+" lines are what the person wrote.]`;
  return { text: `${head}\n${body}`, said, removed: dropPlaceholders(removed.join('\n')) };
}

// The hand edit, if any, between the last content the trackers knew and the final artifact. Uses
// the same rule as the final observation in finalize (a new turn, so a gap after an AI shell
// write is unknown, never the person's).
export function finalHandEdit(tr, finalRaw) {
  if (typeof tr.raw !== 'string' || tr.dirty || tr.lostReason === 'shell') return null;
  if (tr.kind === 'commit' && tr.steps.length === 0) return null;
  // Blocks nobody typed (formatting, another author's commit) are not the person's hand edit.
  let before = normalizeArtifact(tr.raw);
  const after = normalizeArtifact(finalRaw ?? '');
  if (tr.nobody && before !== after) {
    const sp = splitOutside(before, after, (rem, add) => !!tr.nobody(rem, add), (rem, add) => tr.partial(rem, add)?.lines);
    if (sp.hit && !sp.rest) return null;
    if (sp.hit) before = sp.mid;
  }
  return handEdit(tr.path, before, after);
}

// sessions: loaded sessions (see sessions.mjs), each with role 'producing' or 'related'.
// targets: Map(absPath -> {parentContent?}) files that make up the artifact.
// opts.kind: 'doc' | 'commit'; opts.window: {from, to} (ms) for commits;
// opts.cutAfterLastTouch: for docs, drop each producing session's records after its last change
// of the artifact; opts.related: {from, to} (ms) window for related sessions' records.
// opts.extraTouches: Map tool_use id -> target path, shell commands known to write the artifact
// (Office files written by scripts).
// opts.cutIds: Set of tool_use ids that also end a producing session's evidence for the cut, for
// an artifact the agent only read or reviewed (its reads stand in for the last change).
// opts.connector: an artifact in an outside app (sessions.mjs findConnectorSessions): {key, label,
// measured, touches, reads, invalidating}. Its writes become AI EDIT events; two reads of its text
// with no change by any agent between them that differ are a PERSON EDIT; when `measured` (a Slack
// message, whose every version is the text the tool sent) a tracker keyed by `key` is fed.
// Only producing sessions feed the file trackers (Drafting/Editing). Related sessions contribute
// person messages, AI text, subagent reports and relayed text, for Thinking and rounds.
// The local file a connector call imports or uploads, if it names one by an absolute path.
export function importPath(input) {
  if (!input || typeof input !== 'object') return null;
  for (const k of ['file_path', 'filePath', 'local_path', 'localPath', 'path', 'source_path', 'sourcePath']) {
    const v = input[k];
    if (typeof v === 'string' && path.isAbsolute(v.replace(/^file:\/\//, ''))) return path.resolve(v.replace(/^file:\/\//, ''));
  }
  return null;
}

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
  for (const [p, info] of targets) trackers.set(p, new FileTracker(p, { kind, parentContent: info?.parentContent, mac, other: info?.other }));
  if (conn?.measured) trackers.set(conn.key, new FileTracker(conn.key, { kind }));
  // opts.fileFrom: Map absPath -> start (ms) of that file's own window (commits and pull requests).
  // A record earlier than its file's start is not about this change and never feeds its tracker.
  const fileFrom = opts.fileFrom || null;
  const live = (p, r) => !fileFrom || !(ms(r.t) < fileFrom.get(p));
  const touchesTarget = (use) => {
    if (conn && use.kind === 'tool_use' && conn.touches.has(use.id)) return conn.key;
    if (extra && use.kind === 'tool_use' && extra.has(use.id)) return extra.get(use.id);
    const p = editedPath(use);
    return p && targets.has(path.resolve(p)) && live(path.resolve(p), use) ? path.resolve(p) : null;
  };
  // Hand edits in an outside app: the last text read per (member, tool), and how many calls that
  // may change the member had run by then.
  const gen = new Map();
  const snaps = new Map();
  // For an app whose versions cannot be rebuilt (appwriting.mjs): the text the agent's calls
  // carried in, the text added by hand between reads, and the last read of the artifact itself.
  const appTrace = conn && !conn.measured ? { inserts: [], handAdds: [], blocked: [], reads: [], last: null, writes: [], cellReads: [] } : null;
  // The agent's latest read of each member's text, so a whole-document write is credited only with
  // what it added beyond that read (appwriting.mjs ownInsert).
  const latestRead = new Map();
  // Local files the agent imported into the app (a connector call that names a file_path). Each is
  // followed through the session like a target, but apart from the artifact's own trackers, so the
  // imported text keeps the credit it had in the file (December 17, 2026).
  const srcTrackers = new Map();
  if (appTrace) {
    for (const s of sessions) {
      for (const r of s.records || []) {
        if (r.kind !== 'tool_use' || !conn.touches.has(r.id)) continue;
        const fp = importPath(r.input);
        if (fp && !srcTrackers.has(fp)) srcTrackers.set(fp, new FileTracker(fp, { kind: 'doc' }));
      }
    }
  }
  const srcOf = (use) => {
    const p = editedPath(use);
    return p && srcTrackers.get(path.resolve(p));
  };
  const feedSource = (r, use) => {
    if (!srcTrackers.size || !use) return;
    const failed = r.isError || /^<tool_use_error>/.test(r.text || '');
    if (FILE_TOOLS.has(use.name) && use.name !== 'NotebookEdit') {
      const tr = srcOf(use);
      if (tr && !failed) tr.aiWrite(use, r.result, ms(r.t) || ms(use.t));
    } else if (use.name === 'Read' && r.result?.file?.content !== undefined) {
      const f = r.result.file;
      const tr = srcTrackers.get(path.resolve(f.filePath || use.input?.file_path || ''));
      const full = (f.startLine ?? 1) <= 1 && (!f.totalLines || f.numLines >= f.totalLines);
      if (tr && full) tr.observe(f.content, ms(r.t));
    } else if (use.name === 'Bash') {
      for (const [p, tr] of srcTrackers) {
        const st = shellTouch(use, p);
        if (st?.write) tr.shellWrite(st.write, ms(r.t) || ms(use.t));
        else if (st?.maybe) tr.markDirty();
      }
    }
  };
  // At an import's result: the file's text as it stands, by who wrote it.
  const importCredit = (use, ev) => {
    const fp = importPath(use.input);
    const tr = fp && srcTrackers.get(fp);
    if (!tr) return;
    let runs = typeof tr.raw === 'string' ? versionRuns(tr) : [];
    // A file the session never saw (written before it) is read now if it is still there; who
    // wrote it is unknown.
    if (!runs.length && tr.raw === undefined) {
      try {
        const now = fs.readFileSync(fp, 'utf8');
        if (now.trim()) runs = [{ actor: 'unknown', text: now }];
      } catch {
        // gone
      }
    }
    const count = { ai: 0, person: 0, unknown: 0 };
    for (const run of runs) {
      const w = wordCount(run.text);
      count[run.actor] = (count[run.actor] || 0) + w;
      if (run.actor === 'ai') appTrace.inserts.push({ t: ms(use.t), text: run.text });
      else if (run.actor === 'person') appTrace.handAdds.push(run.text);
    }
    if (runs.length) ev.text += ` [imports ${path.basename(fp)}: by the session's record of that file, ${count.person} words the person wrote, ${count.ai} the AI wrote, ${count.unknown} of unknown origin]`;
    else ev.text += ` [imports ${path.basename(fp)}, whose text the session did not record]`;
  };
  const connResult = (r, use) => {
    if (!conn || !use) return;
    const inv = conn.invalidating.get(r.id);
    if (inv !== undefined) gen.set(inv, (gen.get(inv) || 0) + 1);
    const member = conn.reads.get(r.id);
    if (member === undefined || resultFailed(r)) return;
    // Comments a read carries (a markdown read lists them, with their authors) are not the
    // document's text: a collaborator's comment must never look like the person's hand edit
    // (December 17, 2026).
    let text = stripComments(normalizeArtifact(unwrapResult(r.text)));
    const t = ms(r.t);
    // A sheet read also lists its cells (sheetwriting.mjs measures a Google Sheet or an Excel
    // workbook cell by cell).
    const cells = appTrace && member === conn.id ? readCells(r.text, use.input) : null;
    const cellRead = cells ? { t, cells, box: cells.box || null, blocked: false, ...(cells.formulas ? { formulas: true } : {}) } : null;
    // A read that came back as JSON (Microsoft Graph) is compared as its cells, one per line, so a
    // hand edit shows as the cells that changed, never as JSON (plugin 0.26.0).
    if (cells && /^\s*[[{]/.test(unwrapResult(r.text))) text = cells.map((c) => `${c.sheet ? `${c.sheet}!` : ''}${c.ref}\t${c.value}`).join('\n');
    if (cellRead) appTrace.cellReads.push(cellRead);
    const k = `${member}\0${use.name}`;
    const prev = snaps.get(k);
    const g = gen.get(member) || 0;
    // The last read of this member by any tool: reads by different connectors (markdown in one
    // session, plain text in another) are compared too, in a loose form (December 17, 2026).
    const prevAny = lastAny.get(member);
    snaps.set(k, { text, g, t });
    lastAny.set(member, { text, g, t, tool: use.name });
    latestRead.set(member, text);
    if (appTrace && member === conn.id) appTrace.last = { text, g, t };
    // What the doc said at each read, so a phrase already in the doc is never taken as dictated.
    if (appTrace && appTrace.reads[appTrace.reads.length - 1]?.text !== text) appTrace.reads.push({ t, text });
    const label = member === conn.id ? conn.label : `${conn.label} it was copied from`;
    let adds;
    let h;
    let since;
    if (prev && prev.g === g && (!prevAny || prevAny.tool === use.name || prevAny.t <= prev.t)) {
      if (prev.text === text) return;
      adds = addedTokens(prev.text, text);
      h = handEdit(label, prev.text, text);
      since = prev.t;
    } else if (prevAny && prevAny.g === g && prevAny.tool !== use.name) {
      const a = looseText(prevAny.text);
      const b = looseText(text);
      if (a === b) return;
      // Formats differ in layout, so only runs with enough new words count.
      adds = addedTokens(a, b).filter((run) => wordChars(run) >= SHORT_MIN);
      if (!adds.length) return;
      h = addedLinesEdit(label, a, b);
      since = prevAny.t;
    } else return;
    // Text that appeared faster than anyone types was not typed by the person: it counts for
    // nobody, and the scorer is told so (December 17, 2026).
    const words = adds.reduce((s, run) => s + wordCount(run), 0);
    if (!typedInTime(words, t - since)) {
      push({ ...base(r), who: 'system', kind: 'system', text: `${words} words appeared in ${label} between two agent reads ${Math.round((t - since) / 1000)} seconds apart, faster than anyone types. They count for nobody, not as the person's.` });
      if (appTrace) appTrace.blocked.push(...adds);
      if (cellRead) cellRead.blocked = true;
      return;
    }
    // A change saved by another account in that window (a collaborator) counts for nobody.
    if (revisionsBy?.otherBetween(since, t)) {
      push({ ...base(r), who: 'system', kind: 'system', text: `Text changed in ${label} between two agent reads, and the document's revision history shows another account saved it then. It counts for nobody, not as the person's.` });
      if (appTrace) appTrace.blocked.push(...adds);
      if (cellRead) cellRead.blocked = true;
      return;
    }
    if (appTrace) appTrace.handAdds.push(...adds);
    if (h) push({ ...base(r), who: 'person', kind: 'person_edit', file: conn.key, ...h });
  };
  const lastAny = new Map();
  const revisionsBy = opts.revisions || null;
  // Local snapshots of an Office file (officesnap.mjs), by the tool_use id of the shell command
  // after which each was taken. A snapshot after an agent write adds AI text; one taken with no
  // agent write shows a hand edit since the snapshot before it (a PERSON EDIT).
  const snapOpt = opts.officeSnaps || null;
  const snapExt = snapOpt ? path.extname(snapOpt.path).toLowerCase() : '';
  // A workbook is measured cell by cell (sheetwriting.mjs): each snapshot is a write or a read of
  // every cell, formulas as their formula text (plugin 0.26.0).
  const officeTrace = snapOpt ? { inserts: [], handAdds: [], last: null, ...(snapExt === '.xlsx' ? { byCell: true, writes: [], cellReads: [] } : {}) } : null;
  const snapAt = (r) => {
    const s = snapOpt?.snaps.get(r.id);
    if (!s) return;
    snapOpt.snaps.delete(r.id);
    const prev = officeTrace.last;
    const text = normalizeArtifact(s.text);
    officeTrace.last = text;
    const t = ms(r.t);
    if (officeTrace.byCell) {
      const cells = xlsxCells(text);
      if (s.write) officeTrace.writes.push({ t, cells });
      officeTrace.cellReads.push({ t, cells, box: null, blocked: false, formulas: true, whole: true });
    }
    if (s.write) {
      for (const run of prev === null ? [text] : addedTokens(prev, text)) officeTrace.inserts.push({ t, text: run });
    } else if (prev !== null && prev !== text) {
      officeTrace.handAdds.push(...personAdds(snapOpt.path, prev, text, base(r)));
    }
  };
  // The person's change between two versions of an Office file: a PERSON EDIT for the scorer, and
  // the runs of new text for Writing. Slides the person moved in a .pptx are a PERSON EDIT of their
  // own, even when no text changed, and moving them adds no text.
  const personAdds = (file, prev, text, at) => {
    let before = prev;
    if (path.extname(file).toLowerCase() === '.pptx') {
      const mv = slideMoves(prev, text);
      if (mv.moved) {
        const said = mv.order.join('\n');
        push({ ...at, who: 'person', kind: 'person_edit', file, text: `[The person moved slides in ${path.basename(file)} [ARTIFACT] by hand, outside the AI. The slides are now in this order:]\n${said}`, said: '', removed: '', moved: true });
        before = mv.aligned;
      }
    }
    if (before === text) return [];
    const h = handEdit(file, before, text);
    if (h) push({ ...at, who: 'person', kind: 'person_edit', file, ...h });
    return addedTokens(before, text);
  };
  const shellTargets = (use) => {
    const out = [];
    for (const p of targets.keys()) {
      const st = live(p, use) ? shellTouch(use, p) : null;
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
        if (touchesTarget(r) || shellTargets(r).some((x) => x.write) || (r.kind === 'tool_use' && opts.cutIds?.has(r.id))) {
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
    if (typeof prev !== 'string') return;
    // The change may come as two steps: the blocks nobody typed first, then the person's.
    for (let i = k; i < tr.steps.length; i++) {
      const st = tr.steps[i];
      if (!st.outside || st.actor !== 'person') continue;
      const h = handEdit(tr.path, i > k ? tr.steps[i - 1].after : normalizeArtifact(prev), st.after);
      if (h) push({ ...base(r), who: 'person', kind: 'person_edit', file: tr.path, ...h });
    }
  };

  for (const r of stream) {
    current = r.session;
    if (r.kind === 'person' && !r.related) for (const tr of srcTrackers.values()) tr.personTurn();
    if (r.kind === 'snapshot' && srcTrackers.size && typeof r.path === 'string' && srcTrackers.has(path.resolve(r.path))) {
      try {
        srcTrackers.get(path.resolve(r.path)).observe(fs.readFileSync(r.backup, 'utf8'), ms(r.t));
      } catch {
        // backup gone
      }
    }
    if (r.hidden) {
      if (r.kind === 'person') for (const tr of trackers.values()) tr.personTurn();
      else if (r.kind === 'checkpoint') checkpointAt(r);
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
      if (trackers.has(fp) && live(fp, r)) {
        try {
          const content = fs.readFileSync(r.backup, 'utf8');
          watch(trackers.get(fp), r, () => trackers.get(fp).observe(content, ms(r.t)));
        } catch {
          // backup file gone
        }
      }
    } else if (r.kind === 'checkpoint') {
      checkpointAt(r);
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
      else if (maybes.length) note += maybes.every((x) => x.broad) ? ' [may change ARTIFACT files: it can rewrite files in the working tree]' : ` [may change ARTIFACT ${maybes.map((x) => path.basename(x.path)).join(', ')}]`;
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
      snapAt(r);
      feedSource(r, p?.use);
      if (!p) continue;
      pending.delete(r.id);
      const { use } = p;
      if (p.conn) {
        if (resultFailed(r)) p.event.text += ' (failed)';
        else if (appTrace) {
          importCredit(use, p.event);
          const wc = writeCells(use.input, unwrapResult(r.text));
          if (wc.length) appTrace.writes.push({ t: ms(use.t), cells: wc });
          for (const text of insertStrings(use.input)) {
            for (const own of ownInsert(latestRead.get(p.conn.member), text)) appTrace.inserts.push({ t: ms(use.t), text: own });
          }
        }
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
        if (trackers.has(fp) && full && live(fp, r)) watch(trackers.get(fp), r, () => trackers.get(fp).observe(f.content, ms(r.t), p.event.n));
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
  // A working-tree checkpoint (checkpoint.mjs): the file as it stood at a turn boundary.
  function checkpointAt(r) {
    const tr = trackers.get(r.path);
    if (tr && live(r.path, r)) watch(tr, r, () => tr.observe(r.content, ms(r.t), null, { by: r.by }));
  }
  function trackOnly(r) {
    if (r.kind === 'snapshot') {
      const fp = path.resolve(r.path);
      if (trackers.has(fp) && live(fp, r)) {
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
      snapAt(r);
      feedSource(r, use);
      if (use?.name === 'Read' && r.result?.file?.content !== undefined) {
        const f = r.result.file;
        const fp = path.resolve(f.filePath || use.input?.file_path || '');
        const full = (f.startLine ?? 1) <= 1 && (!f.totalLines || f.numLines >= f.totalLines);
        if (trackers.has(fp) && full && live(fp, r)) watch(trackers.get(fp), r, () => trackers.get(fp).observe(f.content, ms(r.t)));
      }
    }
  }
  // Pending shell writes whose result never arrived (session ended) still count.
  for (const p of pending.values()) for (const w of p.writes || []) trackers.get(w.path).shellWrite(w.write, ms(p.use.t), p.event.n);
  if (officeTrace) {
    // Snapshots of commands whose result never arrived (the session ended) still count, in order.
    for (const r of stream) if (r.kind === 'tool_use' && snapOpt.snaps.has(r.id)) snapAt(r);
    return { events, trackers, app: null, office: { ...officeTrace, personAdds } };
  }
  const app = appTrace ? { inserts: appTrace.inserts, handAdds: appTrace.handAdds, blocked: appTrace.blocked, reads: appTrace.reads, writes: appTrace.writes, cellReads: appTrace.cellReads, lastRead: appTrace.last ? { text: appTrace.last.text, t: appTrace.last.t, clean: (gen.get(conn.id) || 0) === appTrace.last.g } : null } : null;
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

// The person's own review comments on a pull request, as events the scorer can read (December 17,
// 2026, Karl Wirth: they count as Understanding evidence, and a stamp that relies on one is
// Self-scored, because the live record does not cover them). `said` holds only the person's words;
// the lines of the diff the comment is about are shown as context and are never quotable.
export function addReviewEvents(events, texts) {
  for (const c of [...texts].sort((a, b) => String(a.t).localeCompare(String(b.t)))) {
    const said = String(c.body).trim();
    const ctx = String(c.hunk || '').split('\n').slice(-6).join('\n');
    const head = c.path
      ? `[The person wrote this review comment on the pull request, on ${c.path}${c.line ? ` line ${c.line}` : ''}. The lines it is about come first, then the comment.]\n${ctx}\n[Comment:]`
      : '[The person wrote this as the summary of a review on the pull request.]';
    events.push({ t: c.t || null, session: 1, who: 'person', kind: 'person_review', n: events.length + 1, text: `${head}\n${said}`, said });
  }
  return events;
}

// The lines of `after` that hold words the person added beyond `before`, as a PERSON EDIT the
// scorer can read. Used where the two texts come from different tools (the agent's last read of an
// outside app and the export at stamp time), whose layout differs: a line is shown only when it
// holds at least SHORT_MIN characters of new words, so a heading mark or a bullet that one format
// has and the other lacks is never shown as an edit. Null when nothing was added.
export function addedLinesEdit(label, before, after) {
  const bt = tokenize(String(before || ''));
  const lines = String(after || '').split('\n');
  const flat = [];
  const lineOf = [];
  lines.forEach((l, i) => {
    for (const tok of tokenize(l)) {
      flat.push(tok);
      lineOf.push(i);
    }
  });
  const { pairs } = diffLines(bt, flat);
  const kept = new Set(pairs.map((p) => p[1]));
  const added = new Array(lines.length).fill(0);
  flat.forEach((tok, j) => {
    if (!kept.has(j) && /[\p{L}\p{N}]/u.test(tok)) added[lineOf[j]] += tok.length;
  });
  const shown = lines.filter((l, i) => added[i] >= SHORT_MIN && l.trim());
  if (!shown.length) return null;
  let body = shown.map((l) => `+ ${l}`).join('\n');
  let said = shown.join('\n');
  if (body.length > HAND_EDIT_CAP) {
    body = body.slice(0, HAND_EDIT_CAP) + `\n[… ${body.length - HAND_EDIT_CAP} more chars of this hand edit not shown …]`;
    said = said.slice(0, HAND_EDIT_CAP);
  }
  const head = `[The person changed ${label} [ARTIFACT] by hand, outside the AI, after the agent last read it. "+" lines hold what the person added.]`;
  return { text: `${head}\n${body}`, said, removed: '' };
}

// A hand edit made after the agent's last clean read of an artifact in an outside app (December
// 17, 2026): the text added since then counted for the person in Drafting, and now also reaches
// the scorer as a PERSON EDIT, so it can support Thinking and Understanding.
export function addFinalAppEdit(events, { label, key, lastRead, finalText }) {
  if (!lastRead?.clean || typeof lastRead.text !== 'string') return events;
  const h = addedLinesEdit(label, lastRead.text, normalizeArtifact(finalText ?? ''));
  if (!h) return events;
  const lastOwn = [...events].reverse().find((e) => !e.related);
  events.push({ t: lastOwn?.t ?? null, session: lastOwn?.session ?? 1, who: 'person', kind: 'person_edit', file: key, final: true, n: events.length + 1, ...h });
  return events;
}

// Every string the agents put into a tool call in these sessions (shell commands, scripts they
// wrote, connector inputs), whitespace collapsed. A comment found in one of them was written by an
// agent, not by the person.
export function agentStrings(sessions) {
  const out = [];
  const walk = (v) => {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  for (const s of sessions) for (const r of s.records || []) if (r.kind === 'tool_use') walk(r.input);
  return out.join('\n').replace(/\\n/g, ' ').replace(/\s+/g, ' ');
}

// The person's own comments in a Word, Excel or PowerPoint file and speaker notes in a .pptx, as
// PERSON COMMENT events
// (decided by Karl Wirth, December 17, 2026): a comment or note that no agent tool call carried is
// taken as the person's and given to the scorer as evidence that they engaged with the passage.
// It never enters the document text or the hash. notes: officeNotes(file).
export function addNoteEvents(events, notes, { label, key, agentText = '' }) {
  const lastOwn = [...events].reverse().find((e) => !e.related);
  const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
  for (const note of notes) {
    const said = note.text.length > HAND_EDIT_CAP ? note.text.slice(0, HAND_EDIT_CAP) : note.text;
    if (agentText.includes(flat(said))) continue;
    const where = note.kind === 'note' ? `a speaker note on slide ${note.slide}` : note.cell ? `a comment on cell ${note.cell}` : note.anchor ? `a comment on the words "${flat(note.anchor)}"` : 'a comment';
    const head = `[The person left ${where} in ${label} [ARTIFACT]. No agent call wrote it. It is not part of the document's text.]`;
    events.push({ t: lastOwn?.t ?? null, session: lastOwn?.session ?? 1, who: 'person', kind: 'person_comment', file: key, final: true, n: events.length + 1, text: `${head}\n${said}`, said });
  }
  return events;
}

// ---------- rendering and chunking ----------

const LABEL = {
  person: 'PERSON',
  person_form: 'PERSON FORM ANSWERS',
  person_edit: 'PERSON EDIT',
  person_review: 'PERSON REVIEW COMMENT',
  person_comment: 'PERSON COMMENT',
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
  const personCount = events.filter((e) => e.who === 'person' && e.kind !== 'person_edit' && e.kind !== 'person_review' && e.kind !== 'person_comment').length;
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
