// Checks on what the site sends back (December 7, 2026, Karl Wirth). A mark from the site is written
// into the person's document, their commit message, their README and the local record, so the
// plugin checks it first: the link is a didthework link, the statement in it is signed by a
// didthework key this plugin already knows, the statement is about the work that was sent, and
// none of the texts can carry a second line, a script or a link to somewhere else. A site that was
// broken into, or an answer changed on the way, then cannot put other text into the person's work.
// A backup file given to dtw import goes through the same checks.

import crypto from 'node:crypto';
import { apiBase } from './api.mjs';

const SITE = 'https://didthework.com';

// Public halves of the keys didthework signs marks with (MARK_KEYS in site/src/mark.js): raw
// Ed25519 keys, base64url, by id. Never remove one, because old marks name the key that signed them.
export const MARK_KEYS = {
  '2026-11': '-8xxvI9aGx65r9i2byBRFdNj1mC6nnc5llPM_CudVoo',
};

// apiBase() gives another origin only for a server on this computer (tests and wrangler dev).
const localApi = () => apiBase() !== SITE;

// The keys a mark is checked against. A server on this computer (tests) may name its own key in
// DTW_TEST_MARK_KEY as "<id>:<key>", the same way DTW_TEST_RELEASE_KEY works for downloads.
export function markKeys() {
  const t = process.env.DTW_TEST_MARK_KEY;
  if (t && localApi() && t.includes(':')) return { [t.slice(0, t.indexOf(':'))]: t.slice(t.indexOf(':') + 1) };
  return MARK_KEYS;
}

// The link prefixes a mark may start with.
function proofPrefixes() {
  return localApi() ? [`${SITE}/v#`, `${apiBase()}/v#`] : [`${SITE}/v#`];
}

// The signed statement inside a token "<base64url statement>.<86 base64url characters>", or null
// when the signature does not check out. The signature is over the ASCII bytes of the first part.
export function verifyToken(token, keys = markKeys()) {
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/.exec(String(token ?? ''));
  if (!m) return null;
  let st;
  try {
    st = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!st || typeof st !== 'object' || Array.isArray(st) || typeof st.key !== 'string' || !Object.hasOwn(keys, st.key)) return null;
  try {
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keys[st.key] }, format: 'jwk' });
    return crypto.verify(null, Buffer.from(m[1], 'ascii'), pub, Buffer.from(m[2], 'base64url')) ? st : null;
  } catch {
    return null;
  }
}

const oneLine = (s) => typeof s === 'string' && s.length > 0 && !/[\n\r\u2028\u2029]/.test(s);
const hasScript = (s) => /<\s*script/i.test(s);
const hasHandler = (s) => /\bon[a-z]+\s*=/i.test(s);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.normalize('NFC') === b.normalize('NFC');

// Check one mark: { proof, line, trailer, marks, badge_svg } as the site sent it. `expect` holds
// what the plugin itself knows about the stamp: { id, kind, hash, names }, where names lists the
// names the mark may carry (the name that was sent, or @handle).
// Returns { ok: true, statement } or { ok: false, reason }, the reason a short plain sentence part.
export function checkMark(mark, expect = {}) {
  const no = (reason) => ({ ok: false, reason });
  const m = mark && typeof mark === 'object' ? mark : {};
  if (typeof m.proof !== 'string') return no('it has no mark link');
  const prefix = proofPrefixes().find((p) => m.proof.startsWith(p));
  if (!prefix) return no('the mark link does not point to didthework.com');
  const token = m.proof.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/.test(token)) return no('the mark link is not in the right form');
  const st = verifyToken(token);
  if (!st) return no('the mark is not signed by a didthework key this plugin knows');

  if (st.id !== expect.id) return no('the mark is for another stamp');
  if (st.kind !== expect.kind) return no('the mark is for another kind of work');
  if (st.h !== expect.hash) return no('the mark is for other text than the work that was sent');
  if (!(expect.names || []).some((n) => same(n, st.name))) return no('the mark carries another name');

  if (m.line !== undefined) {
    if (!oneLine(m.line) || !m.line.startsWith('didthework · ') || !m.line.endsWith(m.proof)) return no('the score line is not one line that ends with the mark link');
  }
  if (m.trailer !== undefined) {
    const t = typeof m.trailer === 'string' ? m.trailer.split('\n') : [];
    if (t.length !== 2 || /\r|\u2028|\u2029/.test(m.trailer) || !t[0].startsWith('Did-The-Work: ') || !t[1].startsWith('Did-The-Work-Proof: ')) return no('the commit trailer is not the two Did-The-Work lines');
  }
  if (m.marks !== undefined) {
    if (!m.marks || typeof m.marks !== 'object' || Array.isArray(m.marks)) return no('the marks are not in the right form');
    // The plain-text mark is one line, or that line followed by the mark link alone on a second
    // line, which is how the site has always written it.
    if (m.marks.text !== undefined) {
      const t = typeof m.marks.text === 'string' ? m.marks.text.split('\n') : [];
      if (!(t.length === 1 || (t.length === 2 && t[1] === m.proof)) || !oneLine(t[0])) return no('the text mark has more than its own line and the mark link');
    }
    for (const f of ['markdown', 'slack']) {
      if (m.marks[f] !== undefined && !oneLine(m.marks[f])) return no(`the ${f} mark is not one line`);
    }
    if (m.marks.html !== undefined && (typeof m.marks.html !== 'string' || hasScript(m.marks.html) || hasHandler(m.marks.html))) return no('the HTML mark carries a script');
  }
  if (m.badge_svg !== undefined) {
    const b = m.badge_svg;
    if (typeof b !== 'string' || !b.startsWith('<svg') || hasScript(b) || hasHandler(b) || /<\s*foreignObject/i.test(b) || /href\s*=/i.test(b)) return no('the badge picture carries a script or a link');
  }
  return { ok: true, statement: st };
}

// The checked mark as the local record keeps it: only the fields and formats that were checked, with
// the statement read from the signed link itself.
const FORMATS = ['text', 'markdown', 'html', 'slack'];
export function cleanMark(mark, statement) {
  const out = { proof: mark.proof, statement };
  for (const k of ['line', 'trailer', 'badge_svg']) if (mark[k] !== undefined) out[k] = mark[k];
  if (mark.marks !== undefined) out.marks = Object.fromEntries(FORMATS.filter((f) => mark.marks[f] !== undefined).map((f) => [f, mark.marks[f]]));
  return out;
}

// The sentence shown when an answer from the site fails a check.
export const refusal = (reason) => `The site's answer did not check out, so nothing was saved: ${reason}.`;
