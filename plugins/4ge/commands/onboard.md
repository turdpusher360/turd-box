---
description: "Repository onboarding scanner — maps the stack, flags missing CI/test/lint config, generates a setup checklist"
argument-hint: "[path] — directory to scan, defaults to current working directory"
paths: ["**"]
---

# /onboard

Arguments: $ARGUMENTS

Read `${CLAUDE_PLUGIN_ROOT}/skills/repo-onboard/SKILL.md` in full and follow it as the instructions for this invocation. Reach the skill by this path only: it sets `disable-model-invocation: true`, so the Skill tool cannot start it.

The Read tool returns that file raw, so in it the `ARGUMENTS` placeholder means the text on the `Arguments:` line above: the target path. If it is empty, the skill scans the current working directory.

The skill produces a structured intake report (health grade A–F, missing essentials, setup checklist) written to `_runs/repo-intake-[DATE].md` and prints a summary inline.
