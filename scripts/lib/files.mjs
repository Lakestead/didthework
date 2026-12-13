// Files of the plugin itself. The Antigravity build (scripts/build-antigravity.mjs in the private
// repo) leaves out agents/ and .claude-plugin/, which Antigravity cannot read: it keeps the agent
// prompts unchanged in prompts/ and the version in .antigravity-plugin/plugin.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// agents/<name>.md, or prompts/<name>.md in the Antigravity build.
export function agentFile(name, root = PLUGIN_ROOT) {
  const a = path.join(root, 'agents', `${name}.md`);
  return fs.existsSync(a) ? a : path.join(root, 'prompts', `${name}.md`);
}

// The plugin version from the first manifest that has one.
export function manifestVersion(root = PLUGIN_ROOT) {
  for (const m of ['.claude-plugin', '.antigravity-plugin', '.codex-plugin']) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(root, m, 'plugin.json'), 'utf8')).version;
      if (typeof v === 'string' && v) return v;
    } catch {
      // next
    }
  }
  return null;
}
