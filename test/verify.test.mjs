import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyOutput, confirmRounds } from '../scripts/lib/verify.mjs';

const events = [
  { n: 1, who: 'person', kind: 'person', text: 'Make the scores 0 to 5 and\nsign the badge so it cannot be faked.' },
  { n: 2, who: 'ai', kind: 'ai_text', text: 'Good idea. I suggest a “transparency log” for every stamp, kept public forever.' },
  { n: 3, who: 'ai', kind: 'ai_edit', text: 'Write /x/plan.md [ARTIFACT] (100 chars)' },
  { n: 4, who: 'person', kind: 'person', text: 'ok' },
  { n: 5, who: 'person', kind: 'person', text: 'Actually I want a public log for every stamp, kept public forever, that was my idea' },
  { n: 6, who: 'system', kind: 'system', text: 'Context was compacted here' },
];
const item = (o) => ({ category: 'insights', by: 'person', weight: 2, turning_point: false, summary: 's', ...o });

test('quote verification: pass, with wrapping and curly quotes forgiven', () => {
  const v = verifyOutput(
    {
      items: [
        item({ event: 1, quote: 'and sign the badge so it cannot be faked' }),
        item({ by: 'ai', event: 2, quote: 'I suggest a "transparency log" for every stamp' }),
      ],
    },
    events,
  );
  assert.equal(v.rejected.length, 0);
  assert.equal(v.items.length, 2);
});

test('quote verification: wrong speaker is rejected', () => {
  const v = verifyOutput({ items: [item({ by: 'person', event: 2, quote: 'Good idea.' }), item({ by: 'ai', event: 1, quote: 'Make the scores 0 to 5' })] }, events);
  assert.equal(v.items.length, 0);
  assert.equal(v.rejected.length, 2);
  assert.match(v.rejected[0].reasons.join(), /said by ai, item credits person/);
  assert.match(v.rejected[1].reasons.join(), /said by person, item credits ai/);
});

test('quote verification: altered quote is rejected', () => {
  const v = verifyOutput({ items: [item({ event: 1, quote: 'sign the badge so it can never be faked' })] }, events);
  assert.equal(v.items.length, 0);
  assert.match(v.rejected[0].reasons.join(), /not found verbatim/);
});

test('quote verification: missing event, system event, bad weight, bad category', () => {
  const v = verifyOutput(
    {
      items: [
        item({ event: 99, quote: 'x' }),
        item({ event: 6, quote: 'Context was compacted' }),
        item({ event: 1, quote: 'Make the scores', weight: 5 }),
        item({ event: 1, quote: 'Make the scores', category: 'vibes' }),
        item({ event: 1, quote: '' }),
      ],
    },
    events,
  );
  assert.equal(v.items.length, 0);
  assert.equal(v.rejected.length, 5);
});

test('first in the record: the person echoing the AI after the fact gets no credit', () => {
  const v = verifyOutput({ items: [item({ event: 5, quote: 'for every stamp, kept public forever' })] }, events);
  assert.equal(v.items.length, 0);
  assert.match(v.rejected[0].reasons.join(), /earlier ai message E2/);
});

test('summary is capped at 160 characters', () => {
  const v = verifyOutput({ items: [item({ event: 1, quote: 'Make the scores', summary: 'x'.repeat(300) })] }, events);
  assert.equal(v.items[0].summary.length, 160);
});

test('rounds: only person messages, confirmed only when the artifact changed before the next message', () => {
  const v = verifyOutput(
    {
      rounds: [
        { event: 1, type: 'change_request', round: true, key: true },
        { event: 4, type: 'approval', round: false, key: false },
        { event: 5, type: 'new_idea', round: true, key: true },
        { event: 2, type: 'redirect', round: true, key: true },
      ],
    },
    events,
  );
  assert.equal(v.roundProblems.length, 1);
  const r = confirmRounds(v.rounds, events);
  assert.equal(r.rounds, 1); // E1 is followed by the edit E3; E5 has no edit after it
  assert.equal(r.key_rounds, 1);
});

test('rounds in related sessions count only when the scorer also marks them key', () => {
  const ev = [
    { n: 1, who: 'person', kind: 'person', session: 2, related: true, text: 'focus on peppers' },
    { n: 2, who: 'person', kind: 'person', session: 2, related: true, text: 'make it longer' },
    { n: 3, who: 'person', kind: 'person', session: 1, text: 'write it' },
    { n: 4, who: 'ai', kind: 'ai_edit', session: 1, text: 'Write /x [ARTIFACT]' },
  ];
  const r = confirmRounds(
    [
      { event: 1, round: true, key: true },
      { event: 2, round: true, key: false },
      { event: 3, round: true, key: false },
    ],
    ev,
  );
  assert.deepEqual([r.rounds, r.key_rounds], [2, 1]);
});

// ---- Understanding ----
import { verifyUnderstanding as VU, verifyOutput as VO, keyClaimsWithMap, ROUND_TYPES as RT } from '../scripts/lib/verify.mjs';

const UEV = [
  { n: 1, who: 'person', kind: 'person', text: 'Price it at $40 per seat for the first 50 seats, and run a pilot.' },
  { n: 2, who: 'ai', kind: 'ai_text', text: 'I suggest a 90-day pilot at no cost, with a 20% discount for annual plans.' },
  { n: 3, who: 'person', kind: 'person', text: 'Why is the pilot 90 days and not 60?' },
  { n: 4, who: 'ai', kind: 'ai_text', text: 'Enterprise procurement cycles run about 75 days, so 60 ends before a decision.' },
  { n: 5, who: 'person', kind: 'person', text: 'What happens on day 91 if they have not signed?' },
  { n: 6, who: 'ai', kind: 'ai_edit', text: '[ARTIFACT] wrote pricing.md' },
  { n: 7, who: 'person', kind: 'person', text: 'So the annual discount only applies after the pilot ends, and the cancel rule is 30 days notice, and the term is 12 months, right?' },
  { n: 8, who: 'person', kind: 'person', text: 'I suggest a 90-day pilot at no cost, with a 20% discount' },
  { n: 9, who: 'person', kind: 'person', text: 'explain this' },
];
const UOUT = (understanding, extra = {}) => ({
  items: [
    { category: 'direction', by: 'person', weight: 3, summary: 'price', event: 1, quote: '$40 per seat for the first 50 seats' },
    { category: 'insights', by: 'ai', weight: 2, summary: 'pilot', event: 2, quote: 'a 90-day pilot at no cost' },
  ],
  key_claims: ['$40 per seat for the first 50 seats', 'Pilot runs 90 days at no cost', '20% discount for annual plans', 'Cancel with 30 days notice', '12-month term'],
  understanding,
  ...extra,
});
const vu = (understanding, extra) => {
  const out = UOUT(understanding, extra);
  return VU(out, UEV, VO(out, UEV));
};

test('understanding: the level comes from the kind, the highest level per claim wins', () => {
  const r = vu([
    { claim: 0, kind: 'origin', origin_item: 0 },
    { claim: 1, kind: 'asked', event: 3, quote: 'Why is the pilot 90 days and not 60?' },
    { claim: 1, kind: 'followed_up', event: 5, quote: 'What happens on day 91' },
    { claim: 2, kind: 'restated', event: 7, quote: 'the annual discount only applies after the pilot ends', level: 1 },
  ]);
  assert.deepEqual(r.levels, [2, 2, 3, 0, 0]);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.evidence.length, 4);
});

test('understanding: evidence that does not hold up is thrown out', () => {
  const r = vu([
    { claim: 1, kind: 'origin', origin_item: 1 }, // the AI's item
    { claim: 0, kind: 'origin', origin_item: 9 }, // no such item
    { claim: 1, kind: 'asked', event: 3, quote: 'Why is the trial 90 days' }, // not verbatim
    { claim: 1, kind: 'asked', event: 4, quote: 'Enterprise procurement cycles' }, // the AI said it
    { claim: 1, kind: 'restated', event: 5, quote: 'What happens on day 91' }, // before the AI wrote the artifact
    { claim: 2, kind: 'restated', event: 8, quote: 'I suggest a 90-day pilot at no cost, with a 20% discount' }, // the AI's own words
    { claim: 7, kind: 'asked', event: 3, quote: 'Why is the pilot' }, // no such claim
    { claim: 0, kind: 'vibes', event: 3, quote: 'Why is the pilot' }, // unknown kind
    { claim: 0, kind: 'asked', event: 9 }, // no quote
  ]);
  assert.deepEqual(r.levels, [0, 0, 0, 0, 0]);
  assert.equal(r.rejected.length, 9);
  const why = r.rejected.map((x) => x.reasons.join(' '));
  assert.match(why[0], /credited to the AI/);
  assert.match(why[1], /not an accepted item/);
  assert.match(why[2], /not found verbatim/);
  assert.match(why[3], /not a person message/);
  assert.match(why[4], /before the AI first wrote/);
  assert.match(why[5], /repeats the AI's words/);
  assert.match(why[6], /not one of the key claims/);
  assert.match(why[7], /unknown kind/);
  assert.match(why[8], /no quote/);
});

test('understanding: one message can support at most two claims', () => {
  const r = vu([
    { claim: 2, kind: 'restated', event: 7, quote: 'the annual discount only applies after the pilot ends' },
    { claim: 3, kind: 'restated', event: 7, quote: 'the cancel rule is 30 days notice' },
    { claim: 4, kind: 'restated', event: 7, quote: 'the term is 12 months' },
    { claim: 2, kind: 'restated', event: 7, quote: 'the annual discount' }, // same claim again: fine
  ]);
  assert.deepEqual(r.levels, [0, 0, 3, 3, 0]);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].reasons[0], /already supports 2 claims/);
});

test('understanding: claim indexes follow the cleaned claim list; no claims or no list gives no levels', () => {
  const m = keyClaimsWithMap(['A', '', 'B', 'A', 'C']);
  assert.deepEqual(m.claims, ['A', 'B', 'C']);
  assert.deepEqual(m.map, [0, -1, 1, 0, 2]);
  const r = vu([{ claim: 2, kind: 'asked', event: 3, quote: 'Why is the pilot 90 days' }, { claim: 1, kind: 'asked', event: 3, quote: 'Why is the pilot 90 days' }], { key_claims: ['A', '', 'B'] });
  assert.deepEqual(r.levels, [0, 1]);
  assert.equal(r.rejected.length, 1, 'the dropped empty claim cannot hold evidence');
  assert.deepEqual(vu(undefined).levels, [0, 0, 0, 0, 0]);
  assert.deepEqual(vu([{ claim: 0, kind: 'asked', event: 3, quote: 'Why' }], { key_claims: [] }).levels, []);
  assert.ok(RT.includes('comprehend'));
});

// ---- Summary at stamp time ----
import { verifySummary as VS } from '../scripts/lib/verify.mjs';

test('summary: a claim counts only on a quote that is in the summary and is the person\'s own words', () => {
  const claims = ['$40 per seat for the first 50 seats', 'Pilot runs 90 days at no cost', '20% discount for annual plans'];
  const artifact = '# Pricing\n\nSeats cost $40 each for the first 50 seats.\nThe pilot runs for 90 days at no cost to the customer.\n';
  const text = 'Forty bucks a seat up to fifty seats. They get three months free to try it first. The pilot runs for 90 days at no cost to the customer. I suggest a 90-day pilot at no cost, with a 20% discount';
  const r = VS({ matches: [
    { claim: 0, quote: 'Forty bucks a seat up to fifty seats' },
    { claim: 1, quote: 'They get three months free to try it first' },
    { claim: 1, quote: 'The pilot runs for 90 days at no cost to the customer' }, // copied from the artifact
    { claim: 2, quote: 'I suggest a 90-day pilot at no cost, with a 20% discount' }, // the AI's words (E2)
    { claim: 2, quote: 'annual plans are a fifth cheaper' }, // not in the summary
    { claim: 5, quote: 'Forty bucks a seat up to fifty seats' }, // no such claim
    { claim: 0, quote: 'Forty' }, // too short
  ] }, text, claims, UEV, artifact);
  assert.deepEqual(r.matched, [0, 1]);
  assert.equal(r.rejected.length, 5);
  const why = r.rejected.map((x) => x.reasons.join(' '));
  assert.match(why[0], /copied from the artifact/);
  assert.match(why[1], /repeats the AI's words/);
  assert.match(why[2], /not found verbatim in the summary/);
  assert.match(why[3], /not one of the key claims/);
  assert.match(why[4], /too short/);
  assert.deepEqual(VS({}, text, claims, UEV, artifact).matched, []);
  assert.match(VS({ matches: [{ claim: 0, quote: '$40 per seat for the first 50 seats' }] }, '$40 per seat for the first 50 seats', claims, UEV, '').rejected[0].reasons[0], /copied from the key claim/);
});
