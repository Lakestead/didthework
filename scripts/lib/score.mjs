// Contract arithmetic, normalization and score-line handling.
// Everything here must match CONTRACT.md exactly; the site recomputes the same numbers.

import { createHash } from 'node:crypto';

export const THINKING = ['direction', 'insights', 'questions'];
export const DOING = ['research', 'drafting', 'editing'];

// Band from share (person / (person + ai)): >=0.90 -> 5, >=0.70 -> 4, >=0.50 -> 3, >=0.30 -> 2,
// >=0.10 -> 1, else 0. Compared as p*100 >= k*total so float division never moves a boundary
// (same arithmetic as site/src/score.js). Null when there is nothing to split.
export function scoreFrom(person, ai) {
  const p = Number(person);
  const a = Number(ai);
  if (!Number.isFinite(p) || !Number.isFinite(a) || p < 0 || a < 0) return null;
  const total = p + a;
  if (!(total > 0)) return null;
  const x = p * 100;
  if (x >= 90 * total) return 5;
  if (x >= 70 * total) return 4;
  if (x >= 50 * total) return 3;
  if (x >= 30 * total) return 2;
  if (x >= 10 * total) return 1;
  return 0;
}

// Round half up (2.5 -> 3, 3.5 -> 4).
export function roundHalfUp(x) {
  return Math.floor(x + 0.5);
}

// Mean of non-null scores, rounded half up with exact integer math: floor((2*sum + n) / (2n)).
function meanRounded(values) {
  const v = values.filter((x) => x !== null && x !== undefined);
  if (!v.length) return null;
  const sum = v.reduce((s, x) => s + x, 0);
  return Math.floor((2 * sum + v.length) / (2 * v.length));
}

// Editing needs a minimum size (December 17, 2026, Karl Wirth): below EDITING_FLOOR edited
// characters, person and AI together, it is null (shown "n/a") and leaves the Writing or Building
// average, because a change of a few characters was deciding the score (a formatter's seven
// punctuation marks scored 5). A measure above 1,000 is sent scaled to 1,000, so the floor is
// always tested on a true total. Same rule as site/src/score.js editingScore.
export const EDITING_FLOOR = 100;

// items: [{category, by, weight}], measures: {research:{person,ai}, drafting:{...}, editing:{...}}
export function computeScores(items, measures) {
  const out = {};
  for (const cat of THINKING) {
    const its = (items || []).filter((i) => i.category === cat);
    if (!its.length) {
      out[cat] = null;
      continue;
    }
    let p = 0;
    let a = 0;
    for (const i of its) {
      if (i.by === 'person') p += i.weight;
      else a += i.weight;
    }
    out[cat] = scoreFrom(p, a);
  }
  for (const cat of DOING) {
    const m = (measures || {})[cat] || {};
    out[cat] = cat === 'editing' && (Number(m.person) || 0) + (Number(m.ai) || 0) < EDITING_FLOOR ? null : scoreFrom(m.person, m.ai);
  }
  return {
    thinking: meanRounded(THINKING.map((c) => out[c])),
    // Writing/Building needs measured drafting; research alone is too few facts to stand for it (Nov 16, 2026).
    doing: out.drafting == null ? null : meanRounded(DOING.map((c) => out[c])),
    ...out,
  };
}

// What the site is sent for one measure (December 7, 2026, Karl Wirth). The site needs only the
// person's share and the AI's share, and the exact character counts say how long the work is, so
// a measure whose total is above 1,000 is sent scaled to a total of exactly 1,000: the person's
// part rounded to the nearest whole number (half up, in integer math), the AI's part the rest,
// and a side that was not zero never becomes zero. A total of 1,000 or less is sent as it is.
// The plugin computes its own scores from these same numbers (computeRun), so they are always
// the scores the site computes.
export const MEASURE_SCALE = 1000;
export function scaleMeasure(m) {
  const n = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const person = n(m?.person);
  const ai = n(m?.ai);
  const total = person + ai;
  if (total <= MEASURE_SCALE) return { person, ai };
  let p = Math.floor((2 * person * MEASURE_SCALE + total) / (2 * total));
  if (person > 0 && p === 0) p = 1;
  if (ai > 0 && p === MEASURE_SCALE) p = MEASURE_SCALE - 1;
  return { person: p, ai: MEASURE_SCALE - p };
}

export function scaleMeasures(measures) {
  return Object.fromEntries(DOING.map((c) => [c, scaleMeasure((measures || {})[c])]));
}

// Understanding from the evidence level (0 to 3) of each key claim: share of the possible points,
// banded 90/70/50/30 -> 5/4/3/2, any evidence at all -> 1. Null (shown "n/a", read as "not shown
// in the record") when there are no key claims or no evidence: silence is never scored as low.
// Same integer arithmetic as site/src/score.js understandingScore.
export function understandingScore(levels) {
  if (!Array.isArray(levels) || !levels.length) return null;
  if (!levels.every((l) => Number.isInteger(l) && l >= 0 && l <= 3)) return null;
  const points = levels.reduce((s, l) => s + l, 0);
  if (!points) return null;
  const max = 3 * levels.length;
  const x = points * 100;
  if (x >= 90 * max) return 5;
  if (x >= 70 * max) return 4;
  if (x >= 50 * max) return 3;
  if (x >= 30 * max) return 2;
  return 1;
}

// " · Understanding N" for the score line. Stamps made before the Understanding score have no
// `understanding` key at all and keep their old line.
function understandingPart(scores) {
  return scores && scores.understanding !== undefined ? ` · Understanding ${fmt(scores.understanding)}` : '';
}

export function fmt(n) {
  return n === null || n === undefined ? 'n/a' : String(n);
}

export function secondLabel(kind) {
  return kind === 'commit' ? 'Building' : 'Writing';
}

// "4 rounds, 2 key"; same wording as site/src/score.js roundsText.
export function roundsText(counts) {
  if (!counts || !Number.isInteger(counts.rounds)) return '';
  const key = Number.isInteger(counts.key_rounds) ? counts.key_rounds : 0;
  return `${counts.rounds} ${counts.rounds === 1 ? 'round' : 'rounds'}, ${key} key`;
}

// v2 (November 16, 2026): name and status after the brand, e.g.
//   didthework · Karl Wirth · Thinking 4 · Writing 1 · Not signed · 16 rounds, 12 key · <url>
// Same format as site/src/score.js scoreLine; name and status are optional (v1 lines have neither).
// Since November 27, 2026 (signed mark) the line holds only what the signed statement holds, then
// the /v# proof link; `counts` is accepted and ignored. Same format as site/src/score.js.
export function scoreLine(scores, url, kind = 'doc', counts = null, { name = '', status = '' } = {}) {
  return `didthework${name ? ` · ${name}` : ''} · Thinking ${fmt(scores.thinking)} · ${secondLabel(kind)} ${fmt(scores.doing)}${understandingPart(scores)}${status ? ` · ${status}` : ''} · ${url}`;
}

// Two lines: Did-The-Work: <name · scores · status>, then Did-The-Work-Proof: <link>.
export function trailer(scores, url, counts = null, { name = '', status = '' } = {}) {
  return `Did-The-Work: ${name ? `${name} · ` : ''}Thinking ${fmt(scores.thinking)} · Building ${fmt(scores.doing)}${understandingPart(scores)}${status ? ` · ${status}` : ''}\nDid-The-Work-Proof: ${url}`;
}

export function statusWord(status) {
  return { sketch: 'Sketch', draft: 'Draft', final: 'Final' }[status] || 'Not signed';
}

// ---- Normalization for artifact_hash (docs) ----
// UTF-8, CRLF -> LF, strip trailing whitespace on each line, remove stamp lines, trim leading and
// trailing blank lines, then SHA-256 hex.
// Stamp lines (December 7, 2026, Karl Wirth). Until now any line that started with "didthework · "
// or "<!-- didthework" was dropped, so text hidden after those words was never hashed and a reader
// still saw "the same document". Now a line is dropped only when the whole line is one the plugin
// itself writes, is at most 2,000 characters, and has nothing after it but spaces:
//   1. the score line, in every form it has had: an optional name, Thinking, Writing or Building,
//      an optional Understanding, an optional status, the round counts of older lines, and at the
//      end a didthework.com link (/v#<statement>.<signature> or the older /s/<id>);
//   2. that score line inside an HTML comment, or the bare comment "<!-- didthework -->" with at
//      most a version and an id;
//   3. the placed mark as text, Markdown or Slack ("Karl Wirth · didthework: Thinking 2/5, ...");
//   4. a line holding only a didthework.com /v# or /s/ link.
// A line that only starts like one of these is kept and hashed. The patterns are built exactly as
// in site/src/normalize.js (normalizeArtifact), and a test compares the two on the same lines.
const N = '(?:[0-5]|n/a)';
const N5 = '(?:[0-5]/5|n/a)';
const NAME = '[^\\u00b7<>\\u0000-\\u001f\\u007f]';
const LINK = 'https://didthework\\.com/(?:v#[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{86}|s/[0-9A-Za-z]{6,12})';
const SCORE = 'didthework(?: \\u00b7 ' + NAME + '{1,60})? \\u00b7 Thinking ' + N + ' \\u00b7 (?:Writing|Building) ' + N + '(?: \\u00b7 Understanding ' + N + ')?(?: \\u00b7 (?:Not signed|Sketch|Draft|Final))?(?: \\u00b7 \\d{1,7} rounds?, \\d{1,7} key)? \\u00b7 ' + LINK;
export const STAMP_LINES = [
  new RegExp('^' + SCORE + '\\s*$'),
  new RegExp('^<' + '!-- (?:' + SCORE + '|didthework(?: v\\d{1,3})?(?: (?:id=)?[0-9A-Za-z]{1,12})?) --' + '>\\s*$'),
  new RegExp('^(?:Signed: )?(?:' + NAME + '{1,62} \\u00b7 )?(?:didthework|\\[didthework\\]\\(' + LINK + '\\)|<' + LINK + '\\|didthework>): Thinking ' + N5 + ', (?:Writing|Building) ' + N5 + '(?:, Understanding ' + N5 + ')?(?: \\u00b7 (?:Sketch|Draft|Final))?\\s*$'),
  new RegExp('^\\s*(?:' + LINK + '|<' + LINK + '>)\\s*$'),
];
export const STAMP_LINE_MAX = 2000;
export function isScoreLine(line) {
  return line.length <= STAMP_LINE_MAX && STAMP_LINES.some((re) => re.test(line));
}

export function normalizeArtifact(text) {
  // The score-line test runs on the raw line, before trailing whitespace is stripped; same order
  // as site/src/normalize.js.
  const lines = String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !isScoreLine(l))
    .map((l) => l.replace(/\s+$/, ''));
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start++;
  while (end > start && lines[end - 1] === '') end--;
  return lines.slice(start, end).join('\n');
}

// The loose form of a document (November 27, 2026), for the reader's paste check: text copied
// out of a formatted document (a Google Doc in the browser, Word) loses blank lines and list
// bullets and turns soft line breaks into new lines, so it rarely matches the strict hash. After
// the strict normalization: soft breaks become line breaks; runs of spaces, tabs and no-break
// spaces become one space; each line is trimmed and loses a leading list marker (-, *, a bullet
// character, or 1. / 1)); blank lines are dropped.
// Same as site/src/normalize.js looseArtifact.
export function looseArtifact(text) {
  return normalizeArtifact(String(text).replace(/[\u000b\u2028\u2029]/g, '\n'))
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim().replace(/^(?:[-*\u2022\u25e6\u25aa\u2023\u00b7]|\d{1,3}[.)])\s+/, ''))
    .filter((l) => l !== '')
    .join('\n');
}

export function hashLoose(text) {
  return sha256Hex(looseArtifact(text));
}

export function sha256Hex(text) {
  return createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

export function hashArtifact(text) {
  return sha256Hex(normalizeArtifact(text));
}

// Append or replace the score line at the end of a document. Idempotent: running it twice with
// the same line gives the same text. Existing score lines anywhere are removed (the hash ignores
// them anyway), trailing blank lines are collapsed, the file's line ending style is kept. Since
// December 7, 2026 only a complete score line is removed (isScoreLine), so a line of the person's
// own that merely starts with "didthework · " stays in the document.
export function applyScoreLine(text, line) {
  const crlf = /\r\n/.test(text);
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const kept = lines.filter((l) => !isScoreLine(l));
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const body = kept.join('\n');
  const out = (body ? body + '\n\n' : '') + line + '\n';
  return crlf ? out.replace(/\n/g, '\r\n') : out;
}
