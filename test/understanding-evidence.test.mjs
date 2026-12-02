// Understanding evidence beyond chat messages: form answers, hand edits, and the kinds and rules
// added in scorer 0.5.0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shellWrites } from '../scripts/lib/shell.mjs';
import { isFormTool, renderForm, renderAnswers } from '../scripts/lib/forms.mjs';
import { buildEvents, addFinalHandEdits, handEdit, renderEvent } from '../scripts/lib/evidence.mjs';
import { verifyUnderstanding as VU, verifyOutput as VO, confirmRounds } from '../scripts/lib/verify.mjs';

test('shell: a variable assigned twice may have written either file; a function parameter is opaque', () => {
  const twice = shellWrites('cd /w/wiki && python3 - <<\'EOF\'\np=\'Decisions.md\'; L=open(p).read()\nopen(p,\'w\').write(L)\np=\'Home.md\'\nopen(p,\'w\').write(\'x\')\nEOF', '/');
  assert.deepEqual([...new Set(twice.writes.map((w) => w.path))].sort(), ['/w/wiki/Decisions.md', '/w/wiki/Home.md']);
  const param = shellWrites('cd /w/wiki && python3 - <<\'EOF\'\ndef sub(p, pairs):\n    s=open(p).read()\n    open(p,\'w\').write(s)\np=\'The game.md\'\nsub(p, [])\nsub(\'Decisions.md\', [])\nEOF', '/');
  assert.equal(param.opaque, true, 'the write goes wherever the caller points it');
});

const FORM = {
  kind: 'tool_use',
  id: 'f1',
  name: 'mcp__nimbalyst__PromptForUserInput',
  t: '2026-11-25T16:30:00Z',
  input: {
    title: 'Open questions',
    fields: [
      { type: 'singleSelect', id: 'end', label: 'How does a path end?', allowOther: true, options: [{ id: 'handover', label: 'The hero hands you the object', description: 'Then stays put.' }, { id: 'embrace', label: 'An embrace' }] },
      { type: 'singleSelect', id: 'name', label: 'What is the collection called?', allowOther: true, options: [{ id: 'gallery', label: 'Gallery' }] },
      { type: 'multiSelect', id: 'rules', label: 'Which rules carry over?', items: [{ id: 'plain', title: 'Plain words' }, { id: 'love', title: 'Lead with love' }] },
      { type: 'confirm', id: 'ok', label: 'Archive the old page?' },
      { type: 'editText', id: 'notes', label: 'Anything else', initialText: '' },
      { type: 'editText', id: 'draft', label: 'Tagline', initialText: 'Follow a hero.' },
    ],
  },
};
const answer = (answers) => ({ kind: 'tool_result', id: 'f1', t: '2026-11-25T16:34:00Z', isError: false, text: JSON.stringify({ answers, respondedBy: 'desktop' }), result: [{ type: 'text', text: '...' }] });
const ANSWERS = {
  end: { type: 'singleSelect', selectedId: 'handover' },
  name: { type: 'singleSelect', selectedId: '__other__', otherText: 'either Heros or Gallery.. I think Heros' },
  rules: { type: 'multiSelect', selectedIds: ['plain', 'love'] },
  ok: { type: 'confirm', value: true },
  notes: { type: 'editText', text: '', edited: false },
  draft: { type: 'editText', text: 'Follow a hero. Earn their object.', edited: true },
};

test('forms: picked options are kept apart from typed text; a closed form gives nothing', () => {
  assert.ok(isFormTool('AskUserQuestion') && isFormTool('mcp__nimbalyst__AskUserQuestion') && isFormTool('mcp__nimbalyst__PromptForUserInput'));
  assert.ok(!isFormTool('Bash') && !isFormTool('mcp__x__AskUserQuestionnaire'));
  const form = renderForm(FORM);
  assert.match(form, /Q: How does a path end\?\n {2}- The hero hands you the object: Then stays put\./);
  const a = renderAnswers(FORM, answer(ANSWERS), 4);
  assert.match(a.text, /answered the AI's form "Open questions" \(E4\)/);
  assert.match(a.text, /Q: How does a path end\?\nPicked: The hero hands you the object/);
  assert.match(a.text, /Typed: either Heros or Gallery\.\. I think Heros/);
  assert.match(a.text, /Picked: Plain words\nPicked: Lead with love/);
  assert.match(a.text, /Q: Archive the old page\?\nPicked: Yes/);
  assert.match(a.text, /Edited the AI's draft to: Follow a hero\. Earn their object\./);
  assert.ok(!/Anything else/.test(a.text), 'an untouched text field is not an answer');
  assert.equal(a.typed, 'either Heros or Gallery.. I think Heros', 'only typed text; never a pick or an edited AI draft');
  assert.equal(renderAnswers(FORM, { ...answer({}), text: '{"cancelled":true}', isError: true }, 4), null);
  assert.equal(renderAnswers(FORM, answer({}), 4), null);

  const ask = { name: 'AskUserQuestion', input: { questions: [{ question: 'Track the wiki?', options: [{ label: 'Track it' }, { label: 'Leave it out' }] }, { question: 'Which tabs?', multiSelect: true, options: [{ label: 'Map' }, { label: 'Quests' }] }, { question: 'Name?', options: [{ label: 'Gallery' }] }] } };
  const nim = renderAnswers(ask, { text: JSON.stringify({ answers: { 'Track the wiki?': 'Track it', 'Which tabs?': 'Map, Quests', 'Name?': 'call it Heroes' } }) }, 2);
  assert.match(nim.text, /Q: Track the wiki\?\nPicked: Track it/);
  assert.match(nim.text, /Q: Which tabs\?\nPicked: Map\nPicked: Quests/);
  assert.match(nim.text, /Q: Name\?\nTyped: call it Heroes/);
  assert.equal(nim.typed, 'call it Heroes');
  // Claude Code's own tool answers in prose; the structured copy is toolUseResult.
  const cc = renderAnswers(ask, { text: 'User has answered your questions: ...', result: { questions: ask.input.questions, answers: { 'Track the wiki?': 'Leave it out' } } }, 2);
  assert.match(cc.text, /Picked: Leave it out/);
});

test('buildEvents: a form and its answers are events in producing and related sessions', () => {
  const targets = new Map([['/w/plan.md', {}]]);
  const sess = (role) => ({ role, records: [{ kind: 'person', t: '2026-11-25T16:00:00Z', text: 'what is still open?' }, FORM, answer(ANSWERS), { kind: 'tool_use', id: 'b1', name: 'Bash', t: '2026-11-25T16:35:00Z', input: { command: 'ls' } }] });
  for (const role of ['producing', 'related']) {
    const { events } = buildEvents([sess(role)], targets, { kind: 'doc' });
    const kinds = events.map((e) => e.kind);
    assert.deepEqual(kinds.slice(0, 3), ['person', 'ai_form', 'person_form'], role);
    assert.equal(kinds.includes('ai_tools'), role === 'producing', 'other tool calls of a related session stay out');
    assert.equal(events[1].who, 'ai');
    assert.equal(events[2].who, 'person');
    assert.equal(events[2].typed, 'either Heros or Gallery.. I think Heros');
    assert.match(renderEvent(events[2]), /^\[E3\] PERSON FORM ANSWERS · /);
    assert.match(renderEvent(events[1]), /^\[E2\] AI FORM · /);
  }
  const closed = buildEvents([{ role: 'producing', records: [FORM, { ...answer({}), text: '{"cancelled":true}', isError: true }] }], targets, { kind: 'doc' }).events;
  assert.deepEqual(closed.map((e) => e.kind), ['ai_form']);
  assert.match(closed[0].text, /closed the form without answering/);
});

test('hand edits: shown as PERSON EDIT events with the lines the person wrote', () => {
  const h = handEdit('/w/plan.md', '# Plan\n\nSix heroes at launch.\nPacks cost $2.\n', '# Plan\n\nEight heroes at launch.\nPacks are free.\nHeroes wait at places.\n');
  assert.match(h.text, /changed plan\.md \[ARTIFACT\] by hand/);
  assert.match(h.text, /- Six heroes at launch\.\n- Packs cost \$2\.\n\+ Eight heroes at launch\.\n\+ Packs are free\.\n\+ Heroes wait at places\./);
  assert.equal(h.said, 'Eight heroes at launch.\nPacks are free.\nHeroes wait at places.');
  assert.equal(h.removed, 'Six heroes at launch.\nPacks cost $2.');
  assert.equal(handEdit('/w/plan.md', 'a\nb\n', 'a\nb\n'), null);

  const doc = '/w/plan.md';
  const v1 = '# Plan\n\nSix heroes at launch.\n';
  const v2 = '# Plan\n\nEight heroes at launch.\n';
  const v3 = '# Plan\n\nEight heroes at launch.\nPacks are free.\n';
  const read = (id, t, content) => [
    { kind: 'tool_use', id, name: 'Read', t, input: { file_path: doc } },
    { kind: 'tool_result', id, t, text: '', result: { type: 'text', file: { filePath: doc, content, startLine: 1, numLines: 3, totalLines: 3 } } },
  ];
  const records = [
    { kind: 'person', t: '2026-11-25T10:00:00Z', text: 'write the plan' },
    { kind: 'tool_use', id: 'w1', name: 'Write', t: '2026-11-25T10:01:00Z', input: { file_path: doc, content: v1 } },
    { kind: 'tool_result', id: 'w1', t: '2026-11-25T10:01:01Z', text: 'ok', result: { type: 'create', filePath: doc, content: v1 } },
    { kind: 'person', t: '2026-11-25T10:10:00Z', text: 'I changed the count, take a look' },
    ...read('r1', '2026-11-25T10:10:05Z', v2),
  ];
  const { events, trackers } = buildEvents([{ role: 'producing', records }], new Map([[doc, {}]]), { kind: 'doc' });
  const pe = events.filter((e) => e.kind === 'person_edit');
  assert.equal(pe.length, 1);
  assert.equal(pe[0].who, 'person');
  assert.equal(pe[0].said, 'Eight heroes at launch.');
  // A change made after the record last saw the file is found against the final artifact.
  addFinalHandEdits(events, trackers, new Map([[doc, v3]]));
  const last = events.at(-1);
  assert.equal(last.kind, 'person_edit');
  assert.equal(last.n, events.length);
  assert.equal(last.said, 'Packs are free.');
  // ... but not after an AI shell write nobody observed: that gap is unknown, never the person's.
  const dirty = buildEvents([{ role: 'producing', records }], new Map([[doc, {}]]), { kind: 'doc' });
  dirty.trackers.get(doc).markDirty();
  assert.equal(addFinalHandEdits(dirty.events, dirty.trackers, new Map([[doc, v3]])).filter((e) => e.final).length, 0);
  // A hand edit is not a message: it does not end the window in which a round is confirmed.
  const ev = [
    { n: 1, who: 'person', kind: 'person', session: 1, text: 'add packs' },
    { n: 2, who: 'person', kind: 'person_edit', session: 1, text: '+ x', said: 'x' },
    { n: 3, who: 'ai', kind: 'ai_edit', session: 1, text: 'Edit plan.md [ARTIFACT]' },
  ];
  assert.equal(confirmRounds([{ event: 1, type: 'change_request', round: true, key: false }], ev).rounds, 1);
  assert.equal(VO({ rounds: [{ event: 2, type: 'change_request', round: true }] }, ev).roundProblems.length, 1);
});

// ---- the kinds and rules of scorer 0.5.0 ----
const EV = [
  { n: 1, who: 'person', kind: 'person', related: true, text: 'What if heroes wait at real places, some only you see and some everyone sees?' },
  { n: 2, who: 'ai', kind: 'ai_text', related: true, text: 'Design: you follow a hero\'s path of a few steps and earn a badge at the end. Packs cost $2 each.' },
  { n: 3, who: 'person', kind: 'person', related: true, text: 'no, not a badge. you should earn an object from their story, like Lincoln\'s hat' },
  { n: 4, who: 'ai', kind: 'ai_form', text: '[The AI put a form in front of the person.]\nQ: How does a path end?\n  - The hero hands you the object and stays where they are\n  - An embrace\nQ: Who sees a saved place?\n  - Only you' },
  { n: 5, who: 'person', kind: 'person_form', typed: 'I would not sell the packs', text: '[The person answered the AI\'s form (E4).]\nQ: How does a path end?\nPicked: The hero hands you the object and stays where they are\nQ: Who sees a saved place?\nPicked: Only you\nQ: Packs\nTyped: I would not sell the packs\nQ: Tabs\nPicked: Map, Quests, Heroes, Crew' },
  { n: 6, who: 'ai', kind: 'ai_edit', text: 'Write /w/game.md [ARTIFACT] (900 chars)' },
  { n: 7, who: 'person', kind: 'person_edit', text: '[The person changed game.md by hand.]\n- The app opens on Quests.\n+ The app opens on Map.', said: 'The app opens on Map.', removed: 'The app opens on Quests.' },
  { n: 8, who: 'person', kind: 'person', text: 'explain this' },
];
const OUT = (understanding) => ({
  items: [{ category: 'insights', by: 'person', role: 'originated', weight: 3, summary: 'places', event: 1, quote: 'heroes wait at real places, some only you see and some everyone sees' }],
  key_claims: ['Heroes wait at saved places and public places', 'You follow a path and earn an object from the hero\'s story', 'Packs are free', 'The app opens on Map', 'Four tabs'],
  understanding,
});
const vu = (u) => {
  const out = OUT(u);
  return VU(out, EV, VO(out, EV));
};

test('understanding: decided, shaped and edited', () => {
  const r = vu([
    { claim: 1, kind: 'decided', event: 5, quote: 'The hero hands you the object and stays where they are' },
    { claim: 2, kind: 'shaped', event: 5, quote: 'I would not sell the packs', ai_event: 2, ai_quote: 'Packs cost $2 each' },
    { claim: 3, kind: 'edited', event: 7, quote: 'The app opens on Map.' },
    { claim: 4, kind: 'decided', event: 5, quote: 'Map, Quests, Heroes, Crew' },
  ]);
  assert.equal(r.rejected.length, 0, JSON.stringify(r.rejected));
  assert.deepEqual(r.levels, [0, 2, 3, 3, 2], 'a pick is Engaged even though its words are the AI\'s; one form may hold evidence for many claims');
});

test('understanding: shaped before the artifact existed counts when the AI event that stated the claim is named', () => {
  const ok = vu([{ claim: 1, kind: 'shaped', event: 3, quote: 'you should earn an object from their story', ai_event: 2, ai_quote: 'earn a badge at the end' }]);
  assert.deepEqual(ok.levels, [0, 3, 0, 0, 0]);
  const bad = vu([
    { claim: 1, kind: 'shaped', event: 3, quote: 'you should earn an object from their story' }, // no ai_event, before the first edit
    { claim: 1, kind: 'shaped', event: 3, quote: 'you should earn an object from their story', ai_event: 2, ai_quote: 'earn an object at the end' }, // the AI did not say that
    { claim: 1, kind: 'shaped', event: 3, quote: 'you should earn an object from their story', ai_event: 6, ai_quote: 'Write /w/game.md' }, // not before the message
    { claim: 1, kind: 'shaped', event: 3, quote: 'you should earn an object from their story', ai_event: 1, ai_quote: 'heroes wait at real places' }, // a person event
  ]);
  assert.deepEqual(bad.levels, [0, 0, 0, 0, 0]);
  const why = bad.rejected.map((x) => x.reasons.join(' '));
  assert.match(why[0], /no ai_event shows where the AI stated the claim/);
  assert.match(why[1], /ai_quote not found verbatim/);
  assert.match(why[2], /does not come before/);
  assert.match(why[3], /not an AI event/);
});

test('understanding: decided needs a form answer, edited needs a hand edit and something the edit changed', () => {
  const r = vu([
    { claim: 1, kind: 'decided', event: 3, quote: 'you should earn an object' }, // a chat message
    { claim: 3, kind: 'edited', event: 5, quote: 'Only you' }, // a form
    { claim: 3, kind: 'edited', event: 7, quote: 'The app opens on Quests.' }, // a line the person removed
    { claim: 3, kind: 'edited', event: 7, quote: 'The app opens on' }, // was there before the edit
    { claim: 3, kind: 'restated', event: 7, quote: 'The app opens on Map.' }, // a hand edit is not a restatement
  ]);
  assert.deepEqual(r.levels, [0, 0, 0, 0, 0]);
  const why = r.rejected.map((x) => x.reasons.join(' '));
  assert.match(why[0], /not a form answer/);
  assert.match(why[1], /not a hand edit/);
  assert.match(why[2], /not found verbatim in the lines the person wrote/);
  assert.match(why[3], /already in the text before the hand edit/);
  assert.match(why[4], /use "edited"/);
});

test('understanding: origin alone is Engaged; origin plus a later message on the claim is Demonstrated', () => {
  const alone = vu([{ claim: 0, kind: 'origin', origin_item: 0 }]);
  assert.deepEqual(alone.levels, [2, 0, 0, 0, 0]);
  assert.deepEqual(alone.raised, []);
  const plus = vu([{ claim: 0, kind: 'origin', origin_item: 0 }, { claim: 0, kind: 'decided', event: 5, quote: 'Only you' }]);
  assert.deepEqual(plus.levels, [3, 0, 0, 0, 0]);
  assert.deepEqual(plus.raised, [0]);
  // Evidence from the origin message itself is not coming back to it.
  const same = vu([{ claim: 0, kind: 'origin', origin_item: 0 }, { claim: 0, kind: 'asked', event: 1, quote: 'What if heroes wait at real places' }]);
  assert.deepEqual(same.levels, [2, 0, 0, 0, 0]);
  // Two picks without origin stay Engaged.
  assert.deepEqual(vu([{ claim: 1, kind: 'decided', event: 5, quote: 'Only you' }, { claim: 1, kind: 'asked', event: 3, quote: 'not a badge' }]).levels, [0, 2, 0, 0, 0]);
});

test('credit: a hand edit showing a removed AI line does not make the AI\'s quote the person\'s', () => {
  const ev = [
    { n: 1, who: 'person', kind: 'person_edit', text: '- The app opens on Quests, the busiest tab.\n+ The app opens on Map.', said: 'The app opens on Map.', removed: 'The app opens on Quests, the busiest tab.' },
    { n: 2, who: 'ai', kind: 'ai_text', text: 'I had written: The app opens on Quests, the busiest tab.' },
    { n: 3, who: 'person', kind: 'person_form', typed: '', text: 'Q: Start tab\nPicked: Open on the Map tab because heroes are found there' },
    { n: 4, who: 'ai', kind: 'ai_text', text: 'Noted: Open on the Map tab because heroes are found there.' },
  ];
  const r = VO({ items: [
    { category: 'direction', by: 'ai', weight: 1, summary: 'a', event: 2, quote: 'The app opens on Quests, the busiest tab.' },
    { category: 'direction', by: 'ai', weight: 1, summary: 'b', event: 4, quote: 'Open on the Map tab because heroes are found there' },
    { category: 'direction', by: 'person', weight: 2, summary: 'c', event: 1, quote: 'The app opens on Map.' },
    { category: 'direction', by: 'person', weight: 2, summary: 'd', event: 1, quote: 'The app opens on Quests, the busiest tab.' },
  ] }, ev);
  assert.deepEqual(r.items.map((i) => i.summary), ['a', 'b', 'c']);
  assert.match(r.rejected[0].reasons.join(' '), /not found verbatim/);
});
