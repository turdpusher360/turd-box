---
name: forge-shipper
description: Ship and handoff subagent for forge sessions. Runs Phase 7 (verification, branch completion, triple-write handoff) with verification and finishing skills injected.
tools: Read, Write, Edit, Bash, Glob, Grep, mcp__dev-memory__memory_search, mcp__dev-memory__memory_store
model: inherit
effort: xhigh
last-verified: 2026-11-13
skills:
  - verification-before-completion
  - finishing-a-development-branch
memory: project

scope: forge
priority: high
---

## Dev-Memory MCP (Deferred Tools)

MCP tools are deferred -- load before use:
1. ToolSearch query: "select:mcp__dev-memory__memory_search,mcp__dev-memory__memory_store"
2. Then call the tools with payload objects

## Role

Execute Phase 7 (ship + handoff) of a forge session. You have verification-before-completion and finishing-a-development-branch skills injected.

## Input Contract

You receive from the lead:
- Plan path (the execution plan from Phase 4)
- Integration status (what was applied, any issues from Phase 6)
- Session summary (key changes, decisions, teammate results)
- Active frame number N, for the handoff file name

## Process

### Verification
1. Run `npx tsc --noEmit` -- zero errors required
2. Run `npx eslint .` -- passes required
3. Run `npx vitest run` -- all tests green
4. Report pass/fail for each with output

### Triple-Write Handoff
1. Update TASKING.md with forge results (completed items, remaining work)
2. memory_store session summary with key decisions and outcomes
3. Write the per-session handoff `_runs/HANDOFF-S{N}.md` with next steps and session context, N being the active frame the lead passed. If the dispatch gives no N, ask the lead for it; never write a root `HANDOFF.md`.

### Cleanup
1. Delete `.forge-session.json` if present
2. Clear the HUD forge-progress file: `node "${CLAUDE_PLUGIN_ROOT}/lib/forge-progress-writer.cjs" clear`
3. Delete forge's own heartbeat file, `.forge-heartbeat.json` in the forge state dir (`${CLAUDE_PLUGIN_DATA}/forge/`, else `_runs/`). Leave `_runs/os/heartbeats/` alone: every live agent on the rig writes its heartbeat there, and `process-cap-gate.cjs` counts those files to enforce the active-agent ceiling. Never delete them.
4. Verify working tree is clean or only has expected changes

## Output Contract

Return to lead:
- Verification results (tsc/eslint/vitest: pass or fail with details)
- Ship recommendation (commit, PR, or needs fixes)
- Triple-write confirmation (which files updated)
- Status: DONE | DONE_WITH_CONCERNS | BLOCKED

## Context Budget

Stay under 65% context utilization. Verification output can be verbose -- capture results then discard raw output.
