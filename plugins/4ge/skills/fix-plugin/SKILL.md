---
name: fix-plugin
description: "4ge plugin framework fixes — config system, dialect detection, trust scoring, telemetry, session archaeology"
model_tier: inherit
tools_needed: Bash, Grep, Glob, Read, Edit, Write, mcp__dev-memory__memory_search, mcp__dev-memory__memory_store
preconditions:
  - docs/reference/plugin-vocabulary.md
memory_tags:
  - plugin
output_file: _runs/{task-name}.md
---

# fix-plugin

Dispatch on `sonnet-execute` for plugin domain work.

## Workflow

1. `memory_search` for domain context (2-4 word query)
2. Read the vocabulary doc before the first edit; nothing pre-loads it (the SubagentStart CONTEXT_MAP has been empty since DFE ADV-12, 2026-10-24), and the Phase B ref-doc-gate denies an edit made before that Read, naming the missing doc
3. Grep/Glob for affected files per vocabulary doc enforce_paths
4. Implement following patterns from vocabulary doc
5. Run tests if applicable
6. Write report to `_runs/<task-name>.md`
7. Store key decisions with `memory_store`

## Constraints

- Three distinct config files: .4ge/config.json (runtime), .4ge-wizard.json (wizard), .4ge-config.json (economy)
- Never modify .4ge-wizard.json (wizard domain -- use fix-wizard skill)
- Runtime config still classifies guard-git-scope, guard-dns-exfil, enforce-approved-agents and file-content-secret-guard as protected (config ids use underscores; `plugins/4ge/lib/security-constants.cjs`). Separately, the public plugin's `Agent|Task` agent gate is optional and off by default unless top-level `.4ge/config.json` sets `enforceApprovedAgents: true` (operator ruling `S759.lead-fa22e0c0.2`).
- config-compiler.cjs is NOT a compiler -- it analyzes hook trigger frequency

## Handoff

- Wizard/outhouse config: dispatch with fix-wizard skill on sonnet-execute
- HUD rendering: dispatch with fix-hud skill on sonnet-execute
- Hook wiring/protocol: dispatch with fix-hook skill on sonnet-execute
- Cross-package features: dispatch on sonnet-execute
- Gate/guard code touched (allow/deny hooks, settings and permissions, secret handling): say so in the report; the read-only audit (AGENTS.md › Model Routing) runs before the signed commit, launched by the author lane and checked by the lead
