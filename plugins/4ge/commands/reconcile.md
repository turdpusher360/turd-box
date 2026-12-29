---
description: "Fold handoffs since the last reconcile into BACKLOG.md — re-surface gold mines, flag drift, archive stale _runs/, regenerate INDEX.md. Stops at its first step, and writes nothing, when BACKLOG.md is a frozen snapshot, unless the repo lists live sources: then it runs a read-only digest and writes proposals only. Run every 5 sessions or on pivot/release."
argument-hint: "[repo-path] (defaults to cwd)"
paths: ["plugins/4ge/**", "_runs/**", "BACKLOG.md", ".4ge/reconcile-sources.json"]
---

## /reconcile — Tasking Reconciliation

The periodic *fold* step that makes the portfolio's record-keeping reconcile-heavy instead of
write-only. Folds every handoff written since the last reconcile into the single, deletable,
current-state `BACKLOG.md` so:

- **Gold mines cannot rot** — every cycle re-reads and re-ranks dormant built/spec'd value.
- **Redundancy cannot recur** — the reconciled current-state lands, so the next session does
  not rediscover the same state.
- **Drift is caught the cycle it happens** — lane start/stop transitions are matched to
  `.decisions.jsonl`; unmatched ones are flagged (advisory).

`$ARGUMENTS` is an optional repo path. Empty → reconcile the current repo (cwd).
`/reconcile /absolute/path/to/sibling-repo` → reconcile a sibling repo.

**A frozen `BACKLOG.md` stops the run.** When the marker line of `BACKLOG.md` also holds
`Frozen snapshot, not the live backlog`, Step 1 of the skill prints `FROZEN: stop (Step 4)`
and the run ends there. It reports where the file's header says current work lives. It
dispatches no agent, archives nothing, regenerates no index and stores no memory.

**A frozen `BACKLOG.md` beside a source list takes the live charter.** When the repo also has
`.4ge/reconcile-sources.json`, Step 1 prints `LIVE SOURCES` as well, and the skill runs its
Step 2L instead of stopping: a read-only digest of the listed sources (census ledger,
`TASKING.md`, `OPERATOR-QUEUE.md`, decisions log, commits), one fold agent that writes
proposals only, and ledger edits through `ledger-apply.cjs` alone, dry first. `BACKLOG.md`
stays as it is.

**Read `${CLAUDE_PLUGIN_ROOT}/skills/reconcile/SKILL.md` in full and follow it** with the parsed
repo path. Reach the skill by this path only: it sets `disable-model-invocation: true`, so the
Skill tool cannot start it, and `4ge:reconcile` resolves back to this command. The Read tool
returns that file raw, and its shell blocks take the repo from a positional parameter that is
empty here: in each block, set `REPO` to the parsed repo path, or to the current directory when
no path was given. The skill is a thin orchestrator:
it locates the reconcile inputs, dispatches an `opus-audit`-class agent (`model: opus`) to do
the fold in a fresh context, then archives stale `_runs/sNNN/` dirs (older than the last 10
sessions, after live gold mines are extracted), regenerates `_runs/INDEX.md`, and
`memory_store`s a one-line summary.

Do not output intermediate text before the first output the skill file prescribes.

### When to run

- Every 5 sessions per active repo, OR
- on any launch / release / pivot, OR
- on any `.decisions.jsonl` entry tagged `pivot`/`park`/`kill`/`defer`, OR
- when the On-Startup handoff read or the `handoff-record-check.cjs` commit advisory reports
  the latest handoff is ≥5 sessions ahead of `BACKLOG.md`'s "reconciled as of S<N>" marker.
