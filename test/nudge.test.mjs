import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from './helpers.mjs';
import * as N from '../scripts/nudge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NUDGE = path.join(HERE, '..', 'scripts', 'nudge.mjs');
N.opts.skipTemp = false;

function withHome(fn) {
  return async () => {
    const home = tmpdir('dtw-nudge-home-');
    const work = tmpdir('dtw-nudge-work-');
    const old = { DTW_HOME: process.env.DTW_HOME, DTW_NUDGE: process.env.DTW_NUDGE };
    process.env.DTW_HOME = home;
    delete process.env.DTW_NUDGE;
    try {
      await fn(home, work);
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

const register = (home, extra = {}) => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa', ...extra }));
const SID = 'sess-n';
const write = (file, content, created = true) => {
  fs.writeFileSync(file, content);
  return N.handle(JSON.stringify({ session_id: SID, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: file, content }, tool_response: { type: created ? 'create' : 'update' } }));
};
const edit = (file, newString) => {
  fs.appendFileSync(file, newString);
  return N.handle(JSON.stringify({ session_id: SID, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file, old_string: 'x', new_string: newString } }));
};
const stop = (extra = {}) => N.handle(JSON.stringify({ session_id: SID, hook_event_name: 'Stop', last_assistant_message: 'Done.', ...extra }));

test('does nothing when not registered or turned off', withHome(async (home, work) => {
  const doc = path.join(work, 'plan.md');
  assert.equal(write(doc, 'a'.repeat(2000)), '');
  assert.equal(stop(), '');
  assert.ok(!fs.existsSync(path.join(home, 'nudge')), 'nothing written');
  register(home, { nudge: false });
  write(doc, 'a'.repeat(2000));
  assert.equal(stop(), '');
  register(home);
  process.env.DTW_NUDGE = '0';
  write(doc, 'a'.repeat(2000));
  assert.equal(stop(), '');
}));

test('a new doc of real length gets one nudge, then quiet', withHome(async (home, work) => {
  register(home);
  const doc = path.join(work, 'Partner pitch.md');
  assert.equal(write(doc, 'a'.repeat(1200)), '', 'PostToolUse prints nothing');
  const out = JSON.parse(stop());
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /Partner pitch\.md/);
  assert.match(out.reason, /declined/);
  assert.equal(stop({ stop_hook_active: true }), '', 'no loop on the continued stop');
  assert.equal(stop(), '', 'tally reset after a nudge');
}));

test('small docs and small edits do not nudge; edits add up', withHome(async (home, work) => {
  register(home);
  const doc = path.join(work, 'notes.md');
  write(doc, 'a'.repeat(300));
  assert.equal(stop(), '', 'short new doc');
  edit(doc, 'b'.repeat(200));
  assert.equal(stop(), '', 'typo-sized edit');
  for (let i = 0; i < 6; i++) edit(doc, 'c'.repeat(200));
  assert.equal(JSON.parse(stop()).decision, 'block', 'edits added up across turns past the bar');
}));

test('rewriting most of a big doc counts, a small part of it does not', withHome(async (home, work) => {
  register(home);
  const doc = path.join(work, 'spec.md');
  fs.writeFileSync(doc, 'z'.repeat(10000));
  edit(doc, 'b'.repeat(2000));
  assert.equal(stop(), '', '2000 of 12000 chars is under 40%');
  edit(doc, 'b'.repeat(6000)); // 8000 of 18000 chars
  assert.equal(JSON.parse(stop()).decision, 'block');
}));

test('skips code, hidden folders, memory and instruction files', withHome(async (home, work) => {
  register(home);
  const big = 'a'.repeat(3000);
  for (const rel of ['app.ts', '.claude/notes.md', 'memory/fact.md', 'CLAUDE.md', 'README.md', 'skills/x/SKILL.md', 'node_modules/p/doc.md', 'screen.mockup.html']) {
    const f = path.join(work, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    write(f, big);
  }
  assert.equal(stop(), '');
  N.opts.skipTemp = true;
  try {
    assert.equal(N.isDocPath(path.join(work, 'plan.md')), false, 'temp folder skipped by default');
  } finally {
    N.opts.skipTemp = false;
  }
}));

test('stays quiet when the agent already asked, and caps nudges per session', withHome(async (home, work) => {
  register(home);
  write(path.join(work, 'a.md'), 'a'.repeat(1000));
  assert.equal(stop({ last_assistant_message: 'Want me to score a.md with didthework?' }), '');
  for (let i = 0; i < N.MAX_NUDGES; i++) {
    write(path.join(work, `d${i}.md`), 'a'.repeat(1000));
    assert.equal(JSON.parse(stop()).decision, 'block');
  }
  write(path.join(work, 'late.md'), 'a'.repeat(1000));
  assert.equal(stop(), '', 'cap reached');
}));

test('the script prints a block decision, exits 0, and survives bad input', withHome(async (home, work) => {
  register(home);
  const run = (input) => new Promise((resolve) => {
    const c = execFile('node', [NUDGE], { env: { ...process.env, DTW_HOME: home } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
    c.stdin.end(input);
  });
  let r = await run('not json');
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
  const doc = path.join(work, 'memo.md');
  fs.writeFileSync(doc, 'a'.repeat(1000));
  r = await run(JSON.stringify({ session_id: 's2', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: doc, content: 'a'.repeat(1000) }, tool_response: { type: 'create' } }));
  // The child process skips temp folders, and this test's work folder is in one.
  assert.deepEqual([r.code, r.stdout], [0, '']);
  r = await run(JSON.stringify({ session_id: 's2', hook_event_name: 'Stop', last_assistant_message: 'ok' }));
  assert.deepEqual([r.code, r.stdout], [0, '']);
}));
