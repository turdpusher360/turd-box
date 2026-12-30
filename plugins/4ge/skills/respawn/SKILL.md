---
name: respawn
description: "Context Respawn — extract decision chain, write DCD, prepare fresh instance with continuity"
tools: Bash, Read, Write
effort: xhigh
paths: ["**"]
disable-model-invocation: true
---

# respawn -- Context Respawn Workflow

Extract the Decision Chain Document (DCD) from the current session and prepare a fresh Claude Code instance.

## When to Use

- Context at 70%+ utilization (warned by context-usage-warn check module)
- After auto-compact fires and you notice degraded reasoning
- At natural breakpoints in long implementation sessions
- When the session has accumulated >5 decisions worth preserving

## Step 1: Extract DCD

Run exactly one command from the project directory. For `dry-run` run only
the preview, show the DCD and stop without writing or giving a respawn command:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/context-phoenix-cli.cjs" --respawn --dry-run
```

With no arguments, create `_runs/` if needed and write only
`_runs/decision-chain-latest.md` via `_runs/decision-chain-latest.md.tmp.<pid>`.
Report the branch, phase, decision, constraint and active file counts from the metadata.
Do not run the save command for any other argument. If the command fails, report the error and stop.

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/context-phoenix-cli.cjs" --respawn
```

## Step 2: Verify DCD Content

Read the generated DCD to verify quality:

```bash
cat _runs/decision-chain-latest.md
```

Verify it contains:
- YAML frontmatter with `description` and `type: session`
- Active files section
- Decisions section with rationale
- Next action

## Step 3: Present Respawn Options

Print the following to the user:

```
=== Context Respawn: Respawn Ready ===

DCD saved to: _runs/decision-chain-latest.md

Option A (manual):
  claude --append-system-prompt-file _runs/decision-chain-latest.md

Option B (cswap):
  cswap respawn

NOTE: After the new session starts, run /reload-plugins to ensure
all plugin commands load (custom marketplace plugins may not resolve
on sessions started via --append-system-prompt-file).
===
```

## Step 4: Commit Checkpoint (Optional)

If there are uncommitted changes, suggest committing before respawning:

```bash
git status --short
```

If changes exist, suggest: "Consider committing before respawn to ensure no work is lost."
