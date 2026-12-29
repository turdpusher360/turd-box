---
description: "Code quality audit — quick checks, a review panel, one domain audit, or a full audit with one merged verdict"
argument-hint: "[quick | full | panel [<target>] | <domain>] or no args for interactive"
paths: ["plugins/4ge/**", ".claude/**", "_runs/**"]
---

# /audit

Parse $ARGUMENTS:

| Pattern | Action |
|---------|--------|
| `quick` | Run `npx tsc --noEmit`, `npx eslint .`, and `npx vitest run` in sequence. Display pass/fail summary per check. |
| `panel <target>` | Invoke the `audit-panel` skill with `<target>` as arguments. Tactical multi-angle parallel review — dispatches 2-4 reviewers (tier-gated) and converges into a single verdict. |
| `panel` | Invoke the `audit-panel` skill with no arguments (auto-detects from unstaged changes or last commit). |
| `full` | Run the Full run below on the whole repository. |
| `<domain>` | One of `security`, `config`, `implementation`, `integration` or `bull`: run the Domain run below for it. Any other word: ask "Which domain?" from the Bare call, then run the Domain run. |
| (empty) | Run the Bare call below: ask what to review, then how deep. |

For `quick`: Run the three verification commands via Bash sequentially. Summarize results as a table with pass/fail per check and total error count.

> **Delivery rule (HARD):** Every question this command asks is a native AskUserQuestion picker, asked one at a time; text menus and `> _` prompts are never the interactive surface.

The lead runs every branch of this command itself. `master-auditor` carries no Agent and no AskUserQuestion tool: it can neither ask a question nor dispatch auditors, so it only ever merges reports the lead hands it (Full run).

## Bare call

Ask the questions below in order, one AskUserQuestion call each. Each option line is `label: description`; pass the label as the option label and the rest, Warning included, as its description. Before the first question, count files with `git diff --name-only HEAD` and `git diff --name-only <merge-base>...HEAD` (merge base with the default branch) and put each count in its option's description.

### Ask: What should I review?
- Uncommitted changes (Recommended): staged and unstaged edits to tracked files against HEAD. Warning: new files never added to git are not reviewed (name them with the third option), and if there are no edits the audit says so and stops.
- This branch against main: commits since the branch left the default branch. Warning: work already on main is not reviewed.
- A file, folder or glob I name: you type one path next. Warning: only that path is read; callers elsewhere are not.
- The whole repository: every tracked file. Warning: only the slower depths fit, and a whole-repo run takes far longer than a diff review.

If the target is empty (no changes, no commits ahead), say so in one line and stop. For "A file, folder or glob I name", ask for the path in one plain line; turn a folder into `<folder>/**`, since `audit-panel` takes one path or glob per call.

For uncommitted changes, a branch or paths, ask:

### Ask: How deep? (changes, branch or paths)
- Review panel (Recommended): 2 to 4 reviewers on that target, merged into one verdict. Warning: it starts 2 to 4 agents, and the panel size comes from `economy.tier` in `.4ge-config.json`, not from this menu.
- Quick checks: typecheck, lint and tests. Warning: they run on the whole repo, not only the target, and catch only type, lint and test failures.

For the whole repository, ask:

### Ask: How deep? (whole repository)
- One domain audit (Recommended): one auditor goes deep on one area you pick next. Warning: the other areas are not looked at.
- Full audit: four domain auditors in parallel, then one merged verdict. Warning: the heaviest option, five agents and the longest run.
- Quick checks: typecheck, lint and tests. Warning: catches only type, lint and test failures.

For "One domain audit", ask:

### Ask: Which domain?
- Security (Recommended): secrets, supply chain, injection, MCP and Docker exposure. Warning: this does not replace the headless security review a gating verdict needs.
- Config: agents, hooks, commands and MCP setup. Warning: it reports drift and fixes nothing.
- Implementation: complexity, duplication, dead code and stale dependencies. Warning: it is a whole-repo sweep, not a diff review.
- Integration: contracts, service dependencies and failure modes. Warning: it reads code and runs no live services.

Route the answers:

| Target | Depth | Run |
|---|---|---|
| uncommitted changes | Review panel | `audit-panel` skill with no arguments |
| branch against main | Review panel | `audit-panel` skill with `<merge-base-sha>..<head-sha>` |
| named path | Review panel | `audit-panel` skill with the path or glob |
| any | Quick checks | the `quick` row |
| whole repository | One domain audit | Domain run for the picked domain |
| whole repository | Full audit | Full run |

## Domain run

Set `$DATE` to today as `YYYY-MM-DD`, and resolve `${CLAUDE_PLUGIN_ROOT}` to its absolute path before it goes into a prompt. Spawn one `opus-audit` agent with `model: "opus"` and `name: "audit-<domain>"`. Its prompt: "Read `${CLAUDE_PLUGIN_ROOT}/skills/audit-<domain>/SKILL.md` and follow it. Write your report to `_runs/audit/<domain>/<domain>-audit-$DATE.md` before you reply, then return a summary of at most 200 words." (`opus-audit` has no Skill tool, so it reads the skill by path.) Run the served-model gate from `/4ge:dfe` Step 4 on the lane before its report counts. Show the summary and the report path.

## Full run

1. Spawn four `opus-audit` agents in a SINGLE Agent tool block (parallel fan-out), one each for `security`, `integration`, `implementation` and `config`, each with `model: "opus"`, `name: "audit-<domain>"`, `run_in_background: true` and the Domain run prompt for its domain (same `$DATE` and resolved plugin path).
2. Wait for all four. Run the served-model gate from `/4ge:dfe` Step 4 on each lane. A missing, empty or blocked report is a coverage gap; name it.
3. Spawn `master-auditor` with `model: "opus"` and the four report paths in its prompt. It writes `_runs/audit/MASTER-VERDICT.md` and its checklist.

If `master-auditor` is not available, show the four domain reports without a merged verdict and say: "The merged verdict needs the master-auditor agent. It ships with the 4ge plugin — try `/plugin update` or `/reload-plugins`."

## Next steps

After the result, end with plain `Next:` lines. Put one runnable command on each line. Use only the lines that fit the result. Never end with a sign-off picker, and never ask the operator to approve the audit.

- A quick check failed: write `Next: /4ge:debug <the failed check and its first error>`.
- P0 or P1 findings: write `Next: /4ge:audit panel <the files you fixed>`. It reviews the fix after the fix.
- Findings to fix later: write `Next: /4ge:fix <one finding>` for each one. The next `/4ge:outhouse` run lists it.
- No failed check and no P0 or P1 finding: write `Next: /4ge:ship`. It opens the delivery menu.
