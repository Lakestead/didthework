// The name check. The name on a mark is typed by the person; a check adds a fact next to it that
// they cannot make up: that they work at a company with a didthework Team plan (a code mailed to
// their work address), or that they can sign in to a GitHub account.
//
// A passed check is a sealed note from the site, kept here in config.json (mode 600) and sent with
// each stamp. The site keeps no list of who is checked. The full email address goes to the site
// once, to send the code, and is not stored there or here.

import { readConfig, writeConfig, request, apiBase } from './api.mjs';

const KINDS = ['org', 'github'];
const REMIND_DAYS = 14;
const DAY = 86400_000;

const today = () => new Date().toISOString().slice(0, 10);
const daysLeft = (c) => Math.floor((Date.parse(`${c.valid_until}T23:59:59Z`) - Date.now()) / DAY);
const shown = (c) => (c.t === 'github' ? `github.com/${c.v}` : `${c.v} (${c.dom})`);
const label = (c) => (c.t === 'github' ? `GitHub account ${shown(c)}` : `company ${shown(c)}`);
const again = (c) => (c.t === 'github' ? 'dtw check github' : `dtw check email <your address at ${c.dom}>`);

// Saved checks as [{ t, v, d, valid_until, note }].
export function savedChecks(cfg = readConfig()) {
  const saved = cfg?.checks || {};
  return KINDS.filter((t) => saved[t] && typeof saved[t].note === 'string').map((t) => ({ ...saved[t], t }));
}

// The notes to send with a stamp: every saved check that has not run out.
export function checkNotes(cfg = readConfig()) {
  return savedChecks(cfg).filter((c) => c.valid_until >= today()).map((c) => c.note);
}

// What to tell the person after a stamp: checks the site left out, and checks about to run out.
export function checkNotices(cfg, serverData) {
  const out = [];
  const saved = savedChecks(cfg);
  const dropped = new Set((serverData?.checks_dropped || []).map((d) => d.t));
  for (const c of saved) {
    if (c.valid_until < today()) out.push(`Your check of ${label(c)} ran out on ${c.valid_until}, so this mark does not carry it. To renew: ${again(c)}`);
    else if (dropped.has(c.t)) out.push(`The site did not accept your saved check of ${label(c)}, so this mark does not carry it. To redo it: ${again(c)}`);
    else if (daysLeft(c) <= REMIND_DAYS) out.push(`Your check of ${label(c)} runs out on ${c.valid_until}. To renew: ${again(c)}`);
  }
  if (!saved.length) out.push('Name not checked: readers will see the name as typed. To check it for free, run: dtw check github. If your company has a didthework Team plan, run: dtw check email <your work address>');
  return out;
}

function save(data) {
  const cfg = readConfig();
  const c = data.check;
  writeConfig({ ...cfg, checks: { ...(cfg.checks || {}), [c.t]: { v: c.v, d: c.d, ...(c.dom ? { dom: c.dom } : {}), ...(c.n ? { n: c.n } : {}), valid_until: data.valid_until, note: data.note } } });
  return c;
}

function fail(what, r) {
  throw new Error(`${what} (${r.status}): ${r.data?.error || 'no answer from the site'}`);
}

export function listChecks() {
  const cfg = readConfig();
  const saved = savedChecks(cfg);
  const lines = [];
  if (!saved.length) lines.push('No name check yet. Marks show your name as typed, with "Name not checked".');
  for (const c of saved) {
    const left = daysLeft(c);
    lines.push(c.valid_until < today()
      ? `${label(c)}: checked ${c.d}, ran out ${c.valid_until}. Renew: ${again(c)}`
      : `${label(c)}: checked ${c.d}, counts on new marks until ${c.valid_until}${left <= REMIND_DAYS ? ` (${left} day${left === 1 ? '' : 's'} left; renew: ${again(c)})` : ''}`);
  }
  lines.push('', 'usage: dtw check email <address> | check code <code> | check github | check clear');
  return lines.join('\n');
}

export async function checkEmail(address) {
  const cfg = readConfig();
  const r = await request('POST', '/api/check/email', { body: { email: String(address || '') }, token: cfg.token });
  if (!r.ok) fail('The code was not sent', r);
  return `A code was mailed to your address at ${r.data.domain}. It works for ${r.data.minutes} minutes.\nWhen it arrives, run: dtw check code <the code>\n(didthework uses the address once to send the code and does not keep it. Cloudflare's mail service keeps a delivery record.)`;
}

export async function checkCode(code) {
  const cfg = readConfig();
  const r = await request('POST', '/api/check/code', { body: { code: String(code || '') }, token: cfg.token });
  if (!r.ok) fail('Not checked', r);
  const c = save(r.data);
  return `Checked: you work at ${c.v} (${c.dom}). Marks you make until ${r.data.valid_until} will show "Company checked: ${c.v} (${c.dom})".\nThe check is saved on this computer, and you renew it by running these two commands again. Marks made before today are unchanged.`;
}

// Prints the link first (through `say`), then waits for the person to finish in the browser.
export async function checkGithub({ say, waitMs = Number(process.env.DTW_CHECK_WAIT_MS) || 300_000, everyMs = Number(process.env.DTW_CHECK_POLL_MS) || 3000 } = {}) {
  const cfg = readConfig();
  const r = await request('POST', '/api/check/github', { token: cfg.token });
  if (!r.ok) fail('The GitHub check could not start', r);
  if (!String(r.data.url).startsWith(`${apiBase()}/check/github?`)) throw new Error('the site sent an unexpected link');
  say(`Open this link, check it names your account (@${cfg.handle}), and sign in to GitHub:\n${r.data.url}\nGitHub will ask to share your public profile only. Waiting for you to finish...`);
  const until = Date.now() + waitMs;
  for (;;) {
    await new Promise((res) => setTimeout(res, everyMs));
    const got = await request('POST', '/api/check/github/collect', { body: { poll: r.data.poll }, token: cfg.token });
    if (got.status === 200 && got.data?.note) {
      const c = save(got.data);
      return `Checked: you signed in to github.com/${c.v}. Marks you make until ${got.data.valid_until} will show "GitHub account checked: github.com/${c.v}".\nThe check is saved on this computer. didthework removed its access to your GitHub account.`;
    }
    if (got.status !== 202) fail('The GitHub check did not finish', got);
    if (Date.now() > until) throw new Error('Timed out waiting for GitHub. Nothing changed. Run dtw check github to try again.');
  }
}

export async function checkClear() {
  const cfg = readConfig();
  const r = await request('DELETE', '/api/check', { token: cfg.token });
  if (!r.ok) fail('The checks were not cancelled', r);
  const { checks, ...rest } = readConfig();
  writeConfig(rest);
  return 'Your name checks are cancelled and removed from this computer. New marks will say "Name not checked". Marks already made keep the check they were made with.';
}

// After dtw rotate: the site has voided every note, so drop them here too.
export function forgetChecks() {
  const cfg = readConfig();
  if (!cfg?.checks) return false;
  const { checks, ...rest } = cfg;
  writeConfig(rest);
  return true;
}
