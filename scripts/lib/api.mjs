// Config and HTTP. Only the contract payload ever leaves the machine.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

export function dtwHome() {
  return process.env.DTW_HOME || path.join(os.homedir(), '.didthework');
}

// The site the plugin talks to. DTW_API can point it at a server on this computer (tests and
// wrangler dev) and nowhere else (December 7, 2026): any other value is ignored, so a setting
// planted in a project can never send the account token to another host or over plain http.
const SITE = 'https://didthework.com';
export function apiBase() {
  const raw = process.env.DTW_API;
  if (!raw) return SITE;
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if ((u.protocol === 'http:' || u.protocol === 'https:') && local) return u.origin;
  } catch {
    // not a URL
  }
  return SITE;
}

export function configPath() {
  return path.join(dtwHome(), 'config.json');
}

// Secrets (the token and a pending token during dtw rotate) can live in the macOS Keychain
// (November 28, 2026, Karl Wirth: the Mac is now the vault); config.json then holds only
// `secrets_in_keychain: true`. A new registration on a Mac goes there; an existing token moves only
// when the person runs `dtw keychain`, because an older plugin (Codex and Claude Code installs can
// differ) reads only the file. Never under the test runner. DTW_KEYCHAIN=0 or 1 forces either way.
const SECRET_KEYS = ['token', 'pending_token'];
const SERVICE = process.env.DTW_KEYCHAIN_SERVICE || 'didthework';

export function keychainOn() {
  if (process.env.DTW_KEYCHAIN === '0') return false;
  if (process.env.NODE_TEST_CONTEXT && process.env.DTW_KEYCHAIN !== '1') return false;
  if (process.env.DTW_KEYCHAIN === '1') return process.platform === 'darwin';
  return process.platform === 'darwin' && !process.env.DTW_HOME;
}

function security(args) {
  return execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

// One Keychain item per folder: the default folder uses the plain names, another DTW_HOME gets its
// own, so a second account never overwrites the first one's token.
function acct(k) {
  return process.env.DTW_HOME ? `${k}-${crypto.createHash('sha256').update(path.resolve(dtwHome())).digest('hex').slice(0, 12)}` : k;
}

function keychainGet(account) {
  try {
    return security(['find-generic-password', '-s', SERVICE, '-a', account, '-w']).trim() || null;
  } catch {
    return null;
  }
}

// One argument of a command line that `security -i` reads from its input: in double quotes, with
// a backslash before each double quote and backslash. A value with a line break or another control
// character cannot be written on one line, so it is refused.
export function securityQuote(value) {
  const v = String(value);
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error('the value holds a control character');
  return `"${v.replace(/(["\\])/g, '\\$1')}"`;
}

// The line that saves one secret, for `security -i`. -U updates an existing item.
export function keychainAddCommand(service, account, value) {
  return `add-generic-password -U -s ${securityQuote(service)} -a ${securityQuote(account)} -l ${securityQuote(`didthework ${account}`)} -w ${securityQuote(value)}\n`;
}

function keychainSet(account, value) {
  // The secret goes to `security -i` on its input, not as a command-line argument (December 7,
  // 2026), so another process that lists running commands never sees it. `security -i` does not
  // always report a failed command, so the item is read back, and a secret the Keychain did not
  // keep stops the write the way a failed command did before.
  execFileSync('/usr/bin/security', ['-i'], { input: keychainAddCommand(SERVICE, account, value), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
  if (keychainGet(account) !== value) throw new Error('the Keychain did not keep the secret');
}

function keychainDelete(account) {
  try {
    security(['delete-generic-password', '-s', SERVICE, '-a', account]);
  } catch {
    // not there
  }
}

function readFileConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return null;
  }
}

function writeFileConfig(cfg) {
  fs.mkdirSync(dtwHome(), { recursive: true, mode: 0o700 });
  const p = configPath();
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return p;
}

export function readConfig() {
  const cfg = readFileConfig();
  if (!cfg) return null;
  if (cfg.secrets_in_keychain) {
    const { secrets_in_keychain, ...rest } = cfg;
    for (const k of SECRET_KEYS) {
      const v = keychainGet(acct(k));
      if (v) rest[k] = v;
    }
    return rest;
  }
  return cfg;
}

// `remove`: secrets to delete. A secret missing from `cfg` is never deleted on its own, so a
// Keychain read that failed once can never turn into a lost token on the next write.
// Secrets stay where they are: in the Keychain if they already are, else in the file. A brand-new
// config on a Mac (dtw register) and `dtw keychain` (toKeychain) put them in the Keychain.
export function writeConfig(cfg, { remove = [], toKeychain = false } = {}) {
  const current = readFileConfig();
  const useKeychain = keychainOn() && (toKeychain || !current || current.secrets_in_keychain === true);
  if (!useKeychain) return writeFileConfig(cfg);
  const rest = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (rest[k]) keychainSet(acct(k), rest[k]);
    else if (remove.includes(k)) keychainDelete(acct(k));
    delete rest[k];
  }
  return writeFileConfig({ ...rest, secrets_in_keychain: true });
}

const RESERVED = new Set(['api', 's', 'badge', 'login', 'logout', 'me', 'about', 'install', 'static', 'assets']);

export function checkHandle(h) {
  if (typeof h !== 'string' || h.length < 3 || h.length > 30) return 'handle must be 3 to 30 characters';
  if (!/^[a-z0-9-]+$/.test(h)) return 'handle may use only lowercase a-z, 0-9 and hyphen';
  if (RESERVED.has(h)) return `"${h}" is reserved`;
  return null;
}

export async function request(method, route, { body, token } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(apiBase() + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}
