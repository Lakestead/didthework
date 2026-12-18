// Writing for an artifact in an outside app whose versions cannot be rebuilt (Google Docs, Sheets,
// Slides, Microsoft 365 files). Edits there are made by position, so instead of replaying versions
// this asks, for each word of the final text, where it came from (decided by Karl Wirth, November
// 28, 2026: "From the agent's own edits"):
//
//   person   the person typed it in a message before an agent call inserted it (dictated), or it
//            appeared in the app between two of the agent's reads with no agent change between
//            them (a hand edit), or it was added after the agent's last read of the artifact with
//            no agent change since (a hand edit at the end);
//   ai       an agent connector call that created or changed the artifact (or the doc it was
//            copied from) carried it in its input, and the person had not typed it first;
//   unknown  anything else: text copied in from a doc whose origin is not in the record, text
//            written by another person or another tool, text the agent inserted by position
//            without carrying it (a duplicate of a range, for example).
//
// Matching works on word tokens (measures.mjs tokenize), compared without case. A final token is matched when it lies in
// a run of NGRAM tokens that also appears in a source; a source shorter than NGRAM tokens matches
// only as a whole run, and only when it has at least SHORT_MIN characters, so single common words
// such as "the" are never matched by themselves. Characters are counted as the token lengths, so
// whitespace is not counted (as in measures.mjs).
//
// The result feeds Drafting (who wrote the text that is there now). Editing cannot be told apart
// here, so it is left unmeasured. When less than TRACE_MIN of the characters can be traced, the
// share would rest on too little, so Writing stays n/a (never guessed).

import { tokenize, diffLines } from './measures.mjs';

export const NGRAM = 5;
export const SHORT_MIN = 8;
export const TRACE_MIN = 0.5;
// Short dictated facts ("its 34 farnsworth, update"): runs of 1 to NGRAM-1 words the person was
// the first to write anywhere in the record (no earlier AI reply, agent edit or read of the doc
// had them, compared without case) and that the agent then put in the doc. A one-word run counts
// only with a digit ("34", "$8,000"); a single plain word is usually the person naming the task
// ("agreement"), not dictating text. A longer run needs FACT_RUN_MIN letters and digits. Each
// fact is credited once, at its first place in the doc, so a phrase the AI repeats is not.
export const FACT_RUN_MIN = 4;

const gramKey = (toks, i, n) => toks.slice(i, i + n).join('\u0001');

// Index a list of sources ({t, text}) by n-gram -> earliest time, plus short sources as whole runs.
function indexSources(sources) {
  const grams = new Map();
  const shorts = [];
  for (const s of sources) {
    const toks = tokenize(String(s.text || '')).map((x) => x.toLowerCase());
    const t = Number.isFinite(s.t) ? s.t : -Infinity;
    if (toks.length >= NGRAM) {
      for (let i = 0; i + NGRAM <= toks.length; i++) {
        const k = gramKey(toks, i, NGRAM);
        if (!grams.has(k) || grams.get(k) > t) grams.set(k, t);
      }
    } else if (toks.length && toks.join('').length >= SHORT_MIN) shorts.push({ toks, t });
  }
  return { grams, shorts };
}

// For each final token, the earliest time a source carried it (Infinity when none did).
function coverage(finalToks, index) {
  const at = new Array(finalToks.length).fill(Infinity);
  const mark = (i, n, t) => {
    for (let k = i; k < i + n; k++) if (t < at[k]) at[k] = t;
  };
  for (let i = 0; i + NGRAM <= finalToks.length; i++) {
    const t = index.grams.get(gramKey(finalToks, i, NGRAM));
    if (t !== undefined) mark(i, NGRAM, t);
  }
  for (const { toks, t } of index.shorts) {
    const n = toks.length;
    for (let i = 0; i + n <= finalToks.length; i++) {
      let ok = true;
      for (let k = 0; k < n && ok; k++) ok = finalToks[i + k] === toks[k];
      if (ok) mark(i, n, t);
    }
  }
  return at;
}

// Tokens of `after` that are not in `before` (by an in-order token diff).
export function addedTokens(before, after) {
  const a = tokenize(before);
  const b = tokenize(after);
  const { pairs } = diffLines(a, b);
  const kept = new Set(pairs.map((p) => p[1]));
  const out = [];
  let run = [];
  b.forEach((tok, j) => {
    if (kept.has(j)) {
      if (run.length) out.push(run.join(' '));
      run = [];
    } else run.push(tok);
  });
  if (run.length) out.push(run.join(' '));
  return out;
}

// Comments a read of an outside document carries, removed (December 17, 2026). workspace-mcp's
// markdown read puts anchored comments as footnotes ("[^c1]" after the words and "[^c1]: **Name**:
// text" at the end, replies indented under it) and the rest in a "## Comments" section at the end.
export function stripComments(text) {
  const lines = String(text ?? '').split('\n');
  const out = [];
  let inNote = false;
  for (const line of lines) {
    if (/^#{1,3} Comments\s*$/.test(line)) break;
    if (/^\[\^c\d+\]:/.test(line)) {
      inNote = true;
      continue;
    }
    // Any indented line under a footnote belongs to it (its replies, a wrapped line).
    if (inNote && /^\s{2,}\S/.test(line)) continue;
    inNote = false;
    out.push(line.replace(/\[\^c\d+\]/g, ''));
  }
  return out.join('\n').replace(/\n+$/, '');
}

// A read in a loose form, so reads by different connectors (markdown and plain text) can be
// compared: markdown marks, table rules and pipes, list markers and link targets are dropped,
// spaces are folded and empty lines removed.
export function looseText(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) =>
      l
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/, '')
        .replace(/\|/g, ' ')
        .replace(/^\s*#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*([-*+•◦▪]|\d{1,3}[.)])\s+/, '')
        .replace(/(\*\*|__|~~|`)/g, '')
        .replace(/[\t  ]+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
}

const isWordTok = (tok) => /[\p{L}\p{N}]/u.test(tok);
export const wordCount = (s) => tokenize(String(s ?? '')).filter(isWordTok).length;
export const wordChars = (s) => tokenize(String(s ?? '')).filter(isWordTok).join('').length;

// Could a person have typed `words` words in `elapsedMs`? Text that appears faster than about
// TYPING_WPM words a minute was pasted or written by something else, and counts for nobody
// (decided by Karl Wirth, December 17, 2026). TYPING_SLACK words are always allowed, so a short
// fix between two quick reads is never refused; an unknown time allows anything.
export const TYPING_WPM = 120;
export const TYPING_SLACK = 10;
export function typedInTime(words, elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return true;
  return words <= TYPING_SLACK + (TYPING_WPM * elapsedMs) / 60000;
}

// finalText: the exported text (normalized). inserts: [{t, text}] strings carried by the agent's
// connector calls that created or changed the artifact. persons: [{t, text}] the person's messages.
// handAdds: [text] added in hand edits seen between reads. lastRead: {text, clean} the agent's last
// read of the artifact and whether no agent call that may change it ran after that read.
// -> {drafting: {person, ai, unknown}, traced, total, measured, reason}
const lower = (toks) => toks.map((x) => x.toLowerCase());
const isWord = (tok) => /[\p{L}\p{N}]/u.test(tok);

function factOk(gram) {
  const words = gram.filter(isWord);
  if (!words.length || !isWord(gram[0]) || !isWord(gram[gram.length - 1])) return false;
  const chars = words.join('').length;
  if (words.length === 1) return /\p{N}/u.test(words[0]);
  return chars >= FACT_RUN_MIN;
}

// Runs (1 to NGRAM-1 words, lower case) the person wrote first: gram -> time of that message.
export function introducedFacts(persons, others) {
  const first = new Map();
  for (const o of others) {
    const toks = lower(tokenize(String(o.text || '')));
    const t = Number.isFinite(o.t) ? o.t : -Infinity;
    for (let n = 1; n < NGRAM; n++) {
      for (let i = 0; i + n <= toks.length; i++) {
        const k = gramKey(toks, i, n);
        if (!first.has(k) || first.get(k) > t) first.set(k, t);
      }
    }
  }
  const facts = new Map();
  for (const p of persons) {
    const toks = lower(tokenize(String(p.text || '')));
    const t = Number.isFinite(p.t) ? p.t : Infinity;
    for (let n = 1; n < NGRAM; n++) {
      for (let i = 0; i + n <= toks.length; i++) {
        const gram = toks.slice(i, i + n);
        if (!factOk(gram)) continue;
        const k = gramKey(gram, 0, n);
        if (first.has(k) && first.get(k) <= t) continue;
        if (!facts.has(k) || facts.get(k) > t) facts.set(k, t);
      }
    }
  }
  return facts;
}

// afterLastReadOk: false when the text added after the last read cannot be the person's (it
// appeared faster than anyone types, or another account saved the document since; dtw.mjs
// lastReadAddsOk).
// The "## Slide <n>" line office.mjs puts before each slide of a .pptx is layout, so it is
// credited to nobody (plugin 0.26.0). It is taken out of every text attributeApp compares, as a
// line and as a run of tokens ("# # Slide 2").
export function dropSlideHeads(s) {
  return String(s ?? '').replace(/(^|\s)#\s?#\s+Slide\s+\d+(?=\s|$)/g, '$1');
}

export function attributeApp({ finalText, inserts = [], persons = [], handAdds = [], lastRead = null, others = [], afterLastReadOk = true }) {
  const finalToks = tokenize(String(finalText || ''));
  const finalLowAll = finalToks.map((x) => x.toLowerCase());
  const total = finalToks.reduce((s, x) => s + x.length, 0);
  const handSources = handAdds.map((text) => ({ t: -Infinity, text }));
  if (afterLastReadOk && lastRead?.clean && typeof lastRead.text === 'string') {
    for (const text of addedTokens(lastRead.text, String(finalText || ''))) handSources.push({ t: -Infinity, text });
  }
  // Compared without case: people often type in lower case what the doc capitalizes.
  const aiAt = coverage(finalLowAll, indexSources(inserts));
  const personAt = coverage(finalLowAll, indexSources(persons));
  const handAt = coverage(finalLowAll, indexSources(handSources));
  // Short facts the person dictated: a run the person wrote first that the agent carried in.
  const facts = introducedFacts(persons, others.length ? others : inserts);
  const finalLow = lower(finalToks);
  const dictated = new Array(finalToks.length).fill(false);
  const used = new Set();
  if (facts.size) {
    for (let n = NGRAM - 1; n >= 1; n--) {
      for (let s = 0; s + n <= finalLow.length; s++) {
        const key = gramKey(finalLow, s, n);
        const t = facts.get(key);
        if (t === undefined || used.has(key)) continue;
        let carried = true;
        for (let k = s; k < s + n && carried; k++) carried = aiAt[k] !== Infinity && aiAt[k] >= t && !dictated[k];
        if (!carried) continue;
        for (let k = s; k < s + n; k++) dictated[k] = true;
        used.add(key);
      }
    }
  }
  const drafting = { person: 0, ai: 0, unknown: 0 };
  finalToks.forEach((tok, i) => {
    const len = tok.length;
    let who = 'unknown';
    if (handAt[i] !== Infinity) who = 'person';
    else if (aiAt[i] !== Infinity) who = personAt[i] <= aiAt[i] || dictated[i] ? 'person' : 'ai';
    else if (personAt[i] !== Infinity) who = 'person';
    drafting[who] += len;
  });
  const traced = drafting.person + drafting.ai;
  const measured = total > 0 && traced >= TRACE_MIN * total;
  const reason = measured ? '' : total === 0 ? 'the text is empty' : `only ${Math.round((100 * traced) / total)}% of the text can be traced to the agent or the person`;
  return { drafting, traced, total, measured, reason };
}

// A connector write that carries the whole document (an upload of its full text, the usual way to
// change a Word file in OneDrive or SharePoint) repeats the text the agent had just read. Only the
// tokens it added beyond the agent's latest read before it count as the agent's; text that was
// already in the document stays as the rest of the record shows it, or unknown (decided by Karl
// Wirth, December 17, 2026). A write counts as a whole-document write when at least
// WHOLE_DOC_SHARE of its NGRAM-word runs were in that read; any other write (an insert, a
// replacement) is the agent's in full, as before.
export const WHOLE_DOC_SHARE = 0.5;
export function ownInsert(readText, s) {
  if (typeof readText !== 'string' || !readText) return [s];
  const st = lower(tokenize(String(s)));
  if (st.length < NGRAM) return [s];
  const rt = lower(tokenize(readText));
  const grams = new Set();
  for (let i = 0; i + NGRAM <= rt.length; i++) grams.add(gramKey(rt, i, NGRAM));
  let hit = 0;
  const n = st.length - NGRAM + 1;
  for (let i = 0; i < n; i++) if (grams.has(gramKey(st, i, NGRAM))) hit++;
  if (hit < WHOLE_DOC_SHARE * n) return [s];
  return addedTokens(readText, String(s));
}

// The strings an agent call carried into the artifact: every string in its input except ids,
// metadata (name, folder, sharing) and the text it looked for or replaced (find_text, old_text,
// search, match), which is already in the document.
// Keys are compared in snake_case, so camelCase inputs (findText, containsText, sourceFormat from
// Google's own servers) are read the same way (December 17, 2026). A path or a format names a
// file, not text in the document.
const SKIP_KEY = /^((find|search|old|match|contains|range|location|style|named_style|font|url|link|uri|mime|share|permission|folder|layout|predefined_layout)(_.*)?|.*mime.*|type|op|operation_type|kind|index|start|end|start_index|end_index|color|user_google_email|.*_?id|ids|parents|name|title|new_name|new_title|trashed|starred|role|email|action|mode|(file_|local_)?path|source_format|value_input_option|export_format|format)$/i;
const skipKey = (key) => SKIP_KEY.test(snakeKey(key));
const snakeKey = (k) => String(k).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
export function insertStrings(input) {
  const out = [];
  const walk = (v, key) => {
    if (typeof v === 'string') {
      if (!skipKey(key) && /[\p{L}\p{N}]/u.test(v)) out.push(v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, key);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, skipKey(key) && key !== '' ? key : k);
  };
  walk(input ?? {}, '');
  return out;
}
