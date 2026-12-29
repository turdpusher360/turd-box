---
name: fix-hud
description: "HUD engine rendering fixes — zones, expressions, themes, badges, canvas, boot screen, statusline"
model_tier: inherit
tools_needed: Bash, Grep, Glob, Read, Edit, Write, mcp__dev-memory__memory_search, mcp__dev-memory__memory_store
preconditions:
  - docs/reference/hud-vocabulary.md
memory_tags:
  - hud
  - rendering
output_file: _runs/{task-name}.md
---

# fix-hud

Dispatch on `sonnet-execute` for HUD engine work: zones, expressions, palette, statusline, boot screen.

## Workflow

1. `memory_search` for HUD engine context
2. Read the vocabulary doc before the first edit; nothing pre-loads it (the SubagentStart CONTEXT_MAP has been empty since DFE ADV-12, 2026-10-24), and the Phase B ref-doc-gate denies an edit made before that Read, naming the missing doc
3. Glob/Grep for affected zone files in `plugins/4ge/bin/hud-*.cjs`
4. Implement following pipeline and zone patterns from vocabulary doc
5. Test: `npx vitest run plugins/4ge/bin/__tests__/` -- tests green
6. Write report to `_runs/<task-name>.md`
7. Store key decisions with `memory_store`

## Constraints

- Never mutate exported ZONE_META constants -- copy first
- Use PLAIN palette for text assertions in tests
- Filled-canvas invariant: every row must have ANSI content (bg + spaces + reset)
- Health bar: high=green (good). Context/rate bars: high=red (bad). Do not cross-apply.
- CJS only (.cjs)

## Handoff

- Ops/deploy: dispatch with ops-infra skill on sonnet-execute
- Test infrastructure: dispatch with run-test or write-test skill on sonnet-execute
- Cross-package features: dispatch on sonnet-execute
