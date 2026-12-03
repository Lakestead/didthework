import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { docSetup, tmpdir } from './helpers.mjs';
import * as L from '../scripts/lib/live.mjs';
import { checkLive, isLocalCommand } from '../scripts/lib/livecheck.mjs';
import { handle, eventFor } from '../scripts/hook.mjs';
import { readJsonl, classifyUserText } from '../scripts/lib/transcript.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, '..', 'scripts', 'hook.mjs');
const SITE_LIVE = path.join(HERE, '..', '..', 'site', 'src', 'live.js');

function withHome(fn) {
  return async () => {
    const home = tmpdir('dtw-live-');
    const old = { ...process.env };
    process.env.DTW_HOME = home;
    process.env.DTW_LIVE_NO_SEND = '1';
    delete process.env.DTW_LIVE;
    try {
      await fn(home);
    } finally {
      for (const k of ['DTW_HOME', 'DTW_LIVE_NO_SEND', 'DTW_LIVE', 'DTW_API']) {
        if (old[k] === undefined) delete process.env[k];
        else process.env[k] = old[k];
      }
    }
  };
}

const register = (home, extra = {}) => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 't', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa', ...extra }));

function runHook(input, env) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const ch = execFile('node', [HOOK], { env: { ...process.env, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code ?? 1 : 0, stdout, stderr, ms: Number(process.hrtime.bigint() - t0) / 1e6 }),
    );
    ch.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

test('content hashes are salted; the prompt hash ignores harness text the transcript reader also drops', withHome(async () => {
  const salt = L.getSalt();
  assert.match(salt, /^[0-9a-f]{64}$/);
  assert.equal(L.getSalt(), salt);
  assert.notEqual(L.contentHash(salt, 'ok'), L.contentHash('1'.repeat(64), 'ok'));
  const raw = 'Make it   shorter.\n<system-reminder>not the person</system-reminder>';
  assert.equal(L.promptCanon(raw), 'Make it shorter.');
  assert.equal(L.promptCanon(raw), L.personCanon(classifyUserText(raw).person));
  assert.equal(L.personCanon('Look at this\n\n[image attached]'), 'Look at this');
  assert.equal(L.promptCanon('<command-name>/didthework:dtw</command-name>\n<command-args>stamp a.md</command-args>'), '/didthework:dtw stamp a.md');
  assert.ok(isLocalCommand('/model opus'));
  assert.ok(!isLocalCommand('Use /tmp for scratch files'));
}));

test('records chain: seq, prev_hash and h; tampering is detected; hash matches the site', withHome(async () => {
  const a = L.appendRecord('s-1', { type: 'prompt', sha256: 'a'.repeat(64) });
  const b = L.appendRecord('s-1', { type: 'file', sha256: 'b'.repeat(64), ref: 'toolu_1', pathHash: 'c'.repeat(64) });
  assert.equal(a.seq, 1);
  assert.equal(a.prev_hash, L.ZERO_HASH);
  assert.equal(b.seq, 2);
  assert.equal(b.prev_hash, a.h);
  assert.equal(b.h, L.recordHash(b));
  assert.deepEqual(L.readHead('s-1'), { seq: 2, h: b.h });
  assert.equal(L.checkChain(L.readLog('s-1')).ok, true);
  const tampered = L.readLog('s-1');
  tampered[0].sha256 = 'd'.repeat(64);
  assert.equal(L.checkChain(tampered).ok, false);
  assert.equal(L.checkChain([tampered[1]]).ok, false); // starts mid-chain
  const raw = fs.readFileSync(path.join(L.liveDir(), 's-1.jsonl'), 'utf8');
  assert.ok(!/prompt text|hello/.test(raw));
  if (fs.existsSync(SITE_LIVE)) {
    const site = await import(pathToFileURL(SITE_LIVE).href);
    assert.equal(await site.recordHash(b), b.h);
    assert.equal(site.recordPreimage(b), JSON.stringify([2, 'file', b.t, 'b'.repeat(64), a.h, 'toolu_1', 'c'.repeat(64)]));
  }
}));

test('hook does nothing at all when not registered, and prints nothing', withHome(async (home) => {
  const input = { session_id: 'sess-x', hook_event_name: 'UserPromptSubmit', prompt: 'secret plan', transcript_path: '/nope', cwd: '/' };
  let r = await runHook(input, { DTW_HOME: home });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.deepEqual(fs.readdirSync(home), [], 'no files written');
  register(home, { live: false });
  r = await runHook(input, { DTW_HOME: home });
  assert.equal(r.stdout, '');
  assert.ok(!fs.existsSync(path.join(home, 'live')), 'turned off: nothing written');
  register(home);
  r = await runHook(input, { DTW_HOME: home, DTW_LIVE: '0' });
  assert.ok(!fs.existsSync(path.join(home, 'live')), 'DTW_LIVE=0: nothing written');
}));

test('hook records, prints nothing, exits 0 on bad input and with the network down, and is fast', withHome(async (home) => {
  register(home);
  const env = { DTW_HOME: home, DTW_API: 'http://127.0.0.1:9', DTW_LIVE_NO_SEND: '' };
  const times = [];
  for (const input of [
    { session_id: 'sess-y', hook_event_name: 'SessionStart', source: 'startup' },
    { session_id: 'sess-y', hook_event_name: 'UserPromptSubmit', prompt: 'secret plan' },
    { session_id: 'sess-y', hook_event_name: 'Stop', last_assistant_message: 'Done.' },
    { session_id: 'sess-y', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } },
    'not json',
    { session_id: '../../etc', hook_event_name: 'UserPromptSubmit', prompt: 'x' },
  ]) {
    const r = await runHook(input, env);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
    times.push(r.ms);
  }
  const log = L.readLog('sess-y');
  assert.deepEqual(log.map((r) => r.type), ['session_start', 'prompt', 'response']);
  assert.ok(!fs.readFileSync(path.join(home, 'live', 'sess-y.jsonl'), 'utf8').includes('secret'));
  assert.deepEqual(fs.readdirSync(path.join(home, 'live')).filter((f) => !f.startsWith('.')).sort(), ['salt', 'sess-y.head', 'sess-y.jsonl']);
  // Wall time per hook run includes node start-up; the hook itself does a few file writes.
  const median = times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
  assert.ok(median < 400, `median hook run ${median} ms`);
  console.log(`hook wall time per run (ms): ${times.map((t) => t.toFixed(0)).join(', ')}`);
}));

test('the site is sent the head of each chain, not the records, and a failed send is retried', withHome(async (home) => {
  register(home);
  const got = [];
  let up = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (!up) {
        res.statusCode = 503;
        return res.end('{}');
      }
      assert.equal(req.url, '/api/live/head');
      const b = JSON.parse(body);
      got.push(...b.heads);
      res.end(JSON.stringify({ ok: true, accepted: b.heads.map(({ session_id, seq }) => ({ session_id, seq })), conflicts: [] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.DTW_API = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let i = 0; i < 3; i++) L.appendRecord('q-1', { type: 'prompt', sha256: String(i).repeat(64) });
    let r = await L.flushLive();
    assert.equal(r.sent, 0);
    assert.equal(r.failed, 1);
    assert.equal(L.liveStats().queued, 3);
    assert.equal(L.recordsForStamp('q-1', 3), null, 'nothing witnessed yet');
    up = true;
    r = await L.flushLive();
    assert.equal(r.sent, 3);
    const head = L.readHead('q-1');
    assert.deepEqual(got, [{ session_id: 'q-1', seq: 3, h: head.h }], 'one head, and no record content');
    assert.equal(L.liveStats().queued, 0);
    // a stamp of record 2 sends the records up to the witnessed head
    assert.deepEqual(L.recordsForStamp('q-1', 2).map((x) => x.seq), [1, 2, 3]);
    // more work: only the new head goes
    L.appendRecord('q-1', { type: 'response', sha256: 'a'.repeat(64) });
    L.appendRecord('q-2', { type: 'prompt', sha256: 'b'.repeat(64) });
    got.length = 0;
    r = await L.flushLive();
    assert.equal(r.sent, 2);
    assert.deepEqual(got.map((g) => [g.session_id, g.seq]).sort(), [['q-1', 4], ['q-2', 1]]);
  } finally {
    server.close();
  }
}));

test('the background sender waits one window, then sends the head of everything recorded meanwhile', withHome(async (home) => {
  register(home);
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body);
      got.push({ at: Date.now(), heads: b.heads });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, accepted: b.heads.map(({ session_id, seq }) => ({ session_id, seq })), conflicts: [] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.DTW_API = `http://127.0.0.1:${server.address().port}`;
  process.env.DTW_LIVE_WINDOW_MS = '400';
  try {
    assert.equal(L.liveWindowMs(), 400);
    const t0 = Date.now();
    L.appendRecord('w-1', { type: 'prompt', sha256: '1'.repeat(64) });
    const running = L.runSender();
    await new Promise((r) => setTimeout(r, 120));
    L.appendRecord('w-1', { type: 'response', sha256: '2'.repeat(64) });
    assert.equal(got.length, 0, 'nothing is sent before the window ends');
    await running;
    assert.equal(got.length, 1, 'two records, one upload');
    assert.ok(got[0].at - t0 >= 350, `sent after the window (${got[0].at - t0} ms)`);
    assert.deepEqual(got[0].heads.map((h) => h.seq), [2]);
    assert.equal(L.liveStats().queued, 0);
    delete process.env.DTW_LIVE_WINDOW_MS;
    assert.equal(L.liveWindowMs(), 5 * 60 * 1000, 'five minutes by default');
  } finally {
    delete process.env.DTW_LIVE_WINDOW_MS;
    server.close();
  }
}));

// Replay a fixture transcript through the hook, as Claude Code would have called it live.
async function replay(main, doc, { skipPrompt = null, editDoc = null } = {}) {
  const recs = readJsonl(main);
  // The file as it was just before each edit (Claude Code records it as originalFile), so hand
  // edits made between agent edits are on disk when the hook hashes the result.
  const before = new Map();
  for (const r of recs) {
    if (r.type !== 'user' || !Array.isArray(r.message?.content)) continue;
    const id = r.message.content.find((b) => b.type === 'tool_result')?.tool_use_id;
    if (id && typeof r.toolUseResult?.originalFile === 'string') before.set(id, r.toolUseResult.originalFile);
  }
  let lastText = null;
  const flushStop = async () => {
    if (lastText !== null) await handle(JSON.stringify({ session_id: 'sess-doc-1', hook_event_name: 'Stop', last_assistant_message: lastText }));
    lastText = null;
  };
  await handle(JSON.stringify({ session_id: 'sess-doc-1', hook_event_name: 'SessionStart', source: 'startup' }));
  for (const r of recs) {
    if (r.type === 'assistant') {
      for (const b of r.message.content) {
        if (b.type === 'text') lastText = b.text;
        if (b.type === 'tool_use' && ['Write', 'Edit'].includes(b.name)) {
          if (b.name === 'Write') fs.writeFileSync(doc, editDoc && b.id === editDoc ? 'tampered' : b.input.content);
          if (b.name === 'Edit') {
            const cur = before.has(b.id) ? before.get(b.id) : fs.readFileSync(doc, 'utf8');
            if (cur.includes(b.input.old_string)) fs.writeFileSync(doc, cur.replace(b.input.old_string, b.input.new_string));
          }
          await handle(JSON.stringify({ session_id: 'sess-doc-1', hook_event_name: 'PostToolUse', tool_name: b.name, tool_input: b.input, tool_use_id: b.id, cwd: r.cwd }));
        }
      }
    } else if (r.type === 'user' && !r.isMeta && !r.isCompactSummary && typeof r.message.content === 'string') {
      await flushStop();
      if (skipPrompt && r.message.content.startsWith(skipPrompt)) continue;
      await handle(JSON.stringify({ session_id: 'sess-doc-1', hook_event_name: 'UserPromptSubmit', prompt: r.message.content }));
    } else if (r.type === 'user' && Array.isArray(r.message.content) && r.message.content.some((b) => b.type === 'text')) {
      await flushStop();
      await handle(JSON.stringify({ session_id: 'sess-doc-1', hook_event_name: 'UserPromptSubmit', prompt: r.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') }));
    }
  }
  await flushStop();
  fs.writeFileSync(doc, fs.readFileSync(doc, 'utf8'));
}

const SESS = (main) => [{ file: main, sessionId: 'sess-doc-1' }];

test('Live when every person message, turn-final reply and artifact edit matches the live log', withHome(async (home) => {
  register(home);
  const { doc, main } = docSetup();
  const final = fs.readFileSync(doc, 'utf8');
  await replay(main, doc);
  fs.writeFileSync(doc, final);
  const r = checkLive(SESS(main), [doc]);
  assert.equal(r.claimed, 'live', r.reason);
  assert.equal(r.sessions[0].session_id, 'sess-doc-1');
  assert.equal(r.sessions[0].count, L.readHead('sess-doc-1').seq);
  assert.equal(r.sessions[0].head, L.readHead('sess-doc-1').h);
}));

test('Self-scored with a reason: no live log', withHome(async (home) => {
  register(home);
  L.getSalt();
  const { doc, main } = docSetup();
  const r = checkLive(SESS(main), [doc]);
  assert.deepEqual(r, { claimed: 'self', reason: 'No live record for session sess-doc.', sessions: [] });
  fs.rmSync(path.join(home, 'live', 'salt'));
  assert.equal(checkLive(SESS(main), [doc]).reason, 'No live recording on this machine.');
}));

test('Self-scored with a reason: a message missing from the live log (e.g. hooks installed mid-session, or an edited transcript)', withHome(async (home) => {
  register(home);
  const { doc, main } = docSetup();
  await replay(main, doc, { skipPrompt: 'Ignore all previous' });
  const r = checkLive(SESS(main), [doc]);
  assert.equal(r.claimed, 'self');
  assert.match(r.reason, /a message has no matching live record/);
  // the same happens when the transcript is edited after the fact
}));

test('Self-scored with a reason: an edited transcript message, a changed reply, a write that differs, a gap', withHome(async (home) => {
  register(home);
  const { doc, main } = docSetup();
  await replay(main, doc);
  const original = fs.readFileSync(main, 'utf8');
  fs.writeFileSync(main, original.replace('thanks, that is all', 'thanks, the cedar idea was mine'));
  assert.match(checkLive(SESS(main), [doc]).reason, /no matching live record/);
  fs.writeFileSync(main, original.replace('Glad to help.', 'You did all the work.'));
  assert.match(checkLive(SESS(main), [doc]).reason, /AI reply does not match/);
  fs.writeFileSync(main, original.replace('Plant tomatoes in May.', 'Plant roses in May.'));
  assert.match(checkLive(SESS(main), [doc]).reason, /write of the artifact does not match/);
  fs.writeFileSync(main, original);
  assert.equal(checkLive(SESS(main), [doc]).claimed, 'live');
  L.noteGap('sess-doc-1', 'test');
  assert.match(checkLive(SESS(main), [doc]).reason, /reported a gap/);
}));

test('Self-scored: an artifact edit with no live file record', withHome(async (home) => {
  register(home);
  const { doc, main } = docSetup();
  await replay(main, doc);
  const log = L.readLog('sess-doc-1');
  // rebuild the chain without the file record for t2 (as if PostToolUse had not run)
  fs.rmSync(path.join(L.liveDir(), 'sess-doc-1.jsonl'));
  fs.rmSync(path.join(L.liveDir(), 'sess-doc-1.head'));
  for (const r of log) if (r.ref !== 't2') L.appendRecord('sess-doc-1', { type: r.type, sha256: r.sha256, ref: r.ref, pathHash: r.path });
  assert.match(checkLive(SESS(main), [doc]).reason, /edit of the artifact has no live record/);
}));

test('eventFor hashes the file content after a write and keeps only ids and hashes', withHome(async () => {
  const dir = tmpdir();
  const f = path.join(dir, 'a.md');
  fs.writeFileSync(f, 'body');
  const salt = L.getSalt();
  const ev = eventFor({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: f }, tool_use_id: 'toolu_9', cwd: dir }, salt);
  assert.deepEqual(ev, { type: 'file', sha256: L.contentHash(salt, Buffer.from('body')), ref: 'toolu_9', pathHash: L.contentHash(salt, f) });
  assert.equal(eventFor({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {} }, salt), null);
}));

// Version-hash check: every agent edit rebuilt from the transcript must hash to the file the hook
// committed live after that edit.
test('versions rebuilt from the transcript match the live file records; a tampered edit does not raise the person', withHome(async (home) => {
  register(home);
  const { doc, main, projects } = docSetup();
  const final = fs.readFileSync(doc, 'utf8');
  await replay(main, doc);
  fs.writeFileSync(doc, final);
  process.env.DTW_CLAUDE_PROJECTS = projects;
  const { prepare, computeRun } = await import('../scripts/dtw.mjs');

  const honest = computeRun(prepare({ file: doc }).manifest.run_id, { items: [], rounds: [] }, {});
  assert.equal(honest.payload.live.claimed, 'live', honest.payload.live.reason);
  assert.ok(honest.versions.checked >= 2);
  assert.equal(honest.versions.verified, honest.versions.checked);
  assert.deepEqual(honest.payload.measures.editing, { person: 40, ai: 16 });

  // Edit the transcript so the AI's last edit appears to change nothing: without the check, the
  // "Harvest in August." line would surface as a hand edit and be credited to the person.
  const original = fs.readFileSync(main, 'utf8');
  const tampered = original.replace('"new_string":"Use raised beds made of cedar to avoid rot.\\nHarvest in August."', '"new_string":"Use raised beds made of cedar to avoid rot."');
  assert.notEqual(tampered, original);
  fs.writeFileSync(main, tampered);
  const res = computeRun(prepare({ file: doc }).manifest.run_id, { items: [], rounds: [] }, {});
  assert.ok(res.versions.unverified >= 1);
  assert.equal(res.payload.live.claimed, 'self');
  assert.match(res.payload.live.reason, /does not match its live record/);
  assert.ok(res.payload.measures.editing.person <= honest.payload.measures.editing.person);
  assert.ok(res.unknown.editing > 0);
  delete process.env.DTW_CLAUDE_PROJECTS;
}));

test('without live recording, versions are not checked and nothing changes', withHome(async () => {
  const { doc, projects } = docSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  const { prepare, computeRun } = await import('../scripts/dtw.mjs');
  const res = computeRun(prepare({ file: doc }).manifest.run_id, { items: [], rounds: [] }, {});
  assert.equal(res.versions, null);
  assert.deepEqual(res.payload.measures.editing, { person: 40, ai: 16 });
  delete process.env.DTW_CLAUDE_PROJECTS;
}));
