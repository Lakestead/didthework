// Person-text cleaning shared by transcript parsing and the live hooks. No dependencies, so the
// hooks can import it without loading the rest of the plugin.

// System-injected blocks that can appear inside a user record's text.
const DROP_BLOCKS = [
  'system-reminder',
  'task-notification',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'bash-stdout',
  'bash-stderr',
  'command-message',
  'user-prompt-submit-hook',
  'agent-message',
];

// The cleaning below once used regular expressions with a lazy "anything up to the closing tag"
// part. On a very large paste with many tags that are never closed, each opening tag made the
// expression scan to the end of the text, so a 1 MB paste took 4 to 9 seconds and the hook ran past
// its 5 second limit. Since December 7, 2026 each step walks the text once with indexOf. The output
// is the same as before for every input, character for character, because the live check compares
// a hash of this text between the hook and the transcript reader. The old expressions are kept in
// test/text.test.mjs, which compares the two on thousands of generated inputs.

const isSpace = (ch) => ch !== undefined && /\s/.test(ch);
const isLineEnd = (ch) => ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';

// Same as t.replace(new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '').
function dropTagBlocks(t, tag) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let out = '';
  let pos = 0; // where the text not yet copied starts
  let from = 0; // where the search for the next opening tag starts
  for (;;) {
    const i = t.indexOf(open, from);
    if (i < 0) break;
    const k = i + open.length;
    let end;
    if (t[k] === '>') end = k + 1;
    else if (isSpace(t[k])) {
      const g = t.indexOf('>', k + 1);
      if (g < 0) break; // no later tag can end either
      end = g + 1;
    } else {
      from = i + 1;
      continue;
    }
    const c = t.indexOf(close, end);
    if (c < 0) break; // a later opening tag would need a closing tag after this point too
    out += t.slice(pos, i);
    pos = from = c + close.length;
  }
  return pos ? out + t.slice(pos) : t;
}

const isUpper = (c) => c >= 65 && c <= 90;
const isNameCode = (c) => isUpper(c) || (c >= 48 && c <= 57) || c === 95;

// Same as t.replace(/<([A-Z][A-Z0-9_]{2,})(\s[^>]*)?>[\s\S]*?<\/\1>/g, '').
function dropUpperBlocks(t) {
  // Where each closing tag </NAME> is, by name, found in one pass.
  const closes = new Map();
  for (let i = t.indexOf('</'); i >= 0; i = t.indexOf('</', i + 2)) {
    let k = i + 2;
    if (!isUpper(t.charCodeAt(k))) continue;
    k++;
    while (isNameCode(t.charCodeAt(k))) k++;
    if (k - (i + 2) < 3 || t[k] !== '>') continue;
    const name = t.slice(i + 2, k);
    const e = closes.get(name);
    if (e) e.at.push(i);
    else closes.set(name, { at: [i], n: 0 });
  }
  if (!closes.size) return t;
  let out = '';
  let pos = 0;
  let from = 0;
  let gt = -2; // the next '>' found so far: -2 not looked for yet, -1 there is none
  for (;;) {
    const i = t.indexOf('<', from);
    if (i < 0) break;
    from = i + 1;
    let k = i + 1;
    if (!isUpper(t.charCodeAt(k))) continue;
    k++;
    while (isNameCode(t.charCodeAt(k))) k++;
    if (k - (i + 1) < 3) continue;
    let end;
    if (t[k] === '>') end = k + 1;
    else if (isSpace(t[k])) {
      if (gt !== -1 && gt < k + 1) gt = t.indexOf('>', k + 1);
      if (gt === -1) continue;
      end = gt + 1;
    } else continue;
    const list = closes.get(t.slice(i + 1, k));
    if (!list) continue;
    while (list.n < list.at.length && list.at[list.n] < end) list.n++;
    if (list.n === list.at.length) continue;
    out += t.slice(pos, i);
    pos = from = list.at[list.n] + (k - (i + 1)) + 3;
  }
  return pos ? out + t.slice(pos) : t;
}

// Same as t.replace(new RegExp(`${open}([\\s\\S]*?)${close}`, 'g'), (_, inner) => fn(inner)).
function replacePairs(t, open, close, fn) {
  let out = '';
  let pos = 0;
  for (;;) {
    const i = t.indexOf(open, pos);
    if (i < 0) break;
    const c = t.indexOf(close, i + open.length);
    if (c < 0) break;
    out += t.slice(pos, i) + fn(t.slice(i + open.length, c));
    pos = c + close.length;
  }
  return pos ? out + t.slice(pos) : t;
}

// Same as t.replace(/<command-name>([\s\S]*?)<\/command-name>\s*(?:<command-args>([\s\S]*?)<\/command-args>)?/g,
//   (_, name, args) => `${name.trim()}${args && args.trim() ? ' ' + args.trim() : ''}`).
function unwrapCommands(t) {
  const O = '<command-name>';
  const C = '</command-name>';
  const AO = '<command-args>';
  const AC = '</command-args>';
  let out = '';
  let pos = 0;
  let noArgsClose = false;
  for (;;) {
    const i = t.indexOf(O, pos);
    if (i < 0) break;
    const c = t.indexOf(C, i + O.length);
    if (c < 0) break;
    let e = c + C.length;
    while (isSpace(t[e])) e++;
    let args;
    if (!noArgsClose && t.startsWith(AO, e)) {
      const a = t.indexOf(AC, e + AO.length);
      if (a < 0) noArgsClose = true;
      else {
        args = t.slice(e + AO.length, a);
        e = a + AC.length;
      }
    }
    const name = t.slice(i + O.length, c);
    out += t.slice(pos, i) + `${name.trim()}${args && args.trim() ? ' ' + args.trim() : ''}`;
    pos = e;
  }
  return pos ? out + t.slice(pos) : t;
}

// Same as t.replace(/^\[Request interrupted by user[^\]]*\]$/gm, '').
function dropInterrupted(t) {
  const P = '[Request interrupted by user';
  let out = '';
  let pos = 0;
  let from = 0;
  let br = -2; // the next ']' found so far: -2 not looked for yet, -1 there is none
  for (;;) {
    const i = t.indexOf(P, from);
    if (i < 0) break;
    from = i + 1;
    if (i > 0 && !isLineEnd(t[i - 1])) continue;
    const s = i + P.length;
    if (br !== -1 && br < s) br = t.indexOf(']', s);
    if (br === -1) break;
    const after = t[br + 1];
    if (after !== undefined && !isLineEnd(after)) continue;
    out += t.slice(pos, i);
    pos = from = br + 1;
  }
  return pos ? out + t.slice(pos) : t;
}

// Strip harness-injected content from text the person's record carries. Returns '' when nothing
// the person typed remains.
export function cleanPersonText(text) {
  let t = String(text);
  for (const tag of DROP_BLOCKS) t = dropTagBlocks(t, tag);
  // Upper-case tag blocks are added by host apps (Nimbalyst adds NIMBALYST_SYSTEM_MESSAGE,
  // ACTIVE_DOCUMENT, SELECTED_TEXT, DOCUMENT_DIFF, ...). The person does not type them.
  t = dropUpperBlocks(t);
  // Slash commands: keep what the person typed ("/name args"), drop the wrapper.
  t = unwrapCommands(t);
  t = replacePairs(t, '<command-args>', '</command-args>', () => '');
  // "!" shell commands: keep the command the person typed.
  t = replacePairs(t, '<bash-input>', '</bash-input>', (cmd) => `! ${cmd.trim()}`);
  t = dropInterrupted(t);
  return t.trim();
}

// Messages that arrive in the user turn but were written by the harness or by another AI session.
const SYSTEM_STARTS = [/^\[System:/, /^\[Child Session Update\]/, /^You now manage /];
const RELAY_STARTS = [/^Update from the parent session/, /^From the parent session/, /^Handoff from session /, /^\[Subagent hand-back\]/];

export const canonText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// Split one user-turn text into what the person wrote and what another AI wrote (relayed).
// relayPrompts: Set of canonical prompt texts that some AI session sent into a session
// (Nimbalyst spawn_session / send_prompt, SendMessage). A user turn that matches one was written
// by an AI, not the person.
export function classifyUserText(raw, relayPrompts) {
  const text = String(raw).trim();
  if (SYSTEM_STARTS.some((re) => re.test(text))) return { person: '', relay: '' };
  if (RELAY_STARTS.some((re) => re.test(text))) return { person: '', relay: cleanPersonText(text) };
  // Queued messages: "[2 messages arrived while you were working ...] --- message 1 of 2 (user) ---"
  const q = text.match(/^\[\d+ messages? arrived while you were working[^\]]*\]\s*/);
  if (q) {
    const person = [];
    const relay = [];
    const parts = text.slice(q[0].length).split(/^--- message \d+ of \d+ \(([^)]*)\) ---\s*$/m);
    for (let i = 1; i < parts.length; i += 2) {
      const body = cleanPersonText(parts[i + 1] || '');
      if (!body) continue;
      (parts[i].trim() === 'user' ? person : relay).push(body);
    }
    return { person: person.join('\n\n'), relay: relay.join('\n\n') };
  }
  // Answers to a form the AI showed: keep what the person typed or picked.
  const f = text.match(/^\[Resuming after the user submitted a [^\]]*form\]\s*/);
  if (f) {
    try {
      const j = JSON.parse(text.slice(f[0].length));
      const out = [];
      for (const [k, a] of Object.entries(j.answers || {})) {
        if (a && typeof a.text === 'string' && a.text.trim()) out.push(a.text.trim());
        else if (a && Array.isArray(a.selectedIds) && a.selectedIds.length) out.push(`[${k}: chose ${a.selectedIds.join(', ')}]`);
        else if (a && typeof a.selectedId === 'string') out.push(`[${k}: chose ${a.selectedId}]`);
        else if (a && typeof a.value === 'boolean') out.push(`[${k}: ${a.value ? 'yes' : 'no'}]`);
      }
      return { person: out.join('\n\n'), relay: '' };
    } catch {
      return { person: cleanPersonText(text.slice(f[0].length)), relay: '' };
    }
  }
  const cleaned = cleanPersonText(text);
  if (cleaned && relayPrompts && relayPrompts.size) {
    const c = canonText(cleaned);
    for (const p of relayPrompts) {
      const head = p.slice(0, 200);
      if (c === p || (head.length >= 40 && c.includes(head))) return { person: '', relay: cleaned };
    }
  }
  return { person: cleaned, relay: '' };
}

