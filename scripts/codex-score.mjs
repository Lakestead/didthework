#!/usr/bin/env node
// Runs didthework's scorer in Codex. Claude Code runs the scorer as a subagent (agents/scorer.md);
// Codex plugins cannot ship subagents, so this starts a separate `codex exec` run with the same
// scorer prompt and only the INDEX.md path, so the scorer judges from the record alone:
//   - no saved session (--ephemeral), so the scoring run never shows up as a session that
//     touched the artifact
//   - no hooks, so it is not recorded as live activity
//   - no AGENTS.md or project instructions (project_doc_max_bytes=0)
//   - writes allowed only in the run folder (workspace-write, -C <run folder>)
// Prints the model on the last line as MODEL=<id> for `dtw finalize --model`.
//
// usage: codex-score.mjs <path to INDEX.md> [--model ID] [--codex PATH]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCORER_FILE = path.join(HERE, '..', 'agents', 'scorer.md');

export function scorerPrompt(indexPath) {
  const raw = fs.readFileSync(SCORER_FILE, 'utf8');
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  return `${body}\n\n# This run\n\nScore the evidence package at ${indexPath}\n`;
}

// On Claude the scorer and summary judge use `model: opus`, chosen by Karl Wirth on November 28,
// 2026 after a test on six real packages: Sonnet's scores matched Opus, but Opus read every file to
// the end and every quote passed the verbatim check. The Codex model has not been tested the same
// way yet; gpt-6.2-sol is a placeholder until it is. Override with --model or DTW_CODEX_MODEL. If
// the account cannot use it, the run is retried once with Codex's default.
export const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';

export function codexArgs(indexPath, { model = null } = {}) {
  const dir = path.dirname(indexPath);
  const args = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--disable', 'hooks',
    '-c', 'project_doc_max_bytes=0',
    '-s', 'workspace-write',
    '-C', dir,
    '--json',
  ];
  if (model) args.push('-m', model);
  args.push('-');
  return args;
}

// The model id from `codex exec --json` events, if any event names one.
export function modelFromEvents(stdout) {
  let model = null;
  for (const line of String(stdout || '').split('\n')) {
    if (!line.includes('model')) continue;
    try {
      const e = JSON.parse(line);
      const m = e?.model || e?.thread_settings?.model || e?.msg?.model || e?.payload?.model;
      if (typeof m === 'string' && m) model = m;
    } catch {
      // not JSON
    }
  }
  return model;
}

// The default model in Codex's config.toml (top-level `model = "..."`), if set.
export function configModel(text) {
  for (const line of String(text || '').split('\n')) {
    if (/^\s*\[/.test(line)) break; // top-level keys come before the first table
    const m = line.match(/^\s*model\s*=\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

function readConfigModel() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    return configModel(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
  } catch {
    return null;
  }
}

function main(argv) {
  const indexPath = argv.find((a) => !a.startsWith('--') && a.endsWith('INDEX.md'));
  const flag = (k) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : null;
  };
  if (!indexPath || !fs.existsSync(indexPath)) {
    process.stderr.write('usage: codex-score.mjs <path to INDEX.md> [--model ID]\n');
    return 2;
  }
  const abs = path.resolve(indexPath);
  const out = path.join(path.dirname(abs), 'scorer-output.json');
  const chosen = flag('--model') || process.env.DTW_CODEX_MODEL || null;
  let model = chosen || DEFAULT_CODEX_MODEL;
  const codex = flag('--codex') || process.env.DTW_CODEX_BIN || 'codex';
  const runOnce = (m) =>
    spawnSync(codex, codexArgs(abs, { model: m }), {
      input: scorerPrompt(abs),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, DTW_LIVE: '0' },
    });
  let r = runOnce(model);
  if (r.error) {
    process.stderr.write(`codex-score: could not run ${codex}: ${r.error.message}\n`);
    return 1;
  }
  if (!chosen && !fs.existsSync(out)) {
    process.stderr.write(`codex-score: ${DEFAULT_CODEX_MODEL} did not finish; retrying with your Codex default model\n`);
    model = null;
    r = runOnce(null);
  }
  if (!fs.existsSync(out)) {
    process.stderr.write(`codex-score: the scorer did not write ${out}\n${(r.stderr || '').slice(-2000)}\n`);
    return 1;
  }
  const used = model || modelFromEvents(r.stdout) || readConfigModel() || 'unknown';
  process.stdout.write(`Scorer output: ${out}\nMODEL=${used}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
