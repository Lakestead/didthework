---
name: setup
description: Set up didthework on this computer, or explain how to use it. Use when the person asks to set up, start, get started with or learn how to use didthework, asks what to type after installing it, or agrees to an offer from the session-start note to set it up or update it.
---

# didthework setup and help

The CLI is `node "${CLAUDE_PLUGIN_ROOT}/scripts/dtw.mjs"`. Call it DTW below. In Antigravity, which does not fill in that plugin root, the plugin root is the folder two levels above the folder that holds this SKILL.md.

**Setting up.** Run `DTW setup`. It lists three steps (register a handle, set the name shown on marks, add a passkey), marks the ones already done, and gives the exact command for the first one left. Ask the person for anything it needs, such as the handle they want or their full name, run that one command, then run `DTW setup` again. For the passkey step, `DTW open` prints a link that works once and expires in two minutes: tell the person to open it, choose Add a passkey and approve, and to tell you when it is done. When setup says all set, run `DTW help` and show the person the result.

**How to use it.** Run `DTW help` and show the output as it is.

**Updating.** Run `DTW update` and show the output. It downloads the newest version from the person's own download link and reinstalls it, then the person runs `/reload-plugins` or starts a new session.

Keep your own words short. Do not add steps the commands did not ask for.
