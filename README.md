# didthework plugin for Claude Code and Codex

didthework scores your part in a document or commit you made with an AI agent. It reads the agent's session records on your computer, and a scoring agent on your own Claude plan lists who supplied the direction, insights, questions and research. Code measures who drafted and edited the text. You see the scores before anything is saved, and you sign the result with a passkey on didthework.com. The plugin then adds a short score line with a link anyone can open to check the scores.

Conversation text and artifact text stay on your machine. didthework.com receives your name, the scores and the counts behind them, and SHA-256 hashes of the artifact. It signs the mark and keeps nothing that lists your work. It keeps only the time of the stamp, for two hours, and a count of how often you stamped the same exact text, under a scrambled key. Privacy policy: https://didthework.com/privacy

It is made for Claude Code, Codex, Grok Build and Antigravity CLI, and it has not been tested in Cowork. A score line on a doc and the trailer on a commit look like this:

```
didthework · Karl Wirth · Thinking 4 · Writing 1 · Understanding 3 · Final · https://didthework.com/v#eyJ2IjoxLCJrZXki…
Did-The-Work: Karl Wirth · Thinking 3 · Building 2 · Understanding 4 · Draft
Did-The-Work-Proof: https://didthework.com/v#eyJ2IjoxLCJrZXki…
```

Scoring runs on your machine, on your own Claude or ChatGPT plan. Conversation text and artifact text never leave the machine, and the only things sent are the stamp payload (your name, who-did-what items without summaries, measured character counts scaled to shares, the word count of a document, SHA-256 hashes of the artifact) and the live chain heads and records (keyed hashes, never text). didthework computes the scores and signs the mark. It keeps only the time of the stamp, for two hours, and a count of how often you stamped the same exact text, under a scrambled key. Your stamps, trends and targets live only in `~/.didthework` (back them up with `dtw export`). Each saved stamp record keeps the short quote behind every credit, so you can see why you got it, and those quotes stay on your machine too. On a Mac, `dtw keychain` moves your token into the Keychain. You then sign the stamp with a passkey on didthework.com, where you pick Sketch, Draft or Final and tick the key claims you stand behind.

To tell you when a new version is out, the plugin asks didthework.com for the newest version number. `dtw update` downloads that version as a zip from your download link, checks its Ed25519 signature against the release key built into the plugin, and installs it only if the signature matches. Nothing is installed without your yes.

## Install

The easiest way is to ask your agent. In Claude Code or Codex, say:

> Install the didthework plugin from github.com/Lakestead/didthework

Then start a new session and run `/didthework:dtw setup` (in Codex, `$dtw setup`). It walks you through choosing a handle, setting your name and adding the passkey you sign with, and `/didthework:dtw help` shows how to use it. The plugin tells you when a new version is out, and `/didthework:dtw update` installs it.

**For agents installing this plugin:** run the commands below for the app you are running in. Node 24 or later is required (`node --version`). After installing, tell the person to start a new session and run the setup command above.

From a shell (this repository is also a one-plugin marketplace):

```bash
claude plugin marketplace add Lakestead/didthework
claude plugin install didthework@didthework
```

Start a new session, then run `/didthework:dtw setup`. The full guide is at https://didthework.com/docs/getting-started/install/.

From a local checkout, pass the folder path in place of `Lakestead/didthework`, or run one session without installing: `claude --plugin-dir /path/to/plugin`.

The plugin needs Node 24 and no npm packages, and you can check the manifest with `claude plugin validate .`.

## Codex

The same folder is a Codex plugin (`.codex-plugin/plugin.json`) and a Codex marketplace (Codex reads `.claude-plugin/marketplace.json`). It was tested with Codex CLI 0.163.

```bash
codex plugin marketplace add Lakestead/didthework
codex plugin add didthework@didthework
```

Then open `/hooks` in Codex once and trust the didthework hooks (Codex skips hooks it has not been told to trust), start a new session and run `$dtw setup`. In Codex the commands are `$dtw stamp plan.md`, `$dtw status` and so on, the same subcommands as `/didthework:dtw` below.

What differs from Claude Code:

- **Hooks.** Codex loads the same `hooks/hooks.json`. Its file-edit tool is `apply_patch`, which can change several files in one call, so the hook writes one file record per file, with the call id suffixed by the file's rank among the call's paths (sorted) when there is more than one. The Codex reader names each file's edit the same way.
- **Transcripts.** `scripts/lib/codex.mjs` reads Codex rollouts (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, older ones `.jsonl.zst`) into the same records as Claude Code transcripts. A new file becomes a Write; an edit becomes an Edit or MultiEdit whose old and new strings are each hunk's context plus removed lines and context plus added lines. Shell commands become Bash, and MCP calls become `mcp__server__tool`. Text in the user turn that the person did not type (AGENTS.md, environment context) is not in the rollout's user-message items and is never counted.
- **Pre-edit content.** Codex does not record a file's content before an edit, and Claude Code often leaves it out for larger files, so the hook keeps a copy of each file Codex or Claude Code edits, as it is right after the edit, in `~/.didthework/live/files/<session>/<tool id>` (this machine only, like Claude Code's own file history). Only files inside the session's working folder are copied, and a session's copies are deleted 7 days after its last edit. Undoing the edit's exact diff on that copy gives the content just before it, which shows hand edits made between AI edits. Without the copy (sessions from before the plugin was installed), a hand edit between two Codex edits counts as unknown. At each prompt and at the end of each reply, the hook also copies the files the agent has edited in that session when they changed, so hand edits are seen turn by turn and a change made after an agent script is told apart from the script's own.
- **Scorer.** Codex plugins cannot ship subagents, so `scripts/codex-score.mjs <INDEX.md>` runs the same scorer prompt in a separate `codex exec` with `--ephemeral` (no saved session), hooks off and `project_doc_max_bytes=0` (no AGENTS.md), and a read-only sandbox, so the scorer writes nothing: Codex hands its reply to the script, which saves it as `scorer-output.json`. It prints `MODEL=<id>` (from `-m`, else the model in `~/.codex/config.toml`) for `finalize --model`.
- **Sandbox.** `dtw` writes to `~/.didthework`, reads `~/.claude` and `~/.codex`, and calls didthework.com, so in Codex its commands need permission to leave the sandbox. The hooks run outside the sandbox.
- **Not covered yet:** the Codex IDE extension (no plugin support there), Codex cloud tasks, and Codex subagent threads, which are separate rollouts: their edits are found, but their live records are not checked against a parent session.

## Grok Build

Grok Build reads Claude Code plugins, so once the plugin is installed in Claude Code, Grok loads its skills, agents and hooks with no further step. To try a local checkout in one Grok session, run `grok --plugin-dir /path/to/plugin`. The commands are the same as in Claude Code (`/didthework:dtw stamp plan.md`). It was tested with Grok Build 1.0.106.

What differs from Claude Code:

- **Hooks.** Grok sends Claude Code's hook fields. Its file tools are `write` and `search_replace`, which the hook records like Write and Edit. Grok fires a second Stop when it shuts down, with no reply, and the hook skips it.
- **Transcripts.** `scripts/lib/grok.mjs` reads Grok session logs (`~/.grok/sessions/<folder>/<session id>/updates.jsonl`) into the same records as Claude Code transcripts. `write` becomes Write, `search_replace` Edit, `read_file` Read and `run_terminal_command` Bash.
- **Pre-edit content.** Grok does not record a file's content before an edit, so the hook keeps a copy after each edit, as it does for Codex.
- **Scorer.** The scorer agent runs on the model Grok is using.
- **Not covered yet:** Grok subagents' own tool calls.

## Antigravity CLI

Antigravity CLI (`agy`) does not load Claude Code plugins as they are, so the plugin carries its own manifest (`.antigravity-plugin/plugin.json`) and hooks (`hooks.json` at the plugin root). Install it by cloning the Antigravity build and pointing `agy` at the folder:

```bash
git clone https://github.com/Lakestead/didthework-antigravity.git
agy plugin install ./didthework-antigravity
```

Remove it with `agy plugin uninstall didthework`. It was tested with `agy` 1.5.30 and 1.6.1.

What differs from Claude Code:

- **Hooks.** `scripts/agy-hook.mjs` turns Antigravity's hook input into the records the Claude Code hook makes. The prompt is `lastUserInput` at the first model call of each turn (`PreInvocation` with `invocationNum` 0). No Antigravity hook carries the reply, so at Stop it is read from the transcript. File edits are `write_file` and `edit_file`, and connector calls go through `call_mcp_tool`. The doc nudge runs from the same hook: its Stop decision becomes Antigravity's `{"decision": "continue", "reason": ...}`, and it never runs on a Stop a hook already continued.
- **Transcripts.** `scripts/lib/antigravity.mjs` reads Antigravity conversations (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`) into the same records as Claude Code transcripts. Antigravity keeps no tool call ids, so a call's id is `step-<n>`, the step index of its result, which is the `stepIdx` the hook gets. The working folder comes from Antigravity's `conversation_summaries.db`, which dtw only reads.
- **Pre-edit content.** Antigravity does not record a file's content before an edit, so the hook keeps a copy after each edit, as it does for Codex.
- **Skills.** Antigravity loads the same skills, and the commands are the same as in Claude Code (`/didthework:dtw stamp plan.md`). It does not fill in `${CLAUDE_PLUGIN_ROOT}`, so each skill also says where the plugin root is.
- **Subagents.** A subagent is its own conversation whose parent is recorded in `conversation_summaries.db`. Its edits are read as the parent session's subagent edits, and the hook records them in the parent's live log with the subagent's conversation id in front of `step-<n>`.
- **Update.** `dtw update` also reinstalls the plugin in Antigravity when `agy` is on the PATH and didthework is installed there, from the downloaded folder or from Claude Code's didthework marketplace folder.
- **Scorer.** Antigravity reads plugin agents in its own format, so it skips `agents/`. `scripts/agy-score.mjs <INDEX.md>` runs the same scorer prompt in a separate `agy -p` run in the run folder, with only `read_file`, none of the person's skills, rules or hooks, and live recording off. The script checks that the run's reply is one JSON object and saves it as `scorer-output.json`. It prints `MODEL=<id>` for `finalize --model`. `scripts/agy-score.mjs <SUMMARY.md>` runs the summary judge the same way. That run's conversation is skipped when dtw looks for sessions.
- **Antigravity build.** `agy plugin validate` reports two errors for `agents/scorer.md` and `agents/summary-judge.md`, which are in Claude Code's format (`model: opus`), and Claude Code and Grok Build both need them there. Antigravity skips them when it loads this folder, so a local install works. For release, a separate Antigravity copy is built without `agents/` (the same prompts go in `prompts/`, which `scripts/lib/files.mjs` reads) and without the Claude Code and Codex files, and it passes `agy plugin validate --strict`.

## Use

In Claude Code:

| Command | What it does |
|---|---|
| `/didthework:dtw register karl` | Claims a handle, saves it to `~/.didthework/config.json` (mode 600) and saves the token in the Keychain on a Mac, or in the same file elsewhere |
| `/didthework:dtw name "Karl Wirth"` | The name shown on your stamps, badge and score lines (kept on your computer, sent with each stamp, frozen on each stamp when it is made). A name is 1 to 60 characters: letters from one alphabet, digits, spaces and `. ' ’ - ,` |
| `/didthework:dtw sign <id>` | Opens the sign page, signing you in and carrying the key claims in the link's `#` fragment |
| `/didthework:dtw line <id>` | Rewrites the doc's score line, or prints the commit trailer, with the current status |
| `/didthework:dtw mark <id> [--format text\|markdown\|html\|slack]` | Prints the signed mark for the agent to place in a Google Doc, a Slack message, a pull request or an email through connections you already have |
| `/didthework:dtw live on\|off` | Turns the live recording hooks on or off (they are on by default once you register) |
| `/didthework:dtw stamp plan.md` | Finds the sessions that edited `plan.md`, shows the evidence size in tokens and asks before it runs the scorer subagent, then shows the scores as a dry run and, on your OK, saves the stamp on your computer and appends the score line to the end of the file (replacing an earlier one) |
| `/didthework:dtw stamp --commit [sha]` | Does the same for a commit (HEAD by default), prints the two `Did-The-Work` trailer lines, offers `git commit --amend --trailer ...`, and saves the README badge as `.didthework/badge.svg` |
| `/didthework:dtw stamp --pr <n>` | Scores every commit in a pull request like one commit over the combined patch (this needs the GitHub CLI, and `--range base..head` works without it) |
| `/didthework:dtw stamp <app link>` | Scores work that lives in an outside app (Google Docs, Sheets, Slides, Drive files, Microsoft 365 files, Slack messages) and was written through connector tools, and the agent exports the current text with the connector and passes it in |
| `/didthework:dtw stamp report.docx` | Scores a local Word, Excel or PowerPoint file written by scripts or reviewed by the agent, and dtw extracts the text itself |
| `/didthework:dtw targets set plan 4 2` | Sets your own target for a kind of work, kept on your computer |
| `/didthework:dtw trends` | Opens a page built on your computer with your stamps, trends and targets, and nothing is sent or fetched |
| `/didthework:dtw migrate` | Copies stamps made before 0.11.0 to your computer and deletes them from didthework |
| `/didthework:dtw export [file]` | Backs up your stamps, name and targets (no token) to `~/.didthework/backups`, or to the file you name; `dtw import <file>` restores it |
| `/didthework:dtw nudge on\|off` | Turns the doc nudge on or off |
| `/didthework:dtw status` | Shows your handle, name, live recording (events sent and queued) and recent local records |
| `/didthework:dtw rotate` | Makes a new token, signs out every browser and stops old sign-in links from working, so run it if a sign-in link or your token may have got out |
| `/didthework:dtw check github` | Checks your name: you sign in to your GitHub account in the browser, the page shows a code, and you finish with `dtw check github <code>` in the same terminal. Your marks then show `github.com/<you>` with the date. The check is kept on this machine as a sealed note and lasts a year. `check clear` cancels it. |
| `/didthework:dtw delete-account` | Deletes your account on didthework.com after you type the handle again. Your passkeys and name checks go and the handle is retired; marks you already made keep working, and your stamps stay on this machine. An account with a passkey is deleted on its account page. If you have lost your only passkey, add `--lost-passkey`: the account is then deleted after seven days, and until then a passkey of the account can stop it on the account page. |
| `/didthework:dtw check email <work address>` then `check code <code>` | For people whose company has a didthework Team plan: a code is mailed to your work address, and once you type it back your marks show the company's name and domain for 30 days. Renew with the same two commands. didthework uses the address once to send the code and does not keep it. |
| `/didthework:dtw setup` | Walks you through registering, your name and a passkey, one step at a time. The plugin offers it once at the start of your first session. |
| `/didthework:dtw help` | How to use didthework, in plain words |
| `/didthework:dtw update` | Downloads the newest version from your download link and reinstalls it. The plugin offers it once when a new version is out. |
| `/didthework:dtw open` | Prints a one-time sign-in link to your account page, where you add passkeys (it works once and expires in two minutes) |

When you ask Claude to commit, the `stamp-on-commit` skill makes the commit and then asks once whether to stamp it. When Claude finishes a document for you (or rewrites most of one), the `stamp-on-doc` skill asks once whether to score it; say no and it stops asking for that session. Neither skill stamps on its own.

The doc nudge backs up `stamp-on-doc` so the offer does not depend on the agent remembering. `scripts/nudge.mjs` runs on `PostToolUse` (Write, Edit, MultiEdit) and `Stop` in Claude Code. It counts the characters written to each document and, at the end of a turn, reminds the agent to offer scoring when a doc crossed the bar: created with at least 800 characters, or at least max(1,500, 40% of the file) written since the last reminder. It skips code, hidden folders, temp folders, memory and instruction files (`CLAUDE.md`, `README.md`, `SKILL.md` and similar) and mockups; stays quiet when the agent already mentioned didthework that turn; and stops after 2 reminders per session. The reminder tells the agent to say nothing if the person already declined. Only character counts and paths are kept, in `~/.didthework/nudge/`, and nothing is sent. Turn it off with `dtw nudge off`.

Scores cannot be edited. If something is wrong (an idea you had before the session, a misread), go back to a session, state it with its substance, and stamp again; a re-stamp of the same doc sets `replaces` automatically and your local records link the versions.

## The CLI

The skill drives `scripts/dtw.mjs`, and you can also run it directly:

```bash
node scripts/dtw.mjs prepare <file> [--label TEXT] [--work-kind KIND] [--session ID ...] [--no-related] [--folder DIR ...] [--with-sources]
node scripts/dtw.mjs prepare --commit [SHA] [--session ID ...] [--no-related]
node scripts/dtw.mjs prepare --pr <N|URL> | --range <BASE>..<HEAD>
node scripts/dtw.mjs prepare <app link or id> [--type gdoc|gsheet|gslides|gdrive|m365|slack] --text <export file>
node scripts/dtw.mjs finalize <run-id> <scorer-output.json> --dry-run   # prints the payload, sends nothing, changes nothing
node scripts/dtw.mjs finalize <run-id> <scorer-output.json> [--replaces ID | --no-replaces] [--model ID]
node scripts/dtw.mjs register <handle> | name "Full Name" | sign <id> [--print] [--wait [s]] | line <id> | mark <id> [--format f] | live on|off|flush | nudge on|off | targets [set k t d] | trends | status | open | rotate | keychain | migrate | export [file] | import <file> | summary <run-id> <file>
```

`finalize` also takes `--no-live` (skip the live check and claim Self-scored).

Environment:

- `DTW_API` is the API base, `https://didthework.com` by default. Point it at a local site (`DTW_API=http://127.0.0.1:8787`) to test.
- `DTW_HOME` is the state folder, `~/.didthework` by default (`config.json`, `work/<run-id>/`, `records/`).
- `DTW_CLAUDE_PROJECTS` is the transcripts folder, `~/.claude/projects` by default, and dtw only reads it.
- `DTW_CODEX_SESSIONS` is the Codex rollouts folder, `$CODEX_HOME/sessions` or `~/.codex/sessions` by default, and dtw only reads it.
- `DTW_GROK_SESSIONS` is the Grok Build sessions folder, `$GROK_HOME/sessions` or `~/.grok/sessions` by default, and dtw only reads it.
- `DTW_AGY_HOME` is the Antigravity CLI folder, `~/.gemini/antigravity-cli` by default, and dtw only reads it. `DTW_AGY_MODEL` and `DTW_AGY_BIN` pick the scorer's model and the `agy` binary for `agy-score.mjs`.
- `DTW_LIVE=0` makes the hooks do nothing, the same as `dtw live off`.

## Live recording (hooks)

`hooks/hooks.json` runs `scripts/hook.mjs` on SessionStart, UserPromptSubmit, Stop and PostToolUse (Write, Edit, MultiEdit, NotebookEdit and connector `mcp__*` tools; `apply_patch` in Codex; Bash, which adds nothing to the chain and only keeps the local Office snapshots described under Office files). At UserPromptSubmit and Stop, in a git repository, it also takes a working-tree checkpoint, described under Approximations, whose keyed hash becomes the `ref` of the prompt or reply record. Each event appends one record to `~/.didthework/live/<session_id>.jsonl`: `{seq, type, t, sha256, prev_hash, ref, path, h}`, where `sha256` is an HMAC-SHA256 of the content keyed by a key made for that session from a random local salt (`live/salt`), `ref` is the tool_use id for file events and the checkpoint's keyed hash for prompt and reply records, `path` is the keyed hash of the file path, and `h` chains the record to the previous one. No text is stored. A detached `scripts/live-send.mjs` posts the head of each chain to `/api/live/head` about every five minutes, and the full chain goes with the stamp; if the network is down the heads wait for the next hook or `dtw live flush`. At the start of a session the hook may add one note for the agent, saying that didthework is not set up yet or that a newer version is out, and the agent offers it to you once. Otherwise the hook prints nothing. It always exits 0, takes about 25 to 35 ms (mostly node start-up) plus the time of one `git status` at a prompt and a stop, and does nothing if you are not registered or turned it off.

At finalize, each producing session's transcript is compared with its live log (code in `scripts/lib/livecheck.mjs`). If all match, the stamp claims Recorded Live and the site checks it holds the same chain head and count, received on time. Otherwise the stamp is Self-scored and says why.

## How it works

1. **Find the producing sessions.** Claude Code saves every session as JSONL under `~/.claude/projects/`. For a doc, these are the sessions whose Write/Edit/MultiEdit/NotebookEdit calls (including subagents') changed that absolute path, plus sessions with a shell command that writes it (see below) unless content evidence shows the command changed nothing. Reads and mentions do not count. For a commit, they are the sessions with a cwd inside the repo that changed one of the commit's files the same way between the previous commit's time and this commit's time (+2 minutes).
1. **Find related sessions.** These are sessions in the same project folders that never changed the artifact but where a person message names it (file name or path; repo-relative path for commits) or the AI read it (Read tool, or a shell command naming its path), between 30 days before the first producing edit and the last one. A file name counts only as a whole word, a submodule in a commit is not a file, a commit's file counts only from that file's previous commit, and a session with no message from the person in that time is left out (0.31.0). The session that started a producing session (Nimbalyst `spawn_session` or `send_prompt`, `SendMessage`) is added too, and its own starter, up to three levels, because its prompt was written by an agent and the person's thinking is in the session that sent it. The starting session can be in any host: Claude Code, Codex, Grok Build or Antigravity CLI. A Codex child agent started with `spawn_agent` leads to the thread that started it. Related sessions are looked for in every host's sessions of the same project, so thinking done in Codex counts for work written in Claude Code and the other way round (0.32.0). They add thinking that happened elsewhere, such as a brainstorm before the writing session. `--no-related` turns discovery off; `--session <id>` (repeatable) adds a session by id. Related sessions contribute person messages, AI text, subagent reports and relayed text to the evidence, marked `(related session, no edits)`. They count toward Thinking items, rounds and `counts.sessions`, never toward Drafting or Editing.
2. **Build the evidence** (`~/.didthework/work/<run-id>/`). The evidence is a numbered, time-ordered list of events: the person's messages verbatim; AI text; compact notes of tool actions (file names and sizes, search queries, URLs, shell commands; never tool output); subagent reports; text relayed from other AI sessions. For docs, each producing session's evidence is cut after its last edit of the doc (later records still feed the version tracking). Large histories are split into ordered chunks of about 80k characters; above about 600k characters, long AI texts are shortened (head and tail kept), and person messages are always kept whole. The run folder also holds `artifact.txt` (the doc, or the commit patch) and `events.json`.
3. **Score.** The `didthework:scorer` subagent can only read files. It reads the evidence and replies with one JSON object, which the agent that launched it saves unchanged as `scorer-output.json`: direction, insights, questions and research items, each with who it is credited to, a weight 1 to 3, a turning-point flag, a summary and an exact quote from a named event; plus a classification of each person message (redirect, new idea, challenge, change request, approval, info) with round and key-round flags. The prompt is in [agents/scorer.md](agents/scorer.md); its SHA-256 is kept in the local record as `scorer.prompt_hash` and is not sent.
4. **Finalize.** Code checks every quote, measures drafting and editing, computes the scores with the contract arithmetic, hashes the artifact, builds the payload, submits it (or prints it with `--dry-run`), saves a local record in `~/.didthework/records/`, and writes the score line or prints the trailer. The site recomputes the scores from the payload, signs the mark and keeps nothing; it never takes scores from the client.

### What counts as the person's message

Only text the person typed or pasted counts, and these are removed before anything else: system reminders, tool results, slash-command wrappers (the typed `/command args` is kept), local command output, task notifications, skill bodies and other `isMeta` records, compaction summaries, subagent prompts, upper-case host blocks such as Nimbalyst's `NIMBALYST_SYSTEM_MESSAGE`, `ACTIVE_DOCUMENT`, `SELECTED_TEXT`, `DOCUMENT_DIFF`, and harness turns such as `[System: ...]`, `[Child Session Update]`. Prompts another AI session sent into the session (Nimbalyst `spawn_session` / `send_prompt`, `SendMessage`, "From the parent session", handoffs) are labeled AI RELAYED and count as AI. In a batch of queued messages, only the ones labeled `(user)` are the person's. Answers to an AI-shown form keep what the person typed or picked.

### Quote checks (finalize)

An item is dropped, and reported, if its event does not exist, its quote is not found verbatim in that event (whitespace, curly quotes and dashes are forgiven, nothing else), the event was said by the other party, or a 30+ character quote already appears in an earlier message from the other party (credit goes to whoever put the substance into the record first). Weight must be 1 to 3; summaries are cut to 160 characters.

### Scores

The scores are implemented in `scripts/lib/score.mjs`, and the site recomputes the same numbers with the same integer arithmetic:

- Thinking shares are weighted person / (person + ai) over direction, insights and questions items. Research is the count of research items by each side, and drafting and editing are measured in characters.
- Bands are >=0.90 -> 5, >=0.70 -> 4, >=0.50 -> 3, >=0.30 -> 2, >=0.10 -> 1, else 0. When there is nothing to split, the score is null, shown as "n/a" and left out of the headline.
- Understanding (the third headline, since 0.7.0) is how much of the finished work the record shows the person grasps. The scorer lists evidence for each key claim; `verifyUnderstanding` (`scripts/lib/verify.mjs`) checks every quote and sets a level per claim: 0 not shown, 1 asked about it, 2 engaged (followed up on the answer, put a wrong reading right, supplied the claim, or decided it by picking an option in a form), 3 demonstrated (after the AI stated it: restated it correctly, caught an error, corrected the AI, or changed its substance; edited it by hand in the artifact; or supplied the claim and came back to it in a later message). Key claims are the ideas that carry the work, not incidental build details. Evidence comes from chat messages, answers to forms (`scripts/lib/forms.mjs`: AskUserQuestion and PromptForUserInput answers are person events, with picked options kept apart from typed text) and hand edits of the artifact (shown to the scorer as PERSON EDIT events), in producing and related sessions. The score is the points over 3 a claim, banded 90/70/50/30 -> 5/4/3/2, and any evidence gives 1 while none gives "n/a". No evidence is never a low score, because reading without asking leaves no record. One chat message supports at most 2 claims, and "explain this" supports none. Only the levels are sent; claims and quotes stay on the machine.
- Summary at stamp time (optional): when Understanding is low, the skill offers one prompt, "say in your own words what it says". `dtw summary <run-id> <file>` saves the person's text, the fixed `summary-judge` agent names the key claims it states correctly, and `verifySummary` checks each quote (in the summary verbatim, not copied from the artifact, the claim or the AI). An accepted claim becomes Engaged and never more, and your trends page marks the claims shown that way. There is no quiz, and the summary is not in Codex yet.
- Headline Thinking and Writing/Building are the mean of the non-null detail scores, rounded half up, and they are never combined.
- The doc hash is the SHA-256 hex of the text after CRLF -> LF, with score lines (`didthework · ...`, `<!-- didthework`) removed, trailing whitespace stripped and blank edge lines trimmed, so the score line never changes the hash.
- The commit hash is the SHA-256 of the raw output of `git diff-tree -p --root --no-commit-id --no-color --no-ext-diff --no-textconv --no-renames --full-index --src-prefix=a/ --dst-prefix=b/ <sha>`, every output option pinned so git config cannot change it. The commit message is not part of it, so amending the message to add the trailer keeps the hash (the sha in `artifact_ref` becomes the pre-amend sha).

## What is measured and what is approximate

The scorer, a model whose output code checks but which is still a judgment, decides the direction, insights, questions and research items and which messages were rounds and key rounds.

Code measures everything else, with these approximations:

- **Word granularity.** Text is split into tokens (runs of letters and digits, and single punctuation marks); whitespace is never counted. Versions are compared line by line, then token by token inside each changed block, so rewording one word counts only that word (old plus new characters). Blocks over about 4 million token pairs fall back to comparing line against line in order. A line that disappears and reappears unchanged elsewhere in the same change is a move: it keeps its author and counts once.
- **File versions come from the transcript, not live capture.** Versions are rebuilt from Write content, Edit/MultiEdit applied to the last known content (or to the pre-edit content Claude Code sometimes records), full-file Read results, Claude Code file-history snapshots when present, and shell heredoc writes whose content is in the command (`cat > f <<EOF`). Changes made outside the agent are only seen when a later observation, or the final file, differs from what we last knew.
- **Person editing** is made up of such outside changes. After an AI shell command that writes (or may write) the file, a change seen before the person's next message (for example a Read right after the command) is the AI's, and only later differences go to the person. If the person spoke before any observation, the change cannot be split and is reported as unknown, not AI. The final file is always treated as seen after the session. Unknown is shown locally and not sent.
- **Code typed between turns (since 0.25.0).** In a git repository, at each of your messages and each time the agent stops, the hook notes which files differ from the last commit and keeps a fingerprint of each one that changed inside the repository's own git folder (`.git/didthework/checkpoints/<session>.jsonl`, one file per session, mode 600, deleted 30 days after the session's last checkpoint, and the oldest first once a repository's fingerprints pass 200 MB). A fingerprint is a keyed hash, a word count and a length for each clause of each line, and it holds no text of the file. A project's sessions share them, so a file that did not change is stored once, and each checkpoint records only what changed since the one before. At stamp time the file as it stood is rebuilt from clauses whose text is known from the commit, the git history or the session's own record, so a clause you typed that was changed again before the commit earns no Writing credit. Git does not track or push the fingerprints. A keyed hash of what each checkpoint lists is stored in the live chain, as the `ref` of the prompt or reply record written at the same moment, so a checkpoint cannot be added or changed afterwards; that hash goes to the site with the chain when you stamp, and no file name or content does. A file that differs between the agent's stop and your next message changed while no agent tool was running, so the change is yours, also in a file the agent never wrote, and a commit you typed entirely while a session was open can be stamped. It is credited to nobody instead when the branch's head moved in between (a checkout, a pull, a rebase), when the file went back to exactly its committed content, when the agent used a tool between its stop and your message or left a shell job running earlier in the session (other than a server, a watcher or a test run), or when more words were added than anyone types in that time (120 words a minute). Left out of the copies: files over 512 KB, binary files, files git ignores, and files whose names look like secrets (`.env`, keys, credentials); with more than 1,000 fingerprinted files the checkpoint says nothing about the rest. Code typed while no session is open, or pasted from another AI, is still not seen for what it is. Run `dtw checkpoints off` (or set `DTW_CHECKPOINTS=0`) to turn the checkpoints off and keep the rest of live recording, `dtw checkpoints purge` to delete every fingerprint and the readable copies in the home folder (the files agents edited and the text of Office files), and `dtw checkpoints` to see what is kept.
- **A single commit by another author (since 0.25.0).** `--commit` on a commit whose author is not you, or that carries a human co-author who is not you, credits its lines to nobody, as a pull request does. Your address is `git config user.email` plus any `--me <address>`; with neither, nothing is checked.
- **Changes nobody typed (since 0.22.0).** A changed block whose words are the same before and after, and that differs only in quotes, commas, semicolons, brackets and layout, is what a formatter or a pre-commit hook makes, so it is credited to nobody and is not shown as a hand edit. A changed operator or word is still a hand edit. A command the agent runs that can rewrite files without naming them (`git commit`, which runs hooks, `git merge`, `pull`, `rebase`, `stash`, `checkout`, `reset`, a formatter, a package script or make target named like one) counts as a possible AI write of every file, so a change seen after it is the AI's or unknown. A hand change of punctuation alone, such as adding one missing comma, is read as formatting.
- **Editing needs 100 characters (since 0.22.0).** When fewer than 100 characters were edited, by the person and the AI together, Editing is n/a and leaves the Writing or Building average. A change of a few characters was deciding the score.
- **Artifacts in outside apps** (`scripts/lib/connector.mjs`). One rule for every MCP server, with no per-vendor tool list: a connector call whose input names the artifact's id is a write, unless the tool's name says it reads (get, read, list, search, inspect, export, download, copy, ...) or it only changes metadata (name, trash, folder, sharing, comments). A call whose result names the id when its input does not, and whose name does not say it reads, created it; a copy's source is followed back, and edits to the source made before the copy count (the copy chain). Failed calls are not edits. Tool names in kebab-case (`get-drive-item`) and camelCase (`getDriveItem`) follow the same rule since 0.23.0. A write that carries the whole document counts as AI only for the text it added beyond the agent's latest read; text already in the document stays unknown. A document the agent only read can be stamped, with Writing n/a. Text added after the agent's last read is shown to the scorer as a hand edit. The CLI cannot reach outside apps, so the agent exports the current text (a download: .docx for a Google Doc, .xlsx for a Sheet, .pptx for Slides; plain text, .docx, .xlsx or .pptx elsewhere) and passes it with `--text`; that text is hashed. Google Docs, Sheets, Slides and Microsoft 365 edits are made by position, so versions cannot be rebuilt. Since 0.13.0 Drafting is measured from where each word of the exported text came from (`scripts/lib/appwriting.mjs`): text an agent call carried in is AI, unless the person typed it in a message first; text seen arriving between two agent reads, or after the last read with no agent change since, is the person's; the rest is unknown and not sent. Runs of 5 words are matched without case, and shorter strings only whole and with 8 or more characters. Since 0.13.1 a short fact the person dictated is theirs too: a run of 2 to 4 words (or one word with a digit) that the person was the first to write anywhere in the record, then carried in by the agent, credited once. When less than half of the text can be traced, Writing stays n/a. Editing is not measured in these apps. A Slack message is measured, because each version is the full text the tool sent. A hand edit is shown to the scorer when two reads of the artifact's text differ and no agent call that may change it ran between them (reads by two different tools are compared without markdown layout, and comments in a read are left out); a change made by an agent this machine has no transcript of (the claude.ai web app, another computer) would be taken for a hand edit. Text that appears faster than anyone types counts for nobody. For Google files the agent can also pass the file's revision list (`--revisions`) and comments (`--comments`), written unchanged by the person's connector: a change saved by another account counts for nobody, and the person's own comments are shown to the scorer. A local file the agent imports by its path keeps the credit it had in the session. A Google Sheet whose cells the session wrote or read is measured cell by cell (`scripts/lib/sheetwriting.mjs`): a cell the agent wrote is AI, a cell a later read shows changed is the person's, and a formula counts by its formula text. Since 0.26.0 a Microsoft 365 workbook exported as .xlsx is measured the same way, with Softeria's `get-excel-range` and `update-excel-range` read by cell, and a write that sends a cell the value it already had leaves that cell's credit as it was. Since 0.12.0 the hooks record a salted hash of every connector call's tool name and input (a `tool` record; never the result or any text), so a stamp is Recorded Live when every connector call that created or changed the artifact matches its record and the sessions pass the usual checks. Sessions from before 0.12.0 have no `tool` records, so their stamps stay Self-scored. Edits typed by hand in the app are not hooked, the same as hand edits of a local file. Nothing is written into the app; the agent offers to place the mark (`dtw mark`).
- **Office files** (`scripts/lib/office.mjs`, no dependencies). Text is extracted from .docx (body paragraphs; headers, footers, tracked deletions and the old place of a moved paragraph left out; a text box read as its own paragraphs), .xlsx (per sheet, each non-empty cell with its formula and value) and .pptx (slide text in order). The agent writes these with scripts, so a successful shell command counts as producing when it names the file and may write it (`pandoc -o`, `soffice --convert-to`, `zip` and a python `.save('<file>')` included since 0.23.0), or runs a script this session wrote whose text names the file. Since 0.23.0 the hook keeps the text of each Office file a shell command changed on this machine (`~/.didthework/live/office/<session>/`, files inside the session's working folder only, deleted 90 days after the session's last snapshot), so Writing is measured: text that appeared after an agent write is AI, and text that appeared with no agent write, or after the last snapshot, is the person's and is shown to the scorer as a hand edit. Without snapshots Writing is n/a. A file the agent only read or reviewed can be stamped too, with Writing n/a. The person's own Word comments and speaker notes (those no agent call wrote) are shown to the scorer and never hashed. The stamp is Self-scored, and no score line is written into the file. A mark made before 0.23.0 still checks: the older .docx extraction is tried after the current one. Since 0.26.0 every Office fix covers .xlsx and .pptx as well: openpyxl, python-pptx, pandoc, soffice and pptxgenjs writes are named; a cell that shares a formula gets its own formula (a mark made before 0.26.0 still checks with the older .xlsx extraction); hidden sheets and slides stay in the text; Excel notes and threaded comments and PowerPoint comments reach the scorer like Word comments; a local workbook is measured cell by cell from its snapshots, so a value or formula the person typed in Excel is theirs; and slides the person moved are a hand edit for the scorer with no Writing credit. Layout, charts, formatting, images and the slide headings are credited to nobody.
- **Pull requests.** The commits from the merge base to the head are scored like one commit. The patch from base to head (same pinned options as a commit's patch) is hashed, `artifact_ref` is the head commit, and the description goes to the scorer with the patch. Re-stamping the same PR replaces the earlier stamp.
- **Each file has its own window (since 0.22.0).** For a commit or a pull request, a file's window starts when the history before the change last changed that file, and reaches back 30 days at most for a new file. Work done before a newer commit landed on the base branch therefore still counts after a rebase, a squash merge or a merge of the base into the branch. A squash or rebased commit has a different patch, so it is stamped again.
- **Other authors in a pull request (since 0.22.0).** The stamp covers the whole pull request. A change with no agent record is credited to the person only when it arrived in a commit by the person. Lines that arrived in a commit by another author or a bot, in a merge of the base branch, or in a commit with a human co-author (an applied review suggestion) are credited to nobody. The person's addresses are `git config user.email`, the GitHub no-reply addresses of the signed-in GitHub CLI account, and any given with `--me <address>` at prepare; when no commit carries one, the address on the most commits is taken and the report says so. Author fields can be set to anything with git, so this sorts out who did what among people working together and does not stop someone who forges a commit. A single commit stamped with `--commit` is not checked this way.
- **Review comments (since 0.22.0).** For `--pr`, the comments and review summaries the signed-in GitHub CLI account wrote on the pull request are read through `gh` and shown to the scorer as the person's events. They count toward Understanding only, quoted from the comment's own words. They are written on GitHub, where the live record does not reach, so a stamp whose Understanding relies on one is Self-scored. The "Viewed" checkbox and approvals are not read: a ticked box shows nothing about what was understood.
- **Nimbalyst wiki edits count as edits.** `applyCollabDocEdit` and `readCollabDoc` name a page by id; the file comes from the tool's result. The live hook does not record them, and a difference seen after one is never credited to the person.
- **Shell writes are read statically** (`scripts/lib/shell.mjs`), not executed. It understands quoting, heredocs, `cd`, `VAR=value`, redirects, `tee`, `sed -i`/`perl -i`, `cp`/`mv`/`install`/`rsync`/`ln` destinations, `rm`/`truncate`, `git checkout`/`restore` of named paths, `--write` formatters, and inline python/node/ruby/perl scripts that open a path for writing (a literal, or a variable assigned a literal, including a `for p in [...]` list; a variable assigned several literals may have written any of them, and a write through a function parameter makes the script opaque). A file named only inside text written to another file does not count. Scripts it cannot read (`python tool.py`) or writes to computed paths (`os.path.join(...)`) are opaque: they never make a session producing, but if they name the file, a following change is treated as described above. A shell write that content evidence shows changed nothing (identical content just before and after) does not make the session producing.
- **Pasted text.** New AI-written text whose line (20+ characters), or run of new words (15+ characters of letters and digits), appears in an earlier person message from a producing session is credited to the person. Common short phrases can match by chance.
- **First version.** Doc: the content before the first recorded change if the file already existed (its origin is unknown unless a line matches a person message), otherwise the first recorded write. Commit: per file, the first recorded change in the window. Drafting = characters of first-version tokens that survive to the final artifact (for a commit, in the lines it adds; pre-existing code is excluded). Editing = characters added plus removed by every later change, by who made it. A rewrite the person asked for but the AI performed is AI editing; the asking is scored under Thinking.
- **Unknown** origin is shown locally and not sent; the site only gets person and ai.
- **Rounds** are the scorer's classification, confirmed by code only if the AI edited the artifact after the message and before the person's next message in the same session. Shell writes of the artifact count as edits. In related sessions there are no edits, so a message counts as a round only when the scorer also marks it key (it produced a listed item).
- **Earlier sessions are offered, not assumed.** For a document, `prepare` lists Claude Code sessions that wrote a document the producing sessions read (with the Read tool or a shell command), or that edited a file under a `--folder` the person named, including the same folder and file name at an old location. They are added only with `--session <id>` or `--with-sources`. Sessions with no person message are not listed. Not covered: Codex sessions, commits and pull requests, and sessions whose transcripts are no longer on disk.
- **Session finding.** Related sessions are found only in the producing sessions' project folders, only by name or path mention or a read, and only from 30 days before the first edit; a brainstorm that never names the file needs `--session <id>`. A common file name (README.md) can pull in unrelated sessions from the same project; use `--no-related` and `--session` then. A commit's window starts at the previous commit, so uncommitted work from before it is missed. Child sessions started by another AI session are treated as relayed, and their starting session is added, only when the spawning call is found in the transcripts.
- **Model label.** `scorer.model` is what the scorer reports about itself or what `--model` gives, and otherwise it is "unknown".

## Files

```
.claude-plugin/plugin.json        plugin manifest
.claude-plugin/marketplace.json   one-plugin local marketplace (source "./"), also read by Codex
.codex-plugin/plugin.json         Codex plugin manifest (skills from codex-skills/, hooks from hooks/hooks.json)
codex-skills/dtw/SKILL.md         $dtw orchestration in Codex
agents/scorer.md                  the fixed scoring prompt (subagent didthework:scorer)
agents/summary-judge.md           the fixed judge for the optional summary at stamp time
skills/dtw/SKILL.md               /didthework:dtw orchestration (user-invoked only)
skills/stamp-on-commit/SKILL.md   offer to stamp when asked to commit
skills/stamp-on-doc/SKILL.md      offer to score a doc once it is finished
scripts/nudge.mjs                 doc nudge hook (reminds the agent to offer scoring)
hooks/hooks.json                  live recording hooks
scripts/hook.mjs                  the hook (hashes only, silent, never fails)
scripts/live-send.mjs             background sender for live records
scripts/dtw.mjs                   CLI
scripts/codex-score.mjs           runs the scorer in a separate codex exec (Codex has no plugin subagents)
scripts/agy-hook.mjs              Antigravity hook adapter (maps its events onto hook.mjs)
scripts/agy-score.mjs             runs the scorer in a separate agy -p run (Antigravity skips Claude's agents/)
scripts/lib/files.mjs             finds the agent prompts and the version in this folder or in the Antigravity build
.antigravity-plugin/plugin.json   Antigravity manifest; hooks.json at the root holds its hooks
scripts/lib/*.mjs                 transcript parsing (codex.mjs for Codex rollouts, grok.mjs for Grok Build, antigravity.mjs for Antigravity), shell-write analysis, session finding, evidence, measures, quote checks, scores, git, API; connector.mjs (artifacts in outside apps), office.mjs (Office file text)
test/                             node --test suite and synthetic JSONL fixtures
```

## Tests

```bash
node --test 'test/*.test.mjs'
```

## License

Source-available, all rights reserved. See [LICENSE](LICENSE). You can read the code to check what the plugin records and sends, and you can run it with didthework.com.
