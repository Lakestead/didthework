// Facts about an outside document that the agent lists with the person's own connector at stamp
// time and passes to the CLI as files (the CLI has no access to outside apps; decided by Karl
// Wirth, December 17, 2026):
//
//   --revisions <file>  the document's revision list (Google Drive `revisions.list`, or Google's
//                       Drive MCP `list_file_revisions`): when each revision was saved and by
//                       which account. A change seen between two agent reads, or after the last
//                       read, that another account saved counts for nobody, so a collaborator's
//                       typing is never credited to the person. Revisions only show accounts:
//                       Gemini in Docs and pasted text are saved under the person's own account.
//   --comments <file>   the document's comments with their authors (Drive `comments.list`, or
//                       workspace-mcp `list_document_comments`). The person's own comments go to
//                       the scorer as PERSON COMMENT events; they never enter the text or the hash.
//
// Both are read on this machine only; nothing in them is sent anywhere.

import fs from 'node:fs';

// Text a connector returned, unwrapped: some servers wrap it as {"result": "..."} and some escape
// their line breaks ("\\n").
function rawText(file) {
  let t = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  try {
    const j = JSON.parse(t);
    if (j && typeof j.result === 'string') t = j.result;
    else return { json: j };
  } catch {
    // not JSON
  }
  try {
    return { json: JSON.parse(t) };
  } catch {
    return { text: t.replace(/\\n/g, '\n') };
  }
}

const userKey = (u) => (u ? String(u.permissionId || u.emailAddress || u.displayName || u.name || '').trim().toLowerCase() : '');

// -> [{ t, user: {key, name, me} }]
export function parseRevisions(file) {
  const { json, text } = rawText(file);
  const out = [];
  if (json !== undefined) {
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== 'object') return;
      const time = v.modifiedTime ?? v.modified_time ?? v.modifiedDateTime ?? v.modified;
      const user = v.lastModifyingUser ?? v.last_modifying_user ?? v.modifiedBy ?? v.user;
      if (typeof time === 'string' && Number.isFinite(Date.parse(time))) {
        const u = user && typeof user === 'object' ? user : typeof user === 'string' ? { displayName: user } : null;
        out.push({ t: Date.parse(time), user: u ? { key: userKey(u), name: u.displayName || u.name || '', me: u.me === true ? true : u.me === false ? false : null } : null });
        return;
      }
      Object.values(v).forEach(walk);
    };
    walk(json);
  } else {
    // Plain text: one revision per block, with an ISO time and a "by" or "user" line.
    for (const block of text.split(/\n\s*\n|\n(?=\s*(?:-|\*|Revision\b))/)) {
      const tm = block.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/);
      if (!tm) continue;
      const um = block.match(/(?:last ?modifying ?user|modified ?by|user|by)\s*[:=]\s*([^\n(]+)/i);
      const name = um ? um[1].trim() : '';
      const me = /\b(me|you)\b\s*[:=]\s*true|\(you\)|\(me\)/i.test(block) ? true : null;
      out.push({ t: Date.parse(tm[0]), user: name ? { key: name.toLowerCase(), name, me } : null });
    }
  }
  return out.filter((r) => Number.isFinite(r.t)).sort((a, b) => a.t - b.t);
}

// Which revisions were saved by the person: an account flagged `me`, else the account that saved
// the revisions right after the agent's own connector writes (connectors write as the person),
// else an account whose name is one of `names` (the name on the person's marks). With no way to
// tell, nothing is ruled out.
export const WRITE_MATCH_MS = 3 * 60 * 1000;
export function revisionIndex(revisions, { agentWriteTimes = [], names = [] } = {}) {
  const mine = new Set();
  for (const r of revisions) if (r.user?.me === true) mine.add(r.user.key);
  if (!mine.size) {
    // The first revision saved after each agent write, within a few minutes, is the write itself.
    for (const w of agentWriteTimes) {
      const r = revisions.find((x) => x.t >= w && x.t - w <= WRITE_MATCH_MS && x.user?.key);
      if (r) mine.add(r.user.key);
    }
  }
  if (!mine.size) {
    const want = new Set(names.filter(Boolean).map((n) => String(n).trim().toLowerCase()));
    for (const r of revisions) if (r.user && want.has(String(r.user.name || '').trim().toLowerCase())) mine.add(r.user.key);
  }
  const known = mine.size > 0;
  const others = revisions.filter((r) => known && r.user?.key && !mine.has(r.user.key) && r.user.me !== true);
  return {
    known,
    count: revisions.length,
    personNames: [...new Set(revisions.filter((r) => r.user && mine.has(r.user.key)).map((r) => r.user.name).filter(Boolean))],
    // Did another account save a revision after `from` and up to `to` (ms)?
    otherBetween: (from, to) => others.some((r) => r.t > from && r.t <= (Number.isFinite(to) ? to : Infinity)),
  };
}

// -> [{ kind: 'comment', text, anchor, author, me }] including replies.
export function parseComments(file) {
  const { json, text } = rawText(file);
  const out = [];
  if (json !== undefined) {
    const add = (c, anchor) => {
      const body = c.content ?? c.htmlContent ?? c.text ?? '';
      if (typeof body !== 'string' || !body.trim()) return;
      const a = c.author || c.creator || {};
      out.push({ kind: 'comment', text: body.trim(), anchor: anchor || '', author: a.displayName || a.name || (typeof a === 'string' ? a : ''), me: a.me === true ? true : a.me === false ? false : null });
    };
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== 'object') return;
      if ((typeof v.content === 'string' || typeof v.htmlContent === 'string') && (v.author || v.creator)) {
        const anchor = v.quotedFileContent?.value || v.anchorText || '';
        add(v, anchor);
        for (const r of v.replies || []) if (r && typeof r === 'object' && !r.action) add(r, anchor);
        return;
      }
      Object.values(v).forEach(walk);
    };
    walk(json);
  } else {
    // workspace-mcp: "Comment ID / Author / Created / Quoted text / Content" blocks, replies
    // indented under "Replies (n):".
    let cur = null;
    let anchor = '';
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(Comment ID|Reply ID|Author|Quoted text|Content):\s?(.*)$/);
      if (!m) continue;
      if (m[1] === 'Comment ID') {
        anchor = '';
        cur = { kind: 'comment', text: '', anchor: '', author: '', me: null };
      } else if (m[1] === 'Reply ID') cur = { kind: 'comment', text: '', anchor, author: '', me: null };
      else if (!cur) continue;
      else if (m[1] === 'Author') cur.author = m[2].trim();
      else if (m[1] === 'Quoted text') anchor = cur.anchor = m[2].trim();
      else if (m[1] === 'Content') {
        cur.text = m[2].trim();
        if (cur.text) out.push(cur);
      }
    }
  }
  return out;
}

// The comments written by the person: flagged `me`, or by an account named like the person.
export function personComments(comments, names = []) {
  const want = new Set(names.filter(Boolean).map((n) => String(n).trim().toLowerCase()));
  return comments.filter((c) => c.me === true || (c.me !== false && want.has(String(c.author || '').trim().toLowerCase())));
}
