---
description: "4ge plugin front door, glossary, command index, and usage guide. Use: /help for the front door menu to every hub (its Command index lists all commands), /help <command> for command details, /help hooks, /help skills. Use when asking 'what commands are available', 'how do I use forge', 'what does this plugin do', or 'show me the 4ge commands'."
argument-hint: "[command-name | hooks | skills] or empty for the front door menu"
paths: ["plugins/4ge/**"]
---

# /help

Display the 4ge plugin reference guide.

Parse $ARGUMENTS to determine what to show:

| Pattern | Action |
|---------|--------|
| (empty) | Show the front door menu (see "Empty Args: Front Door Hub" below); its "Command index" leaf builds the full index |
| `hooks` | List the plugin hooks and what they do (see Hooks section) |
| `skills` | List all plugin skills with descriptions (read `${CLAUDE_PLUGIN_ROOT}/skills/` directory) |
| `<command-name>` | Read `${CLAUDE_PLUGIN_ROOT}/commands/<command-name>.md` and display its description, arguments, and usage |

For the `<command-name>` pattern: if the file does not exist, report: "Unknown command '`<command-name>`'. Run `/help` and pick Command index to see all available commands."

> **Delivery rule (HARD):** Every question this command asks is a native AskUserQuestion picker, asked one at a time; text menus and `> _` prompts are never the interactive surface.

---

## Empty Args: Front Door Hub

When `$ARGUMENTS` is empty, `/help` is the front door to every 4ge hub menu. Show the status strip, then ask the questions below. The menu only routes: each pick runs an existing command, skill or section of this file, exactly as if the operator typed it. It never copies another hub's menu.

AskUserQuestion takes at most 4 options, so the hubs sit behind two questions. The first question asks what kind of work the operator wants. The second question picks the hub. "Build, review or plan" and "See everything" need no second question.

### HUD strip

1. If `_runs/os/boot-status.json` exists, read it and `_runs/os/health.json`, merge into `{ ...bootStatus, health: healthJson }`, then pipe to `node plugins/4ge/bin/hud-engine.cjs --mode=strip`.
2. If the OS files are missing, print `4ge plugin help` and continue to the menu.

Ask the questions below in order, one AskUserQuestion call each. Each option line is `label: description`; pass the label as the option label and the rest, Warning included, as its description.

### Ask: What do you want to do?
- Learn or look something up (Recommended): the next question offers the command index, the Knowledge menu, the tour and release notes. Warning: nothing runs until you pick an option in the next question.
- Build, review or plan: open the Forge menu, `/4ge:forge`. Warning: a build starts the forge pipeline, and the pipeline starts agents after you give it a task.
- Run, maintain or ship: the next question offers the OS, maintenance and delivery menus. Warning: the delivery menu can commit and push your changes.
- See everything: list every `/4ge` command and plugin skill as a run list, through the `session-tasking` skill with the `sweep` run type. Warning: it reads every command and skill file first, and each row you approve starts a teammate.

For "Learn or look something up", ask:

### Ask: What do you want to learn?
- Command index (Recommended): show the Glossary section below. Warning: it is a long table, with one line for each command and no usage detail.
- Knowledge and memory: open the Knowledge menu, `/4ge:recall`. Warning: its search needs the dev-memory MCP server; without the server, the search finds nothing.
- Guided tour: run `/4ge:tour`. Warning: the tour shows a few main commands, not all of them.
- Recent releases: run `/4ge:releases`. Warning: it shows only the sessions that wrote release notes.

For "Run, maintain or ship", ask:

### Ask: Which menu?
- OS status and tools (Recommended): open the Operate menu, `/4ge`. Warning: its first option needs the Forge OS boot files; without them it says the OS is not booted and stops.
- Repository maintenance: open the Maintenance menu, `/4ge:outhouse`. Warning: its first option scans the whole repository and then offers fixes.
- Commit, push or PR: open the Delivery menu, `/4ge:ship`. Warning: its first option verifies, commits and pushes your changes.

Route the answers:

| Pick | Run |
|---|---|
| Command index | the Glossary section below |
| Knowledge and memory | `/4ge:recall` with no arguments (its own menu) |
| Guided tour | `/4ge:tour` |
| Recent releases | `/4ge:releases` |
| Build, review or plan | `/4ge:forge` with no arguments (its own menu) |
| OS status and tools | `/4ge` with no arguments (its own menu) |
| Repository maintenance | `/4ge:outhouse` with no arguments (its own menu) |
| Commit, push or PR | `/4ge:ship` with no arguments (its own menu) |
| See everything | the `session-tasking` skill with the arguments `sweep` |

Run each pick with no extra confirmation. The sweep's rows route to `/4ge:help <name>`. That is the argument form, so it never opens this menu again.

## Glossary: Full Index

When the Glossary leaf is selected (or `/help` is invoked with no menu available), build the index dynamically:

1. Read all `.md` files in `${CLAUDE_PLUGIN_ROOT}/commands/` using Glob
2. For each file, extract the `description` and `argument-hint` from YAML frontmatter
3. Format as the reference below, replacing the Commands table with live data

Display this structure:

### What is 4ge?

4ge is a unified CLI plugin for Claude Code that provides forge orchestration, OS operations, and capability routing. It ships as an installable plugin — all commands below become available via `/command-name` after install.

### Commands

Render a table from the discovered commands:

| Command | Description | Args |
|---------|-------------|------|
| `/command` | (from frontmatter `description`) | (from frontmatter `argument-hint`) |

Sort alphabetically by command name. Include all commands found in the directory.

### Delivery Workflow

The typical development flow using 4ge commands:

```
/forge <task>          Build with multi-teammate orchestration
  |
/ship <msg>            Verify (tsc + eslint + vitest), commit, and push
  |
/pr <title>            ...or commit + push + open PR in one step
  |
/releases              See what shipped (release notes from recent sessions)
```

### Forge Phases

`/forge` runs a 7-phase workflow:

1. **Scope** — Define boundaries, acceptance criteria
2. **Brainstorm** — Explore approaches, evaluate tradeoffs
3. **Spec** — Write a design document
4. **Plan** — Break into phased tasks with dependencies
5. **Execute** — Dispatch teammates (agents) for parallel implementation
6. **Integrate** — Merge worktrees, resolve conflicts, verify
7. **Ship** — Final verification, commit, push/PR

### Hooks

The plugin wires every hook below: the scripts in `hooks/hooks.json`, and the startup chain that `session-start` runs from `hooks/session-start.json`.

| Hook | Event | Purpose |
|------|-------|---------|
| `session-start` | SessionStart | Dispatcher: runs `sync-to-data` first, then the startup chain |
| `sync-to-data` | SessionStart (startup chain) | Copies the plugin's hooks, lib, bin and vendored OS files from the install folder to the stable data folder |
| `os-boot` | SessionStart (startup chain) | Boots the vendored Forge OS kernel and capability registry |
| `whats-new` | SessionStart (startup chain) | Shows changelog highlights after version updates |
| `license-refresh` | SessionStart (startup chain) | Re-checks a stale license cache in the background; never blocks a command |
| `telemetry-session` | SessionStart (startup chain) + Stop | Tracks session duration and tool usage metrics |
| `file-integrity-guard` | SessionStart (startup chain) + PostToolUse (Write/Edit, Bash) | Boots file integrity baseline, tracks changes, verifies on git operations |
| `secret-redact` | UserPromptSubmit | Handles `/secret`: writes the value to `.env` and, while it runs, keeps it out of model context (Claude Code keeps a copy of what you typed in its own files on this computer: prompt history, paste cache or session file) |
| `aisle-prompt-guard` | UserPromptSubmit | Blocks a prompt with text in a known credential shape |
| `prompt-scaffolder` | UserPromptSubmit | Titles the session from its first prompt and scores the prompt |
| `hud-message-refresh` | UserPromptSubmit | Keeps the companion message from expiring while you type |
| `forge-prompt-lint` | PreToolUse (Agent) | Validates agent prompts during forge sessions |
| `enforce-approved-agents` | PreToolUse (Agent, Task) | Blocks unapproved agent types; off until a project sets `enforceApprovedAgents` in `.4ge/config.json` |
| `sonnet-overflow-guard` | PreToolUse (Agent, Workflow) | Warns (never blocks) when a Sonnet spawn would fetch heavy output without writing to disk first |
| `forge-scope-check` | PreToolUse (Write/Edit) | Warns on file writes outside the forge session's declared scope |
| `weasley-conflict-check` | PreToolUse (Write/Edit) | Warns when another live agent recently edited the same file; never blocks |
| `forge-heartbeat` | PostToolUse (all) | Tracks forge session progress and phase transitions |
| `os-accounting` | PostToolUse (all) | Estimates token use per tool call for Forge OS cost tracking |
| `weasley-heartbeat` | PostToolUse (all) | Records which agent touched which file, for the conflict check |
| `dfe-post-edit` | PostToolUse (Write/Edit) | Suggests `/dfe` review after 10+ code edits in a session |
| `hud-reactive` | PostToolUse + PostToolUseFailure (broad) | Companion activity signaling — face reacts to tool usage; failed calls feed the anomaly checks |
| `rubber-duck-debugger` | PostToolUseFailure (all) | Says so when the same error repeats within 5 minutes |
| `feedback-queue-capture` | PostToolUseFailure (all) | Logs Bash failures to `_runs/feedback-queue.jsonl` for the autoresearch failure measure |
| `checkpoint-buddy` | Stop | Trust score progression — increments on successful sessions |
| `hud-state-clear` | Stop | Marks the HUD idle when a turn ends |

Forge hooks (`forge-*`) fast-exit (no-op) when no `.forge-session.json` exists, and `enforce-approved-agents` does nothing until a project turns it on.

### Tips

- **First time?** Run `/tour` for a guided walkthrough, or `/onboard` to scan a new repository, then `/forge <task>` to build something. (`/blueprint setup` needs the Blueprint installer scripts, which the marketplace plugin does not bundle.)
- **Memory available?** `/recall` searches the dev-memory hub. Use 2-4 word queries for best results.
- **Need a deep audit?** `/audit full` runs the domain auditors in parallel and merges their reports into one verdict. `/audit quick` runs typecheck, lint and tests.
- **Autoresearch** is a read-only measurement plane: `/autoresearch status` grades each active domain against its threshold, and it never edits files.
- **Command details:** Run `/help <command>` to see the full spec for any command.

---

## Skills (for /help skills)

Read the `${CLAUDE_PLUGIN_ROOT}/skills/` directory. For each subdirectory containing a `SKILL.md`, extract the `name` and `description` from YAML frontmatter. Display as a table:

| Skill | Description |
|-------|-------------|
| (from frontmatter `name`) | (from frontmatter `description`) |

If the `skills/` directory does not exist or is empty, report: "No skills are currently bundled with this plugin. Skills provide specialized workflows — they'll appear here as the plugin grows."

---

## Next lines

End the command index, the hooks list and the skills list with these plain lines. Never end with a sign-off picker.

```text
Next: /4ge:help <command> to read one command in full
Next: /4ge:forge to build, review or plan
Next: /4ge:session-tasking sweep to pick from every command and skill
```

End a `<command-name>` answer with `Next: /4ge:<command-name>` and the arguments it shows. A pick from the front door menu ends the way the routed command ends.
