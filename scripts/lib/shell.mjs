// Which files does a Bash command write? Used to attribute file changes the AI made through the
// shell (python heredocs, sed -i, redirects) rather than Edit/Write.
//
// APPROXIMATION: this is a small static reading of the command, not a shell. It understands
// quoting, heredocs, `cd`, simple VAR=value assignments, redirects, tee, sed/perl -i, cp/mv/
// install/rsync/ln destinations, rm/truncate, git checkout/restore of named paths, `--write`
// formatters, and inline python/node/ruby/perl scripts (-c/-e or a heredoc) that open a path for
// writing, directly or through a variable assigned a string literal. A file named only inside
// string content written to another file does not count. Scripts it cannot see into (python
// x.py), or writes to a path it cannot resolve, are reported as `opaque`.

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

// ---------- lexer ----------
// Returns statements: {words: [string], redirects: [{op, target}], heredocs: [body]}.
export function lexShell(cmd) {
  const stmts = [];
  let cur = { words: [], redirects: [], heredocs: [] };
  let word = null;
  let pendingRedirect = null;
  const pendingHeredocs = []; // {delim, strip, stmt}
  const endWord = () => {
    if (word === null) return;
    if (pendingRedirect) {
      cur.redirects.push({ op: pendingRedirect, target: word });
      pendingRedirect = null;
    } else cur.words.push(word);
    word = null;
  };
  const endStmt = () => {
    endWord();
    if (cur.words.length || cur.redirects.length || cur.heredocs.length) stmts.push(cur);
    cur = { words: [], redirects: [], heredocs: [] };
  };
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i];
    if (c === '\n') {
      endStmt();
      i++;
      // read heredoc bodies queued on this line
      while (pendingHeredocs.length) {
        const h = pendingHeredocs.shift();
        const body = [];
        while (i < n) {
          let e = cmd.indexOf('\n', i);
          if (e === -1) e = n;
          const line = cmd.slice(i, e);
          i = e + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
          body.push(line);
        }
        h.stmt.heredocs.push(body.join('\n') + (body.length ? '\n' : ''));
      }
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      i++;
      continue;
    }
    if (c === '#' && word === null) {
      while (i < n && cmd[i] !== '\n') i++;
      continue;
    }
    if (c === ';' || c === '|' || (c === '&' && cmd[i + 1] === '&')) {
      endStmt();
      i += (c === '|' && cmd[i + 1] === '|') || (c === '&') ? 2 : 1;
      continue;
    }
    if (c === '&' && cmd[i + 1] !== '>') {
      endStmt();
      i++;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      endWord();
      let j = i + 2;
      const strip = cmd[j] === '-';
      if (strip) j++;
      while (cmd[j] === ' ') j++;
      const m = cmd.slice(j).match(/^(['"]?)([A-Za-z_][\w-]*)\1/);
      if (m) {
        pendingHeredocs.push({ delim: m[2], strip, stmt: cur });
        i = j + m[0].length;
        continue;
      }
      i += 2;
      continue;
    }
    if (c === '<') {
      endWord();
      pendingRedirect = '<';
      i += cmd[i + 1] === '<' ? 3 : 1;
      continue;
    }
    if (c === '>' || ((c === '1' || c === '2' || c === '&') && cmd[i + 1] === '>' && word === null)) {
      endWord();
      let op = '';
      if (c !== '>') {
        op += c;
        i++;
      }
      op += '>';
      i++;
      if (cmd[i] === '>') {
        op += '>';
        i++;
      }
      if (cmd[i] === '&') {
        // >&2, 2>&1: duplicates a descriptor, not a file
        i++;
        while (i < n && /[0-9-]/.test(cmd[i])) i++;
        continue;
      }
      if (cmd[i] === '|') i++;
      pendingRedirect = op;
      continue;
    }
    // word characters, with quoting
    if (word === null) word = '';
    if (c === "'") {
      const e = cmd.indexOf("'", i + 1);
      word += cmd.slice(i + 1, e === -1 ? n : e);
      i = e === -1 ? n : e + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && cmd[j] !== '"') {
        if (cmd[j] === '\\' && j + 1 < n) {
          word += cmd[j + 1];
          j += 2;
          continue;
        }
        word += cmd[j];
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === '\\' && i + 1 < n) {
      if (cmd[i + 1] !== '\n') word += cmd[i + 1];
      i += 2;
      continue;
    }
    if (c === '$' && cmd[i + 1] === '(') {
      // keep $(...) as an opaque part of the word
      let depth = 0;
      let j = i + 1;
      for (; j < n; j++) {
        if (cmd[j] === '(') depth++;
        else if (cmd[j] === ')' && --depth === 0) break;
      }
      word += cmd.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    word += c;
    i++;
  }
  endStmt();
  return stmts;
}

// ---------- scripts ----------
// A string literal whose quote is capture group `g` (and its content group g+1).
const str = (g) => "(?:[rbfuRBFU]{0,2})(['\"`])((?:\\\\.|(?!\\" + g + ")[^\\\\])*?)\\" + g;
const STR = str(1);

// Paths an inline script opens for writing. Returns {paths: [string], unresolved: number}.
export function scriptWrites(body) {
  const vars = new Map();
  const assign = new RegExp(String.raw`(?:^|[\s;(,{])(?:const|let|var)?\s*([A-Za-z_]\w*)\s*=\s*(?:pathlib\.Path\(\s*|Path\(\s*|path\.(?:join|resolve)\(\s*|os\.path\.join\(\s*)?${str(2)}`, 'gm');
  // A name can be assigned more than once (p='a.md'; ...; p='b.md'; ...), so keep every literal it
  // ever held: a write through the name may have gone to any of them.
  const hold = (name, lits) => vars.set(name, [...new Set([...(vars.get(name) || []), ...lits])]);
  for (const m of body.matchAll(assign)) hold(m[1], [m[3]]);
  for (const m of body.matchAll(/for\s+([A-Za-z_]\w*)\s+in\s+[[(]([^\])]*)[\])]/g)) {
    const lits = [...m[2].matchAll(new RegExp(STR, 'g'))].map((x) => x[2]);
    if (lits.length) hold(m[1], lits);
  }
  // Function parameters (def sub(p, pairs): open(p, 'w')) take whatever the caller passes, so a
  // write through one cannot be named even when the same name also holds a literal elsewhere.
  const params = new Set();
  for (const m of body.matchAll(/\b(?:def|function)\s+[A-Za-z_]\w*\s*\(([^)]*)\)/g)) {
    for (const x of m[1].split(',')) {
      const n = x.trim().match(/^[A-Za-z_]\w*/);
      if (n) params.add(n[0]);
    }
  }
  // a literal, an identifier, or any other expression (unresolvable)
  const arg = String.raw`(?:${STR}|([A-Za-z_][\w.]*)(?=\s*[,)])|([^,()'"]+?(?:\[[^\]]*\])?))`;
  const patterns = [
    // python
    new RegExp(String.raw`\bopen\(\s*${arg}\s*,\s*(?:mode\s*=\s*)?['"]([rwaxbt+]*)['"]`, 'g'),
    new RegExp(String.raw`Path\(\s*${arg}\s*\)\s*\.\s*(write_text|write_bytes)\(`, 'g'),
    new RegExp(String.raw`(?:^|[^\w.])([A-Za-z_]\w*)\s*\.\s*(write_text|write_bytes)\(`, 'gm'),
    new RegExp(String.raw`shutil\.(?:copy|copy2|copyfile|move)\([^,]+,\s*${arg}`, 'g'),
    // node
    // (an options object as the first argument is pptxgenjs, read below)
    new RegExp(String.raw`\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\(\s*(?!\{)${arg}`, 'g'),
    // ruby
    new RegExp(String.raw`File\.write\(\s*${arg}`, 'g'),
    new RegExp(String.raw`File\.open\(\s*${arg}\s*,\s*['"]([wa]\+?)['"]`, 'g'),
    // python-docx, openpyxl, python-pptx and similar: <object>.save('<file>') (December 17, 2026)
    new RegExp(String.raw`\.save\(\s*(?:filename\s*=\s*)?${arg}`, 'g'),
    // pptxgenjs: pres.writeFile({ fileName: '<file>' }) (plugin 0.26.0)
    new RegExp(String.raw`\.writeFile\(\s*\{[^}]*?\bfileName\s*:\s*${arg}`, 'g'),
  ];
  const paths = [];
  let unresolved = 0;
  const resolveArg = (lit, ident) => {
    if (lit !== undefined) return [lit];
    if (ident && vars.has(ident)) return vars.get(ident);
    return null;
  };
  patterns.forEach((re, k) => {
    for (const m of body.matchAll(re)) {
      let lit;
      let ident;
      let mode = 'w';
      if (k === 2) ident = m[1];
      else {
        lit = m[1] !== undefined ? m[2] : undefined;
        ident = m[3];
        if (m[4] !== undefined) ident = '\0'; // an expression we cannot resolve
        if (k === 0 || k === 6) mode = m[5] || '';
      }
      if (k === 0 && !/[wax+]/.test(mode)) continue; // opened for reading
      const r = resolveArg(lit, ident);
      if (r) paths.push(...r);
      if (!r || (lit === undefined && params.has(ident))) unresolved++;
    }
  });
  // Write calls the patterns above could not read (e.g. open(os.path.join(d, 'x'), 'w')) still
  // make the script opaque.
  const loose =
    (body.match(/\bopen\([^\n]*?,\s*(?:mode\s*=\s*)?['"][rbt]*[wax][^'"]*['"]/g) || []).length +
    (body.match(/write_text\(|write_bytes\(|writeFileSync\(|writeFile\(|appendFileSync\(|appendFile\(|createWriteStream\(|File\.write\(|shutil\.(?:copy|copy2|copyfile|move)\(/g) || []).length;
  const found = paths.length + unresolved;
  if (loose > found) unresolved += loose - found;
  return { paths, unresolved };
}

// ---------- evaluation ----------
const SCRIPT_CMDS = /^(python3?(\.\d+)?|node|ruby|perl|deno|bun|php)$/;

function expandVars(w, env) {
  return w
    .replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => {
      const k = a || b;
      if (env.has(k)) return env.get(k);
      if (k === 'HOME') return os.homedir();
      return m;
    })
    .replace(/^~(?=\/|$)/, os.homedir());
}

// Commands that rewrite files in the working tree without naming them (December 17, 2026): git
// operations that move or merge the tree or run hooks (`git commit` runs pre-commit hooks, which
// often run a formatter), formatters and fixers, and package scripts or make targets named like
// one. A change seen after such a command is the AI's or unknown, never the person's hand edit.
const GIT_TREE = /^(commit|merge|pull|rebase|stash|checkout|switch|reset|apply|am|cherry-pick|revert|restore|clean)$/;
const FORMATTERS_ALWAYS = /^(black|isort|autopep8|yapf|goimports|rustfmt|swiftformat|stylua|ktlint|lint-staged|pre-commit|husky)$/;
const FORMATTERS_FLAG = /^(prettier|eslint|biome|dprint|ruff|gofmt|rubocop|clang-format|standard|standardrb|swiftlint|shfmt|oxlint|stylelint)$/;
const WRITE_FLAGS = new Set(['--write', '-w', '--fix', '-i', '-a', '-A', '--apply', '--unsafe-fixes', 'fmt', 'format', '--fix-type']);
const SCRIPT_WORD = /(fmt|format|lint|fix|pretty|prettier|generate|codegen|codemod)/i;
export function rewritesTree(name, args) {
  const nonOpt = args.filter((a) => !a.startsWith('-'));
  if (name === 'git') {
    let k = 0;
    while (k < args.length && args[k].startsWith('-')) k += args[k] === '-C' || args[k] === '-c' ? 2 : 1;
    const sub = args[k] || '';
    if (!GIT_TREE.test(sub)) return false;
    const rest = args.slice(k + 1);
    if (sub === 'stash' && /^(list|show)$/.test(rest[0] || '')) return false;
    if ((sub === 'checkout' && rest.includes('-b')) || (sub === 'switch' && (rest.includes('-c') || rest.includes('--create')))) return false;
    return true;
  }
  if (FORMATTERS_ALWAYS.test(name)) return true;
  if (FORMATTERS_FLAG.test(name)) return args.some((a) => WRITE_FLAGS.has(a) || a.startsWith('--fix'));
  if (/^(npx|pnpx|bunx)$/.test(name)) return nonOpt.length ? rewritesTree(path.basename(nonOpt[0]), args.slice(args.indexOf(nonOpt[0]) + 1)) : false;
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
    if (/^(dlx|exec|x)$/.test(nonOpt[0] || '')) return nonOpt.length > 1 ? rewritesTree(path.basename(nonOpt[1]), args.slice(args.indexOf(nonOpt[1]) + 1)) : false;
    const script = nonOpt[0] === 'run' || nonOpt[0] === 'run-script' ? nonOpt[1] : nonOpt[0];
    return !!script && SCRIPT_WORD.test(script);
  }
  if (/^(make|just|task|rake)$/.test(name)) return nonOpt.some((a) => SCRIPT_WORD.test(a));
  if (name === 'cargo') return /^(fmt|fix)$/.test(nonOpt[0] || '') || (nonOpt[0] === 'clippy' && args.includes('--fix'));
  if (name === 'go') return /^(fmt|generate)$/.test(nonOpt[0] || '') || (nonOpt[0] === 'mod' && nonOpt[1] === 'tidy');
  if (/^(dotnet|mix|terraform|deno|dart|zig)$/.test(name)) return /^(fmt|format)$/.test(nonOpt[0] || '');
  return false;
}

// Analyze a command. Returns {writes: [{path, content|null, append}], opaque: bool, broad: bool}.
// `opaque` means a script or command may write files we cannot name. `broad` means the command
// may rewrite any file in the working tree (rewritesTree above).
export function shellWrites(cmd, cwd) {
  let dir = cwd || '/';
  const env = new Map();
  const writes = [];
  let opaque = false;
  let broad = false;
  const res = (p) => (p ? path.resolve(dir, expandVars(p, env)) : null);
  const add = (p, content = null, append = false) => {
    const r = res(p);
    if (r && r !== '/dev/null' && !r.startsWith('/dev/')) writes.push({ path: r, content, append });
  };
  for (const st of lexShell(String(cmd))) {
    let words = st.words.slice();
    // leading assignments: VAR=value cmd...
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) {
      const [k, ...v] = words.shift().split('=');
      env.set(k, expandVars(v.join('='), env));
    }
    while (words.length && /^(sudo|env|command|exec|time|nohup)$/.test(words[0])) words.shift();
    words = words.map((w) => expandVars(w, env));
    const name = words[0] ? path.basename(words[0]) : '';
    const args = words.slice(1);
    const nonOpt = args.filter((a) => !a.startsWith('-'));
    // redirects
    for (const r of st.redirects) {
      if (r.op === '<' || r.op.startsWith('2')) continue;
      const content = name === 'cat' && st.heredocs.length && !nonOpt.length ? st.heredocs[0] : null;
      add(r.target, content, r.op.endsWith('>>'));
    }
    if (!name) continue;
    if (rewritesTree(name, args)) broad = true;
    if (name === 'cd' || name === 'pushd') {
      const target = nonOpt[0];
      dir = target ? res(target) : os.homedir();
      continue;
    }
    if (name === 'tee') {
      for (const a of nonOpt) add(a, null, args.includes('-a'));
      continue;
    }
    if (name === 'sed' || name === 'perl') {
      const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
      if (!inPlace) continue;
      // skip the script: the value after -e, or else the first non-option word
      const files = [];
      let scriptSeen = args.some((a) => a === '-e' || a === '-pe' || a === '-ne' || /^-[a-z]*e$/.test(a));
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a.startsWith('-')) {
          if (/^-[a-z]*e$/.test(a)) k++; // its script argument
          continue;
        }
        if (a === '') continue; // macOS sed -i ''
        if (!scriptSeen) {
          scriptSeen = true;
          continue;
        }
        files.push(a);
      }
      files.forEach((f) => add(f));
      continue;
    }
    if (/^(cp|mv|install|rsync|ln|ditto)$/.test(name)) {
      if (nonOpt.length < 2) continue;
      const dest = nonOpt[nonOpt.length - 1];
      const destAbs = res(dest);
      let isDir = dest.endsWith('/');
      try {
        isDir = isDir || fs.statSync(destAbs).isDirectory();
      } catch {
        // does not exist
      }
      if (isDir) for (const s of nonOpt.slice(0, -1)) add(path.join(destAbs, path.basename(expandVars(s, env))));
      else add(dest);
      if (name === 'mv') for (const s of nonOpt.slice(0, -1)) add(s, '', false); // the source is gone
      continue;
    }
    if (name === 'rm' || name === 'truncate' || name === 'unlink') {
      for (const a of nonOpt) add(a, name === 'truncate' ? null : '', false);
      continue;
    }
    if (name === 'git' && /^(checkout|restore)$/.test(args[0] || '')) {
      const k = args.indexOf('--');
      const files = k >= 0 ? args.slice(k + 1) : args.slice(1).filter((a) => !a.startsWith('-') && /[./]/.test(a));
      files.forEach((f) => add(f));
      continue;
    }
    // Converters that write Office files (December 17, 2026): zip, pandoc -o <file> | --output[=]<file>,
    // and soffice/libreoffice --convert-to <ext> <inputs>, which writes <input name>.<ext> in
    // --outdir or the current folder.
    // zip <archive> <files>: an Office file is a ZIP archive, so an agent can pack one by hand.
    if (name === 'zip') {
      if (nonOpt[0]) add(/\.[^./]+$/.test(nonOpt[0]) ? nonOpt[0] : `${nonOpt[0]}.zip`);
      continue;
    }
    if (name === 'pandoc') {
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if ((a === '-o' || a === '--output') && args[k + 1] !== undefined) add(args[++k]);
        else if (a.startsWith('--output=')) add(a.slice(9));
        else if (/^-o./.test(a)) add(a.slice(2));
      }
      continue;
    }
    if (/^(soffice|libreoffice|lowriter|localc|loimpress)$/.test(name)) {
      let ext = null;
      let outdir = null;
      const inputs = [];
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a === '--convert-to' && args[k + 1] !== undefined) ext = args[++k];
        else if (a.startsWith('--convert-to=')) ext = a.slice(13);
        else if (a === '--outdir' && args[k + 1] !== undefined) outdir = args[++k];
        else if (a.startsWith('--outdir=')) outdir = a.slice(9);
        else if (!a.startsWith('-')) inputs.push(a);
      }
      if (!ext) continue;
      ext = ext.split(':')[0];
      for (const inp of inputs) {
        const base = path.basename(inp).replace(/\.[^.]*$/, '');
        add(outdir ? path.join(outdir, `${base}.${ext}`) : `${base}.${ext}`);
      }
      continue;
    }
    if (args.includes('--write') || args.includes('-w') && /^(prettier|eslint|black|gofmt|rustfmt)$/.test(name)) {
      nonOpt.forEach((a) => add(a));
      continue;
    }
    if (SCRIPT_CMDS.test(name) || (name === 'npx' && false)) {
      let body = null;
      const k = args.findIndex((a) => a === '-c' || a === '-e' || a === '-pe' || a === '--eval');
      if (k >= 0 && args[k + 1] !== undefined) body = args[k + 1];
      else if (st.heredocs.length && (nonOpt.length === 0 || nonOpt[0] === '-')) body = st.heredocs[0];
      if (body === null) {
        if (nonOpt.length) opaque = true; // runs a script file we do not read
        continue;
      }
      const sw = scriptWrites(body);
      sw.paths.forEach((p) => add(p));
      if (sw.unresolved) opaque = true;
      continue;
    }
  }
  return { writes, opaque, broad };
}
