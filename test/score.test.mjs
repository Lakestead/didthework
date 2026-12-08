import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { scoreFrom, computeScores, normalizeArtifact, hashArtifact, applyScoreLine, scoreLine, trailer } from '../scripts/lib/score.mjs';

test('bands at every boundary (CONTRACT.md)', () => {
  assert.equal(scoreFrom(9, 1), 5); // 0.90
  assert.equal(scoreFrom(89, 11), 4);
  assert.equal(scoreFrom(7, 3), 4); // 0.70
  assert.equal(scoreFrom(21, 9), 4); // 0.70 where float division is inexact
  assert.equal(scoreFrom(69, 31), 3);
  assert.equal(scoreFrom(1, 1), 3); // 0.50
  assert.equal(scoreFrom(3, 7), 2); // 0.30
  assert.equal(scoreFrom(29, 71), 1);
  assert.equal(scoreFrom(1, 9), 1); // 0.10
  assert.equal(scoreFrom(9, 91), 0);
  assert.equal(scoreFrom(0, 5), 0);
  assert.equal(scoreFrom(5, 0), 5);
  assert.equal(scoreFrom(0, 0), null);
  assert.equal(scoreFrom(-1, 3), null);
});

test('weighted thinking shares, measure shares, n/a and headline rounding half up', () => {
  const items = [
    { category: 'direction', by: 'person', weight: 3 },
    { category: 'direction', by: 'ai', weight: 1 }, // 0.75 -> 4
    { category: 'insights', by: 'person', weight: 1 },
    { category: 'insights', by: 'ai', weight: 1 }, // 0.5 -> 3
  ];
  const measures = { research: { person: 0, ai: 0 }, drafting: { person: 310, ai: 4200 }, editing: { person: 900, ai: 400 } };
  const s = computeScores(items, measures);
  assert.equal(s.direction, 4);
  assert.equal(s.insights, 3);
  assert.equal(s.questions, null);
  assert.equal(s.thinking, 4); // mean 3.5 rounds half up to 4
  assert.equal(s.research, null);
  assert.equal(s.drafting, 0); // 0.069
  assert.equal(s.editing, 3); // 0.69
  assert.equal(s.doing, 2); // mean 1.5 -> 2
  const none = computeScores([], {});
  assert.equal(none.thinking, null);
  assert.equal(none.doing, null);
  assert.equal(computeScores([{ category: 'questions', by: 'person', weight: 1 }], {}).thinking, 5);
  // 2.5 -> 3
  assert.equal(computeScores([], { research: { person: 1, ai: 1 }, drafting: { person: 3, ai: 7 } }).doing, 3);
});

test('normalization drops a placed mark and a bare didthework link line, and nothing else', () => {
  const body = '# Agreement\n\nTerms.';
  const placed = `${body}\n\nKarl Wirth · didthework: Thinking 2/5, Writing n/a, Understanding 3/5\nhttps://didthework.com/v#abc.${'A'.repeat(86)}\n`;
  assert.equal(normalizeArtifact(placed), body);
  assert.equal(normalizeArtifact(`${body}\nSee https://didthework.com/v#abc for proof`), `${body}\nSee https://didthework.com/v#abc for proof`);
  assert.equal(normalizeArtifact('didthework: Thinking about it'), 'didthework: Thinking about it');
});

test('normalization: CRLF, trailing whitespace, score lines, blank edges', () => {
  const a = '\n\n# Title  \r\nBody line\t\r\n\r\ndidthework · Thinking 4 · Writing 1 · https://didthework.com/s/x7Kq2m\r\n<!-- didthework id=x -->\n\n';
  assert.equal(normalizeArtifact(a), '# Title\nBody line');
  const b = '# Title\nBody line\n';
  assert.equal(hashArtifact(a), hashArtifact(b));
  assert.equal(hashArtifact(b), createHash('sha256').update('# Title\nBody line').digest('hex'));
  // a line that only starts like a score line is kept (December 7, 2026)
  assert.equal(normalizeArtifact('x\ndidthework · \ny'), 'x\ndidthework ·\ny');
  // only lines that START with the marker are removed; interior blank lines are kept
  assert.equal(normalizeArtifact('a\n\n  didthework · indented\nb'), 'a\n\n  didthework · indented\nb');
  // non-ASCII hashed as UTF-8
  assert.equal(hashArtifact('café'), createHash('sha256').update(Buffer.from('café', 'utf8')).digest('hex'));
});

test('score line and trailer formats', () => {
  const s = { thinking: 4, doing: null };
  assert.equal(scoreLine(s, 'https://didthework.com/s/abc123', 'doc'), 'didthework · Thinking 4 · Writing n/a · https://didthework.com/s/abc123');
  assert.equal(scoreLine({ thinking: 3, doing: 2 }, 'u', 'commit'), 'didthework · Thinking 3 · Building 2 · u');
  assert.equal(trailer({ thinking: 3, doing: 2 }, 'u'), 'Did-The-Work: Thinking 3 · Building 2\nDid-The-Work-Proof: u');
  // round counts are not in the signed statement, so lines leave them out (November 27, 2026)
  assert.equal(scoreLine({ thinking: 3, doing: 0 }, 'u', 'doc', { rounds: 4, key_rounds: 2 }), 'didthework · Thinking 3 · Writing 0 · u');
  assert.equal(trailer({ thinking: 3, doing: 2 }, 'u', { rounds: 9, key_rounds: 3 }), 'Did-The-Work: Thinking 3 · Building 2\nDid-The-Work-Proof: u');
});

test('score line append and replace are idempotent and keep the hash', () => {
  const doc = '# Plan\n\nText here.\n\n\n';
  const l1 = 'didthework · Thinking 4 · Writing 1 · https://didthework.com/s/aaaaaa';
  const l2 = 'didthework · Thinking 3 · Writing 2 · https://didthework.com/s/bbbbbb';
  const once = applyScoreLine(doc, l1);
  assert.equal(once, '# Plan\n\nText here.\n\n' + l1 + '\n');
  assert.equal(applyScoreLine(once, l1), once);
  const replaced = applyScoreLine(once, l2);
  assert.equal(replaced, '# Plan\n\nText here.\n\n' + l2 + '\n');
  assert.equal(applyScoreLine(replaced, l2), replaced);
  assert.equal(hashArtifact(replaced), hashArtifact(doc));
  // CRLF files stay CRLF
  const crlf = applyScoreLine('a\r\nb\r\n', l1);
  assert.equal(crlf, 'a\r\nb\r\n\r\n' + l1 + '\r\n');
  assert.equal(applyScoreLine(crlf, l1), crlf);
  // empty document
  assert.equal(applyScoreLine('', l1), l1 + '\n');
});

// Cross-check against the site's pure modules when the sibling folder is present (read-only).
test('same scores and hashes as ../site/src (if present)', async (t) => {
  const fs = await import('node:fs');
  const url = new URL('../../site/src/', import.meta.url);
  if (!fs.existsSync(new URL('score.js', url)) || !fs.existsSync(new URL('normalize.js', url))) return t.skip('site not present');
  const site = await import(new URL('score.js', url));
  const norm = await import(new URL('normalize.js', url));
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let k = 0; k < 2000; k++) {
    const items = Array.from({ length: rnd(8) }, () => ({ category: ['direction', 'insights', 'questions'][rnd(3)], by: rnd(2) ? 'person' : 'ai', weight: 1 + rnd(3) }));
    const m = () => ({ person: rnd(3) ? rnd(50) : 0, ai: rnd(3) ? rnd(50) : 0 });
    const measures = { research: m(), drafting: m(), editing: m() };
    assert.deepEqual(computeScores(items, measures), site.computeScores(items, measures));
  }
  for (const text of ['a\r\nb  \n\ndidthework · x\n', 'didthework · \n<!-- didthework -->\n\n x \n', '', '\n\n', 'café\t\n',
    'Body\n\nKarl Wirth · didthework: Thinking 2/5, Writing n/a, Understanding 3/5\nhttps://didthework.com/s/cvV329A\n',
    'B\n*K* · [didthework](https://didthework.com/v#a.b): Thinking 4/5\n_K_ · <https://didthework.com/v#a.b|didthework>: Thinking 1/5\nSigned: K · didthework: Thinking 4/5 · Final\nsee https://didthework.com/s/x\n',
    `B\n*K* · [didthework](https://didthework.com/v#a.${'A'.repeat(86)}): Thinking 4/5, Writing 1/5\n_K_ · <https://didthework.com/s/cvV329A|didthework>: Thinking 1/5, Building n/a\nSigned: K · didthework: Thinking 4/5, Writing 0/5 · Final\n`]) {
    assert.equal(normalizeArtifact(text), norm.normalizeArtifact(text));
    assert.equal(hashArtifact(text), await norm.hashArtifact(text));
    const { looseArtifact } = await import('../scripts/lib/score.mjs');
    assert.equal(looseArtifact(text), norm.looseArtifact(text));
  }
});

test('v2 score line and trailer carry name and status; normalization strips v2, v1 and legacy lines', async () => {
  const { statusWord } = await import('../scripts/lib/score.mjs');
  const who = { name: 'Karl Wirth', status: statusWord('final') };
  const line = scoreLine({ thinking: 4, doing: 1 }, 'https://didthework.com/s/x7Kq2m', 'doc', { rounds: 16, key_rounds: 12 }, who);
  assert.equal(line, 'didthework · Karl Wirth · Thinking 4 · Writing 1 · Final · https://didthework.com/s/x7Kq2m');
  assert.equal(
    trailer({ thinking: 3, doing: 2 }, 'u', { rounds: 9, key_rounds: 3 }, { name: 'Karl Wirth', status: statusWord(null) }),
    'Did-The-Work: Karl Wirth · Thinking 3 · Building 2 · Not signed\nDid-The-Work-Proof: u',
  );
  const v1 = 'didthework · Thinking 4 · Writing 1 · 16 rounds, 12 key · https://didthework.com/s/x7Kq2m';
  const body = '# Plan\n\nBody';
  for (const l of [line, v1]) {
    assert.equal(normalizeArtifact(`${body}\n\n${l}\n`), body);
    assert.equal(hashArtifact(`${body}\n\n${l}\n`), hashArtifact(body));
  }
  // replacing a v1 line with a v2 line leaves exactly one line
  const out = applyScoreLine(`${body}\n\n${v1}\n`, line);
  assert.equal(out, `${body}\n\n${line}\n`);
  // the site builds the identical line
  const site = await import('../../site/src/score.js').catch(() => null);
  if (site) assert.equal(site.scoreLine({ brand: 'didthework', kind: 'doc', scores: { thinking: 4, doing: 1 }, counts: { rounds: 16, key_rounds: 12 }, url: 'https://didthework.com/s/x7Kq2m', ...who }), line);
});

test('Writing is not measured when drafting is not measured, even with research', () => {
  const s = computeScores([], { research: { person: 2, ai: 0 }, drafting: { person: 0, ai: 0 }, editing: { person: 0, ai: 0 } });
  assert.equal(s.research, 5);
  assert.equal(s.drafting, null);
  assert.equal(s.doing, null);
  const m = computeScores([], { research: { person: 1, ai: 3 }, drafting: { person: 0, ai: 8602 }, editing: { person: 0, ai: 0 } });
  assert.equal(m.drafting, 0);
  assert.notEqual(m.doing, null);
});

test('understanding: banded share of the possible points, n/a without evidence, never 0', async () => {
  const { understandingScore } = await import('../scripts/lib/score.mjs');
  assert.equal(understandingScore([2, 2, 2, 2, 0]), 3, 'supplied 4 claims, never reviewed: 8 of 15');
  assert.equal(understandingScore([3, 3, 3, 3, 3]), 5);
  assert.equal(understandingScore([3, 3, 3, 2, 2]), 4, '13 of 15');
  assert.equal(understandingScore([2, 1, 3, 0, 0]), 2, '6 of 15');
  assert.equal(understandingScore([1, 0, 0, 0, 0]), 1, 'any evidence is at least 1');
  assert.equal(understandingScore([0, 0, 0, 0, 0]), null, 'no evidence is n/a, not 0');
  assert.equal(understandingScore([]), null, 'no key claims');
  assert.equal(understandingScore(undefined), null);
  assert.equal(understandingScore([4]), null, 'levels above 3 are not scored');
  assert.equal(understandingScore([3]), 5);
  // boundaries, exact integer math: 9 of 10 claims at 3 = 27/30 = 90%
  assert.equal(understandingScore([3, 3, 3, 3, 3, 3, 3, 3, 3, 0]), 5);
  assert.equal(understandingScore([3, 3, 3, 3, 3, 3, 3, 0, 0, 0]), 4, '21/30 = 70%');
  assert.equal(understandingScore([3, 0]), 3, '50%');
  assert.equal(understandingScore([3, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1, '10% is under the 30% band');
});

test('understanding in the score line: shown when the stamp carries it, left off older stamps', async () => {
  const who = { name: 'Karl Wirth', status: 'Final' };
  assert.equal(scoreLine({ thinking: 4, doing: 0, understanding: 3 }, 'u', 'doc', { rounds: 6, key_rounds: 3 }, who), 'didthework · Karl Wirth · Thinking 4 · Writing 0 · Understanding 3 · Final · u');
  assert.equal(scoreLine({ thinking: 4, doing: 0, understanding: null }, 'u', 'doc', null, who), 'didthework · Karl Wirth · Thinking 4 · Writing 0 · Understanding n/a · Final · u');
  assert.equal(scoreLine({ thinking: 4, doing: 0 }, 'u', 'doc', null, who), 'didthework · Karl Wirth · Thinking 4 · Writing 0 · Final · u');
  assert.equal(trailer({ thinking: 3, doing: 2, understanding: 5 }, 'u', null, who), 'Did-The-Work: Karl Wirth · Thinking 3 · Building 2 · Understanding 5 · Final\nDid-The-Work-Proof: u');
  // The site must build the same strings and the same number.
  let site = null;
  try {
    site = await import('../../site/src/score.js');
  } catch {
    // plugin shipped without the site
  }
  if (site) {
    const sc = { thinking: 4, doing: 0, understanding: 3 };
    assert.equal(site.scoreLine({ brand: 'didthework', kind: 'doc', scores: sc, counts: { rounds: 6, key_rounds: 3 }, url: 'u', ...who }), scoreLine(sc, 'u', 'doc', { rounds: 6, key_rounds: 3 }, who));
    assert.equal(site.trailerLine({ scores: sc, counts: null, url: 'u', ...who }), trailer(sc, 'u', null, who));
    const { understandingScore } = await import('../scripts/lib/score.mjs');
    for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let c = 0; c < 4; c++) assert.equal(site.understandingScore([a, b, c, 0, 1]), understandingScore([a, b, c, 0, 1]));
  }
});
