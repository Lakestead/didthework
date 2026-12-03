---
name: setup
description: Set up didthework in Codex, or explain how to use it. Use when the person asks to set up, start, get started with or learn how to use didthework, asks what to type after installing it, types $dtw setup, $dtw help or $dtw update, or agrees to an offer from the session-start note to set it up or update it.
---

# didthework setup and help (Codex)

This file is `<plugin root>/codex-skills/setup/SKILL.md`. The CLI is `node "<plugin root>/scripts/dtw.mjs"`, where `<plugin root>` is the folder two levels above this file's folder. Call it DTW below. It writes to `~/.didthework` and calls didthework.com, so run it with permission to leave the sandbox.

**Setting up.** Run `DTW setup`. It lists three steps (register a handle, set the name shown on marks, add a passkey), marks the ones already done, and gives the exact command for the first one left. Ask the person for anything it needs, such as the handle they want or their full name, run that one command, then run `DTW setup` again. For the passkey step, `DTW open` prints a link that works once and expires in two minutes: tell the person to open it, choose Add a passkey and approve, and to tell you when it is done. When setup says all set, run `DTW help --codex` and show the person the result.

**How to use it.** Run `DTW help --codex` and show the output as it is.

**Updating.** Run `DTW update` and show the output. It downloads the newest version from the person's own download link and reinstalls it, then the person starts a new session.

Keep your own words short. Do not add steps the commands did not ask for.
