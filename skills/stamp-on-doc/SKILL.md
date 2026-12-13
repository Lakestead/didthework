---
name: stamp-on-doc
description: After you finish creating a document for the user, or rewriting most of one (a markdown doc, plan, spec, memo, pitch, post or article draft, report), offer once, as a question, to score it with didthework. Use at the end of the turn in which the doc is done. Not for code, config, memory files, scratch files or small edits.
---

When you have just finished a document the person will keep or share:

1. **Decide whether it qualifies.** Offer only for a local file that is a document (`.md`, `.txt`, `.html`, `.docx` or similar) that you created in this session or substantially rewrote. Skip code, config, tests, data files, memory and instruction files (`CLAUDE.md`, `MEMORY.md`, memory folders), files in temp or scratch folders, and small edits (a typo, a few lines, a reformat). Skip a doc that already ends with a `didthework ·` score line unless it changed a lot since.

2. **Ask once, at the end of the turn.** Wait until the doc is done for now, not while it is still being drafted across turns. Then, after your normal reply, ask one short question naming the file: "Want me to score `<file name>` with didthework? It reads the sessions behind it and costs tokens." Do not score unless they say yes. Never score automatically.
   - If they say no, do not offer again in this session.
   - If they say yes, you may offer again later in the session for a different doc, or for the same doc after a large rewrite.
   - If several docs were finished in the same turn, ask once and list them.

3. **If they say yes,** follow the `stamp <file>` steps of the didthework `dtw` skill, using the CLI `node "${CLAUDE_PLUGIN_ROOT}/scripts/dtw.mjs"`. In Antigravity, which does not fill in that plugin root, the plugin root is the folder two levels above the folder that holds this SKILL.md. The steps:
   - `prepare <file>`, show the sessions, message count and estimated tokens, and confirm
   - launch the `didthework:scorer` subagent with only the INDEX.md path, and save its whole reply unchanged to `scorer-output.json` next to INDEX.md (in Antigravity, run `node "<plugin root>/scripts/agy-score.mjs" <INDEX.md path>` instead, which saves the reply itself)
   - `finalize <run-id> <scorer-output.json> --dry-run`, show the scores
   - on approval, finalize without `--dry-run` (it writes the score line at the end of the file), offer `sign <id>` (opens the sign page) and wait until they say they signed or chose not to
   - run `line <id>` to refresh the score line with the status
   - offer to place the mark where the doc is going (`mark <id> --format ...`), asking before each write to an outside app

4. If `prepare` fails (for example the person is not registered, or no session edited the file), show the error and stop. Offer `register <handle>` if they are not registered.
