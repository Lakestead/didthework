// Was this file started directly with node, rather than imported? Compares real paths, because the
// path node was given can pass through a link (on macOS /tmp is a link to /private/tmp, and a home
// folder can be one too) while the module's own address never does. A plain string comparison made
// every script, the recording hook included, silently do nothing when started through a link.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function runDirectly(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
