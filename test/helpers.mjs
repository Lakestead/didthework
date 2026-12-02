import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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

