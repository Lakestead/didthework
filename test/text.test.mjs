// The person-text cleaner runs in the hooks, which have five seconds. Until December 7, 2026 it
// used regular expressions that took 4 to 9 seconds on a 1 MB paste with many unclosed tags. It was
// rewritten to walk the text once, and its output must stay the same character for character,
// because the live check compares a hash of the cleaned text between the hook and the transcript
// reader. The old implementation is kept here, and only here, to compare against.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPersonText } from '../scripts/lib/text.mjs';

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

// The implementation before December 7, 2026, unchanged.
function oldCleanPersonText(text) {
  let t = String(text);
  for (const tag of DROP_BLOCKS) {
    t = t.replace(new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
  }
  t = t.replace(/<([A-Z][A-Z0-9_]{2,})(\s[^>]*)?>[\s\S]*?<\/\1>/g, '');
  t = t.replace(
    /<command-name>([\s\S]*?)<\/command-name>\s*(?:<command-args>([\s\S]*?)<\/command-args>)?/g,
    (_, name, args) => `${name.trim()}${args && args.trim() ? ' ' + args.trim() : ''}`,
  );
  t = t.replace(/<command-args>[\s\S]*?<\/command-args>/g, '');
  t = t.replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, cmd) => `! ${cmd.trim()}`);
  t = t.replace(/^\[Request interrupted by user[^\]]*\]$/gm, '');
  return t.trim();
}

// A small seeded generator, so a failure can be reproduced from its number.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  ...DROP_BLOCKS.flatMap((t) => [`<${t}>`, `</${t}>`]),
  '<system-reminder kind="x">', '<system-reminder\n', '<system-reminder', '<system-reminders>', '<system-reminder >', '</system-reminder', '<task-notification\tid=1>',
  '<ABC>', '</ABC>', '<ABC x="1">', '<ABC\n', '<ABC', '<ABCD>', '</ABCD>', '<AB>', '</AB>', '<A_1>', '</A_1>', '<A_1 >', '<abc>', '</abc>', '<ABCd>', '<9AB>', '<ACTIVE_DOCUMENT>', '</ACTIVE_DOCUMENT>', '<ABC/>',
  '<command-name>', '</command-name>', '<command-args>', '</command-args>', '<command-name >',
  '<bash-input>', '</bash-input>',
  '[Request interrupted by user', '[Request interrupted by user]', '[Request interrupted by user for tool use]', ' for tool use', ']', '[',
  '\n', '\n', '\r\n', '\r', '\u2028', '\u2029', ' ', '  ', '\t', ' ', '>', '<', '</', '/', '$1', '$&',
  'hello', 'world ', '/model', 'opus', 'x', 'é', 'plan the garden', '😀',
];

function generate(next, max) {
  const n = Math.floor(next() * max);
  let out = '';
  for (let i = 0; i < n; i++) out += PIECES[Math.floor(next() * PIECES.length)];
  return out;
}

const EXISTING = [
  'hello <system-reminder>x\ny</system-reminder>',
  '<task-notification><task-id>1</task-id></task-notification>',
  '<local-command-stdout>done</local-command-stdout>',
  '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>',
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]\nkeep this',
  'a\n[Request interrupted by user\nacross lines]\nb',
  'not at line start [Request interrupted by user]',
  '<bash-input> ls -la </bash-input>',
  '<NIMBALYST_SYSTEM_MESSAGE>x</NIMBALYST_SYSTEM_MESSAGE>typed<ACTIVE_DOCUMENT path="a.md">doc</ACTIVE_DOCUMENT>',
  '<ABC><ABCD>x</ABC>y</ABCD>',
  '<ABC <ABC>x</ABC>',
  '<system-reminder <system-reminder>x</system-reminder>',
  '<command-name>/a</command-name>   <command-args>never closed',
  '<command-name>/a</command-name><command-args>b</command-args><command-name>/c</command-name><command-args>',
  '',
  '   ',
  null,
  undefined,
  42,
];

test('the cleaner gives the same output as the old regular expressions on generated inputs', () => {
  for (const c of EXISTING) assert.equal(cleanPersonText(c), oldCleanPersonText(c), JSON.stringify(c));
  const next = rng(20261207);
  let differing = 0;
  for (let i = 0; i < 6000; i++) {
    // Mostly short mixes, where every piece matters, and some long ones with many blocks.
    const input = generate(next, i % 10 === 0 ? 300 : i % 3 === 0 ? 12 : 45);
    const want = oldCleanPersonText(input);
    if (want !== input.trim()) differing++;
    assert.equal(cleanPersonText(input), want, `input ${i}: ${JSON.stringify(input)}`);
  }
  assert.ok(differing > 2000, `the generated inputs exercise the cleaning (${differing} were changed by it)`);
});

test('the cleaner stays fast on a 1 MB paste with tags that are never closed', () => {
  const MB = 1024 * 1024;
  const fill = (piece) => piece.repeat(Math.ceil(MB / piece.length)).slice(0, MB);
  let names = '';
  for (let i = 0; names.length < MB; i++) names += `<TAG_${i}>`;
  const cases = {
    'upper-case tags never closed': fill('<ABC>'),
    'system-reminder tags never closed': fill('<system-reminder>'),
    'system-reminder tags with attributes never ended': fill('<system-reminder '),
    'upper-case tags with attributes, one far end': `${fill('<ABC ')}>`,
    'many different upper-case tags never closed': names,
    'closing tags only': fill('</ABC>'),
    'slash commands with arguments never closed': fill('<command-name>x</command-name><command-args>'),
    'command names never closed': fill('<command-name>'),
    'shell commands never closed': fill('<bash-input>'),
    'interrupted notes never ended': fill('[Request interrupted by user\n'),
    'interrupted notes ended mid line': `${fill('[Request interrupted by user\n')}] x`,
    'blocks that do close': fill('<ABC>x</ABC><system-reminder>y</system-reminder>'),
  };
  for (const [name, input] of Object.entries(cases)) {
    const t0 = performance.now();
    const out = cleanPersonText(input);
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `${name}: ${Math.round(ms)} ms`);
    assert.equal(typeof out, 'string');
  }
  // The two smallest of these are also compared with the old implementation, which is slow on them
  // but finishes at this size.
  for (const piece of ['<ABC>', '<system-reminder>', '<ABC ', '[Request interrupted by user\n']) {
    const input = piece.repeat(2000);
    assert.equal(cleanPersonText(input), oldCleanPersonText(input), piece);
  }
  assert.equal(cleanPersonText(cases['blocks that do close']), oldCleanPersonText(cases['blocks that do close']));
});
