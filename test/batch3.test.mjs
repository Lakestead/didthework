// Third batch of security and data changes (December 7, 2026, Karl Wirth): the stamp lines the
// document hash leaves out, the smaller stamp, measures sent as shares, and the fixed reasons for
// a Self-scored stamp. The per-session key and the check for removed edits are tested in
// live.test.mjs and codex.test.mjs, beside the sessions they replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeArtifact, hashArtifact, looseArtifact, isScoreLine, applyScoreLine, scoreLine, computeScores, scaleMeasure, scaleMeasures, STAMP_LINES, STAMP_LINE_MAX } from '../scripts/lib/score.mjs';
import { LIVE_REASONS } from '../scripts/lib/livecheck.mjs';
import { checkChain, recordHash, ZERO_HASH } from '../scripts/lib/live.mjs';
import { serverPayload } from '../scripts/dtw.mjs';
import { signedMark } from './helpers.mjs';

const SITE = new URL('../../site/src/', import.meta.url);
const haveSite = fs.existsSync(new URL('normalize.js', SITE)) && fs.existsSync(new URL('validate.js', SITE));

// ---------- stamp lines in the document hash ----------

// The same vectors as site/test/batch3.test.js.
const SIG = 'A'.repeat(86);
const V = `https://didthework.com/v#eyJ2IjoxLCJrZXkiOiIyMDI2LTExIn0.${SIG}`;
const S = 'https://didthework.com/s/x7Kq2mP4rT9a';
const DROPPED = [
  // the current line, with and without Understanding, signed and not
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Understanding 3 · Final · ${V}`,
  `didthework · @karl · Thinking n/a · Writing n/a · Understanding n/a · Not signed · ${V}`,
  `didthework · Karl Wirth · Thinking 3 · Building 2 · Draft · ${V}`,
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Sketch · ${V}   `,
  // older lines: round counts and the /s/ link
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Not signed · 16 rounds, 12 key · ${S}`,
  'didthework · Karl Wirth · Thinking 4 · Writing 0 · Understanding 3 · Final · 1 round, 0 key · https://didthework.com/s/cvV329A',
  // v1 lines: no name, no status
  'didthework · Thinking 4 · Writing 1 · 16 rounds, 12 key · https://didthework.com/s/x7Kq2m',
  'didthework · Thinking 4 · Writing n/a · https://didthework.com/s/x7Kq2m',
  'didthework · Thinking 3 · Building 2 · https://didthework.com/s/abc123',
  // the HTML comment form
  '<!-- didthework -->',
  '<!-- didthework v1 abc -->',
  '<!-- didthework id=x -->',
  '<!-- didthework · Thinking 4 · Writing 0 · 18 rounds, 10 key · https://didthework.com/s/u1Cdx6y -->',
  // the placed mark as text, Markdown and Slack, and the link on its own line
  'Karl Wirth · didthework: Thinking 2/5, Writing n/a, Understanding 3/5',
  'Signed: Karl Wirth · didthework: Thinking 4/5, Writing 2/5 · Final',
  'didthework: Thinking n/a, Building 1/5',
  `*Karl Wirth* · [didthework](${V}): Thinking 4/5, Writing 1/5, Understanding 3/5 · Draft`,
  `[didthework](${S}): Thinking 4/5, Building 1/5`,
  `_Karl Wirth_ · <${V}|didthework>: Thinking 1/5, Writing 0/5`,
  V,
  `  ${V}  `,
  `<${V}>`,
  S,
];
const KEPT = [
  'didthework · anything at all with hidden text',
  'didthework · ',
  'didthework · x',
  '<!-- didthework --> hidden text',
  '<!-- didthework hidden text that is not an id -->',
  '<!-- didthework',
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · ${V} and Karl owes Bob $5,000`,
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · ${V} ${V}`,
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Karl owes Bob $5,000 · Final · ${V}`,
  `didthework · Karl Wirth · Thinking 9 · Writing 1 · Final · ${V}`,
  'didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · https://didthework.com/v#abc.def',
  'didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · https://example.com/v#abc',
  'didthework · Thinking 4 · Writing 1 · Final · u',
  `didthework · Karl <b>Wirth</b> · Thinking 4 · Writing 1 · Final · ${V}`,
  `didthework · ${'n'.repeat(61)} · Thinking 4 · Writing 1 · Final · ${V}`,
  `  didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · ${V}`,
  `<!-- didthework · Thinking 4 · Writing 0 · ${S} --> hidden text`,
  'Karl Wirth · didthework: Thinking 2/5, Writing n/a, and Karl owes Bob $5,000',
  'Karl Wirth · didthework: Thinking 2/5',
  'didthework: Thinking about it',
  '*Karl Wirth* · [didthework](https://example.com/v#x): Thinking 4/5, Writing 1/5',
  `${V} hidden`,
  'https://didthework.com/v#hidden-text-in-a-link',
  `See ${V} for proof`,
  'https://didthework.com/s/x',
  // over 2,000 characters, though every part is well formed
  `didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · https://didthework.com/v#${'e'.repeat(1900)}.${SIG}`,
];

test('the hash leaves out only complete lines the plugin writes, and keeps a line that only starts like one', () => {
  const body = '# Plan\n\nBody';
  for (const line of DROPPED) {
    assert.ok(line.length <= STAMP_LINE_MAX);
    assert.equal(isScoreLine(line), true, line);
    assert.equal(normalizeArtifact(`${body}\n\n${line}\n`), body, line);
    assert.equal(normalizeArtifact(`${line}\r\n${body}\r\n`), body, line);
    assert.equal(hashArtifact(`${body}\n${line}`), hashArtifact(body), line);
  }
  for (const line of KEPT) {
    assert.equal(isScoreLine(line), false, line);
    assert.equal(normalizeArtifact(`${body}\n\n${line}\n`), `${body}\n\n${line.replace(/\s+$/, '')}`, line);
    assert.notEqual(hashArtifact(`${body}\n${line}`), hashArtifact(body), line);
  }
  assert.equal(STAMP_LINE_MAX, 2000);
});

test('every line and mark the plugin and the site write today is left out of the hash', () => {
  const body = '# Plan\n\nBody';
  const who = { name: 'Karl Wirth', status: 'Not signed' };
  for (const scores of [{ thinking: 4, doing: 1 }, { thinking: null, doing: null, understanding: null }, { thinking: 5, doing: 0, understanding: 3 }]) {
    for (const kind of ['doc', 'commit']) assert.equal(normalizeArtifact(`${body}\n${scoreLine(scores, V, kind, null, who)}`), body);
    assert.equal(normalizeArtifact(`${body}\n${scoreLine(scores, V, 'doc')}`), body, 'a line with no name and no status');
  }
  // What a site answer carries (helpers.mjs signs it the way the site does).
  for (const status of [null, 'final']) {
    const m = signedMark({ id: 'x7Kq2m', name: 'Karl Wirth', status, understanding: 2 });
    assert.equal(normalizeArtifact(`${body}\n\n${m.line}\n`), body);
    assert.equal(normalizeArtifact(`${body}\n\n${m.marks.text}\n`), body);
    assert.equal(normalizeArtifact(`${body}\n\n${m.marks.markdown}\n${m.marks.slack}\n`), body);
  }
});

test('writing the score line replaces a complete line and leaves a line of the person\'s own', () => {
  const l1 = `didthework · Karl Wirth · Thinking 4 · Writing 1 · Not signed · ${V}`;
  const l2 = `didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · ${V}`;
  const doc = '# Notes\n\ndidthework · my notes on the product\n\nBody\n';
  const once = applyScoreLine(doc, l1);
  assert.equal(once, `# Notes\n\ndidthework · my notes on the product\n\nBody\n\n${l1}\n`);
  assert.equal(applyScoreLine(once, l2), `# Notes\n\ndidthework · my notes on the product\n\nBody\n\n${l2}\n`);
  assert.equal(hashArtifact(once), hashArtifact(doc));
  assert.notEqual(hashArtifact(doc), hashArtifact('# Notes\n\nBody\n'), 'the person\'s line is part of the document');
});

test('the same lines are dropped and kept by ../site/src/normalize.js (if present)', async (t) => {
  if (!haveSite) return t.skip('site not present');
  const norm = await import(new URL('normalize.js', SITE));
  for (const line of [...DROPPED, ...KEPT]) {
    const text = `Top\n${line}\nBottom\n\n- item\n${line}`;
    assert.equal(normalizeArtifact(text), norm.normalizeArtifact(text), line);
    assert.equal(looseArtifact(text), norm.looseArtifact(text), line);
    assert.equal(hashArtifact(text), await norm.hashArtifact(text), line);
  }
  // The two files build their patterns from the same pieces, written out the same way.
  const src = fs.readFileSync(new URL('normalize.js', SITE), 'utf8');
  const mine = fs.readFileSync(new URL('../scripts/lib/score.mjs', import.meta.url), 'utf8');
  const pieces = (s, q) => [...s.matchAll(new RegExp(`const (N|N5|NAME|LINK|SCORE) = (.*);`, 'g'))].map((m) => `${m[1]}=${m[2].split(q).join('"')}`);
  assert.deepEqual(pieces(mine, "'"), pieces(src, '"'));
  assert.equal(pieces(mine, "'").length, 5);
  const regs = (s, q) => [...s.matchAll(/^\s*new RegExp\((.*)\),$/gm)].map((m) => m[1].split(q).join('"'));
  assert.deepEqual(regs(mine, "'"), regs(src, '"'));
  assert.equal(regs(mine, "'").length, STAMP_LINES.length);
});

// ---------- the smaller stamp ----------

const FULL = {
  kind: 'commit', label: 'Add the adder', work_kind: 'code', artifact_hash: 'a'.repeat(64), artifact_ref: 'ab12cd34', replaces: 'x7Kq2m',
  items: [{ category: 'direction', by: 'person', weight: 3, turning_point: true, summary: 'Asked for an adder' }],
  measures: { research: { person: 2, ai: 9 }, drafting: { person: 310, ai: 4200 }, editing: { person: 900, ai: 400 } },
  counts: { sessions: 3, rounds: 16, key_rounds: 12, span_days: 2 },
  scorer: { version: '0.5.0', prompt_hash: 'b'.repeat(64), model: 'claude-test-1' },
  live: { claimed: 'self', reason: LIVE_REASONS.message, sessions: [], detail: 'Session 1a2b3c4d' },
  understanding: { claims: 1, levels: [2] },
};

test('the stamp sent to the site leaves out the commit id, the scorer\'s model and prompt hash, the session and round counts and the exact measures', () => {
  const sent = serverPayload(FULL, 'Karl Wirth');
  assert.deepEqual(Object.keys(sent).sort(), ['artifact_hash', 'items', 'kind', 'live', 'measures', 'name', 'scorer', 'understanding']);
  assert.deepEqual(sent.scorer, { version: '0.5.0' });
  assert.deepEqual(sent.live, { claimed: 'self', reason: LIVE_REASONS.message, sessions: [] });
  assert.deepEqual(sent.measures, { research: { person: 2, ai: 9 }, drafting: { person: 69, ai: 931 }, editing: { person: 692, ai: 308 } });
  const raw = JSON.stringify(sent);
  for (const gone of ['ab12cd34', 'claude-test-1', 'b'.repeat(64), 'rounds', 'sessions":3', 'span_days', '4200', '1a2b3c4d', 'Add the adder']) assert.ok(!raw.includes(gone), gone);
  // A document sends its word count and nothing else in counts.
  const doc = serverPayload({ ...FULL, kind: 'doc', artifact_ref: '', counts: { ...FULL.counts, words: 840 } });
  assert.deepEqual(doc.counts, { words: 840 });
  assert.ok(!('name' in doc));
  // The record on this computer is not changed by building what is sent.
  assert.equal(FULL.artifact_ref, 'ab12cd34');
  assert.deepEqual(FULL.measures.drafting, { person: 310, ai: 4200 });
  assert.equal(FULL.counts.rounds, 16);
});

test('a measure above 1,000 in total is scaled to exactly 1,000; smaller ones are sent as they are', () => {
  assert.deepEqual(scaleMeasure({ person: 310, ai: 4200 }), { person: 69, ai: 931 });
  assert.deepEqual(scaleMeasure({ person: 900, ai: 100 }), { person: 900, ai: 100 });
  assert.deepEqual(scaleMeasure({ person: 600, ai: 401 }), { person: 599, ai: 401 });
  assert.deepEqual(scaleMeasure({ person: 0, ai: 0 }), { person: 0, ai: 0 });
  assert.deepEqual(scaleMeasure({ person: 0, ai: 50000 }), { person: 0, ai: 1000 });
  assert.deepEqual(scaleMeasure({ person: 50000, ai: 0 }), { person: 1000, ai: 0 });
  assert.deepEqual(scaleMeasure({ person: 1, ai: 999999 }), { person: 1, ai: 999 }, 'a side that is not zero stays not zero');
  assert.deepEqual(scaleMeasure({ person: 999999, ai: 1 }), { person: 999, ai: 1 });
  assert.deepEqual(scaleMeasure({ person: 3, ai: 1997 }), { person: 2, ai: 998 }, '1.5 rounds half up');
  assert.deepEqual(scaleMeasure(undefined), { person: 0, ai: 0 });
  assert.deepEqual(scaleMeasures({ drafting: { person: 5, ai: 5 } }), { research: { person: 0, ai: 0 }, drafting: { person: 5, ai: 5 }, editing: { person: 0, ai: 0 } });
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let k = 0; k < 5000; k++) {
    const m = { person: rnd(4) ? rnd(10 ** (1 + rnd(8))) : 0, ai: rnd(4) ? rnd(10 ** (1 + rnd(8))) : 0 };
    const s = scaleMeasure(m);
    const total = m.person + m.ai;
    assert.ok(Number.isInteger(s.person) && Number.isInteger(s.ai) && s.person >= 0 && s.ai >= 0);
    if (total <= 1000) assert.deepEqual(s, m);
    else assert.equal(s.person + s.ai, 1000);
    assert.equal(s.person > 0, m.person > 0);
    assert.equal(s.ai > 0, m.ai > 0);
    if (total > 1000) assert.ok(Math.abs(s.person - (m.person * 1000) / total) <= 1);
  }
});

test('the plugin\'s scores and the site\'s scores agree on thousands of random measures (if the site is present)', async (t) => {
  if (!haveSite) return t.skip('site not present');
  const { validateStamp } = await import(new URL('validate.js', SITE));
  const site = await import(new URL('score.js', SITE));
  const rnd = (n) => Math.floor(Math.random() * n);
  // Sizes from a few characters to a long document, with many totals just above 1,000 and many
  // shares close to a band edge (10, 30, 50, 70, 90 percent), where rounding could tip a score.
  const measure = () => {
    const pick = rnd(4);
    if (pick === 0) return { person: rnd(3) ? rnd(60) : 0, ai: rnd(3) ? rnd(60) : 0 };
    if (pick === 1) return { person: rnd(1200), ai: rnd(1200) };
    if (pick === 2) {
      const total = 1001 + rnd(200000);
      const person = Math.max(0, Math.min(total, Math.round((total * [10, 30, 50, 70, 90][rnd(5)]) / 100) + rnd(7) - 3));
      return { person, ai: total - person };
    }
    return { person: rnd(10 ** (1 + rnd(8))), ai: rnd(10 ** (1 + rnd(8))) };
  };
  for (let k = 0; k < 6000; k++) {
    const items = Array.from({ length: rnd(6) }, () => ({ category: ['direction', 'insights', 'questions'][rnd(3)], by: rnd(2) ? 'person' : 'ai', weight: 1 + rnd(3), turning_point: false, summary: 'kept here' }));
    const measures = { research: measure(), drafting: measure(), editing: measure() };
    const payload = { ...FULL, items, measures };
    // What the plugin shows in a dry run: scored from the measures as they are sent.
    const local = computeScores(items, scaleMeasures(measures));
    // What the site computes from the body it receives.
    const rec = validateStamp(JSON.parse(JSON.stringify(serverPayload(payload))));
    assert.deepEqual(site.computeScores(rec.items, rec.measures), local, JSON.stringify(measures));
    for (const m of Object.values(rec.measures)) assert.ok(m.person + m.ai <= 1000);
  }
});

// ---------- fixed reasons ----------

test('every reason for a Self-scored claim is a fixed sentence the site knows, with nothing from this computer in it', async (t) => {
  const reasons = Object.values(LIVE_REASONS);
  assert.equal(new Set(reasons).size, reasons.length);
  for (const r of reasons) assert.ok(/^[A-Z][A-Za-z ,']+\.$/.test(r) && r.length <= 160, r);
  // A broken chain says where only in `reason`; `fixed` is what may be sent.
  const rec = (seq, prev) => {
    const r = { seq, type: 'prompt', t: '2026-12-07T10:00:00.000Z', sha256: '1'.repeat(64), prev_hash: prev, ref: '', path: '' };
    return { ...r, h: recordHash(r) };
  };
  const a = rec(1, ZERO_HASH);
  const b = rec(2, a.h);
  const c = rec(3, b.h);
  assert.equal(checkChain([a, b, c]).ok, true);
  assert.deepEqual(checkChain([a, c]), { ok: false, reason: 'the live record skips from 1 to 3', fixed: LIVE_REASONS.skips });
  assert.deepEqual(checkChain([a, { ...b, sha256: '2'.repeat(64) }]), { ok: false, reason: 'the live record breaks at 2', fixed: LIVE_REASONS.broken });
  assert.deepEqual(checkChain([a, { broken: true }]), { ok: false, reason: 'a live record is unreadable', fixed: LIVE_REASONS.unreadable });
  if (!haveSite) return t.skip('site not present');
  const { PLUGIN_LIVE_REASONS, validateLiveClaim } = await import(new URL('live.js', SITE));
  assert.deepEqual([...PLUGIN_LIVE_REASONS].sort(), [...reasons].sort());
  for (const r of reasons) assert.equal(validateLiveClaim({ claimed: 'self', reason: r, sessions: [] }).reason, r);
});
