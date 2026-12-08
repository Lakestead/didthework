import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { tmpdir } from './helpers.mjs';

const ENV_KEYS = ['DTW_HOME', 'DTW_API', 'DTW_PLUGIN_DIR', 'DTW_UPDATE_NO_INSTALL', 'DTW_LIVE', 'DTW_TEST_RELEASE_KEY'];
function withEnv(vals, fn) {
  return async () => {
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    Object.assign(process.env, vals);
    try {
      await fn();
    } finally {
      for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  };
}

const O = await import('../scripts/lib/onboard.mjs');
const { sessionStartOutput } = await import('../scripts/hook.mjs');
const start = (codex = false) => JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart', source: 'startup', transcript_path: codex ? '/u/x/.codex/sessions/a.jsonl' : '/u/x/.claude/projects/p/a.jsonl' });
const noteOf = (out) => (out ? JSON.parse(out).hookSpecificOutput.additionalContext : '');

test('versions compare by number', () => {
  assert.equal(O.newer('0.17.0', '0.16.1'), true);
  assert.equal(O.newer('0.16.10', '0.16.9'), true);
  assert.equal(O.newer('0.16.1', '0.16.1'), false);
  assert.equal(O.newer('0.9.0', '0.10.0'), false);
});

test('session start: an unregistered person is offered setup once, and nothing on other events', withEnv({ DTW_HOME: tmpdir() }, async () => {
  assert.equal(sessionStartOutput(JSON.stringify({ session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' })), '');
  const out = sessionStartOutput(start());
  assert.equal(JSON.parse(out).hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(noteOf(out), /installed but not set up/);
  assert.match(noteOf(out), /dtw\.mjs" setup/);
  assert.match(noteOf(out), /\/didthework:dtw setup/);
  assert.equal(sessionStartOutput(start()), '', 'only once');
}));

test('session start: Codex sessions are shown the $dtw form', withEnv({ DTW_HOME: tmpdir() }, async () => {
  assert.match(noteOf(sessionStartOutput(start(true))), /\$dtw setup/);
}));

test('session start: a registered person is offered a newer version once per version, and nothing when up to date', withEnv({ DTW_HOME: tmpdir() }, async () => {
  fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 'k', token: 'tok_abcdefghijklmnopqrstuvwxyz' }));
  assert.equal(sessionStartOutput(start()), '', 'no newer version known');
  O.noteLatest(O.installedVersion());
  assert.equal(sessionStartOutput(start()), '', 'same version');
  O.noteLatest('99.0.0');
  const note = noteOf(sessionStartOutput(start()));
  assert.match(note, /newer version of didthework \(99\.0\.0\)/);
  assert.match(note, /dtw\.mjs" update/);
  assert.equal(sessionStartOutput(start()), '', 'once for this version');
  O.noteLatest('99.0.1');
  assert.match(noteOf(sessionStartOutput(start())), /99\.0\.1/, 'again for the next version');
}));

test('help names every step in plain words, in either command form', () => {
  const h = O.helpText();
  for (const s of ['/didthework:dtw stamp <file>', '/didthework:dtw sign <id>', '/didthework:dtw mark <id> --format html', '/didthework:dtw update', 'https://didthework.com/docs/']) assert.ok(h.includes(s), s);
  assert.match(O.helpText({ codex: true }), /\$dtw stamp <file>/);
  assert.doesNotMatch(h, /—/);
});

function server(handler) {
  const s = http.createServer(handler);
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)));
}

test('setup lists what is left with the exact command, and says all set when done', withEnv({ DTW_HOME: tmpdir() }, async () => {
  let passkeys = [];
  const s = await server((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/me' ? { handle: 'k', passkeys } : {}));
  });
  process.env.DTW_API = `http://127.0.0.1:${s.address().port}`;
  try {
    let out = await O.setupSteps();
    assert.match(out, /\[ \] 1\. Register a handle\. Ask the person/);
    assert.match(out, /dtw\.mjs" register <handle>/);
    fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 'k', token: 'tok_abcdefghijklmnopqrstuvwxyz' }));
    out = await O.setupSteps();
    assert.match(out, /\[x\] 1\. Register a handle\. Done: k\./);
    assert.match(out, /\[ \] 2\. Set the name/);
    assert.match(out, /\[ \] 3\. Add a passkey/);
    fs.writeFileSync(path.join(process.env.DTW_HOME, 'config.json'), JSON.stringify({ handle: 'k', name: 'K W', token: 'tok_abcdefghijklmnopqrstuvwxyz' }));
    passkeys = [{ id: 'p1' }];
    out = await O.setupSteps();
    assert.match(out, /\[x\] 3\. Add a passkey/);
    assert.match(out, /All set\. Now run: .* help/);
  } finally {
    s.close();
  }
}));

test('update: downloads from the saved link, replaces the plugin folder, and refuses a turned-off link', withEnv({ DTW_HOME: tmpdir(), DTW_UPDATE_NO_INSTALL: '1' }, async () => {
  const work = tmpdir();
  const src = path.join(work, 'src');
  fs.mkdirSync(path.join(src, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(src, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'didthework', version: '99.0.0' }));
  fs.writeFileSync(path.join(src, 'new-file.txt'), 'new');
  const zip = path.join(work, 'p.zip');
  execFileSync('zip', ['-qr', zip, '.'], { cwd: src });
  const bytes = fs.readFileSync(zip);
  // The test's own release key signs the zip; the site serves the signature next to it.
  const pair = crypto.generateKeyPairSync('ed25519');
  const goodSig = `test.${crypto.sign(null, bytes, pair.privateKey).toString('base64url')}`;
  let sig = `test.${'A'.repeat(86)}`;
  let on = true;
  const s = await server((req, res) => {
    if (req.url === '/api/plugin') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ version: '99.0.0' }));
    }
    if (!on) {
      res.statusCode = 404;
      return res.end('no');
    }
    if (req.url === '/get/CODE_abcdefghijklmnopqrstuv/didthework.zip') return res.end(bytes);
    if (req.url === '/get/CODE_abcdefghijklmnopqrstuv/didthework.zip.sig') return res.end(sig);
    res.statusCode = 404;
    res.end('no');
  });
  const base = `http://127.0.0.1:${s.address().port}`;
  process.env.DTW_API = base;
  process.env.DTW_PLUGIN_DIR = path.join(work, 'installed', 'didthework');
  fs.mkdirSync(path.join(process.env.DTW_PLUGIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(process.env.DTW_PLUGIN_DIR, 'old-file.txt'), 'old');
  const said = [];
  const say = (t) => said.push(t);
  try {
    let r = await O.update({ say });
    assert.equal(r.updated, false);
    assert.equal(r.marketplace, true, 'a marketplace install updates through Claude Code and Codex');
    fs.writeFileSync(path.join(process.env.DTW_HOME, 'download-link'), `${base.replace('127.0.0.1', 'localhost')}/get/CODE_abcdefghijklmnopqrstuv\n`);
    process.env.DTW_API = base.replace('127.0.0.1', 'localhost');
    said.length = 0;
    // a download the release key did not sign is never unpacked
    process.env.DTW_TEST_RELEASE_KEY = `test:${pair.publicKey.export({ format: 'jwk' }).x}`;
    r = await O.update({ say });
    assert.deepEqual(r, { updated: false });
    assert.match(said.join('\n'), /not signed by didthework/);
    assert.ok(fs.existsSync(path.join(process.env.DTW_PLUGIN_DIR, 'old-file.txt')), 'the install is untouched');
    delete process.env.DTW_TEST_RELEASE_KEY;
    sig = goodSig;
    r = await O.update({ say });
    assert.deepEqual(r, { updated: false }, 'the test key counts only when named, so the built-in keys refuse it');
    process.env.DTW_TEST_RELEASE_KEY = `test:${pair.publicKey.export({ format: 'jwk' }).x}`;
    said.length = 0;
    r = await O.update({ say });
    assert.deepEqual(r, { updated: true, version: '99.0.0' });
    assert.ok(fs.existsSync(path.join(process.env.DTW_PLUGIN_DIR, 'new-file.txt')));
    assert.ok(!fs.existsSync(path.join(process.env.DTW_PLUGIN_DIR, 'old-file.txt')), 'the old copy is gone');
    assert.deepEqual(fs.readdirSync(path.dirname(process.env.DTW_PLUGIN_DIR)), ['didthework'], 'no leftovers');
    assert.match(said.join('\n'), /reload-plugins/);
    on = false;
    said.length = 0;
    r = await O.update({ say, force: true });
    assert.equal(r.updated, false);
    assert.match(said.join('\n'), /no longer works/);
    assert.ok(fs.existsSync(path.join(process.env.DTW_PLUGIN_DIR, 'new-file.txt')), 'a failed update leaves the install alone');
  } finally {
    s.close();
  }
}));

test('update: a download link on another host is not used, and DTW_API only reaches this computer', withEnv({ DTW_HOME: tmpdir(), DTW_UPDATE_NO_INSTALL: '1' }, async () => {
  fs.mkdirSync(process.env.DTW_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.DTW_HOME, 'download-link'), 'https://evil.example/get/CODE_abcdefghijklmnopqrstuv\n');
  process.env.DTW_API = 'http://127.0.0.1:9';
  const r = await O.update({ say: () => {}, force: true });
  assert.equal(r.marketplace, true, 'treated as no link at all');
  const { apiBase } = await import('../scripts/lib/api.mjs');
  for (const bad of ['https://evil.example', 'http://didthework.com', 'https://didthework.com.evil.example', 'http://localhost.evil.example:80', 'file:///tmp/x', 'nonsense']) {
    process.env.DTW_API = bad;
    assert.equal(apiBase(), 'https://didthework.com', bad);
  }
  process.env.DTW_API = 'http://localhost:8787/';
  assert.equal(apiBase(), 'http://localhost:8787');
}));
