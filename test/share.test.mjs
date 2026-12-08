// Stamps live on this machine (November 28, 2026): dtw mark and dtw line read the local record and
// send nothing; a signed result is collected once from the site; dtw migrate copies stamps made
// before then home and deletes them from the site; share and unshare are gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir, signedMark, MARK_ENV, HASH } from './helpers.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dtw.mjs');
const run = (args, env) => new Promise((resolve) => execFile('node', [CLI, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
const ID = 'AbCdEfGhIjKl';
const TOKEN = 'tok_abcdefghijklmnopqrstuvwxyz';
const PROOF = 'https://didthework.com/v#eyJ2IjoxfQ.' + 'A'.repeat(86);
const MARK = {
  proof: PROOF,
  line: `didthework · K · Thinking 3 · Building 2 · Draft · ${PROOF}`,
  trailer: `Did-The-Work: K · Thinking 3 · Building 2 · Draft\nDid-The-Work-Proof: ${PROOF}`,
  marks: { text: `K · didthework: Thinking 3/5, Building 2/5 · Draft\n${PROOF}`, markdown: 'md', html: 'h', slack: 's' },
  badge_svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
};

function listen(handler) {
  const seen = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.statusCode = 401;
        return res.end('{}');
      }
      if (req.url === '/api/session/code') {
        res.statusCode = 201;
        return res.end(JSON.stringify({ code: 'CODE_once_1234567890abcdefghijklmnopqrstuvw', expires_in: 120 }));
      }
      if (handler && handler(req, res, body) !== false) return;
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ s, seen, api: `http://127.0.0.1:${s.address().port}` })));
}

function home(records = []) {
  const h = tmpdir();
  fs.writeFileSync(path.join(h, 'config.json'), JSON.stringify({ handle: 'tester', token: TOKEN }), { mode: 0o600 });
  fs.mkdirSync(path.join(h, 'records'), { recursive: true });
  for (const r of records) fs.writeFileSync(path.join(h, 'records', `2026-11-27T00-00-00-000Z-${r.id}.json`), JSON.stringify(r));
  return h;
}

test('mark comes from the local record; share and unshare are gone', async () => {
  const h = home([{ id: ID, status: 'draft', payload: { kind: 'commit' }, mark: MARK }]);
  const { s, seen, api } = await listen();
  const env = { DTW_HOME: h, DTW_API: api };
  try {
    const m = await run(['mark', ID], env);
    assert.equal(m.code, 0, m.stderr);
    assert.ok(m.stdout.includes(PROOF));
    assert.equal(seen.length, 0, 'a signed stamp sends nothing');
    for (const cmd of ['share', 'unshare']) {
      const r = await run([cmd, ID], env);
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /sharing was removed.*dtw mark/);
    }
    const none = await run(['mark', 'ZZZZZZZZZZZZ'], env);
    assert.match(none.stderr, /no stamp ZZZZZZZZZZZZ on this machine/);
  } finally {
    s.close();
  }
});

test('line for a commit: two trailer lines and the badge saved in the repository', async () => {
  const repo = tmpdir();
  const h = home([{ id: ID, repo, status: 'draft', payload: { kind: 'commit' }, mark: MARK }]);
  const { s, api } = await listen();
  try {
    const r = await run(['line', ID], { DTW_HOME: h, DTW_API: api });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /--trailer 'Did-The-Work: K · Thinking 3 · Building 2 · Draft' --trailer 'Did-The-Work-Proof: https:\/\/didthework\.com\/v#[A-Za-z0-9_.-]+'\n/);
    const badge = path.join(repo, '.didthework', 'badge.svg');
    assert.ok(fs.existsSync(badge));
    assert.match(fs.readFileSync(badge, 'utf8'), /^<svg /);
    assert.ok(r.stdout.includes(`[![didthework](.didthework/badge.svg)](${PROOF})`));
  } finally {
    s.close();
  }
});

test('a stamp from before plugin 0.11.0 points to dtw migrate', async () => {
  const h = home([{ id: ID, payload: { kind: 'doc' }, url: 'https://didthework.com/s/x' }]);
  const { s, api } = await listen();
  try {
    for (const cmd of ['mark', 'line', 'sign']) {
      const r = await run([cmd, ID], { DTW_HOME: h, DTW_API: api });
      assert.notEqual(r.code, 0, cmd);
      assert.match(r.stderr, /dtw migrate/, cmd);
    }
  } finally {
    s.close();
  }
});

test('migrate: copies old stamps home with their marks and tickets, keeps old targets and name, then deletes them from the site', async () => {
  const OLD = 'OldOldOldOld';
  const h = home([{ id: ID, created: '2026-11-20T00:00:00Z', key_claims: ['A claim'], payload: { kind: 'doc', label: 'Consulting agreement' }, url: 'https://didthework.com/s/AbCdEfGhIjKl' }]);
  // The site signs each stamp's mark about that stamp, and the plugin checks it before saving.
  const mine0 = signedMark({ id: ID, name: 'Test Person' });
  const old0 = signedMark({ id: OLD, name: 'Test Person', status: 'draft' });
  let deleted = false;
  let deletedIds = null;
  const legacy = {
    name: 'Test Person',
    targets: { plan: { thinking: 4, doing: 2 } },
    stamps: [
      { id: ID, kind: 'doc', artifact_hash: HASH, label: 'Consulting agreement', created_at: '2026-11-20T00:00:00Z', scores: { thinking: 3 }, counts: {}, name: 'Test Person', trust: { level: 'self', reason: '' }, status: null, ticket: 'tk.mac', ...mine0 },
      { id: OLD, kind: 'doc', artifact_hash: HASH, label: 'notes.md', work_kind: 'plan', created_at: '2026-11-18T00:00:00Z', scores: { thinking: 2 }, counts: { rounds: 2 }, name: 'Test Person', trust: { level: 'self', reason: '' }, status: 'draft', signed_at: '2026-11-18T01:00:00Z', signature: { x: 1 }, ticket: null, ...old0 },
    ],
  };
  const { s, seen, api } = await listen((req, res, body) => {
    if (req.url !== '/api/legacy') return false;
    if (req.method === 'GET') return res.end(JSON.stringify(deleted ? { stamps: [], targets: {}, name: '' } : legacy));
    if (req.method === 'DELETE') {
      deletedIds = JSON.parse(body).ids;
      deleted = true;
      return res.end(JSON.stringify({ ok: true, deleted: deletedIds.length, left: 0 }));
    }
    return false;
  });
  const env = { DTW_HOME: h, DTW_API: api, ...MARK_ENV };
  try {
    const r = await run(['migrate'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Copied 2 stamp\(s\) to this machine \(1 updated, 1 new\) and deleted 2 from the site/);
    assert.deepEqual(seen.map((x) => `${x.method} ${x.url}`), ['GET /api/legacy', 'DELETE /api/legacy'], 'delete only after saving');
    assert.deepEqual(deletedIds.sort(), [ID, OLD].sort(), 'deletes exactly the stamps it saved');
    const files = fs.readdirSync(path.join(h, 'records'));
    assert.equal(files.length, 2);
    const mine = JSON.parse(fs.readFileSync(path.join(h, 'records', files.find((f) => f.endsWith(ID + '.json'))), 'utf8'));
    assert.equal(mine.ticket, 'tk.mac');
    assert.equal(mine.mark.proof, mine0.proof);
    assert.deepEqual(mine.key_claims, ['A claim'], 'local fields are kept');
    const old = JSON.parse(fs.readFileSync(path.join(h, 'records', files.find((f) => f.endsWith(OLD + '.json'))), 'utf8'));
    assert.equal(old.payload.label, 'notes.md');
    assert.equal(old.status, 'draft');
    const cfg = JSON.parse(fs.readFileSync(path.join(h, 'config.json'), 'utf8'));
    assert.equal(cfg.name, 'Test Person');
    assert.deepEqual(cfg.targets, { plan: { thinking: 4, doing: 2 } });
    // sign now works from the ticket
    const sg = await run(['sign', ID, '--print'], env);
    assert.equal(sg.code, 0, sg.stderr);
    assert.match(sg.stdout, /next=\/sign&k=tk\.mac&c=/);
    // running it again is harmless
    const again = await run(['migrate'], env);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h, 'config.json'), 'utf8')).name, 'Test Person');
  } finally {
    s.close();
  }
});

test('rotate: new token made locally, saved as pending first, finished on retry after a lost answer', async () => {
  const home = tmpdir();
  const OLD = 'tok_old_abcdefghijklmnopqrstuvwxyz';
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ handle: 'tester', token: OLD }), { mode: 0o600 });
  let current = OLD;
  let dropAnswer = true;
  const seen = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const auth = (req.headers.authorization || '').replace('Bearer ', '');
      seen.push({ url: req.url, auth });
      res.setHeader('content-type', 'application/json');
      if (auth !== current) { res.statusCode = 401; return res.end('{"error":"missing or invalid token"}'); }
      if (req.url === '/api/rotate') {
        current = JSON.parse(body).new_token;
        if (dropAnswer) { dropAnswer = false; return req.socket.destroy(); }
        return res.end('{"ok":true}');
      }
      if (req.url === '/api/me') return res.end('{}');
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const env = { DTW_HOME: home, DTW_API: `http://127.0.0.1:${s.address().port}` };
  try {
    const first = await run(['rotate'], env);
    assert.notEqual(first.code, 0, 'the answer was lost');
    const mid = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(mid.token, OLD);
    assert.equal(mid.pending_token, current, 'the new token was kept as pending');
    const second = await run(['rotate'], env);
    assert.equal(second.code, 0, second.stderr);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(cfg.token, current);
    assert.equal(cfg.pending_token, undefined);
    assert.match(cfg.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);
  } finally {
    s.close();
  }
});

test('export and import: stamps, name and targets, never the token; a newer signed record wins', async () => {
  const good = signedMark({ id: ID, name: 'K W' });
  const h = home([{ id: ID, created: '2026-11-27T00:00:00Z', status: null, ticket: 'tk.mac', name: 'K W', payload: { kind: 'doc', label: 'Plan', artifact_hash: HASH }, mark: good }]);
  const cfgPath = path.join(h, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ handle: 'tester', token: TOKEN, name: 'K W', targets: { plan: { thinking: 4, doing: 2 } } }), { mode: 0o600 });
  const file = path.join(h, 'backup.json');
  const ex = await run(['export', file], { DTW_HOME: h });
  assert.equal(ex.code, 0, ex.stderr);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes(TOKEN), 'no token in the backup');
  const data = JSON.parse(text);
  assert.equal(data.records.length, 1);
  assert.equal(data.name, 'K W');
  assert.ok(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).last_export);
  // a fresh machine
  const h2 = home();
  // The backup's marks are checked on the way in; the test key counts only with a site on this computer.
  const env2 = { DTW_HOME: h2, DTW_API: 'http://127.0.0.1:9', ...MARK_ENV };
  const im = await run(['import', file], env2);
  assert.equal(im.code, 0, im.stderr);
  assert.match(im.stdout, /Imported 1 stamp/);
  assert.doesNotMatch(im.stdout, /Dropped|Skipped/);
  const cfg2 = JSON.parse(fs.readFileSync(path.join(h2, 'config.json'), 'utf8'));
  assert.equal(cfg2.name, 'K W');
  assert.deepEqual(cfg2.targets, { plan: { thinking: 4, doing: 2 } });
  const m = await run(['mark', ID], env2);
  assert.ok(m.stdout.includes(good.proof), m.stderr);
  // an unsigned backup never overwrites a record signed since
  const f = fs.readdirSync(path.join(h2, 'records'))[0];
  const signed = { ...JSON.parse(fs.readFileSync(path.join(h2, 'records', f), 'utf8')), status: 'final', ticket: null };
  fs.writeFileSync(path.join(h2, 'records', f), JSON.stringify(signed));
  assert.match((await run(['import', file], env2)).stdout, /kept 1 already here/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h2, 'records', f), 'utf8')).status, 'final');
  assert.notEqual((await run(['import', path.join(h2, 'config.json')], env2)).code, 0, 'not a backup');
});

test('a signed result the site held encrypted is opened with the key from the sign link', async () => {
  const { openHeldResult } = await import('../scripts/dtw.mjs');
  const crypto = await import('node:crypto');
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify({ id: ID, status: 'final', claims: ['a claim'] }), 'utf8'), c.final(), c.getAuthTag()]);
  const held = { enc: 1, id: ID, iv: iv.toString('base64url'), ct: ct.toString('base64url') };
  assert.deepEqual(openHeldResult(held, key.toString('base64url')), { id: ID, status: 'final', claims: ['a claim'] });
  assert.equal(openHeldResult(held, crypto.randomBytes(32).toString('base64url')), null, 'the wrong key reads nothing');
  assert.equal(openHeldResult(held, ''), null);
  assert.deepEqual(openHeldResult({ status: 'draft' }, ''), { status: 'draft' }, 'a plain result from an older site is passed through');
});
