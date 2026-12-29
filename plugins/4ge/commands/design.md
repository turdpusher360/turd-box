---
description: "Contextual design assistant — auto-detects design mode (Visual/API/Data/System) and assembles the right toolkit"
argument-hint: "[visual|api|data|system] or describe what you're designing"
paths: ["plugins/4ge/**", "lib/**", ".4ge/**"]
---

# /design

Arguments: $ARGUMENTS

Read `${CLAUDE_PLUGIN_ROOT}/skills/design-suite/SKILL.md` in full and follow it as the instructions for this invocation. Reach the skill by this path only: it sets `disable-model-invocation: true`, so the Skill tool cannot start it.

The text on the `Arguments:` line above is the user's own words for what they are designing; the skill file has no placeholder for it, so take it as context for the skill's auto-detection step. If it is empty, the skill auto-detects the design context from recent conversation files.
