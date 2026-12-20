import { takeCheckpoint } from '../scripts/lib/checkpoint.mjs';
import { recordingKey, appendRecord, contentHash } from '../scripts/lib/live.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');

export function tmpdir(prefix = 'dtw-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// Copy a fixture into a fake ~/.claude/projects tree, filling in placeholders.
export function placeFixture(projectsDir, project, name, destName, vars) {
  let text = fs.readFileSync(path.join(FIX, name), 'utf8');
  for (const [k, v] of Object.entries(vars)) text = text.split(k).join(JSON.stringify(v).slice(1, -1));
  const dest = path.join(projectsDir, project, destName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
  return dest;
}

export const GARDEN_FINAL =
  '# Garden plan\n\nPlant tomatoes in early May.\nWater twice a week.\nUse raised beds made of cedar to avoid rot.\nHarvest in August.\n';

// A fake projects dir with the doc session (+ subagent) and a mention-only session.
export function docSetup() {
  const root = tmpdir();
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const doc = path.join(work, 'garden plan.md');
  fs.writeFileSync(doc, GARDEN_FINAL);
  const projects = path.join(root, 'projects');
  const vars = { __DOC__: doc, __CWD__: work };
  const main = placeFixture(projects, '-work', 'doc-session.jsonl', 'sess-doc-1.jsonl', vars);
  placeFixture(projects, '-work', 'doc-session-subagent.jsonl', 'sess-doc-1/subagents/agent-x1.jsonl', vars);
  placeFixture(projects, '-work', 'mention-only.jsonl', 'sess-mention.jsonl', vars);
  return { root, doc, projects, main };
}

function gitc(cwd, args, date) {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
}

export function commitSetup() {
  const root = tmpdir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  gitc(repo, ['init', '-q', '-b', 'main'], '2026-01-01T00:00:00Z');
  gitc(repo, ['config', 'user.email', 't@t'], '2026-01-01T00:00:00Z'); // the fixture's commits are the person's own
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const a = 1;\n');
  gitc(repo, ['add', '.'], '2026-01-01T00:00:00Z');
  gitc(repo, ['commit', '-q', '-m', 'base'], '2026-01-01T00:00:00Z');
  // AI edit (from the session) plus a hand edit before committing
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const a = 1;\nexport function add(x, y) {\n  return x + y; // sum\n}\n');
  fs.writeFileSync(path.join(repo, 'notes.md'), '# Notes\nThe add function never throws on numbers.\n');
  gitc(repo, ['add', '.'], '2026-01-01T02:00:00Z');
  gitc(repo, ['commit', '-q', '-m', 'add function'], '2026-01-01T02:00:00Z');
  const projects = path.join(root, 'projects');
  const vars = { __REPO__: repo };
  placeFixture(projects, '-repo', 'commit-session.jsonl', 'sess-commit-1.jsonl', vars);
  placeFixture(projects, '-repo', 'commit-session-late.jsonl', 'sess-commit-late.jsonl', vars);
  // same edits but from a session whose cwd is elsewhere: must not count
  placeFixture(projects, '-other', 'commit-session.jsonl', 'sess-other.jsonl', { __REPO__: repo });
  const other = path.join(projects, '-other', 'sess-other.jsonl');
  fs.writeFileSync(other, fs.readFileSync(other, 'utf8').replaceAll(`"cwd":"${repo}"`, '"cwd":"/somewhere/else"').replaceAll('sess-commit-1', 'sess-other'));
  return { repo, projects };
}


// ---- marks signed like the site signs them (December 7, 2026) ----
// The plugin checks every mark the site sends against a pinned didthework key. A fake site in a
// test signs with this test key instead, and the CLI honours it only for a server on this
// computer, when DTW_TEST_MARK_KEY names it (MARK_ENV below goes into the CLI's environment).
const markPair = crypto.generateKeyPairSync('ed25519');
export const MARK_ENV = { DTW_TEST_MARK_KEY: `test:${markPair.publicKey.export({ format: 'jwk' }).x}` };
export const HASH = 'a'.repeat(64);

const canonical = (v) =>
  v === null || typeof v !== 'object'
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(canonical).join(',')}]`
      : `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;

// A signed token "<statement>.<signature>" for any statement, with the test key unless another is given.
export function signToken(statement, privateKey = markPair.privateKey) {
  const body = Buffer.from(canonical(statement), 'utf8').toString('base64url');
  return `${body}.${crypto.sign(null, Buffer.from(body, 'ascii'), privateKey).toString('base64url')}`;
}

// Everything the site returns for a mark: { proof, statement, line, trailer, marks, badge_svg }.
export function signedMark({ origin = 'https://didthework.com', id, kind = 'doc', h = HASH, name = '@tester', status = null, thinking = 4, doing = 1, understanding, keyId = 'test', privateKey } = {}) {
  const statement = { v: 1, key: keyId, id, kind, h, name, date: '2026-11-28', t: thinking, w: doing, status, trust: 'self', sv: '0.5.0', ...(understanding === undefined ? {} : { u: understanding }) };
  const proof = `${origin}/v#${signToken(statement, privateKey)}`;
  const word = { sketch: 'Sketch', draft: 'Draft', final: 'Final' }[status] || 'Not signed';
  const second = kind === 'commit' ? 'Building' : 'Writing';
  const u = understanding === undefined ? '' : ` · Understanding ${understanding}`;
  const tail = `Thinking ${thinking}/5, ${second} ${doing}/5${status ? ` · ${word}` : ''}`;
  return {
    proof,
    statement,
    line: `didthework · ${name} · Thinking ${thinking} · ${second} ${doing}${u} · ${word} · ${proof}`,
    trailer: `Did-The-Work: ${name} · Thinking ${thinking} · Building ${doing}${u} · ${word}\nDid-The-Work-Proof: ${proof}`,
    marks: {
      text: `${status ? 'Signed: ' : ''}${name} · didthework: ${tail}\n${proof}`,
      markdown: `*${name}* · [didthework](${proof}): ${tail}`,
      html: `<span style="font-family:Georgia,serif"><a href="${proof}" style="text-decoration:none">didthework</a> ${tail}</span>`,
      slack: `_${name}_ · <${proof}|didthework>: ${tail}`,
    },
    badge_svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="28"></svg>',
  };
}

// A minimal ZIP writer (deflated entries) for Office fixtures: entries maps a name to its text.
export function zipEntries(entries) {
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nm = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nm.length, 28);
    ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, comp);
    centrals.push(ch, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const n = Object.keys(entries).length;
  end.writeUInt16LE(n, 8);
  end.writeUInt16LE(n, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// A working-tree checkpoint as the hook takes it: stored, and its keyed hash written into the
// session's live chain as the ref of a prompt or response record, so a stamp reads it
// (checkpoint.mjs manifestHash; dtw.mjs reads only checkpoints the chain vouches for).
export function chainedCheckpoint(input, now = Date.now()) {
  const sid = input.session_id;
  const key = recordingKey(sid);
  const cp = takeCheckpoint(input, now, { key });
  if (cp?.mh) appendRecord(sid, { type: input.hook_event_name === 'Stop' ? 'response' : 'prompt', sha256: contentHash(key, `checkpoint ${cp.n}`), ref: cp.mh }, new Date(now));
  return cp;
}

// For the per-host checkpoint tests: make `dir` a git repository with one old commit, and later
// commit everything in it as the person. typedCredit stamps HEAD and gives the person's Building
// characters in `name`, with the live claim.
export function gitRepo(dir) {
  const g = (args, date = '2026-01-01T00:00:00Z') => execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  fs.mkdirSync(dir, { recursive: true });
  g(['init', '-q', '-b', 'main']);
  g(['config', 'user.email', 't@t']);
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  g(['add', '.']);
  g(['commit', '-q', '-m', 'base']);
  return { commitAll: () => { g(['add', '.'], new Date().toISOString()); g(['commit', '-q', '-m', 'work'], new Date().toISOString()); } };
}
export const TYPED = 'export const double = (x) => x * 2;\n';
export async function typedCredit(repo, name) {
  const { prepare, computeRun } = await import('../scripts/dtw.mjs');
  const prep = prepare({ commit: 'HEAD', cwd: repo });
  const res = computeRun(prep.manifest.run_id, { items: [], rounds: [], key_claims: [], understanding: [] }, {});
  return { person: res.perFile.find((f) => f.file.endsWith(name)).drafting.person, live: res.payload.live, checkpoint: res.checkpoint };
}
