// First-run setup, the how-to, and updates (December 3, 2026, Karl Wirth: testers should be told
// what to type, and the plugin should check for updates).
//
// At session start the hook may hand the agent one short note: that didthework is installed but
// not set up, or that a newer version is out. Each note is given once (setup once ever, an update
// once per version), and the agent offers it to the person; nothing is installed without a yes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { dtwHome, apiBase, readConfig, request } from './api.mjs';
import { manifestVersion } from './files.mjs';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLUGIN_ROOT = path.resolve(SCRIPTS, '..');
export const CLI = `node "${path.join(SCRIPTS, 'dtw.mjs')}"`;

export function installedVersion() {
  try {
    return manifestVersion(PLUGIN_ROOT) || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// a > b for versions like 0.16.1
export function newer(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

const statePath = () => path.join(dtwHome(), 'onboarding.json');

export function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeState(s) {
  try {
    fs.mkdirSync(dtwHome(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(statePath(), JSON.stringify(s) + '\n', { mode: 0o600 });
  } catch {
    // never fail a hook over this
  }
}

// The newest version didthework.com offers, as the site reported it.
export function noteLatest(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) return;
  const s = readState();
  if (s.latest === version) return;
  writeState({ ...s, latest: version, latest_seen_at: new Date().toISOString() });
}

// A deletion of the account that is waiting on the site (asked for with --lost-passkey), as the
// site reported it with a live head, or null once it is no longer waiting.
export function noteDeletion(when) {
  const s = readState();
  const next = typeof when === 'string' && Number.isFinite(Date.parse(when)) ? when : null;
  if ((s.delete_after || null) === next) return;
  const { delete_after, ...rest } = s;
  writeState(next ? { ...rest, delete_after: next } : rest);
}

const registered = (cfg) => !!(cfg && (cfg.token || cfg.secrets_in_keychain));

// The note for the agent at session start, or null. `codex` picks the command form to show;
// Antigravity uses Claude Code's form (/didthework:dtw).
export function sessionNote(cfg, { codex = false } = {}) {
  const s = readState();
  const cmd = codex ? '$dtw' : '/didthework:dtw';
  if (!registered(cfg)) {
    if (s.setup_offered_at) return null;
    writeState({ ...s, setup_offered_at: new Date().toISOString() });
    return `The didthework plugin is installed but not set up on this computer. Early in this session, at a natural pause, offer the person once, in one short sentence, to set it up, which takes about two minutes. Do not offer again. If they agree, run \`${CLI} setup\` and follow what it prints. The person can also type \`${cmd} setup\` themselves.`;
  }
  // A waiting deletion comes first, at every session start, because the person may not have asked for it.
  if (s.delete_after && Date.parse(s.delete_after) > Date.now()) {
    return `The didthework account on this computer${cfg.handle ? ` (@${cfg.handle})` : ''} is set to be deleted on ${s.delete_after.slice(0, 10)}, because someone asked for that with the account's token and said its passkey was lost. Tell the person this in one sentence at the start of this session. If they did not ask for it, they can stop it by running \`${cmd} open\`, choosing Keep my account on the page and confirming with their passkey, and then running \`${cmd} rotate\` to replace the token.`;
  }
  const installed = installedVersion();
  if (s.latest && newer(s.latest, installed) && s.update_offered !== s.latest) {
    writeState({ ...s, update_offered: s.latest });
    return `A newer version of didthework (${s.latest}) is available, and this computer has ${installed}. Early in this session, at a natural pause, offer the person once, in one short sentence, to update it. If they agree, run \`${CLI} update\` and show the output. They can also type \`${cmd} update\` later.`;
  }
  return null;
}

// ---------------- setup ----------------

export async function setupSteps() {
  const cfg = readConfig();
  const lines = ['didthework setup on this computer', ''];
  const box = (done) => (done ? '[x]' : '[ ]');
  const reg = registered(cfg);
  lines.push(`${box(reg)} 1. Register a handle.${reg ? ` Done: ${cfg.handle}.` : ` Ask the person which handle they want (3 to 30 lowercase letters, numbers and hyphens), then run: ${CLI} register <handle>`}`);
  const named = !!cfg?.name;
  lines.push(`${box(named)} 2. Set the name shown on marks.${named ? ` Done: ${cfg.name}.` : ` Ask the person for their full name, then run: ${CLI} name "Full Name"`}`);
  let keys = null;
  if (reg && cfg.token) {
    try {
      const r = await request('GET', '/api/me', { token: cfg.token });
      if (r.ok) keys = (r.data?.passkeys || []).length;
    } catch {
      keys = null;
    }
  }
  const hasKey = keys > 0;
  lines.push(`${box(hasKey)} 3. Add a passkey, which is how the person signs.${hasKey ? ' Done.' : ` Run: ${CLI} open, then tell the person to open the printed link within two minutes, choose Add a passkey and approve with Touch ID (or their device's passkey), and to say when it is done. Then run setup again.${keys === null && reg ? ' (The site could not be reached to check this step.)' : ''}`}`);
  lines.push('');
  lines.push(reg && named && hasKey ? `All set. Now run: ${CLI} help, and show the person the result.` : 'Do the first step that is not done, then run setup again.');
  return lines.join('\n');
}

// ---------------- help ----------------

export function helpText({ codex = false } = {}) {
  const c = codex ? '$dtw' : '/didthework:dtw';
  return `How to use didthework

Work with your agent the way you normally do. didthework keeps a hash of each prompt, reply and file
change on this computer and sends didthework.com one hash about every five minutes, so your text
never leaves this computer.

Score your work
  ${c} stamp <file>         a document
  ${c} stamp --commit       your last commit
  ${c} stamp --pr <number>  a pull request
  ${c} stamp <link>         a Google Doc, Sheet or Slides file, a Microsoft 365 file or a Slack message
It shows how much it will read and asks first, because scoring runs on your own AI plan: a short
document takes a few thousand tokens, and work built over many sessions can take over a hundred
thousand. You see the scores before anything is saved.

Sign it
  ${c} sign <id>            opens the sign page: pick Sketch, Draft or Final, tick the claims you
                            stand behind and approve with your passkey

Share it
  ${c} mark <id> --format html   the mark to paste into an email (or --format text)
  Your agent can also put the mark in a Google Doc, a Slack message or a pull request.

Other things you can do
  ${c} trends               your stamps and trends, on this computer
  ${c} live off             stop recording (later stamps then say Self-scored)
  ${c} status               what is set up and recording
  ${c} update               get the newest version

Docs: https://didthework.com/docs/`;
}

// ---------------- update ----------------

const linkPath = () => path.join(dtwHome(), 'download-link');
export const pluginDir = () => process.env.DTW_PLUGIN_DIR || path.join(os.homedir(), '.didthework-plugin', 'didthework');

// Public halves of the release keys (site/scripts/release-key.mjs): raw Ed25519 keys, base64url, by
// id. A downloaded update is installed only when one of them signed it (December 7, 2026), so
// neither a changed download link nor a broken-into server can put other code in the plugin folder.
export const RELEASE_KEYS = {
  '2026-12': 'ccEbEArz82FW4y1fc5VEdKB9dWzLvImV5rAMIrzTbVw',
};

const isLocalLink = (link) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(link);

// The keys a link's download is checked against. A server on this computer (tests) may name its
// own key in DTW_TEST_RELEASE_KEY as "<id>:<key>".
function releaseKeysFor(link) {
  const t = process.env.DTW_TEST_RELEASE_KEY;
  if (t && isLocalLink(link) && t.includes(':')) return { [t.slice(0, t.indexOf(':'))]: t.slice(t.indexOf(':') + 1) };
  return RELEASE_KEYS;
}

// signature: "<key id>.<base64url Ed25519 signature of the zip's bytes>".
export function zipSignedBy(bytes, signature, keys = RELEASE_KEYS) {
  const m = /^([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]{86})\s*$/.exec(String(signature || ''));
  if (!m || !Object.hasOwn(keys, m[1])) return false;
  try {
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keys[m[1]] }, format: 'jwk' });
    return crypto.verify(null, bytes, pub, Buffer.from(m[2], 'base64url'));
  } catch {
    return false;
  }
}

async function latestFromSite() {
  try {
    const r = await request('GET', '/api/plugin');
    if (r.ok && typeof r.data?.version === 'string') {
      noteLatest(r.data.version);
      return r.data.version;
    }
  } catch {
    // offline
  }
  return readState().latest || null;
}

function onPath(cmd) {
  try {
    execFileSync('/usr/bin/env', ['which', cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function run(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, text: out.trim().split('\n').pop() || 'done' };
  } catch (e) {
    return { ok: false, text: String(e.stderr || e.message || e).trim().split('\n').pop() };
  }
}

// Antigravity copies a plugin when it installs it and keeps no source to update from, so an update
// installs the new version again from a folder that holds it. Only when `agy` is on the PATH and
// didthework is installed there.
function agyHasDidthework() {
  if (!onPath('agy')) return false;
  try {
    const list = JSON.parse(execFileSync('agy', ['plugin', 'list', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    return Array.isArray(list) && list.some((p) => p?.name === 'didthework');
  } catch {
    return false;
  }
}

// The folder Claude Code's didthework marketplace was cloned or read from, if it holds the plugin.
export function claudeMarketplaceDir(home = os.homedir()) {
  try {
    const known = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'));
    const dir = known?.didthework?.installLocation;
    return typeof dir === 'string' && fs.existsSync(path.join(dir, '.antigravity-plugin', 'plugin.json')) ? dir : null;
  } catch {
    return null;
  }
}

function updateAgy(dir, say) {
  if (!agyHasDidthework()) return false;
  if (!dir) {
    say('Antigravity: not updated. Reinstall with: agy plugin install <folder that holds the new didthework version>');
    return true;
  }
  const r = run('agy', ['plugin', 'install', dir]);
  say(`Antigravity: ${r.ok ? `reinstalled from ${dir}` : `not updated (${r.text})`}`);
  return true;
}

export async function update({ force = false, say = (t) => process.stdout.write(`${t}\n`) } = {}) {
  const installed = installedVersion();
  let link = null;
  try {
    link = fs.readFileSync(linkPath(), 'utf8').trim();
  } catch {
    link = null;
  }
  const latest = await latestFromSite();
  if (!force && latest && !newer(latest, installed)) {
    say(`You have the newest version of didthework (${installed}).`);
    return { updated: false };
  }
  // Installed from GitHub (Lakestead/didthework) or another marketplace: Claude Code and Codex
  // fetch the new version themselves.
  // A download link counts only on didthework.com (or a server on this computer, for tests).
  if (!link || !/^https:\/\/didthework\.com\/get\/[A-Za-z0-9_-]{20,64}$/.test(link) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/get\/[A-Za-z0-9_-]{20,64}$/.test(link)) {
    if (process.env.DTW_UPDATE_NO_INSTALL === '1') return { updated: false, marketplace: true };
    let any = false;
    if (onPath('claude')) {
      any = true;
      const a = run('claude', ['plugin', 'marketplace', 'update', 'didthework']);
      const b = a.ok ? run('claude', ['plugin', 'update', 'didthework@didthework']) : a;
      say(`Claude Code: ${b.ok ? b.text : `not updated (${b.text})`}`);
    }
    if (onPath('codex')) {
      any = true;
      run('codex', ['plugin', 'marketplace', 'upgrade', 'didthework']);
      const c = run('codex', ['plugin', 'add', 'didthework@didthework']);
      say(`Codex: ${c.ok ? c.text : `not updated (${c.text})`}`);
    }
    if (updateAgy(claudeMarketplaceDir(), say)) any = true;
    if (!any) say('Neither claude, codex nor agy is on the PATH here. Update with: claude plugin marketplace update didthework && claude plugin update didthework@didthework');
    else say('Run /reload-plugins in Claude Code, or start a new session in the other apps, to use the new version.');
    return { updated: any, marketplace: true };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtw-update-'));
  try {
    const res = await fetch(`${link}/didthework.zip`);
    if (!res.ok) {
      say(res.status === 404 ? 'Your download link no longer works. Ask for a new one.' : `The download failed (${res.status}). Try again later.`);
      return { updated: false };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const sig = await fetch(`${link}/didthework.zip.sig`);
    if (!sig.ok || !zipSignedBy(bytes, await sig.text(), releaseKeysFor(link))) {
      say('The download is not signed by didthework, so it was not installed and nothing changed. Try again later, and if it keeps happening write to us.');
      return { updated: false };
    }
    const zip = path.join(tmp, 'didthework.zip');
    fs.writeFileSync(zip, bytes);
    const fresh = path.join(tmp, 'didthework');
    execFileSync('unzip', ['-q', zip, '-d', fresh], { stdio: 'ignore' });
    const got = manifestVersion(fresh);
    const dir = pluginDir();
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const old = `${dir}.old-${process.pid}`;
    if (fs.existsSync(dir)) fs.renameSync(dir, old);
    try {
      fs.renameSync(fresh, dir);
    } catch (e) {
      if (fs.existsSync(old)) fs.renameSync(old, dir);
      throw e;
    }
    fs.rmSync(old, { recursive: true, force: true });
    say(`Downloaded didthework ${got} to ${dir}.`);
    if (process.env.DTW_UPDATE_NO_INSTALL !== '1') {
      if (onPath('claude')) {
        const a = run('claude', ['plugin', 'marketplace', 'update', 'didthework']);
        const b = a.ok ? run('claude', ['plugin', 'update', 'didthework@didthework']) : a;
        say(`Claude Code: ${b.ok ? b.text : `not updated (${b.text})`}`);
      }
      if (onPath('codex')) {
        const c = run('codex', ['plugin', 'add', 'didthework@didthework']);
        say(`Codex: ${c.ok ? c.text : `not updated (${c.text})`}`);
      }
      updateAgy(dir, say);
    }
    say('Run /reload-plugins in Claude Code, or start a new session in the other apps, to use the new version.');
    return { updated: true, version: got };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export { apiBase };
