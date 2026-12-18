// Measured Drafting and Editing from the file versions recorded in session transcripts.
//
// APPROXIMATIONS (also listed in the README):
// - Granularity is the word. Text is split into tokens (runs of letters/digits, and single
//   punctuation marks); whitespace is not counted. A version is compared with the next one line
//   by line first, then token by token inside each changed block, so rewording one word in a long
//   line counts only that word's characters. Very large changed blocks (over ~4M token pairs) are
//   compared line against line in order instead.
// - A line that disappears in one place and reappears unchanged elsewhere in the same change is a
//   move: it keeps its original author, and the move counts once, as the moved characters.
// - File versions come from the transcript: Write content, Edit/MultiEdit applied to the last
//   known content (or to the pre-edit content Claude Code sometimes records), full-file Read
//   results, file-history snapshots, and the content of shell heredoc writes (cat > f <<EOF).
//   Nothing is captured live, so a change made outside the agent is seen only when a later
//   observation (or the final artifact) differs from what we last knew.
// - Such outside changes are credited to the person, unless an AI shell command that writes (or
//   may write) the file ran since the content was last known. Then: if the change is seen before
//   the person's next message, it is the AI's (the shell command's result); if the person spoke in
//   between, it cannot be split and is "unknown".
// - Text the person typed or pasted into a message is credited to the person when the same text
//   (20+ characters) later lands in the artifact through an AI edit.
// - "First version": for a doc, the content before the first recorded change if the file already
//   existed (origin unknown unless it matches a person message), otherwise the first recorded
//   write. For a commit, per changed file, the version after the first recorded change in the
//   window. Drafting = characters of first-version text that survive into the final artifact (for
//   commits: into the text the commit adds). Editing = characters added plus removed by every
//   later change, by who made the change. An AI edit made because the person asked for it is AI
//   editing (the asking is scored under Thinking).
// - Text whose origin cannot be traced is reported as "unknown" locally and left out of the
//   person/ai measures sent to the site.

import { normalizeArtifact } from './score.mjs';

export const PASTE_MIN = 20;
const PAIR_LIMIT = 4_000_000;

const norm = (t) => normalizeArtifact(t ?? '');
const splitLines = (t) => (t === '' ? [] : t.split('\n'));
const squash = (s) => s.replace(/\s+/g, ' ').trim();
export const tokenize = (s) => s.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];

// Longest-common-subsequence diff of two string arrays. Returns {pairs: [[i, j], ...]}.
export function diffLines(a, b, limit = 25_000_000) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const pairs = [];
  for (let i = 0; i < s; i++) pairs.push([i, i]);
  const n = ea - s;
  const m = eb - s;
  if (n > 0 && m > 0) {
    if (n * m <= limit) {
      const w = m + 1;
      const dp = new Int32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          dp[i * w + j] = a[s + i] === b[s + j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (a[s + i] === b[s + j]) {
          pairs.push([s + i, s + j]);
          i++;
          j++;
        } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
        else j++;
      }
    } else {
      // Too large for the table: greedy in-order matching (approximation).
      const pos = new Map();
      for (let j = s; j < eb; j++) {
        if (!pos.has(b[j])) pos.set(b[j], []);
        pos.get(b[j]).push(j);
      }
      let last = s - 1;
      for (let i = s; i < ea; i++) {
        const list = pos.get(a[i]);
        if (!list) continue;
        while (list.length && list[0] <= last) list.shift();
        if (list.length) {
          pairs.push([i, list[0]]);
          last = list.shift();
        }
      }
    }
  }
  for (let k = 0; k < a.length - ea; k++) pairs.push([ea + k, eb + k]);
  return { pairs };
}

// ---------- outside changes that nobody typed (December 17, 2026) ----------
// A formatter changes quotes, semicolons, commas, brackets and layout and leaves every word where
// it was. A block whose words and other punctuation are the same before and after is such a
// change, whoever ran the formatter (the person, a pre-commit hook, an editor on save), and is
// credited to nobody. A changed operator (`<` to `<=`) or word is not formatting.
const FORMAT_PUNCT = new Set(["'", '"', '`', ';', ',', '(', ')', '{', '}', '[', ']']);
const core = (lines) => lines.flatMap((l) => tokenize(l)).filter((t) => !FORMAT_PUNCT.has(t)).join('\u0001');
export function formattingOnly(rem, add) {
  return core(rem) === core(add);
}
// A block that mixes reformatted lines with other changes: the block with each removed line
// replaced by the added line that is the same line reformatted, or null when there is none.
export function formattingPartial(rem, add) {
  const used = new Set();
  let hit = false;
  const out = rem.map((r) => {
    const c = core([r]);
    if (!c) return r;
    const j = add.findIndex((a, idx) => !used.has(idx) && a !== r && core([a]) === c);
    if (j < 0) return r;
    used.add(j);
    hit = true;
    return add[j];
  });
  return hit ? out : null;
}

// Lines that commits by other authors (or merges from the base branch) added and removed in one
// file: {added: Set, removed: Set} of trimmed lines. A changed block made only of those lines
// arrived with such a commit, so it is credited to nobody.
export function fromOthers(other) {
  if (!other || (!other.added?.size && !other.removed?.size)) return Object.assign(() => false, { partial: () => null });
  // A line of one or two characters (a closing bracket) says nothing about who wrote it.
  const real = (l) => l.trim().length > 2;
  const all = (lines, set) => lines.every((l) => !real(l) || set.has(l.trim()));
  const whole = (rem, add) => (rem.some(real) || add.some(real)) && all(rem, other.removed) && all(add, other.added);
  // A block that mixes such lines with the person's own: the block with only the other authors'
  // lines applied (their added lines in, their removed lines out), or null when it holds none.
  const theirs = (l, set) => real(l) && set.has(l.trim());
  const partial = (rem, add) => {
    const keep = add.filter((l) => theirs(l, other.added));
    if (!keep.length && !rem.some((l) => theirs(l, other.removed))) return null;
    return [...rem.filter((l) => !theirs(l, other.removed)), ...keep];
  };
  return Object.assign(whole, { partial });
}

// Split an outside change into the blocks nobody typed (`nobody(rem, add)` true) and the rest.
// Returns {mid, hit, rest}: `mid` is the text with only the nobody-blocks applied. `partial(rem,
// add)` may give the lines of a mixed block with only the nobody-part applied.
export function splitOutside(before, after, nobody, partial = null) {
  const a = splitLines(before);
  const b = splitLines(after);
  const { pairs } = diffLines(a, b);
  const out = [];
  let pi = 0;
  let pj = 0;
  let hit = 0;
  let rest = 0;
  for (const [i, j] of [...pairs, [a.length, b.length]]) {
    if (i > pi || j > pj) {
      const rem = a.slice(pi, i);
      const add = b.slice(pj, j);
      const part = nobody(rem, add) ? null : partial?.(rem, add);
      if (part) {
        out.push(...part);
        hit++;
        rest++;
      } else if (nobody(rem, add)) {
        out.push(...add);
        hit++;
      } else {
        out.push(...rem);
        rest++;
      }
    }
    if (i < a.length) out.push(a[i]);
    pi = i + 1;
    pj = j + 1;
  }
  return { mid: out.join('\n'), hit, rest };
}

function applyEdit(text, oldS, newS, all) {
  if (oldS === '' || oldS == null) return null;
  if (!text.includes(oldS)) return null;
  return all ? text.split(oldS).join(newS ?? '') : text.replace(oldS, () => newS ?? '');
}

// ---------- versions with token origins ----------
// A version is an array of lines: {text, toks: [{s, actor, step}]}.

function mkLine(text, actor, step) {
  return { text, toks: tokenize(text).map((s) => ({ s, actor, step })) };
}

// Apply one change. Returns {next, vol: {person, ai, unknown}} where vol counts characters of
// tokens removed plus tokens added (moves count once).
export function applyChange(cur, afterText, actor, step, pasted) {
  const vol = { person: 0, ai: 0, unknown: 0 };
  const after = splitLines(afterText);
  const { pairs } = diffLines(cur.map((l) => l.text), after);
  const next = new Array(after.length).fill(null);
  for (const [i, j] of pairs) next[j] = cur[i];

  // Hunks between matched lines.
  const hunks = [];
  let pi = 0;
  let pj = 0;
  for (const [i, j] of [...pairs, [cur.length, after.length]]) {
    if (i > pi || j > pj) hunks.push({ rem: range(pi, i), add: range(pj, j) });
    pi = i + 1;
    pj = j + 1;
  }

  // Moves: an unchanged line removed in one hunk and added in another (or the same).
  const removedByText = new Map();
  for (const h of hunks) for (const i of h.rem) {
    const t = cur[i].text;
    if (t.trim().length < 2) continue;
    if (!removedByText.has(t)) removedByText.set(t, []);
    removedByText.get(t).push(i);
  }
  const movedRem = new Set();
  for (const h of hunks) {
    h.add = h.add.filter((j) => {
      const list = removedByText.get(after[j]);
      if (!list || !list.length) return true;
      const i = list.shift();
      movedRem.add(i);
      next[j] = cur[i];
      const chars = cur[i].toks.reduce((s, t) => s + t.s.length, 0);
      vol[actor] += chars;
      return false;
    });
  }
  for (const h of hunks) h.rem = h.rem.filter((i) => !movedRem.has(i));

  for (const h of hunks) {
    const oldToks = h.rem.flatMap((i) => cur[i].toks);
    const newLines = h.add.map((j) => tokenize(after[j]));
    const flatNew = newLines.flat();
    const matchedOld = new Set();
    const originOf = new Array(flatNew.length).fill(null);
    if (oldToks.length && flatNew.length) {
      if (oldToks.length * flatNew.length <= PAIR_LIMIT) {
        const { pairs: tp } = diffLines(oldToks.map((t) => t.s), flatNew, PAIR_LIMIT);
        for (const [a, b] of tp) {
          matchedOld.add(a);
          originOf[b] = oldToks[a];
        }
      } else {
        // Very large block: compare line against line in order (approximation).
        let oi = 0;
        let nj = 0;
        const remLines = h.rem.map((i) => cur[i].toks);
        for (let k = 0; k < Math.min(remLines.length, newLines.length); k++) {
          const ot = remLines[k];
          const nt = newLines[k];
          if (ot.length * nt.length <= PAIR_LIMIT) {
            const { pairs: tp } = diffLines(ot.map((t) => t.s), nt, PAIR_LIMIT);
            for (const [a, b] of tp) {
              matchedOld.add(oi + a);
              originOf[nj + b] = ot[a];
            }
          }
          oi += ot.length;
          nj += nt.length;
        }
      }
    }
    oldToks.forEach((t, k) => {
      if (!matchedOld.has(k)) vol[actor] += t.s.length;
    });
    // Rebuild the added lines with origins; new tokens belong to `actor` unless pasted.
    let k = 0;
    h.add.forEach((j, li) => {
      const toks = newLines[li].map((s) => {
        const o = originOf[k++];
        return o ? o : { s, actor, step, fresh: true };
      });
      if (actor === 'ai' && pasted) markPasted(after[j], toks, pasted);
      for (const t of toks) {
        if (t.fresh) {
          vol[t.actor] += t.s.length;
          delete t.fresh;
        }
      }
      next[j] = { text: after[j], toks };
    });
  }
  return { next, vol };
}

function range(a, b) {
  const out = [];
  for (let i = a; i < b; i++) out.push(i);
  return out;
}

// Fresh AI tokens whose text the person had already typed or pasted: credit the person.
function markPasted(lineText, toks, pasted) {
  const fresh = toks.filter((t) => t.fresh);
  if (!fresh.length) return;
  if (squash(lineText).length >= PASTE_MIN && pasted(lineText)) {
    for (const t of fresh) t.actor = 'person';
    return;
  }
  // runs of consecutive fresh tokens
  let run = [];
  const flush = () => {
    const text = run.map((t) => t.s).join(' ');
    if (text.length >= PASTE_MIN && pasted(text, true)) for (const t of run) t.actor = 'person';
    run = [];
  };
  for (const t of toks) {
    if (t.fresh) run.push(t);
    else if (run.length) flush();
  }
  if (run.length) flush();
}

// ---------- tracker ----------
// Tracks one artifact file through the merged session stream.
export class FileTracker {
  // mac: optional function(rawContent) -> salted hash, the same hash the live hook records for the
  // file after each agent write. When set, each AI write step keeps {ref, mac} so finalize can
  // check the version rebuilt from the transcript against what the hook committed live.
  // other: {added, removed} lines that commits by other authors brought into this file.
  constructor(absPath, { kind = 'doc', parentContent, mac = null, other = null } = {}) {
    this.path = absPath;
    this.kind = kind;
    Object.defineProperty(this, 'mac', { value: mac, enumerable: false });
    this.other = other ? { added: new Set(other.added), removed: new Set(other.removed) } : null;
    const others = fromOthers(this.other);
    Object.defineProperty(this, 'nobody', { value: (rem, add) => (others(rem, add) ? 'other' : formattingOnly(rem, add) ? 'format' : null), enumerable: false });
    Object.defineProperty(this, 'partial', {
      value: (rem, add) => {
        const o = others.partial(rem, add);
        if (o) return { lines: o, why: 'other' };
        const f = formattingPartial(rem, add);
        return f ? { lines: f, why: 'format' } : null;
      },
      enumerable: false,
    });
    this.raw = undefined; // last known raw content (undefined = never seen, null = lost track)
    this.baseline = undefined; // normalized content before the first recorded change
    this.steps = []; // {actor, t, after (normalized), event, outside?}
    this.dirty = false; // an AI shell command may have written the file since we last knew it
    this.dirtyTurn = null;
    this.turn = 0; // counts person messages
    this.lostReason = null;
    if (parentContent !== undefined) {
      this.raw = parentContent;
      this.baseline = norm(parentContent);
    }
  }

  personTurn() {
    this.turn++;
  }

  // Who changed the file in a gap we did not see.
  gapActor() {
    if (this.dirty || this.lostReason === 'shell') return this.dirtyTurn === this.turn ? 'ai' : 'unknown';
    return this.raw === null ? 'unknown' : 'person';
  }

  // Content observed from the file itself (Read result, pre-edit originalFile, snapshot, final).
  // by (working-tree checkpoints, checkpoint.mjs): 'person' when the change is known to have been
  // made between an agent's Stop and the person's next prompt, so it is the person's even as the
  // first recorded change of a commit's file; 'unknown' when it is credited to nobody.
  observe(rawContent, t, event = null, { final = false, by = null } = {}) {
    if (rawContent === undefined) return;
    const n = norm(rawContent ?? '');
    if (this.raw === undefined) {
      this.raw = rawContent ?? '';
      if (this.baseline === undefined) this.baseline = n;
      if (!final) return;
    }
    const k = this.raw === null ? null : norm(this.raw);
    if (k !== n) {
      let actor = by === 'unknown' ? 'unknown' : this.gapActor();
      if (this.kind === 'commit' && this.steps.length === 0 && !(by === 'person' && actor === 'person')) actor = 'unknown'; // may predate the window
      // Blocks nobody typed (a formatter's layout, another author's commit) are split off into a
      // step of their own, credited to nobody; only the rest stays the person's.
      let whole = true;
      if (actor === 'person' && k !== null) {
        const why = new Set();
        const sp = splitOutside(k, n, (rem, add) => {
          const w = this.nobody(rem, add);
          if (w) why.add(w);
          return !!w;
        }, (rem, add) => {
          const part = this.partial(rem, add);
          if (part) why.add(part.why);
          return part?.lines;
        });
        if (sp.hit) {
          this.steps.push({ actor: 'unknown', t, after: sp.rest ? sp.mid : n, event, outside: true, nobody: [...why].sort().join('+') });
          whole = sp.rest > 0;
        }
      }
      if (whole) this.steps.push({ actor, t, after: n, event, outside: true, ...(by === 'person' && actor === 'person' ? { checkpoint: true } : {}) });
    }
    this.raw = rawContent ?? '';
    this.clean();
  }

  clean() {
    this.dirty = false;
    this.dirtyTurn = null;
    this.lostReason = null;
  }

  // A Write/Edit/MultiEdit tool call by the AI that succeeded.
  aiWrite(use, result, t, event) {
    // originalFile is null both for a new file (Write type "create") and when Claude Code did not
    // record it (common on Edit of larger files), so null only means "new file" for a create.
    if (result && typeof result.originalFile === 'string') this.observe(result.originalFile, t);
    else if (use.name === 'Write' && result?.type === 'create') {
      if (this.raw === undefined) {
        this.raw = '';
        if (this.baseline === undefined) this.baseline = '';
      } else this.observe('', t);
    }
    let after = null;
    const inp = use.input || {};
    const cur = this.raw === undefined || this.raw === null ? null : this.raw;
    if (use.name === 'Write') after = inp.content ?? '';
    else if (use.name === 'Edit') after = cur === null ? null : applyEdit(cur, inp.old_string, inp.new_string, inp.replace_all);
    else if (use.name === 'MultiEdit') {
      after = cur;
      for (const e of inp.edits || []) {
        if (after === null) break;
        after = applyEdit(after, e.old_string, e.new_string, e.replace_all);
      }
    }
    if (after === null) this.lose();
    else this.aiStep(after, t, event, use.id);
  }

  // An edit through Nimbalyst's wiki tool: text replacements, or the page body replaced (the
  // frontmatter is kept). The tool may also normalize the file as it saves, so the rebuilt version
  // is not exact: any difference seen next is the AI's in this turn and unknown after it, never
  // the person's. No live-record check (the live hook does not record wiki edits).
  wikiWrite(use, t, event) {
    const inp = use.input || {};
    const cur = typeof this.raw === 'string' ? this.raw : null;
    let after = cur;
    if (typeof inp.content === 'string' && inp.content) {
      const fm = cur?.match(/^---\n[\s\S]*?\n---\n/)?.[0] ?? '';
      after = cur === null ? null : fm + inp.content;
    }
    for (const rp of Array.isArray(inp.replacements) ? inp.replacements : []) {
      if (after === null) break;
      after = applyEdit(after, rp?.oldText, rp?.newText, false);
    }
    if (after === null) this.lose();
    else this.aiStep(after, t, event);
    this.markDirty();
  }

  // Lost track: an edit did not apply to the content we knew, so something changed unseen.
  lose() {
    if (this.raw !== null) this.lostReason = this.dirty ? 'shell' : 'mismatch';
    else if (this.dirty && this.lostReason !== 'mismatch') this.lostReason = 'shell';
    if (this.lostReason === 'shell' && this.dirtyTurn === null) this.dirtyTurn = this.turn;
    this.raw = null;
    this.dirty = false;
  }

  aiStep(afterRaw, t, event, ref = null) {
    if (this.baseline === undefined) this.baseline = this.raw ? norm(this.raw) : '';
    // (After lost track, a full write resyncs; the unseen gap is folded into this AI step.)
    const step = { actor: 'ai', t, after: norm(afterRaw), event };
    if (ref && this.mac) {
      step.ref = ref;
      step.mac = this.mac(afterRaw);
    }
    this.steps.push(step);
    this.raw = afterRaw;
    this.clean();
  }

  // An AI shell command that writes this file. `content` is the new content when the command
  // makes it computable (cat > f <<EOF), else null.
  shellWrite({ content = null, append = false } = {}, t, event) {
    if (content !== null) {
      if (!append) return this.aiStep(content, t, event);
      if (typeof this.raw === 'string') return this.aiStep(this.raw + content, t, event);
    }
    this.markDirty();
  }

  // An AI shell command that may have written this file (a script we cannot read).
  markDirty() {
    if (!this.dirty) this.dirtyTurn = this.turn;
    this.dirty = true;
  }

  // Compatibility with 0.1 callers.
  bashMention() {
    this.markDirty();
  }
}

// Version-hash check (CONTRACT.md "Versions checked against the live record").
// fileRecs: Map tool_use id -> salted hash of the file the hook committed after that write.
// Each AI write step rebuilt from the transcript is compared with its live record:
//   equal -> verified; different -> unverified; no live record for that id -> unchecked
//   (a producing session's missing record is already caught by the live check).
// After an unverified step the transcript no longer describes the file reliably, so a later
// change seen outside the agent is not credited to the person: it becomes unknown, until the
// next verified AI write. An unverified AI step keeps its AI attribution, so a mismatch can
// never raise the person's share.
export function verifyVersions(tracker, fileRecs) {
  const out = { checked: 0, verified: 0, unverified: 0 };
  let suspect = false;
  for (const st of tracker.steps) {
    if (st.ref && st.mac) {
      const live = fileRecs.get(st.ref);
      if (live === undefined) continue;
      out.checked++;
      if (live === st.mac) {
        out.verified++;
        st.verified = true;
        suspect = false;
      } else {
        out.unverified++;
        st.verified = false;
        suspect = true;
      }
    } else if (suspect && st.outside && st.actor === 'person') {
      st.actor = 'unknown';
      st.unverifiedBase = true;
    }
  }
  return out;
}

// The tracker's current version as runs of text by who wrote them: [{actor, text}], actor
// 'person', 'ai' or 'unknown' (text from before the first recorded change). Used when a local file
// is imported into an app, so the imported text keeps the credit it had in the file
// (December 17, 2026).
export function versionRuns(tracker) {
  if (!tracker || tracker.baseline === undefined) return [];
  let cur = splitLines(tracker.baseline).map((text) => mkLine(text, 'unknown', -1));
  tracker.steps.forEach((st, idx) => {
    cur = applyChange(cur, st.after, st.actor, idx, null).next;
  });
  const runs = [];
  for (const line of cur) {
    for (const tk of line.toks) {
      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun.actor === tk.actor) lastRun.text += ' ' + tk.s;
      else runs.push({ actor: tk.actor, text: tk.s });
    }
  }
  return runs;
}

// personPool: [{t (ms), text}] person messages, used to credit pasted text.
// scopeFromParent: for commits, the parent version text; scope = text the commit adds.
export function measureFile(tracker, finalRaw, personPool, { scopeFromParent } = {}) {
  const pool = personPool.map((m) => ({ t: m.t, text: squash(m.text), loose: squash(m.text.replace(/[^\p{L}\p{N}_]+/gu, ' ')) }));
  const pastedAt = (t) => (text, loose) => {
    const l = loose ? squash(text.replace(/[^\p{L}\p{N}_]+/gu, ' ')) : squash(text);
    if (l.length < (loose ? PASTE_MIN - 5 : PASTE_MIN)) return false;
    return pool.some((m) => (t === undefined || m.t <= t) && (loose ? m.loose : m.text).includes(l));
  };

  const baseline = tracker.baseline ?? '';
  let cur = splitLines(baseline).map((text) => mkLine(text, 'unknown', -1));
  const stepVolumes = [];
  tracker.steps.forEach((st, idx) => {
    const { next, vol } = applyChange(cur, st.after, st.actor, idx, st.actor === 'ai' ? pastedAt(st.t) : null);
    stepVolumes.push(vol);
    cur = next;
  });

  // Doc that existed before the first recorded change: the pre-existing text is the first version.
  const preexisting = tracker.kind === 'doc' && baseline !== '';
  const v0 = preexisting ? -1 : 0;

  let scope = cur.map((_, i) => i);
  if (scopeFromParent !== undefined) {
    const parentLines = splitLines(norm(scopeFromParent));
    const { pairs } = diffLines(parentLines, cur.map((l) => l.text));
    const kept = new Set(pairs.map((p) => p[1]));
    scope = scope.filter((i) => !kept.has(i));
  }

  const drafting = { person: 0, ai: 0, unknown: 0 };
  const anyTime = pastedAt(undefined);
  for (const i of scope) {
    const line = cur[i];
    const baselinePasted = preexisting && anyTime(line.text);
    for (const tk of line.toks) {
      if (tk.step > v0) continue;
      if (tk.step === -1) {
        if (scopeFromParent !== undefined) continue; // pre-existing code is not part of the commit
        drafting[baselinePasted ? 'person' : 'unknown'] += tk.s.length;
      } else drafting[tk.actor] += tk.s.length;
    }
  }
  const editing = { person: 0, ai: 0, unknown: 0 };
  stepVolumes.forEach((v, idx) => {
    if (idx <= v0) return;
    editing.person += v.person;
    editing.ai += v.ai;
    editing.unknown += v.unknown;
  });

  return {
    drafting,
    editing,
    steps: tracker.steps.length,
    outsideSteps: tracker.steps.filter((s) => s.outside).map((s) => ({ actor: s.actor, t: s.t, ...(s.nobody ? { nobody: s.nobody } : {}) })),
    checkpoint: tracker.steps.reduce((sum, s, idx) => (s.checkpoint ? sum + stepVolumes[idx].person : sum), 0),
    nobody: tracker.steps.reduce((acc, s, idx) => (s.nobody ? { ...acc, [s.nobody]: (acc[s.nobody] || 0) + stepVolumes[idx].unknown } : acc), {}),
    firstVersion: preexisting ? 'pre-existing file' : 'first recorded write',
  };
}

export function addMeasures(list) {
  const sum = { drafting: { person: 0, ai: 0, unknown: 0 }, editing: { person: 0, ai: 0, unknown: 0 } };
  for (const m of list) {
    for (const k of ['drafting', 'editing']) for (const w of ['person', 'ai', 'unknown']) sum[k][w] += m[k][w];
  }
  return sum;
}
