import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { docSetup, tmpdir, signedMark, MARK_ENV } from './helpers.mjs';
import { hashArtifact } from '../scripts/lib/score.mjs';

const raw0 = (p) => JSON.stringify(p);
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dtw.mjs');

function run(args, env) {
  return new Promise((resolve) => {
    execFile('node', [CLI, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

test('register, prepare, finalize --dry-run, finalize: payload only, score line written', async () => {
  const { doc, projects } = docSetup();
  const home = tmpdir();
  const seen = [];
  let signedNow = false; // the person signs in the browser after the sign link opens
  let stamped = null; // what the stamp sent, which the mark is signed about
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/session/code') {
        res.statusCode = 201;
        return res.end(JSON.stringify({ code: 'CODE_once_1234567890abcdefghijklmnopqrstuvw', expires_in: 120 }));
      }
      if (req.url === '/api/register') {
        res.statusCode = 201;
        return res.end(JSON.stringify({ handle: 'tester', token: 'tok_abc' }));
      }
      // The fake site signs real marks with the test key, about the hash and kind the stamp sent.
      // The links are the site's own, as in a real answer: since December 7, 2026 the document hash
      // leaves out a score line only when it ends with a didthework.com link.
      const origin = 'https://didthework.com';
      if (req.url === '/api/sign/result/x7Kq2m' && signedNow) {
        return res.end(JSON.stringify({ id: 'x7Kq2m', status: 'final', claims: ['Water twice a week'], quick_approval: false, signed_at: '2026-11-28T10:00:00Z', signature: { signed_payload: '{}' }, ...signedMark({ origin, id: 'x7Kq2m', kind: stamped.kind, h: stamped.artifact_hash, name: 'Test Person', status: 'final' }) }));
      }
      if (req.url === '/api/stamps') {
        stamped = JSON.parse(body);
        res.statusCode = 201;
        return res.end(JSON.stringify({ id: 'x7Kq2m', created_at: '2026-11-28T09:00:00Z', scores: {}, name: '@tester', trust: { level: 'self', reason: '' }, ticket: 'TICKETbody.TICKETmac', ...signedMark({ origin, id: 'x7Kq2m', kind: stamped.kind, h: stamped.artifact_hash, name: '@tester', understanding: 2 }) }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { DTW_HOME: home, DTW_CLAUDE_PROJECTS: projects, DTW_API: `http://127.0.0.1:${server.address().port}`, ...MARK_ENV };
  try {
    const bad = await run(['register', 'API'], env);
    assert.notEqual(bad.code, 0);
    const reg = await run(['register', 'tester'], env);
    assert.equal(reg.code, 0, reg.stderr);
    const cfgPath = path.join(home, 'config.json');
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')), { handle: 'tester', token: 'tok_abc' });

    const prep = await run(['prepare', doc], env);
    assert.equal(prep.code, 0, prep.stderr);
    let runId = prep.stdout.match(/RUN_ID=(\S+)/)[1];
    assert.match(prep.stdout, /about [\d,]+ tokens/);

    let out = path.join(home, 'work', runId, 'scorer-output.json');
    const events = JSON.parse(fs.readFileSync(path.join(home, 'work', runId, 'events.json'), 'utf8'));
    const ev = (re) => events.find((e) => re.test(e.text)).n;
    fs.writeFileSync(
      out,
      JSON.stringify({
        model: 'claude-test-1',
        items: [
          { category: 'direction', by: 'person', role: 'originated', weight: 3, turning_point: true, summary: 'Asked for a garden plan', event: ev(/^Write a plan/), quote: 'Write a plan for the garden' },
          { category: 'insights', by: 'ai', role: 'accepted', weight: 1, turning_point: false, summary: 'Water twice a week', event: ev(/I suggest watering/), quote: 'I suggest watering twice a week.' },
          { category: 'research', by: 'ai', weight: 1, turning_point: false, summary: 'Harvest in August', event: ev(/usually harvested in August/), quote: 'usually harvested in August' },
          { category: 'insights', by: 'person', weight: 3, turning_point: true, summary: 'invented', event: ev(/^Write a plan/), quote: 'plant only roses' },
        ],
        rounds: [{ event: ev(/^Add this exactly/), type: 'change_request', round: true, key: false }],
        key_claims: ['Plant tomatoes in early May', '', 'Water twice a week'],
        understanding: [
          { claim: 0, kind: 'origin', origin_item: 0 },
          { claim: 2, kind: 'origin', origin_item: 1 }, // item 1 is the AI's: thrown out
          { claim: 2, kind: 'asked', event: ev(/^Write a plan/), quote: 'plant only roses' }, // not in the record
        ],
      }),
    );
    const before = fs.readFileSync(doc, 'utf8');
    const scorerOut = fs.readFileSync(out, 'utf8');
    const dry = await run(['finalize', runId, out, '--dry-run'], env);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /DRY RUN/);
    assert.match(dry.stdout, /Rejected: 1/);
    assert.match(dry.stdout, /Trust: Self-scored \(No live recording on this machine\.\)/);
    assert.match(dry.stdout, /  - Water twice a week \[Not shown\]/);
    assert.match(dry.stdout, /  - Plant tomatoes in early May \[Engaged\]/);
    assert.match(dry.stdout, /Understanding 2: evidence on 1 of 2 key claims, 2 of 6 points/);
    assert.match(dry.stdout, /rejected understanding evidence 1 \(origin, claim 2\): origin_item 1 is credited to the AI/);
    assert.match(dry.stdout, /rejected understanding evidence 2 \(asked, claim 2\): quote not found verbatim/);
    assert.match(dry.stdout, /didthework · @tester · Thinking \d · Writing \d · Understanding 2 · Not signed · /);
    assert.equal(fs.readFileSync(doc, 'utf8'), before, 'dry run leaves the file alone');
    assert.equal(seen.filter((s) => s.url === '/api/stamps').length, 0, 'dry run sends nothing');

    const fin = await run(['finalize', runId, out], env);
    assert.equal(fin.code, 0, fin.stderr);
    const stamp = seen.find((s) => s.url === '/api/stamps');
    assert.equal(stamp.auth, 'Bearer tok_abc');
    const p = stamp.body;
    assert.deepEqual(Object.keys(p).sort(), ['artifact_hash', 'artifact_hash_loose', 'counts', 'items', 'kind', 'live', 'measures', 'scorer', 'understanding'], 'no label, kind of work, replaced stamp, commit id or name before one is set');
    assert.match(p.artifact_hash_loose, /^[0-9a-f]{64}$/, 'docs send the loose hash');
    assert.deepEqual(p.understanding, { claims: 2, levels: [2, 0] }, 'levels only: no claim text, no quotes');
    assert.deepEqual(p.live, { claimed: 'self', reason: 'No live recording on this machine.', sessions: [] });
    assert.ok(!raw0(p).includes('tomatoes'), 'key claims are not sent with the stamp');
    for (const it of p.items) assert.deepEqual(Object.keys(it).sort(), ['by', 'category', 'turning_point', 'weight'], 'no item summaries');
    assert.ok(!raw0(p).includes('garden'), 'no label or summary text');
    const raw = JSON.stringify(p);
    assert.ok(!raw.includes('Write a plan for the garden'), 'no conversation text in the payload');
    assert.ok(!raw.includes('raised beds'), 'no artifact text in the payload');
    assert.equal(p.items.length, 2);
    // Since December 7, 2026 the session and round counts, the scorer's model and its prompt hash
    // stay in the local record; the site gets the word count and the scorer version.
    assert.deepEqual(p.counts, { words: 24 });
    assert.deepEqual(Object.keys(p.scorer), ['version']);
    assert.match(p.scorer.version, /^[0-9.]+$/);
    assert.deepEqual(p.measures.research, { person: 0, ai: 1 });
    assert.equal(p.artifact_hash, hashArtifact(before));
    const after = fs.readFileSync(doc, 'utf8');
    assert.match(after.trimEnd().split('\n').pop(), /^didthework · @tester · Thinking \d · Writing \d · Understanding 2 · Not signed · https:\/\/didthework\.com\/v#[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/);
    assert.match(fin.stdout, /dtw sign x7Kq2m/);
    assert.equal(hashArtifact(after), hashArtifact(before), 'score line does not change the hash');
    assert.equal(fs.readdirSync(path.join(home, 'records')).length, 1);
    const rec = JSON.parse(fs.readFileSync(path.join(home, 'records', fs.readdirSync(path.join(home, 'records'))[0]), 'utf8'));
    assert.deepEqual(rec.key_claims, ['Plant tomatoes in early May', 'Water twice a week']);
    assert.deepEqual(rec.payload.counts, { sessions: 1, rounds: 1, key_rounds: 0, span_days: 1, words: 24 }, 'the local record keeps the counts');
    assert.equal(rec.payload.scorer.model, 'claude-test-1');
    assert.match(rec.payload.scorer.prompt_hash, /^[0-9a-f]{64}$/);
    assert.equal(rec.payload.artifact_ref, '');
    assert.equal(rec.ticket, 'TICKETbody.TICKETmac', 'the sealed ticket is kept here');
    assert.match(rec.mark.proof, /\/v#[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/);
    assert.equal(rec.mark.statement.h, p.artifact_hash, 'the saved statement is the one read from the signed link');
    assert.equal(rec.name, '@tester');
    assert.equal(rec.status, null);
    assert.equal(fs.statSync(path.join(home, 'records', fs.readdirSync(path.join(home, 'records'))[0])).mode & 0o777, 0o600);

    // Optional summary at stamp time: the person's own words, judged per key claim, capped at Engaged.
    // The evidence package (conversation excerpts) is deleted once the stamp is saved.
    assert.equal(fs.existsSync(path.join(home, 'work', runId)), false);
    const prepB = await run(['prepare', doc], env);
    assert.equal(prepB.code, 0, prepB.stderr);
    runId = prepB.stdout.match(/RUN_ID=(\S+)/)[1];
    out = path.join(home, 'work', runId, 'scorer-output.json');
    fs.writeFileSync(out, scorerOut);
    assert.equal((await run(['finalize', runId, out, '--dry-run'], env)).code, 0);

    const sumFile = path.join(home, 'my-summary.txt');
    fs.writeFileSync(sumFile, 'too short');
    assert.notEqual((await run(['summary', runId, sumFile], env)).code, 0, 'a summary needs a few sentences');
    fs.writeFileSync(sumFile, 'We put the tomatoes in at the start of May and the beds get water two times every week. Plant tomatoes in early May.');
    const sm = await run(['summary', runId, sumFile], env);
    assert.equal(sm.code, 0, sm.stderr);
    const sumIndex = sm.stdout.match(/SUMMARY_INDEX=(\S+)/)[1];
    const pkg = fs.readFileSync(sumIndex, 'utf8');
    assert.match(pkg, /0\. Plant tomatoes in early May\n1\. Water twice a week/);
    assert.match(pkg, /<<<SUMMARY\nWe put the tomatoes in/);
    const noJudge = await run(['finalize', runId, out, '--dry-run'], env);
    assert.match(noJudge.stdout, /Understanding 2:/, 'a summary nobody judged changes nothing');
    fs.writeFileSync(
      path.join(home, 'work', runId, 'summary-output.json'),
      JSON.stringify({ matches: [
        { claim: 1, quote: 'the beds get water two times every week' },
        { claim: 0, quote: 'We put the tomatoes in at the start of May' }, // already Engaged by origin: stays, not marked
        { claim: 1, quote: 'the beds get watered daily' }, // not in the summary
        { claim: 0, quote: 'Plant tomatoes in early May' }, // short, fine as a quote, but claim 0 is already at 2
      ] }),
    );
    const withSum = await run(['finalize', runId, out, '--dry-run'], env);
    assert.equal(withSum.code, 0, withSum.stderr);
    assert.match(withSum.stdout, /Understanding 3: evidence on 2 of 2 key claims, 4 of 6 points/);
    assert.match(withSum.stdout, /  - Water twice a week \[Engaged, from your summary\]/);
    assert.match(withSum.stdout, /  - Plant tomatoes in early May \[Engaged\]/);
    assert.match(withSum.stdout, /Summary at stamp time: 1 claim\(s\) raised to Engaged/);
    assert.match(withSum.stdout, /rejected summary match 2 \(claim 1\): quote not found verbatim in the summary/);
    assert.match(withSum.stdout, /"understanding": \{\s*"claims": 2,\s*"levels": \[\s*2,\s*2\s*\],\s*"summary": \[\s*0,\s*1\s*\]/);
    assert.ok(!withSum.stdout.split('Payload that would be POSTed')[1].split('\n\nArtifact:')[0].includes('two times every week'), 'the summary text is not in the payload');
    const ignored = await run(['finalize', runId, out, '--dry-run', '--no-summary'], env);
    assert.match(ignored.stdout, /Understanding 2:/);

    // name, sign link (claims in the fragment), and the line rewritten after signing
    const nm = await run(['name', 'Test', 'Person'], env);
    assert.equal(nm.code, 0, nm.stderr);
    assert.equal(seen.filter((x) => x.url.startsWith('/api/me')).length, 0, 'the name stays on this machine');
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).name, 'Test Person');
    const sg = await run(['sign', 'x7Kq2m', '--print'], env);
    const link = sg.stdout.split('\n')[0];
    const m = /^(.*)\/login#s=CODE_once_1234567890abcdefghijklmnopqrstuvw&next=\/sign&k=TICKETbody\.TICKETmac&c=([A-Za-z0-9_-]+)&l=([A-Za-z0-9_-]+)&e=([A-Za-z0-9_-]{43})$/.exec(link);
    assert.doesNotMatch(link, /tok_abc/, 'the token is never in a link');
    assert.ok(m, link);
    assert.deepEqual(JSON.parse(Buffer.from(m[2], 'base64url').toString('utf8')), ['Plant tomatoes in early May', 'Water twice a week']);
    assert.match(JSON.parse(Buffer.from(m[3], 'base64url').toString('utf8')), /garden/, 'the label rides in the fragment');
    signedNow = true;
    const mk = await run(['mark', 'x7Kq2m'], env);
    assert.equal(mk.code, 0, mk.stderr);
    assert.match(mk.stdout, /^Signed: Test Person · didthework: Thinking 4\/5, Writing 1\/5 · Final\nhttp/);
    const mkMd = await run(['mark', 'x7Kq2m', '--format', 'markdown'], env);
    assert.match(mkMd.stdout, /^\*Test Person\* · \[didthework\]\(http/);
    const mkBad = await run(['mark', 'x7Kq2m', '--format', 'pdf'], env);
    assert.notEqual(mkBad.code, 0);
    const ln = await run(['line', 'x7Kq2m'], env);
    assert.equal(ln.code, 0, ln.stderr);
    const relined = fs.readFileSync(doc, 'utf8');
    assert.match(relined.trimEnd().split('\n').pop(), /^didthework · Test Person · Thinking 4 · Writing 1 · Final · /);
    assert.equal(relined.split('\n').filter((l) => l.startsWith('didthework')).length, 1, 'no stale line left');
    assert.equal(hashArtifact(relined), hashArtifact(before));

    // re-stamping the same doc sets replaces automatically
    fs.writeFileSync(doc, before);
    const fin2 = await run(['finalize', runId, out, '--dry-run'], env);
    assert.equal(fin2.code, 0, fin2.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'work', runId, 'record.dry-run.json'), 'utf8')).payload.replaces, 'x7Kq2m', 'kept in the local record');
    assert.doesNotMatch(fin2.stdout, /"replaces"/, 'and never sent');

    const open = await run(['open'], env);
    assert.equal(open.stdout.split('\n')[0], `${env.DTW_API}/login#s=CODE_once_1234567890abcdefghijklmnopqrstuvw`);

    // signed: the record keeps the result; signing again is refused
    const signedRec = JSON.parse(fs.readFileSync(path.join(home, 'records', fs.readdirSync(path.join(home, 'records'))[0]), 'utf8'));
    assert.equal(signedRec.status, 'final');
    assert.equal(signedRec.ticket, null);
    assert.equal(seen.filter((x) => x.url === '/api/sign/result/x7Kq2m' ).length, 2, 'asked once before signing, collected once after');
    assert.notEqual((await run(['sign', 'x7Kq2m', '--print'], env)).code, 0);

    // targets and trends stay on this machine
    const before2 = seen.length;
    assert.equal((await run(['targets', 'set', 'plan', '4', '2'], env)).code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).targets, { plan: { thinking: 4, doing: 2 } });
    const tr = await run(['trends', '--print'], env);
    assert.equal(tr.code, 0, tr.stderr);
    const page = fs.readFileSync(path.join(home, 'trends.html'), 'utf8');
    assert.match(page, /garden/);
    assert.match(page, /Final/);
    assert.match(page, /Plant tomatoes in early May/);
    assert.doesNotMatch(page, /<script/);
    assert.equal(seen.length, before2, 'targets and trends send and fetch nothing');
  } finally {
    server.close();
  }
});

test('the CLI runs when started through a linked folder', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const pathm = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const real = fs.realpathSync(fs.mkdtempSync(pathm.join(os.tmpdir(), 'dtw-link-')));
  const link = pathm.join(os.tmpdir(), `dtw-linked-${process.pid}`);
  fs.symlinkSync(pathm.resolve('.'), link);
  try {
    const out = execFileSync(process.execPath, [pathm.join(link, 'scripts/dtw.mjs'), 'status'], { env: { ...process.env, DTW_HOME: real, DTW_KEYCHAIN: '0' }, encoding: 'utf8' });
    assert.match(out, /Not registered/);
  } finally {
    fs.rmSync(link, { force: true });
  }
});
