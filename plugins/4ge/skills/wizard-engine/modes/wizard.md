---
name: wizard
description: "Generic wizard mode router -- lists available modes and launches the selected one"
execution-model: interactive
pipeline-stages: []
---

# Wizard Mode Router

This mode is a pass-through. When the user invokes `/wizard <mode>`, the engine loads the named mode file directly. When invoked with no arguments or `list`, the engine lists available modes.

This file exists for completeness -- the wizard-engine SKILL.md handles the routing logic directly. If the engine routes here, list available modes from the `modes/` directory, then end with the Next steps section below.

## Behavior

1. Read all `.md` files in `modes/` directory (excluding this file)
2. Extract `name` and `description` from YAML frontmatter
3. Display available modes:

```
=== WIZARD SUITES ===

Available modes:

  outhouse   9-category repository health scan with interactive fix menu
  fix        Issue collector -- capture issues for the next maintenance run

Future modes (not yet implemented):
  hook       Generate a Claude Code hook from interview
  agent      Generate an agent definition from interview
  skill      Generate a skill with references from interview
```

4. End with the Next steps section at the end of this file.

Direct mode dispatch (e.g., `/wizard outhouse`) is handled by the wizard-engine SKILL.md routing logic -- this file does not need to re-invoke the engine.

## Next steps

After the mode list, end with plain `Next:` lines, one for each implemented mode in the list. Put one runnable command on each line. Never end with a sign-off picker, and never ask which mode to run: the lines are the choice.

- `outhouse`: write `Next: /4ge:outhouse`. It runs the 9-category health scan and its fix menu.
- `fix`: write `Next: /4ge:fix <description of the issue>`. It captures one issue for the next `/4ge:outhouse` run.

A future mode that is not yet implemented gets no `Next:` line. A mode added to `modes/` later gets its own line here: its own /4ge: command when `commands/` has a file for it, or /4ge:wizard followed by the mode name when it does not.
