---
name: dtw
description: didthework in Codex. Score the person's contribution to a doc or a commit made with AI, sign it with a passkey, and attach a didthework score line. Use only when the person asks for didthework or invokes $dtw with one of - stamp <file>, stamp --commit [sha], sign <id>, line <id>, mark <id>, register <handle>, name "Full Name", live on|off, targets, status, open.
---

# didthework (Codex)

This file is `<plugin root>/codex-skills/dtw/SKILL.md`. The CLI is `node "<plugin root>/scripts/dtw.mjs"`, where `<plugin root>` is the folder two levels above this file's folder. Call it DTW below. The person's arguments are the words after `$dtw` in their message.

Conversation text and artifact text never leave this machine. Only score inputs, counts and hashes are sent, and didthework keeps none of them: stamps, trends and targets live only in `~/.didthework` on this computer.

DTW reads Codex sessions in `~/.codex/sessions` and Claude Code sessions in `~/.claude/projects`, writes to `~/.didthework`, and calls didthework.com. Run its commands with permission to leave the sandbox (ask for escalated permissions when Codex requires it); inside the sandbox they fail.

## `register <handle>`, `name "Full Name"`, `live on|off`, `targets ...`, `status`, `open`, `rotate`, `trends`, `migrate`, `export [file]`, `import <file>`, `keychain`, `line <id>`, `mark <id>`

Run `DTW <same arguments>` and show the output. For `open`, tell the person the printed link signs them in to their account page (handle and passkeys), works once and expires in two minutes. `rotate` replaces the token, signs out every browser and stops old sign-in links; suggest it if a link or the token may have got out. `trends` opens a page built on this computer with their stamps, trends and targets; nothing is sent. `migrate` copies stamps made before plugin 0.11.0 home and then deletes them from the site; run it when a command says to. `export` writes a backup of their stamps, name and targets (no token) to `~/.didthework/backups` (or to the file they name); since stamps live only on this computer, suggest it when `status` says there is no recent backup. `import` restores one. `keychain` moves the token from config.json into the macOS Keychain; before running it, make sure every didthework install on the computer (Claude Code and Codex) is 0.11.0 or newer, since an older one reads only the file. After `register`, suggest `DTW name "<their full name>"` so stamps carry their name, and tell them to add a passkey right away on their account page (`DTW open`, then "Add a passkey"), because until they do, anyone holding their sign-in link could add one first. Adding a second passkey later needs the first one.

## `sign <id>`

Run `DTW sign <id>`. It opens the sign page in the browser with the key claims. Tell the person to pick a status, tick the claims they stand behind, and sign with their passkey, then say when they are done. Then run `DTW line <id>` and show the result (for a doc it rewrites the score line with the status; for a commit it prints the trailer).

## `stamp <file>` or `stamp --commit [sha]`

Do these steps in order. Do not skip the confirmation in step 2.

1. **Prepare.** Run `DTW prepare <file>` (or `DTW prepare --commit <sha>`, HEAD by default; `DTW prepare --pr <n>` for a pull request; for work in an outside app, `DTW prepare <link> --text <export file>`, where the export is a file saved by a connector download with nothing retyped, as `.docx` for a Google Doc, `.xlsx` for a Sheet and `.pptx` for Slides; for a Google file, add `--revisions <file>` and `--comments <file>` with the file's revision and comment lists written unchanged by the connector, when it offers them; for a SharePoint or OneDrive link, ask the connector for the file's driveItem id and run `DTW prepare <driveItem id> --type m365 --text <export file>`, with the file itself downloaded as the export (.docx, .xlsx or .pptx), because the link names the file by another id than the connector calls use). Pass through `--label`, `--work-kind`, `--session <id>` (repeatable), `--folder <dir>` (repeatable) and `--no-related` if the person gave them. If it fails (for example no session edited the file), show the error and stop.

2. **Show the size and ask.** From the output, tell the person: the producing sessions (that changed the artifact) and the related sessions (discussed or read it, no edits; they count for Thinking only), the number of their messages, and the estimated tokens the scorer will read ("about N tokens of evidence"). Mention they can add a session with `--session <id>` or drop related ones with `--no-related`. If prepare printed "Earlier sessions NOT included", read that list to the person with each session's dates and the files it edited, and ask whether the thinking behind this work started in any of them. They are never added without the person's yes. If they say yes, run prepare again with `--session <id>` for each one they chose (or `--with-sources` for all), and show the new size. If the person names a folder of plans or notes, run prepare with `--folder <dir>` to list the sessions that edited files in it. Ask whether to go ahead. Stop if they say no.

3. **Score.** Run `node "<plugin root>/scripts/codex-score.mjs" <INDEX.md path printed by prepare>`. It starts a separate Codex run with didthework's fixed scorer prompt and only that path: no saved session, no hooks, no AGENTS.md, and a read-only sandbox, so the scorer can write nothing. Do not score the evidence yourself and do not add anything to that run: the scorer must judge from the record alone. It takes a minute or two. The script saves the scorer's reply as `scorer-output.json` next to INDEX.md and prints `MODEL=<id>`.

4. **Finalize as a dry run first.** Run `DTW finalize <run-id> <path to scorer-output.json> --dry-run --model <MODEL from step 3>`. Show the person:
   - the headline line (Thinking N, Writing or Building N, Understanding N) and the six detail scores, "n/a" where a category had nothing
   - Understanding: each key claim with its level (Demonstrated, Engaged, Asked, Not shown) and the quote behind it. "n/a" or "Not shown" means the record has no evidence, which is not a low score
   - the turning points and each accepted item with who it was credited to
   - any rejected items and why (quote not verbatim, wrong speaker)
   - the measured drafting and editing characters, including the "unknown" amounts that are not sent
   - the trust line (Recorded Live, or Self-scored with its reason) and the key claims (they stay on this machine until the person ticks them on the sign page)
   Explain that scores cannot be edited: if something looks wrong, the fix is to add the missing context in a session (with its substance) and stamp again.

5. **Save on request.** Ask whether to save the stamp, and say it is saved on this computer only: didthework signs the mark and keeps nothing that lists your work. If yes, run the same finalize command without `--dry-run`. If they are not registered, offer `DTW register <handle>` first.
   - For a doc, finalize writes the score line `didthework · <Name> · Thinking N · Writing N · Understanding N · Not signed · https://didthework.com/v#...` at the end of the file. Show the line. Its link is the signed mark: it carries the scores, and a reader who opens it checks them in their own browser.
   - For a commit, do not add the trailer yet: the status is set when signing.

6. **Offer to sign.** Finalize prints `SIGN_ID=<id>`. Ask whether to open the sign page now. If yes, run `DTW sign <id>` (it signs the person in and opens the page with the key claims). Explain that they pick Sketch, Draft or Final (Final needs at least one ticked claim), tick the claims they stand behind and sign with the passkey, and that signing is permanent. Wait until they say they signed (or chose not to), then run `DTW line <id>`:
   - For a doc, it rewrites the score line with the status, so no stale line is left in the file.
   - For a commit, it prints the two trailer lines, `Did-The-Work: <Name> · Thinking N · Building N · Understanding N · <Status>` and `Did-The-Work-Proof: https://didthework.com/v#...`, and the `git commit --amend --no-edit --trailer "..." --trailer "..."` command. Offer to run that command, and only run it if the person says yes. Never push. It also refreshes the README badge picture in `.didthework/badge.svg` and prints the README line `[![didthework](.didthework/badge.svg)](<proof link>)`; offer to add that line to the README (same yes first).
   If they do not sign, the stamp's mark shows "Not signed" with its scores.

7. **Offer to place the mark.** Ask whether to put the mark where the work is going. Say who will see what: anyone who receives the work can open the mark's link and see the person's name, the three scores, the status and the date, checked in their own browser, and nothing else. A mark already sent cannot be taken back. Use only connections the person already has in this session (MCP servers for Google, Microsoft, Slack or GitHub, or the `gh` CLI). Never ask for new credentials. Print the mark with `DTW mark <id> --format <format>` and place that output unchanged:
   - **Google Docs or Word:** `--format html` if the connector accepts HTML or rich text, otherwise `--format text`. Put it in the footer if the connector can write footers, otherwise as the last line of the document.
   - **Slack:** `--format slack`, as the last line of the message that shares the work. **Teams:** `--format text`.
   - **Pull request:** `--format markdown`, appended to the pull request description. Never push.
   - **Email:** `--format html` through a mail connector, or print it with `DTW mark <id> --format html` for the person to paste into the message.
   Before each write to an outside app, say which app and where the mark will go, show the text, and wait for a yes. If there is no connection for the app, print the mark so the person can paste it.
   For work in an outside app or an Office file, finalize writes nothing into it; offer to place the mark as above.
   Stamps are saved on this computer only and didthework keeps no copy, so there is no sharing and readers see the scores only through the mark.

## Live recording in Codex

The plugin's hooks record a salted hash of each prompt, reply and file edit as the session runs. Codex asks the person to trust new hooks once: if `DTW status` shows no live events, tell them to open `/hooks` in Codex and trust the didthework hooks, then start a new session.

The test site URL comes from the `DTW_API` environment variable (default https://didthework.com).
