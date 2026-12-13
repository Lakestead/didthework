---
name: stamp-on-commit
description: When the user asks to commit code, offer (once, as a question) to stamp the commit with didthework and add a Did-The-Work trailer. Use only when the user asks to make a git commit.
---

When the user asks you to commit:

1. Make the commit as asked.
2. Then ask one short question: "Want me to stamp this commit with didthework and add a Did-The-Work trailer? It reads the sessions behind it and costs tokens." Do not stamp unless they say yes. Never stamp automatically, and do not ask again for later commits in the same session if they said no.
3. If they say yes, follow the `stamp --commit` steps of the didthework `dtw` skill, using the CLI `node "${CLAUDE_PLUGIN_ROOT}/scripts/dtw.mjs"`. In Antigravity, which does not fill in that plugin root, the plugin root is the folder two levels above the folder that holds this SKILL.md. The steps:
   - `prepare --commit HEAD`, show the estimated tokens and confirm
   - launch the `didthework:scorer` subagent with only the INDEX.md path, and save its whole reply unchanged to `scorer-output.json` next to INDEX.md (in Antigravity, run `node "<plugin root>/scripts/agy-score.mjs" <INDEX.md path>` instead, which saves the reply itself)
   - `finalize <run-id> <scorer-output.json> --dry-run`, show the scores
   - on approval, finalize without `--dry-run`, offer `sign <id>` (opens the sign page) and wait until they say they signed or chose not to
   - run `line <id>` to print the two trailer lines with the status and the amend command, then offer to run that command (`git commit --amend --no-edit --trailer "Did-The-Work: ..." --trailer "Did-The-Work-Proof: ..."`) and run it only if they agree
   - `line` also saves the README badge picture as `.didthework/badge.svg` and prints the README line; offer to add it to the README only if they agree
4. Never push, and never amend a commit that has already been pushed.
