---
description: "Usage screen — plan bars, Fable/Mythos share vs the 50% cap, runway, where the week went (role, account, model), daily sparkline; plus rollups and the burn gate"
argument-hint: "[screen | blocks --active | daily | monthly | session | gate] [--breakdown] [--json] [--state path]"
paths: ["**"]
---

# /usage

Local, dependency-free usage analytics. Reads the cached plan windows plus Claude
Code transcripts on this machine (`~/.claude/projects/**/*.jsonl`, including nested
subagent transcripts), aggregates token usage, and prices it from the plugin's local
pricing config. No network, no external CLI — this replaced the external `ccusage`
dependency after it failed on a pre-dispatch burn gate.

## Step 1: Route the arguments

With no arguments, run the one-screen view in colour:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/usage.cjs" screen --color
```

Otherwise pass the user's arguments through:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/usage.cjs" $ARGUMENTS
```

Subcommands:

| Subcommand | What it shows |
|------------|---------------|
| `screen [--color\|--plain]` | One screen: PLAN bars (5h and week, with resets; the probe's per-model windows are not shown yet), SCARCE (Fable + Mythos share of the week's est. cost against the 50% weekly cap), RUNWAY (when the 5h window and the week run out at the active block's burn), WHO (week by role: lead, og, each lane, helpers, headless, unlabelled; by account when every session carries an account marker), DAYS sparkline, MODELS stacked bar. `--json` emits the screen model |
| `blocks [--active] [--limit N]` | Real plan 5h/weekly use plus local 5-hour billing blocks; `--active` = current block with burn rate + projection |
| `daily [--since YYYYMMDD] [--until YYYYMMDD]` | Per-day rollup (default: last 14 days) |
| `monthly` | Per-month rollup (full history scan — a few seconds) |
| `session [--limit N] [--all]` | Per-session rollup, newest activity first |
| `gate` | One compact line for dispatch decisions (the burn gate) |

Global flags: `--breakdown` (per-model rows), `--json` (machine output), and
`--state <path>` (plan-state override for `blocks` and `screen`). `screen` is plain
text unless `--color` is given; `NO_COLOR` and `--plain` force plain. From a linked
git worktree with no plan state of its own, `screen` reads the main checkout's
`_runs/os/usage-state.json` and says so; `blocks` keeps its cwd-only lookup.
Accounts show as the first 8 characters of the account id; to show names instead,
point `FORGE_USAGE_ACCOUNT_LABELS` at a local, untracked JSON file of
`{"<account id or its first 8 chars>": "<label>"}`. The plan-state path resolves
in this order: `--state`, `FORGE_USAGE_STATE`, then
`<CLAUDE_PROJECT_DIR or cwd>/_runs/os/usage-state.json`. The boot/HUD probe may use
a different working-directory fallback when `CLAUDE_PROJECT_DIR` is unset, so use
`--state` or `FORGE_USAGE_STATE` when the caller and probe have different roots.
This is a read-only local cache lookup. `/usage` never reads credential contents,
calls the usage API, or writes state; it only stats
`~/.claude/.credentials.json` so a cache from before the current login is marked
stale. Non-regular files and files reported larger than 64 KiB are rejected before
reading. Actual reads are capped at 64 KiB + 1 byte, rejecting contents over
64 KiB even when the reported size is zero or the file grows after the size check.
A producer-written null plan renders as `plan n/a` and retains valid windows.
An invalid individual window renders as `n/a`; a window whose reset has passed
or is exactly now renders as rolled over with current use unknown and has
`pct: null` in JSON.

## Step 2: Present the output

For `screen`: the colour screen is already on the operator's terminal in the Bash
output. Do NOT re-paste it into the reply (prose strips colour and duplicates it).
Reply with at most 3 lines: the one thing that matters most (scarce share near the
cap, a runway that ends before the reset, or a plan gap and its reason).

For every other subcommand, relay the table or gate line as-is (it is plain monospace). Then add, in one line
each where relevant:

- **Costs are estimates.** They are computed from
  `plugins/4ge/lib/data/model-pricing.json` (USD per Mtoken, longest-prefix match on
  model id) — pricing is config, operator-verifiable, overridable via the
  `FORGE_USAGE_PRICING` env var pointing at an alternate JSON. On a Max subscription
  these numbers are API-equivalent burn, not billed dollars.
- If the output carries an `unpriced models` or `pricing unreadable` warning,
  surface it prominently — token counts stay correct, costs are undercounted.

## Step 3: Exit-code handling

- Exit `0` — data readable (including "NO ACTIVE BLOCK": an idle rig is not an error).
- Exit `1` — bad arguments; show the usage help the bin printed.
- Exit `2` — transcripts unreadable. Say so plainly; do NOT fabricate usage numbers.
  This is the fail-visible contract the forge Phase 5 burn gate relies on.
