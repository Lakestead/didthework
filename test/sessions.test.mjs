import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { findDocSessions, findCommitSessions } from '../scripts/lib/sessions.mjs';
import { docSetup, commitSetup } from './helpers.mjs';
import * as G from '../scripts/lib/git.mjs';

test('doc: finds sessions that edited the path, not ones that only mention or read it', () => {
  const { doc, projects } = docSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  const found = findDocSessions(doc);
  assert.equal(found.length, 1);
  assert.equal(found[0].sessionId, 'sess-doc-1');
  assert.equal(found[0].touches, 3);
  assert.equal(findDocSessions(doc + '.other').length, 0);
});

test('commit: sessions in the repo, inside the window, touching changed files', () => {
  const { repo, projects } = commitSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  const root = G.repoRoot(repo);
  const sha = G.resolveSha(root, 'HEAD');
  const info = G.commitInfo(root, sha);
  const from = G.commitInfo(root, info.parents[0]).time;
  const files = G.changedFiles(root, sha);
  assert.deepEqual(files.map((f) => path.basename(f)).sort(), ['app.js', 'notes.md']);
  const found = findCommitSessions(root, files, from, info.time + 120_000);
  assert.deepEqual(found.map((s) => s.sessionId), ['sess-commit-1']);
  assert.equal(found[0].touches, 2);
});

// ---- earlier sessions that wrote the documents the producing sessions read ----
import fs from 'node:fs';
import { findSourceSessions, sourceFilesOf } from '../scripts/lib/sessions.mjs';
import { tmpdir } from './helpers.mjs';

function transcript(file, sid, cwd, steps) {
  let n = 0;
  const base = (t) => ({ sessionId: sid, cwd, version: '2.1.325', userType: 'external', timestamp: t });
  const lines = [];
  for (const st of steps) {
    const t = st.t;
    if (st.say) lines.push({ ...base(t), type: 'user', uuid: `u${n++}`, message: { role: 'user', content: st.say } });
    else {
      const id = `toolu_${sid}_${n++}`;
      lines.push({ ...base(t), type: 'assistant', uuid: `a${n}`, message: { id: `msg${n}`, role: 'assistant', model: 'claude-test-1', content: [{ type: 'tool_use', id, name: st.tool, input: st.input }] } });
      lines.push({ ...base(t), type: 'user', uuid: `r${n}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult: { type: st.tool === 'Read' ? 'text' : 'create', filePath: st.input.file_path } });
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function sourceSetup() {
  const root = tmpdir();
  const page = path.join(root, 'site', 'home.html');
  const plan = path.join(root, 'plans', 'plan.md');
  const other = path.join(root, 'elsewhere', 'recipe.md');
  for (const f of [page, plan, other]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x\n');
  }
  const projects = path.join(root, 'projects');
  // the design session wrote the plan, in another project folder, and never names the page
  transcript(path.join(projects, '-plans', 'sess-plan.jsonl'), 'sess-plan', path.dirname(plan), [
    { t: '2026-02-01T10:00:00.000Z', say: 'Score each kind of work separately.' },
    { t: '2026-02-01T10:01:00.000Z', tool: 'Write', input: { file_path: plan, content: '# Plan\n' } },
  ]);
  // an unrelated session, in a third folder
  transcript(path.join(projects, '-elsewhere', 'sess-other.jsonl'), 'sess-other', path.dirname(other), [
    { t: '2026-02-02T10:00:00.000Z', say: 'Soup.' },
    { t: '2026-02-02T10:01:00.000Z', tool: 'Write', input: { file_path: other, content: '# Soup\n' } },
  ]);
  // a session that edited the plan after the page was finished
  transcript(path.join(projects, '-plans', 'sess-late.jsonl'), 'sess-late', path.dirname(plan), [
    { t: '2026-04-01T10:00:00.000Z', say: 'Tidy the plan.' },
    { t: '2026-04-01T10:01:00.000Z', tool: 'Write', input: { file_path: plan, content: '# Plan 2\n' } },
  ]);
  // the producing session read the plan, then wrote the page
  transcript(path.join(projects, '-site', 'sess-page.jsonl'), 'sess-page', path.dirname(page), [
    { t: '2026-03-01T10:00:00.000Z', say: 'Build the page from the plan.' },
    { t: '2026-03-01T10:01:00.000Z', tool: 'Read', input: { file_path: plan } },
    { t: '2026-03-01T10:02:00.000Z', tool: 'Write', input: { file_path: page, content: '<h1>x</h1>\n' } },
  ]);
  return { page, plan, other, projects };
}

test('sources: offers the earlier session that wrote a document the producing session read', () => {
  const { page, plan, projects } = sourceSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  const producing = findDocSessions(page);
  assert.deepEqual(producing.map((s) => s.sessionId), ['sess-page']);
  assert.deepEqual(sourceFilesOf(producing, [page], { allowTemp: true }), [plan]);
  const before = Date.parse(producing[0].lastTouch);
  const found = findSourceSessions({ producing, artifactPaths: [page], before, allowTemp: true });
  assert.deepEqual(found.map((c) => c.sessionId), ['sess-plan'], 'not the unrelated session, and not the one after the page was done');
  assert.equal(found[0].personMessages, 1);
  assert.deepEqual(found[0].files, ['plan.md']);
});

test('sources: a named folder adds the sessions that edited files in it; temp files are not sources by default', () => {
  const { page, other, projects } = sourceSetup();
  process.env.DTW_CLAUDE_PROJECTS = projects;
  const producing = findDocSessions(page);
  assert.deepEqual(findSourceSessions({ producing, artifactPaths: [page] }), [], 'the fixtures live in a temp folder');
  const found = findSourceSessions({ producing, artifactPaths: [page], folders: [path.dirname(other)], allowTemp: true });
  assert.deepEqual(found.map((c) => c.sessionId).sort(), ['sess-late', 'sess-other', 'sess-plan']);
});
