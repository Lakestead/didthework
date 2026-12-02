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

// Strip harness-injected content from text the person's record carries. Returns '' when nothing
// the person typed remains.
export function cleanPersonText(text) {
  let t = String(text);
  for (const tag of DROP_BLOCKS) {
    t = t.replace(new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
  }
  // Upper-case tag blocks are added by host apps (Nimbalyst adds NIMBALYST_SYSTEM_MESSAGE,
  // ACTIVE_DOCUMENT, SELECTED_TEXT, DOCUMENT_DIFF, ...). The person does not type them.
  t = t.replace(/<([A-Z][A-Z0-9_]{2,})(\s[^>]*)?>[\s\S]*?<\/\1>/g, '');
  // Slash commands: keep what the person typed ("/name args"), drop the wrapper.
  t = t.replace(
    /<command-name>([\s\S]*?)<\/command-name>\s*(?:<command-args>([\s\S]*?)<\/command-args>)?/g,
    (_, name, args) => `${name.trim()}${args && args.trim() ? ' ' + args.trim() : ''}`,
  );
  t = t.replace(/<command-args>[\s\S]*?<\/command-args>/g, '');
  // "!" shell commands: keep the command the person typed.
  t = t.replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, cmd) => `! ${cmd.trim()}`);
  t = t.replace(/^\[Request interrupted by user[^\]]*\]$/gm, '');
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

