#!/usr/bin/env node
// Runs didthework's scorer (or the summary judge) in Antigravity CLI. Claude Code runs them as
// plugin subagents (agents/scorer.md, agents/summary-judge.md). Antigravity reads plugin agents in a
// different format from the same agents/ folder, so instead this starts a separate `agy -p` run in
// the run folder with the same prompt, given only the INDEX.md (or SUMMARY.md) path:
//   - the agent is defined for that run only, in <run folder>/.agents/agents/, with the tool
//     read_file and nothing else (no write, no shell, no web, no MCP), and without the
//     person's skills, rules and hooks (inheritCustomizations: false)
//   - DTW_LIVE=0, so didthework's own hook records nothing for the run
//   - the run's conversation starts with RUN_MARK, so the didthework reader skips it
// Since December 7, 2026 the scorer only reads and gives the JSON as its reply, the same as the
// Claude Code subagent and the Codex run. This script checks that the reply is one JSON object and
// saves it unchanged next to the input file, so text inside the evidence can never make the
// scorer write a file. Prints the model on the last line as MODEL=<id> for `dtw finalize --model`.
//
// usage: agy-score.mjs <path to INDEX.md or SUMMARY.md> [--model ID] [--agy PATH]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runDirectly } from './lib/main.mjs';
import { agentFile } from './lib/files.mjs';
import { parseAgentJson } from './lib/verify.mjs';
import { SCORER_MARK, agyHome } from './lib/antigravity.mjs';

export const AGENT_NAME = 'didthework-scorer';
export const RUN_MARK = SCORER_MARK;

// The input file picks the job: the scorer for INDEX.md, the summary judge for SUMMARY.md.
export function jobFor(inputPath) {
  const summary = path.basename(inputPath) === 'SUMMARY.md';
  return {
    agentFile: agentFile(summary ? 'summary-judge' : 'scorer'),
    out: path.join(path.dirname(inputPath), summary ? 'summary-output.json' : 'scorer-output.json'),
    ask: summary ? 'Judge the summary at' : 'Score the evidence package at',
  };
}

// The agent definition for the run: the Claude Code agent's prompt with Antigravity's frontmatter
// and its tool names.
export function agentDefinition(agentFile) {
  const raw = fs.readFileSync(agentFile, 'utf8');
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  return [
    '---',
    `name: ${AGENT_NAME}`,
    'description: didthework fixed scoring run. Use only through agy-score.mjs.',
    'mainAgent: true',
    'subagent: false',
    'model: inherit',
    'tools:',
    '  - read_file',
    'inheritCustomizations: false',
    'inheritMcp: false',
    '---',
    '',
    body,
    '',
    '# Tools in this app',
    '',
    'The Read tool is `read_file` (arguments `Path`, `StartLine`, `EndLine`): read a long file in chunks of lines until a read reaches its last line. You have no other tools.',
    '',
  ].join('\n');
}

export function userPrompt(inputPath, ask) {
  return `${RUN_MARK} ${ask} ${inputPath}`;
}

export function agyArgs(prompt, { model = null } = {}) {
  const args = ['--agent', AGENT_NAME, '--dangerously-skip-permissions', '--output-format', 'json', '--print-timeout', '1200s'];
  if (model) args.push('--model', model);
  args.push(`-p=${prompt}`);
  return args;
}

// Save the run's reply as the output file when it is one JSON object. Returns true when saved.
export function saveReply(out, reply) {
  if (typeof reply !== 'string' || !reply) return false;
  try {
    parseAgentJson(reply);
  } catch {
    return false;
  }
  fs.writeFileSync(out, reply, { mode: 0o600 });
  return true;
}

// The model a conversation ran on, from its transcript.
export function conversationModel(conversationId) {
  if (!/^[0-9a-f-]{36}$/.test(String(conversationId || ''))) return null;
  const f = path.join(agyHome(), 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  let model = null;
  try {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.includes('"model"')) continue;
      try {
        const r = JSON.parse(line);
        if (typeof r.model === 'string' && r.model) model = r.model;
      } catch {
        // partial line
      }
    }
  } catch {
    return null;
  }
  return model;
}

function main(argv) {
  const input = argv.find((a) => !a.startsWith('--') && /(INDEX|SUMMARY)\.md$/.test(a));
  const flag = (k) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : null;
  };
  if (!input || !fs.existsSync(input)) {
    process.stderr.write('usage: agy-score.mjs <path to INDEX.md or SUMMARY.md> [--model ID]\n');
    return 2;
  }
  const abs = path.resolve(input);
  const dir = path.dirname(abs);
  const job = jobFor(abs);
  const agentsDir = path.join(dir, '.agents', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, `${AGENT_NAME}.md`), agentDefinition(job.agentFile));
  const model = flag('--model') || process.env.DTW_AGY_MODEL || null;
  const agy = flag('--agy') || process.env.DTW_AGY_BIN || (fs.existsSync(path.join(os.homedir(), '.local', 'bin', 'agy')) ? path.join(os.homedir(), '.local', 'bin', 'agy') : 'agy');
  // An output left by an earlier run never counts for this one.
  fs.rmSync(job.out, { force: true });
  const r = spawnSync(agy, agyArgs(userPrompt(abs, job.ask), { model }), {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, DTW_LIVE: '0' },
  });
  if (r.error) {
    process.stderr.write(`agy-score: could not run ${agy}: ${r.error.message}\n`);
    return 1;
  }
  let res = null;
  try {
    res = JSON.parse(String(r.stdout || '').trim().split('\n').pop());
  } catch {
    res = null;
  }
  // Whatever the run left there is not trusted: only the checked reply is saved.
  fs.rmSync(job.out, { force: true });
  if (!saveReply(job.out, res?.response)) {
    process.stderr.write(`agy-score: the run did not reply with one JSON object, so ${job.out} was not written\n${(r.stderr || '').slice(-2000)}${String(r.stdout || '').slice(-2000)}\n`);
    return 1;
  }
  const used = model || conversationModel(res?.conversation_id) || 'unknown';
  process.stdout.write(`Output: ${job.out}\nMODEL=${used}\n`);
  return 0;
}

if (runDirectly(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
