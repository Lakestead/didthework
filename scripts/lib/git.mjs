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
