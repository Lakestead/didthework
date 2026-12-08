// The name check: dtw check email | code | github | clear, the notes sent with a stamp, reminders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from './helpers.mjs';
import { checkNotes, checkNotices, savedChecks } from '../scripts/lib/check.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dtw.mjs');
const run = (args, env) => new Promise((resolve) => execFile('node', [CLI, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
const TOKEN = 'tok_abcdefghijklmnopqrstuvwxyz';
const day = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);

async function withSite(handler, fn) {
  const seen = [];
  const s = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const [status, data] = handler({ method: req.method, url: req.url, body, seen, base: `http://127.0.0.1:${s.address().port}` });
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(data));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const home = tmpdir();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 'tester', token: TOKEN, name: 'T Ester' }), { mode: 0o600 });
  const env = { DTW_HOME: home, DTW_API: `http://127.0.0.1:${s.address().port}`, DTW_CHECK_POLL_MS: '20', DTW_CHECK_WAIT_MS: '400' };
  const config = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  try {
    await fn({ env, seen, home, config });
  } finally {
    s.close();
  }
}

test('check email then code: the note is saved locally, the address is not', async () => {
  await withSite(({ url }) => {
    if (url === '/api/check/email') return [200, { ok: true, domain: 'example.com', minutes: 15 }];
    if (url === '/api/check/code') return [200, { note: 'NOTE.org', check: { t: 'org', v: 'Example Co', dom: 'example.com', d: day(0) }, valid_until: day(30) }];
    return [404, {}];
  }, async ({ env, seen, config, home }) => {
    const a = await run(['check', 'email', 'someone@example.com'], env);
    assert.equal(a.code, 0, a.stderr);
    assert.match(a.stdout, /mailed to your address at example\.com/);
    assert.match(a.stdout, /dtw check code/);
    assert.deepEqual(seen[0].body, { email: 'someone@example.com' });
    assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
    const b = await run(['check', 'code', '1234-5678'], env);
    assert.equal(b.code, 0, b.stderr);
    assert.deepEqual(seen[1].body, { code: '1234-5678' });
    assert.match(b.stdout, /Company checked: Example Co \(example\.com\)/);
    assert.deepEqual(config().checks.org, { v: 'Example Co', d: day(0), dom: 'example.com', valid_until: day(30), note: 'NOTE.org' });
    assert.equal(config().name, 'T Ester', 'the rest of the config is kept');
    assert.doesNotMatch(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), /someone@/);
    assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);
    const list = await run(['check'], env);
    assert.match(list.stdout, new RegExp(`company Example Co \\(example\\.com\\): checked ${day(0)}, counts on new marks until ${day(30)}`));
    assert.match((await run(['status'], env)).stdout, /Name check: Example Co \(example\.com\) until/);
  });
});

test('check email: the site\'s refusal is shown and nothing is saved', async () => {
  await withSite(() => [400, { error: 'example.org gives a mailbox to anyone' }], async ({ env, config }) => {
    const r = await run(['check', 'email', 'someone@example.org'], env);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /example\.org gives a mailbox to anyone/);
    const c = await run(['check', 'code', '00000000'], env);
    assert.notEqual(c.code, 0);
    assert.equal(config().checks, undefined);
    assert.notEqual((await run(['check', 'email'], env)).code, 0, 'an address is required');
    assert.notEqual((await run(['check', 'nonsense'], env)).code, 0);
  });
});

test('check github: prints the link, then collects the check with the code the page showed', async () => {
  await withSite(({ url, base, body }) => {
    if (url === '/api/check/github') return [200, { url: `${base}/check/github?s=START`, poll: 'p'.repeat(24), minutes: 15 }];
    if (url === '/api/check/github/collect') return body?.code === '1234-5678' ? [200, { note: 'NOTE.gh', check: { t: 'github', v: 'some-user', n: 7, d: day(0) }, valid_until: day(365) }] : [400, { error: 'that code is not right (4 tries left)' }];
    return [404, {}];
  }, async ({ env, seen, config }) => {
    const none = await run(['check', 'github', '1234-5678'], env);
    assert.notEqual(none.code, 0, 'no check was started');
    const r = await run(['check', 'github'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /check\/github\?s=START/);
    assert.match(r.stdout, /names your account \(@tester\)/);
    assert.match(r.stdout, /dtw check github <the code>/);
    assert.equal(config().checks, undefined, 'the link alone saves nothing');
    const wrong = await run(['check', 'github', '0000-0000'], env);
    assert.notEqual(wrong.code, 0);
    assert.match(wrong.stderr, /not right/);
    const done = await run(['check', 'github', '1234-5678'], env);
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /GitHub account checked: github\.com\/some-user/);
    assert.deepEqual(seen.at(-1).body, { poll: 'p'.repeat(24), code: '1234-5678' });
    assert.deepEqual(config().checks.github, { v: 'some-user', d: day(0), n: 7, valid_until: day(365), note: 'NOTE.gh' });
    assert.equal(config().github_check, undefined, 'the waiting check is cleared');
  });
});

test('check github: an unfinished browser step is said plainly, and a link to another site is refused', async () => {
  await withSite(({ url, base }) => (url === '/api/check/github' ? [200, { url: `${base}/check/github?s=S`, poll: 'p'.repeat(24) }] : [202, { pending: true }]), async ({ env, config }) => {
    await run(['check', 'github'], env);
    const r = await run(['check', 'github', '1234-5678'], env);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /browser step is not finished/);
    assert.equal(config().checks, undefined);
  });
  await withSite(() => [200, { url: 'https://evil.example/check/github?s=S', poll: 'p'.repeat(24) }], async ({ env }) => {
    const r = await run(['check', 'github'], env);
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.stdout, /evil\.example/);
  });
});

test('check clear and rotate remove the saved notes', async () => {
  await withSite(({ url, method }) => (url === '/api/check' && method === 'DELETE' ? [200, { ok: true }] : url === '/api/rotate' ? [200, { ok: true, handle: 'tester' }] : [404, {}]), async ({ env, config, home }) => {
    const put = () => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ ...config(), checks: { org: { v: 'Example Co', dom: 'example.com', d: day(0), valid_until: day(30), note: 'N' } } }));
    put();
    const r = await run(['check', 'clear'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Name not checked/);
    assert.equal(config().checks, undefined);
    assert.equal(config().token, TOKEN);
    put();
    const rot = await run(['rotate'], env);
    assert.equal(rot.code, 0, rot.stderr);
    assert.match(rot.stdout, /name checks were cancelled/);
    assert.equal(config().checks, undefined);
    assert.notEqual(config().token, TOKEN);
  });
});

test('notes sent with a stamp: only checks that have not run out; notices say why and when to renew', () => {
  const cfg = { checks: {
    org: { v: 'Example Co', dom: 'example.com', d: day(-40), valid_until: day(-10), note: 'OLD' },
    email: { v: 'example.com', d: day(-1), valid_until: day(80), note: 'OLD-KIND' },
    github: { v: 'some-user', n: 7, d: day(-355), valid_until: day(10), note: 'GH' },
    sso: { note: 'X' },
  } };
  assert.deepEqual(savedChecks(cfg).map((c) => c.t), ['org', 'github']);
  assert.deepEqual(checkNotes(cfg), ['GH']);
  const n = checkNotices(cfg, { checks_dropped: [] });
  assert.equal(n.length, 2);
  assert.match(n[0], /company Example Co \(example\.com\) ran out on .* dtw check email <your address at example\.com>/);
  assert.match(n[1], /GitHub account github\.com\/some-user runs out on .* dtw check github/);
  const fresh = { checks: { org: { v: 'Example Co', dom: 'example.com', d: day(0), valid_until: day(30), note: 'N' } } };
  assert.deepEqual(checkNotices(fresh, { checks_dropped: [] }), []);
  assert.match(checkNotices(fresh, { checks_dropped: [{ t: 'org', reason: 'team not active' }] })[0], /did not accept your saved check of company Example Co \(example\.com\)/);
  assert.match(checkNotices({}, {})[0], /^Name not checked/);
  assert.deepEqual(checkNotes({}), []);
  assert.deepEqual(checkNotes(null), []);
});

test('delete-account: asks for the handle, then deletes on the site and drops the token here', async () => {
  await withSite(({ method, url, body }) => (method === 'DELETE' && url === '/api/me' && body?.confirm === 'tester' ? [200, { ok: true, handle: 'tester' }] : [400, { error: 'no' }]), async ({ env, seen, config }) => {
    const ask = await run(['delete-account'], env);
    assert.notEqual(ask.code, 0);
    assert.match(ask.stderr, /dtw delete-account tester/);
    assert.equal(seen.length, 0, 'nothing is sent until the handle is typed');
    assert.notEqual((await run(['delete-account', 'someone'], env)).code, 0);
    const r = await run(['delete-account', 'tester'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(seen.at(-1).body, { confirm: 'tester' });
    assert.equal(config().token, undefined);
    assert.equal(config().name, 'T Ester', 'local settings and records stay');
  });
});
