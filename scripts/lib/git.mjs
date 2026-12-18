// Small read-only git helpers (no commits, no writes).

import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function git(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed: ${(e.stderr || e.message || '').toString().trim()}`);
  }
}

export function repoRoot(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

export function resolveSha(root, ref) {
  return git(root, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
}

export function commitInfo(root, sha) {
  const out = git(root, ['show', '-s', '--format=%ct%x00%P%x00%s', sha]).trim();
  const [ct, parents, subject] = out.split('\x00');
  const parentList = parents ? parents.split(' ').filter(Boolean) : [];
  return { time: Number(ct) * 1000, parents: parentList, subject };
}

// The patch text whose SHA-256 is the commit's artifact_hash. Plumbing command with every
// output-affecting option pinned, so user config (color, renames, prefixes, abbrev) cannot change
// it: `git diff-tree -p --root --no-commit-id --no-color --no-ext-diff --no-textconv
// --no-renames --full-index --src-prefix=a/ --dst-prefix=b/ <sha>`.
export const PATCH_ARGS = [
  'diff-tree', '-p', '--root', '--no-commit-id', '--no-color', '--no-ext-diff', '--no-textconv',
  '--no-renames', '--full-index', '--src-prefix=a/', '--dst-prefix=b/',
];

export function commitPatch(root, sha) {
  return git(root, [...PATCH_ARGS, sha]);
}

export function changedFiles(root, sha) {
  const out = git(root, ['diff-tree', '--root', '--no-commit-id', '--no-renames', '-r', '--name-only', '-z', sha]);
  return out.split('\x00').filter(Boolean).map((p) => path.join(root, p));
}

// File content at a commit, or '' if the file does not exist there.
export function showFile(root, rev, absPath) {
  const rel = path.relative(root, absPath).split(path.sep).join('/');
  const out = git(root, ['show', `${rev}:${rel}`], { allowFail: true });
  return out === null ? '' : out;
}

// Lines added by the commit, per absolute file path.
export function addedLinesByFile(patch, root) {
  const map = new Map();
  let cur = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ ')) {
      const p = line.slice(4);
      cur = p === '/dev/null' ? null : path.join(root, p.replace(/^b\//, ''));
      if (cur && !map.has(cur)) map.set(cur, []);
      continue;
    }
    if (line.startsWith('diff --git ')) {
      cur = null;
      continue;
    }
    if (cur && line.startsWith('+')) map.get(cur).push(line.slice(1));
  }
  return map;
}

// ---- ranges (pull requests) ----

export function mergeBase(root, a, b) {
  return git(root, ['merge-base', a, b]).trim();
}

// The patch from `base` to `head`, with the same pinned options as a commit's patch.
export function rangePatch(root, base, head) {
  return git(root, [...PATCH_ARGS, base, head]);
}

export function rangeFiles(root, base, head) {
  const out = git(root, ['diff-tree', '--no-commit-id', '--no-renames', '-r', '--name-only', '-z', base, head]);
  return out.split('\x00').filter(Boolean).map((p) => path.join(root, p));
}

// A pull request through the GitHub CLI (the person's own sign-in): number, title, body, base and
// head commits. Throws with a plain message when gh is missing or the PR is not found.
export function prInfo(root, pr) {
  let out;
  try {
    out = execFileSync('gh', ['pr', 'view', String(pr), '--json', 'number,title,body,baseRefOid,headRefOid,baseRefName,headRefName,url'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const msg = (e.stderr || e.message || '').toString().trim();
    throw new Error(`gh pr view ${pr} failed${msg ? `: ${msg}` : ''}. Install and sign in to the GitHub CLI, or use --range <base>..<head>`);
  }
  return JSON.parse(out);
}

// ---- history facts for windows and authorship (December 17, 2026) ----

// When the history of `rev` last changed the file (committer time, ms), or null for a file with no
// history there.
export function lastTouchTime(root, rev, absPath) {
  const rel = path.relative(root, absPath).split(path.sep).join('/');
  const out = git(root, ['log', '-1', '--format=%ct', rev, '--', rel], { allowFail: true });
  const n = Number(String(out || '').trim());
  return n > 0 ? n * 1000 : null;
}

// The commits of a range along the branch itself, oldest first: {sha, time, name, email, parents,
// coauthors: [{name, email}]}. A merge of the base branch into the branch is one of them.
export function rangeCommits(root, base, head) {
  const list = git(root, ['rev-list', '--reverse', '--first-parent', `${base}..${head}`]).split('\n').filter(Boolean);
  return list.map((sha) => commitMeta(root, sha));
}

// One commit, in the shape rangeCommits gives.
export function commitMeta(root, sha) {
  {
    const out = git(root, ['show', '-s', '--format=%ct%x00%an%x00%ae%x00%P%x00%B', sha]);
    const [ct, name, email, parents, ...rest] = out.split('\x00');
    const body = rest.join('\x00');
    const coauthors = [...body.matchAll(/^co-authored-by:\s*(.*?)\s*<([^>]*)>\s*$/gim)].map((m) => ({ name: m[1], email: m[2].toLowerCase() }));
    return { sha, time: Number(ct) * 1000, name, email: String(email).toLowerCase(), parents: parents ? parents.split(' ').filter(Boolean) : [], coauthors };
  }
}

// Lines one commit added and removed, against its first parent, per file: Map of absolute path ->
// {added, removed} arrays of trimmed, non-empty lines. One git call for the whole commit.
export function commitLines(root, sha) {
  const info = commitInfo(root, sha);
  const opts = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U0'];
  const args = info.parents.length ? ['diff', ...opts, info.parents[0], sha] : ['diff-tree', '-p', '--root', '--no-commit-id', ...opts, sha];
  const out = git(root, args, { allowFail: true }) || '';
  const map = new Map();
  let cur = null;
  let inHunk = false;
  const at = (p) => {
    const abs = path.join(root, p);
    if (!map.has(abs)) map.set(abs, { added: [], removed: [] });
    return map.get(abs);
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = null;
      inHunk = false;
    } else if (!inHunk && line.startsWith('--- ')) {
      if (line !== '--- /dev/null') cur = at(line.slice(4).replace(/^a\//, ''));
    } else if (!inHunk && line.startsWith('+++ ')) {
      if (line !== '+++ /dev/null') cur = at(line.slice(4).replace(/^b\//, ''));
    } else if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && cur && line.startsWith('+') && line.slice(1).trim()) cur.added.push(line.slice(1).trim());
    else if (inHunk && cur && line.startsWith('-') && line.slice(1).trim()) cur.removed.push(line.slice(1).trim());
  }
  return map;
}

export function configEmail(root) {
  return String(git(root, ['config', 'user.email'], { allowFail: true }) || '').trim().toLowerCase();
}

// The signed-in GitHub login through the GitHub CLI, or '' (no gh, not signed in, or DTW_GH=0).
let ghLoginCache;
export function ghLogin(root) {
  if (process.env.DTW_GH === '0') return '';
  if (ghLoginCache !== undefined) return ghLoginCache;
  try {
    ghLoginCache = execFileSync('gh', ['api', 'user', '--jq', '.login'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }).trim();
  } catch {
    ghLoginCache = '';
  }
  return ghLoginCache;
}

// Review comments and review bodies on a pull request, through the GitHub CLI: [{login, t, path,
// line, hunk, body}] (path empty for a review body). Empty when gh fails.
export function prReviewTexts(root, number) {
  if (process.env.DTW_GH === '0') return [];
  const call = (what, jq) => {
    try {
      const out = execFileSync('gh', ['api', '--paginate', `repos/{owner}/{repo}/pulls/${number}/${what}`, '--jq', jq], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
      return out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const comments = call('comments', '.[] | {login: .user.login, t: .created_at, path: .path, line: (.line // .original_line), hunk: .diff_hunk, body: .body}');
  const reviews = call('reviews', '.[] | select(.state != "PENDING") | {login: .user.login, t: .submitted_at, path: "", line: null, hunk: "", body: .body}');
  return [...comments, ...reviews].filter((c) => c && typeof c.body === 'string' && c.body.trim());
}
