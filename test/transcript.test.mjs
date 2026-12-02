import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscript, loadSession, cleanPersonText } from '../scripts/lib/transcript.mjs';
import { buildEvents } from '../scripts/lib/evidence.mjs';
import { docSetup } from './helpers.mjs';

test('cleanPersonText drops injected blocks and keeps what the person typed', () => {
  assert.equal(cleanPersonText('hello <system-reminder>x\ny</system-reminder>'), 'hello');
  assert.equal(cleanPersonText('<task-notification><task-id>1</task-id></task-notification>'), '');
  assert.equal(cleanPersonText('<local-command-stdout>done</local-command-stdout>'), '');
  assert.equal(
    cleanPersonText('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
    '/model opus',
  );
  assert.equal(cleanPersonText('[Request interrupted by user]'), '');
});

test('parseTranscript: person messages exclude reminders, meta, tool results, compaction summaries', () => {
  const { main } = docSetup();
  const { records } = parseTranscript(main);
  const person = records.filter((r) => r.kind === 'person').map((r) => r.text);
  assert.equal(person.length, 5);
  assert.match(person[0], /^Write a plan for the garden in .*garden plan\.md please\.$/);
  assert.ok(!person.some((p) => p.includes('Injected reminder')));
  assert.ok(!person.some((p) => p.includes('skill body')));
  assert.ok(!person.some((p) => p.includes('continued from a previous conversation')));
  assert.ok(!person.some((p) => p.includes('Set model to opus')));
  assert.equal(person[1], '/model opus');
  assert.equal(person[2], 'Add this exactly: Use raised beds made of cedar to avoid rot.\n\n[image attached]');
  assert.ok(records.some((r) => r.kind === 'compact'));
  assert.ok(!records.some((r) => r.kind === 'ai_text' && r.text === 'private'), 'thinking is not AI text');
  const uses = records.filter((r) => r.kind === 'tool_use').map((r) => r.name);
  assert.deepEqual(uses, ['Write', 'Edit', 'Read', 'Agent', 'Edit']);
});

test('loadSession merges subagent tool calls but not subagent prompts', () => {
  const { main } = docSetup();
  const s = loadSession(main);
  assert.ok(s.records.some((r) => r.sub && r.kind === 'tool_use' && r.name === 'WebSearch'));
  assert.ok(!s.records.some((r) => r.kind === 'person' && r.text.includes('Find when tomatoes')));
});

test('buildEvents numbers events, marks artifact edits, keeps tool output out', () => {
  const { main, doc } = docSetup();
  const s = loadSession(main);
  const { events } = buildEvents([s], new Map([[doc, {}]]), { kind: 'doc', cutAfterLastTouch: true });
  assert.deepEqual(events.map((e) => e.n), events.map((_, i) => i + 1));
  const kinds = events.map((e) => e.kind);
  assert.ok(kinds.includes('ai_edit'));
  assert.ok(kinds.includes('subagent_report'));
  assert.ok(kinds.includes('system'));
  const edits = events.filter((e) => e.kind === 'ai_edit');
  assert.equal(edits.length, 3);
  assert.ok(edits.every((e) => e.text.includes('[ARTIFACT]')));
  const read = events.find((e) => e.kind === 'ai_tools' && e.text.includes('Read'));
  assert.match(read.text, /\(\d+ chars, 5 lines\)/);
  assert.ok(!events.some((e) => e.text.includes('1\t# Garden plan')), 'tool output body not included');
  assert.ok(events.some((e) => e.text.includes('(subagent) WebSearch: tomato harvest month')));
  // cut after the last artifact edit: the closing "thanks" exchange is not evidence
  assert.ok(!events.some((e) => e.text === 'thanks, that is all'));
});

import { renderChunks } from '../scripts/lib/evidence.mjs';

test('large histories: ordered chunks, AI text shortened, every person message kept in full', () => {
  const events = [];
  for (let i = 1; i <= 60; i++) {
    const person = i % 2 === 1;
    events.push({ n: i, t: '2026-01-01T00:00:00.000Z', session: 1, who: person ? 'person' : 'ai', kind: person ? 'person' : 'ai_text', text: (person ? `P${i} ` : `A${i} `) + 'word '.repeat(person ? 1500 : 4000) });
  }
  const { chunks, aiCap } = renderChunks(events, { maxChars: 400_000, chunkChars: 50_000 });
  assert.ok(chunks.length > 1);
  assert.ok(aiCap, 'AI text was shortened');
  const all = chunks.join('\n');
  const order = [...all.matchAll(/^\[E(\d+)\]/gm)].map((m) => Number(m[1]));
  assert.deepEqual(order, events.map((e) => e.n));
  for (const e of events.filter((x) => x.who === 'person')) {
    const block = all.split(/^\[E\d+\]/m)[e.n];
    assert.equal(block.replace(/^.*\n/, '').replace(/\s+/g, ' ').trim(), e.text.trim(), `E${e.n} complete`);
  }
  assert.ok(chunks.every((c) => c.split('\n').every((l) => l.length <= 1000)));
});

import { classifyUserText, relayPromptsFrom } from '../scripts/lib/transcript.mjs';
import { FIX } from './helpers.mjs';
import nodePath from 'node:path';

test('host-injected and relayed user turns are not person messages', () => {
  const c = (t, set) => classifyUserText(t, set);
  assert.deepEqual(c('make it shorter\n\n<NIMBALYST_SYSTEM_MESSAGE>\nThe user is looking at x.md\n</NIMBALYST_SYSTEM_MESSAGE>'), { person: 'make it shorter', relay: '' });
  assert.equal(c('<ACTIVE_DOCUMENT>/a.md</ACTIVE_DOCUMENT>\nfix the intro').person, 'fix the intro');
  assert.deepEqual(c('[System: background task(s) you launched have settled:\n- "x" completed'), { person: '', relay: '' });
  assert.deepEqual(c('[Child Session Update]\nSession: "y"'), { person: '', relay: '' });
  assert.deepEqual(c('You now manage New Session (moved by the user).'), { person: '', relay: '' });
  assert.equal(c('From the parent session, on Karl\'s behalf: continue').relay.length > 0, true);
  assert.equal(c('From the parent session, on Karl\'s behalf: continue').person, '');
  const queued = '[2 messages arrived while you were working, oldest first. Each is labeled with its author; only messages labeled (user) come from the user.]\n\n--- message 1 of 2 (user) ---\nare we still calling them reps?\n\n--- message 2 of 2 (agent a1b2) ---\nreport text';
  assert.deepEqual(c(queued), { person: 'are we still calling them reps?', relay: 'report text' });
  const form = '[Resuming after the user submitted a PromptForUserInput form]\n\n{"answers":{"life":{"type":"multiSelect","selectedIds":["campaign","finish"]},"notes":{"type":"editText","text":"quizzes should be about self discovery"}}}';
  assert.deepEqual(c(form), { person: '[life: chose campaign, finish]\n\nquizzes should be about self discovery', relay: '' });
  const relays = relayPromptsFrom([nodePath.join(FIX, 'parent-session.jsonl')]);
  assert.equal(relays.size, 1);
  assert.deepEqual(c('Port the garden plan to the community plot document and keep the watering schedule exactly as it is.', relays), {
    person: '',
    relay: 'Port the garden plan to the community plot document and keep the watering schedule exactly as it is.',
  });
  assert.equal(c('Port the garden plan somewhere else', relays).person, 'Port the garden plan somewhere else');
});
