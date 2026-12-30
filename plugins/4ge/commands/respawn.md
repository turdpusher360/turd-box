---
description: "Extract decision chain and prepare a fresh Claude instance with full context"
argument-hint: "optional: 'dry-run' to preview DCD without writing"
paths: ["**"]
---

# /respawn

Extract the Decision Chain Document (DCD) from the current session and prepare instructions for spawning a fresh Claude Code instance with full context continuity.

## Step 1: Extract DCD

Run exactly one command from the project directory. If $ARGUMENTS is `dry-run`,
run only this preview, display its output and stop. It writes nothing:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/context-phoenix-cli.cjs" --respawn --dry-run
```

With no arguments, create `_runs/` if needed and save only
`_runs/decision-chain-latest.md` by renaming `_runs/decision-chain-latest.md.tmp.<pid>`.
Do not run the save command for any other argument. On failure, report the error and stop.

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/context-phoenix-cli.cjs" --respawn
```

## Step 2: Report Results

Display:
- Estimated token count of the DCD, based on the reported word count
- Number of decisions and constraints captured
- File paths written

## Step 3: Provide Respawn Command

If $ARGUMENTS is NOT "dry-run":

```
[Context Respawn] Decision chain extracted ({decisionCount} decisions, {constraintCount} constraints)
[Context Respawn] Saved to: _runs/decision-chain-latest.md

To continue in a fresh instance, run:

  claude --append-system-prompt-file _runs/decision-chain-latest.md

Or with cswap:

  cswap respawn

After the new session starts, run /reload-plugins to ensure all plugin commands are available
(custom marketplace plugins may not load on sessions started via --append-system-prompt-file).
```

For `dry-run`, never print the respawn command.
