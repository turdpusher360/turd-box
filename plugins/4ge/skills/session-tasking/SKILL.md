---
name: session-tasking
description: >-
  Turn a broad "run everything relevant" intent into a decision surface (native
  AskUserQuestion pickers, back-to-back calls when one is not enough; the single-file
  HTML picker only when the operator asks for the page), execute the approved run list
  with contained no-spawn teammates, consolidate the deliverables
  under _runs/, and always end with next-step options. Use whenever the user wants to
  fan out work across many discrete items — commands to run, repo modules to scaffold,
  fixes to ship, content pieces to produce, migrations to apply — or says anything like
  "task this out", "run the sweep", "give me a picker", "yay or nay", "run list", "what
  are my options", "fan out", or pastes back a block starting with "RUN LIST". Also
  trigger when a work session has produced a pile of findings or candidate actions and
  the user needs a decision surface for what happens next, even if they never name this
  skill.
argument-hint: "[brainstorm | research | audit | reconcile | fix | build | land | sweep] [target] | (empty for menu)"
---

# Session Tasking

Large fan-outs fail in two ways: the agent decides *for* the user (bundles, skips,
silent scope cuts), or it dumps an unstructured wall of options into chat. This skill
fixes both with one loop:

**Inventory → Picker → Run list → Launch gate → Contained execution → Consolidated deliverables → Next bubbles**

The user stays the approver at every gate; the agent does all the enumeration,
rendering, and execution. Every cycle ends with a new decision surface — the
"next-prompt bubbles" — so momentum never dies at a wall of files.

Origin: the operator's Claude Desktop (Cowork) custom skill (2026-07-25), ported into
4ge on 2026-09-22. The loop is unchanged; the rig defaults below are what changed.

## Rig defaults (4ge)

These bind every phase. They restate standing rig rules so a session following this
skill never has to choose between the skill and the rig.

- **Delivery rule (HARD):** in conversation, a decision gate is delivered as a native
  AskUserQuestion picker — options mapped 1:1, recommended option first, rationale in
  prose before the call — and nothing on the menu executes before the operator's
  ruling. AskUserQuestion carries up to 4 questions × 4 options with `multiSelect`, so
  a run list of ≤ 16 plain items fits in one call when it forms at most four groups;
  more groups or a longer list go out as back-to-back calls. Text menus and `> _`
  prompts are never the interactive surface.
- **HTML picker only on request (HARD).** Never render or hand over `picker.html` unless
  the operator asks for the page itself: a terminal session cannot open it, and a
  picker must come in the format the live surface can use. Row count and per-item
  context never route to the page. When the operator does ask, it is a disposable
  per-run artifact at `<run-root>/picker.html`, labeled temporary, and the recorded
  exception to the operator-facing surface reuse gate (AGENTS.md): Forge HQ stays the
  canonical estate surface; this page is a one-run decision form, never a site or
  dashboard.
- **Run root:** `_runs/<YYYY-MM-DD>/session-tasking-<NN>/` (gitignored, disk-first).
  Never `runs/` at the repo root, never inside a tracked tree.
- **Teammates are approved agent types only** — the ones with a
  `.claude/agents/<name>.md` (hook-enforced on Agent-tool dispatches, script-enforced on
  a Workflow wave): `sonnet-execute` (writes code/files),
  `sonnet-research` (research → `_runs/` report), `opus-review` (review judgment;
  read-only by its prompt, not by its tools).
  Harness pseudo-types (the built-in explorer, planner, etc.) are denied by
  `enforce-approved-agents.cjs`. Nested fan-out is unavailable to any teammate on this
  rig: an Agent-tool teammate cannot spawn, and none of the three types has an Agent,
  Task or Workflow tool in its `tools:` list (a test holds that). Live Workflow lanes
  were served none either (CC 2.1.326). The contract's no-spawn ban is the second
  layer, not the only guard. The dispatch checks are wired to the Agent tool, most of
  them to the Task tool as well, so a Workflow wave passes none of them: among them the
  approved-type hook, the process cap, the model-required check and the rig-mode gate.
  The one guard that also matches the Workflow tool, `sonnet-overflow-guard.cjs`, reads
  only the script text; no wired hook reads the bundles in `args`.
  The wave script holds what a script can: the three types, an exact model list, the
  effort levels, the spawn-ban sentence and at most 16 teammates at once. The lead
  holds the rest. Before a Workflow wave, print the `[rig-mode]` line again: it is
  the first line that `formatRigModeBrief()` in `lib/os/services/rig-mode-brief.cjs`
  returns, it uses the gate's own resolver, and it names the helper policy the gate
  enforces even when the mode file says another. The copy printed at session start can
  be gone after a compact or older than `_runs/os/rig-mode.json`, so do not rely on
  it. Send the wave through the Workflow tool only when the fresh line reads
  `helpers: open` and `usage ceiling: none`. In every other case (another policy, a
  ceiling, no mode file, a line that cannot be printed), dispatch the wave through the
  Agent tool instead, so those gates decide. Print it right before the call: a wave
  that has started is not checked again when the mode changes. The line's other fields
  (`one item at a time`) do not decide the path. From the repo root:

  ```
  node -e "console.log(require('./lib/os/services/rig-mode-brief.cjs').formatRigModeBrief().lines[0])"
  ```

- **Budget:** ≤ 16 concurrent teammates (the process cap, `AGENT_CAP` in
  `.claude/hooks/process-cap-gate.cjs`, named by operator pick row S791.lead-3d70b93a.6 (G2): the same number as the
  operator's 16-process-tree ceiling of 2026-09-28 but a separate counter (in-process
  helpers count here, not toward the trees); it replaced the cap of 8 set 2026-09-22), ≤ 1 heavy gate. Run
  the `/4ge:usage` pre-dispatch gate before the first wave and state the window. The 16
  counts every helper already running (the lead is not counted), not one wave
  (`/4ge:ps` lists them): the process cap defers an Agent-tool spawn when 16 helpers have
  a fresh heartbeat or the box is under memory, I/O, CPU or GPU-memory pressure, and a
  Workflow wave is not deferred. So set `maxConcurrent` to what is left of 16
  before the call, and hold the wave when nothing is left or memory is short. The
  Workflow tool also has its own concurrency gate (read from the 2.1.332 bundle as `min(16, max(2, n - 2))`, where n is not confirmed to be the core count; `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` overrides it).
- **Model and effort are selected per lane, never blind-inherited.** The operator picks
  the model and the effort at the launch gate, and every Workflow `agent()` call and
  every Agent call carries `model:`. Record two model fields per lane at launch: the
  dispatch selector (on the Workflow path always a full id from the wave script's model
  list; on the Agent-tool fallback a family alias such as `opus`, because that tool
  takes family aliases only) and the canonical id expected in the transcript's
  `message.model` (for `opus` one of `claude-opus-5-5` and `claude-opus-5-6`: the one
  that the alias is pinned to, or that it was last served as, in this session). An
  alias whose canonical id you cannot name is
  UNVERIFIED before launch: an Agent-tool `opus` alias was served `claude-opus-5` on
  this rig (2026-09-22). A Workflow lane takes the operator's effort pick as its
  per-call `effort` argument: on CC 2.1.326 that argument was sent with the lane's
  requests even though the agent type pins another effort (seen on four lanes of two
  agent types, each asked for an effort its type does not pin). The Agent-tool fallback
  is different: there the approved agent's `effort:` frontmatter pin won over the Agent
  tool's per-call `effort` (same version, same type), so the launch
  gate names the pinned effort for each lane and a lane that needs
  another effort waits for the operator to change the pin. When the
  lane stops, verify the served model on THAT lane's own transcript.
  For a Workflow lane that is `subagents/workflows/<run id>/agent-<agent id>.jsonl`
  under the session's transcript folder; the `started` records of the `journal.jsonl`
  beside it map each bundle label to its agent id (seen on CC 2.1.326). For an
  Agent-tool lane it is the `agent_transcript_path` the SubagentStop payload names
  (`subagents/agent-<id>.jsonl` under the session directory). On either transcript:
  parse only `type: "assistant"` records, ignore `message.model ===
  "<synthetic>"` (runtime-injected records), strip a trailing `[…]` context suffix,
  require at least one non-synthetic record, and require every remaining record to
  equal the canonical expected id. Those are the rules
  `scripts/checks/model-identity-drift.cjs` applies to top-level sessions; it cannot
  bind an Agent lane to its transcript, so the lead applies them per lane. Check effort
  on the same transcript: each `type: "assistant"` record carries an `effort` field
  (seen on CC 2.1.326), and every non-synthetic record must equal the effort the launch
  gate named for that lane. Report a lane whose records show another effort as an
  effort mismatch beside its result; never accept it silently. Where the field is
  absent, cite the configured effort as requested, never as served. A model mismatch, a
  transcript with no non-synthetic record, an unknown selector-to-id mapping, or a lane
  whose transcript cannot be located is reported as UNVERIFIED and that lane stops —
  never silently substitute, never accept the lane's own claim.
- **Stage-only = the charter gates.** Publish, deploy, DNS, money, visibility,
  credentials and persistent system/tool changes stay per-action operator-gated no
  matter what the run list says. A checked box is not that word.
- **Steer before serving.** The operator will approve the slate as served. Tags are the
  lead's ruling: pre-check only what you would defend running, and never use the picker
  to offload an unresolved judgment call.

## Run types

A run type names what the fan-out is for. It picks the inventory Phase 1 reads and the
default teammate; the loop itself never changes. `$ARGUMENTS` is `<run type> [target]`,
or empty.

| run type | rows are | routes through | default teammate |
|---|---|---|---|
| `brainstorm` | open questions or ideas, one per row; each returns approaches with their trade-offs | `plan-architecture`, `/4ge:design` | `opus-review` |
| `research` | questions that need sources | `research-single`, `research-multi` | `sonnet-research` |
| `audit` | audit domains over the target | `audit-security`, `audit-config`, `audit-implementation`, `audit-integration` | `opus-review` |
| `reconcile` | drift items: handoffs against the backlog, stale run folders, mirrors that disagree | `/4ge:outhouse`, `/4ge:lint` | `sonnet-execute` |
| `fix` | audit or DFE findings (P0-1, P1-4…) and `/4ge:fix` collector items, with effort tags; staged patches and checklists, never live deploys | `/4ge:fix`, `debug-investigate`, and the fix skill for the row's domain | `sonnet-execute` |
| `build` | things to make: modules, endpoints, migrations, tests, content pieces; code is typecheck-verified in a worktree, content is staged as drafts | `implement-feature`, `write-test` | `sonnet-execute` |
| `land` | branches and pull requests that are ready; each row is prepared to its gate and carries `warn: owner-gated` | `run-test`, `review-project`, `/4ge:ship`, `/4ge:pr` | `sonnet-execute` |
| `sweep` | every runnable `/4ge:*` command and plugin skill, grouped by plugin; warn on missing connectors and dupes | `/4ge:help` | `sonnet-research` |

Rules for every run type:

- **Route, never reimplement.** A row's `id` is an existing command, skill, file or
  finding id. The run type decides which inventory to read; the routed command or skill
  decides how an item is done. The default teammate is a default: match the type to the
  item (Phase 3) when a row needs another.
- **A command that starts its own agents is lead-run.** `/4ge:audit`, `/4ge:dfe` and
  `/4ge:reconcile` dispatch agents, and a teammate cannot. The lead runs such a command
  itself, before the fan-out or between waves, and its findings become rows. It is
  never a teammate's row. A teammate's audit row routes through the `audit-*` skills.
- **`<run type> [target]` goes straight to Phase 0** with that inventory. The target
  narrows it: a path, a plugin, a report, a branch pattern. A first word that is not a
  run type is a target with no run type: say so in one line and treat the call as bare,
  with the menu's counts narrowed to that target.
- **A pasted `RUN LIST` skips the menu** and goes to Phase 2.5. So does a request that
  already states the fan-out ("fix everything in this audit", a pile of findings in the
  conversation): name the run type that fits in one line and start at Phase 0.
- **The menu shows only on a bare call:** no arguments and no stated fan-out.

### Bare call: the fitted menu

Do not guess a run type and do not inventory everything. First count what is open for
each run type from what the project really has, with cheap reads and no teammates:
findings in the newest audit and DFE reports, `/4ge:fix` collector items, branches
ahead of the default branch and open pull requests, open items and unanswered questions
in the latest handoff, files changed since the last audit. Print every run type as
a plain list, best fit first, each with its count and its typed form
(`/4ge:session-tasking fix <target>`). A count you could not read is `not read`, never 0.

Then one AskUserQuestion per round:

```text
question: "What kind of run?"
header: "Run type"
options:
- <best fit> (Recommended): what its rows would be and how many are open. Warning: <what the run costs or where it stops>.
- <second fit>: same shape.
- <third fit>: same shape.
- More run types: show the next three. Warning: nothing runs until a run type is picked.
```

"More run types" serves the next three by fit in the same shape; the last round shows
what is left with no "More" option. Every option carries a `Warning:` that names what
the run spends or where it stops: teammates started, files edited in a worktree, the
gate it ends at. After the pick, continue at Phase 0 exactly as if the operator had
typed `<run type>`. The menu is a router, not a second path: ask nothing else before
the inventory.

## Phase 0 — Is this actually a fan-out?

| items | surface |
|---|---|
| < 5 | one AskUserQuestion (`multiSelect`), no ceremony |
| 5–16 | AskUserQuestion, 2 to 4 options per question, grouped by theme |
| > 16 | back-to-back AskUserQuestion calls, 4 questions each, grouped by theme |

A call holds at most four questions, one per group, so 5–16 items fit in one call only
when they form at most four groups; more groups take a second call.

Per-item context rides in each option's description (its `warn` text) and in the
prose before the call. Before serving a long slate, vet it: rows you checked and would
not defend running (`na`, dupes) are listed in the prose as "dropped after checking",
one line each with the reason, so the operator keeps the veto without a wall of
options. The HTML picker is never chosen by size (Rig defaults).

Skip the loop entirely when the request is one decision, not a fan-out.

## Phase 1 — Inventory

Enumerate the FULL decision space for the domain. One row per atomic item. Do not
pre-bundle items into packs — bundling steals the user's per-item veto, and users
notice. (Bundles come later, at execution, where they're an efficiency choice — not at
decision time, where they're a control choice.)

Each row:

| field | meaning |
|---|---|
| `group` | section header (plugin, module family, fix tier, content pillar) |
| `id` | exact runnable identifier (`/4ge:skill`, `src/tools/foo.ts`, `P0-3`) — no `;`, CR or LF (paste-back delimiters) |
| `desc` | one line, ≤ 12 words, what running it produces |
| `tag` | `yes` (recommended — pre-checked), `maybe`, `na` (unlikely, still listed) |
| `warn` | optional: dependency gaps, dupes, "needs X connector", "runs as agent", "owner-gated"; starts with the runtime when the row is another CLI's (see *Runtime*) |

Tag honestly from real project context, not vibes. Duplicates get listed and marked
`na` + `dupe` rather than silently dropped — the user decides what's redundant. If an
item can't run well (missing connector, no data), that's a `warn`, not an exclusion.
An item that ends at a charter gate (publish, deploy, DNS, money, visibility) carries
`warn: owner-gated` so the box means "prepare to the gate", not "do it".

**Runtime.** Every row has one runtime: `claude` (a teammate of this session, the
default) or the name of another agent CLI the project routes work to (on this rig
`codex` or `agy`). The row keeps its five fields. A row for another CLI starts its
`warn` with the runtime and the word lane (`codex lane`, `agy lane`), so the operator
sees it in the picker; a row without those lead words is `claude`. Choose the runtime
by the project's routing rules, not by convenience, and never move a row to another
runtime after the operator has approved the list.

## Phase 2 — The picker

Write the rows to `<run-root>/rows.json` (`[[group, id, desc, tag, warn?], …]`) as the
run's record, whichever surface serves them.

**Native (default, every surface).** Serve the rows as AskUserQuestion calls, one
question per group, `multiSelect` for a run list, `yes` rows first and marked
"(Recommended)", each option's description carrying its `warn`. A question takes 2 to 4
options, so every group holds 2 to 4 rows: merge a one-row group into its nearest
group, then split any group above four as evenly as it goes (five rows are 3 and 2,
never 4 and 1). A call holds at most 4 questions: more than four groups go in a second
call. A slate of one row is one question with two options: run it, or skip it.
Plain-English labels; the runnable `id` stays in `rows.json`, not in the option
text. Record what was served and the operator's verbatim answers in
`<run-root>/SERVED-PICKER.md`. The native answers are the run list; no paste-back step
follows.

**HTML page (only when the operator asks for it).** Render the page with the shipped
renderer — never by hand-substituting the placeholders, because `__DATA__` lands inside
a `<script>` block and a row containing `</script>` or a line terminator would break the
page:

```
node <skill-dir>/assets/render-picker.cjs --title "<title>" --subtitle "<subtitle>" \
  --rows <run-root>/rows.json --out <run-root>/picker.html
```

The renderer HTML-escapes the title/subtitle, JS-escapes the data literal, validates
tags, and rejects ids carrying paste-back delimiters. Then deliver the file through
whatever file/artifact delivery tool the live session actually exposes — probe the
tool surface first; tool names differ across Claude Code, Desktop and Cowork and
old names are not proof of availability. If no delivery tool is present, give the
local path and say `delivery unverified`. Never use localStorage/sessionStorage in the
page — in-memory state only; those APIs fail in sandboxed artifact iframes.

The template provides: search, filter chips (All / Relevant / Maybe / Unlikely /
Selected), per-section select all/none, pre-checked `yes` rows, live selected count,
and a **Generate run list** button that emits the paste-back block. Don't reinvent it;
consistency is what makes the paste-back parseable.

Paste-back grammar — two forms, parse both:

```
RUN LIST — approved (N run / M skipped)
RUN (N):
/item-id
/item-id [optional freeform args]
```

```
RUN LIST: /item-id; /item-id [args]; /item-id
```

The **Copy one-line** button emits the second form. Phone/Termius operators paste that
one: Termius splits a multi-line paste into separate prompts, and the first line alone
("RUN LIST — approved …") carries no items. When the clipboard is blocked (sandboxed
iframe, denied permission) the page says so and leaves the text selected for a manual
copy.

Tell the user explicitly: check what runs, hit Generate, paste it back. Pasted slash
commands are inert text — nothing executes until they paste and you act.

## Phase 2.5 — Launch gate (one call, then no re-prompting)

On the native answers (or, for the HTML page, the paste-back): parse, echo the count,
then one AskUserQuestion that carries every launch decision at once — the model per
lane (operator picks an exact id from the wave script's model list, recommended first;
a scarce-tier model is the operator's explicit ask and goes into the bundle as
`scarceTierAsk`), the effort per lane (operator picks; on the Agent-tool fallback it
is the approved agent's `effort:` pin, stated), the concurrency (`maxConcurrent`,
required: what is left of 16, see Budget), the announced budget "N items → K teammates
in W waves", and the count of rows that go out as TASK files for another CLI's lanes.
The call keeps the picker limits: each question holds 2 to 4 options, and the call
holds at most 4 questions. An effort question offers four levels as options, the
type's pinned effort first; the operator types the fifth level through "Other". When
the call would need more than 4 questions, ask one model pick and one effort pick per
teammate type, or one of each for the whole wave when that is still too many, and list
in each question the lanes that share its pick.
Run `/4ge:usage` before serving it and put the window in the prose. This is the only
ceremony between the run list and execution: once the answer is in, the run is
Tab-driven — no pickers for routine steps inside an already-decided flow.

## Phase 3 — Contained execution

Non-negotiables, learned the hard way:

1. **Announce the agent budget before launching.** "N items → K teammates in W waves,
   worst case K agents total." Users who have watched a runaway fan-out (91 agents)
   need the number up front, and they may cut it — respect the cut immediately by
   consolidating items into themed bundles (4–6 items per teammate, run sequentially
   inside one context).
2. **Default shape:** themed bundles, ≤ 16 teammates concurrent, waves ordered by
   dependency (recon → strategy → execution; strategy outputs feed execution bundles
   through the lead's run root — written there directly by checkout-sharing teammates,
   harvested first from isolated lanes, see *Worktree lanes* below). Every bundle that
   edits tracked files runs with `isolation: "worktree"` (the contract's rule); bundles
   whose file ownership overlaps are additionally made disjoint or serialized before
   dispatch.
3. **Every teammate carries the contract** in `references/teammate-contract.md`:
   no-spawn hard ban (no Agent/Task/Workflow calls), stage-only, no fabrication
   (estimates labeled, gaps stated), never wait for user input (log assumptions), write
   deliverables to `<run-root>/<item-slug>/` under the lane's own checkout root, return
   a short summary + absolute file paths + the worktree root + branch + assumptions +
   pending approvals — never the full deliverable as chat text.
4. **Match the type to the item:** `sonnet-research` for research, `opus-review` for
   judgment (read-only), `sonnet-execute` with the prompt ban for anything that writes.
5. If an item's skill/tool expects interactive approval, the teammate prepares
   everything **up to the gate and stops**, documenting exactly what approval is
   pending. Approval gates belong to the user, always.
6. Deliverable basenames never start with `REPORT`, `SUMMARY`, `FINDINGS` or `ANALYSIS`
   (subagent Write refusal class); `00-INDEX.md` and `<item-slug>.md` are safe.
7. Monitor productive work to completion. Investigate a concrete stall (transcript
   silent, runaway consumption) — never launch a duplicate lane, never invent a spend or
   time cutoff the operator did not set.

### Dispatch: one Workflow call per wave

Claude rows run through the Workflow tool. This skill's instructions are the opt-in
that tool requires; the operator's launch-gate answer is the go.

1. Assemble each bundle's prompt from `references/teammate-contract.md`.
2. Read `references/wave-workflow.md` and pass the text of its fenced script, unchanged,
   as the Workflow tool's `script`, with the wave as `args`:
   `{ wave, maxConcurrent, bundles: [{ label, agentType, model, effort, isolation, prompt, scarceTierAsk? }] }`.
   `maxConcurrent` is required and has no default: set it to what is left of 16
   (Budget).
3. The script refuses the whole wave before any teammate starts when a bundle's
   `model` is not on the script's exact list (an alias, `inherit`, a banned or mistyped
   id), when a scarce-tier model comes without `scarceTierAsk`, when `effort` is
   missing, when the agent type is outside the three approved ones, when the prompt
   lacks the contract's spawn ban, or when `maxConcurrent` is missing or is not a whole
   number from 1 to 16. Fix the args. Never answer a refusal with a hand-written script.
4. It returns one entry per bundle: `returned` with the teammate's summary, output
   paths, worktree, branch, assumptions and pending approvals, or `failed` with the
   reason. Report a failed lane as failed: no silent retry, no duplicate lane. A bundle
   whose isolated worktree could not be made stays failed; never run it again without
   isolation. Stop and take it to the operator.
5. One call is one wave. Between waves the lead harvests (see *Worktree lanes*),
   verifies each lane's served model and effort, and only then builds the next wave's
   args.
6. The Workflow harness can relay the operator's latest typed message, word for word,
   to the teammates of a wave, and it ranks that message above the bundle prompt
   (seen on two of three runs, CC 2.1.326). Before every call, read that message as
   a teammate would. When it is not this run's request, or it holds text a teammate
   must not see or act on, dispatch the wave through the Agent tool instead and say so.

If the session has no Workflow tool, or a rig default sends the wave to the Agent tool,
dispatch each bundle with the Agent tool instead (`subagent_type`, `model`, the same
prompt, `isolation: "worktree"` when the bundle edits tracked files) and say so at the
launch gate. The Agent-tool fallback takes the bare type.

### External lanes (rows for another CLI)

A row whose runtime is not `claude` never goes to a teammate or into the wave script.
Write `<run-root>/<item-slug>/TASK.md` for it: the goal in one line, the inputs as
absolute paths, the boundaries (stage-only, the charter gates, the files it may touch),
the deliverable path under the run root, and the line that marks it done. Hand the TASK
files to whoever launches that CLI's lanes (the lead on a multi-session rig, otherwise
the operator); this skill starts no external lane. List each one in `00-INDEX.md` with
its runtime and state, and check a finished report at its source before it counts.

### Worktree lanes (`isolation: "worktree"`)

An isolated lane does not see the lead's tree, and the lead's tree does not see the
lane's output. Both facts are harness behaviour on this rig, so the procedure is
mandatory whenever a bundle is isolated:

- **Frozen ref before wave 1.** Harness worktrees (under `.claude/worktrees/`; `git
  worktree list` is the truth) branch from `origin/<default-branch>`, not the session
  HEAD — this repo sets no `worktree.baseRef`. Resolve the default ref
  (`git symbolic-ref refs/remotes/origin/HEAD`; `origin/main` here), record its SHA
  (`git rev-parse <ref>`) as the frozen ref and the lead's HEAD in `00-INDEX.md`. If a lane needs unpushed work, push the lane branch
  first (when the packet covers it) or hand the lane the diff as a file; never assume it
  sees uncommitted or unpushed changes.
- **Lane-local artifacts.** `_runs/` is gitignored and no `.worktreeinclude` copies it,
  and worktree enforcement refuses main-checkout writes from an isolated lane. The
  teammate therefore writes `<run-root>/<item-slug>/` under ITS OWN worktree root (same
  relative path) and reports the absolute path plus its branch name. Prior-wave inputs
  are given as absolute paths into the lead's run root, read-only; a refused read is
  reported, not worked around.
- **Harvest before anything depends on it.** When the lane stops: copy
  `<lane-worktree>/_runs/<date>/session-tasking-<NN>/<item-slug>/` into the lead's run
  root. For code lanes: inventory the lane with `git -C <lane-worktree> status
  --porcelain=v2 --untracked-files=all`; the teammate has staged every new or changed
  file by explicit path (uncommitted), and any intended file still untracked is copied
  by hand; then `git -C <lane-worktree> diff --binary <frozen-sha> -- <owned-paths>` →
  `<run-root>/<item-slug>/lane.patch` (`--binary` keeps binary payloads;
  `<owned-paths>` = the bundle's file ownership) and `git apply --check <lane.patch>`
  in the lead's worktree BEFORE any teardown. Note the branch. A lane whose inventory
  is not fully covered by the patch plus copies stays dirty: retain it, ledger it,
  never force-remove it. A dependent wave launches only after its inputs sit in the
  lead's run root.
- **Integrate in the lead's revision container.** Patches apply to the run's lane
  branch in the lead's worktree, where tsc + vitest run and, for Claude-written gate and guard code, the Sonnet 5.5 read-only audit applies (Codex only for the task class `docs/agent-reference/forge-operation-reference.md#model-roles-and-review-hard-lines` names)
  before any signed commit — never onto `main` directly.
- **Retain, then clean.** Keep a lane worktree until (1) its inventory is proven covered by the
  patch plus copies, (2) the patch passes `git apply --check` in the lead's revision
  container, and (3) it is actually applied there and the applied tree verified (status,
  typecheck, tests). Only then remove the exact resolved lane path through the OS that
  owns its registration with `git worktree remove --force <lane-path>` — a stage-only
  lane is dirty by design, so plain `remove` refuses it, and force is authorised only by
  steps 1–3; missing coverage, application, ownership proof or authority = retain +
  ledger. Ownership:
  `git worktree list --porcelain` shows the registered gitdir string; a WSL-form path
  (`/mnt/<drive>/…`) is removed from WSL, a Windows-form path (`<Drive>:/…`) from Windows (the
  AGENTS.md lens-partition rule) — never `git worktree prune`. If ownership cannot be
  proven, retain the worktree and ledger it. Delete the branch once integrated, and
  list every surviving worktree, branch and patch in the run's Open Resources ledger —
  the successor inherits closure debt explicitly.

## Phase 4 — Consolidation

When all waves return: write `<run-root>/00-INDEX.md` — grouped by theme, one line per
deliverable with its runtime, plus a **"Decisions only you can make"** section (the
unresolved forks, approval gates, and owner-only actions surfaced by the run) and an
**Open Resources** ledger (lane worktrees, branches, patches; "none" when no lane was
isolated). Zip the run root. Deliver:
index + zip. A visual readback of a large run goes through Forge HQ (the canonical
operator surface); a standalone dashboard page needs the same recorded exception as
the picker and the same temporary label. The user's summary in chat is 3–6 sentences
of what changed their picture — not a recap of every file.

Durable outcomes leave the run root: decisions and dead-ends go to
`_runs/.decisions.jsonl` / `_runs/.constraints.jsonl` (`/4ge:decide`,
`/4ge:constraint`); one `memory_store` per run for facts that outlive the session.
Session state never goes to memory.

## Phase 5 — Next bubbles (never skip)

The run always surfaces follow-on choices. Convert them into the next decision
surface instead of prose suggestions:

- **≤ 4 clear options** → AskUserQuestion, one line each, recommended first.
- **More, or options needing context** → back-to-back AskUserQuestion calls titled
  "Next moves", where each option is a runnable next step (fix to apply, module to
  build, decision to make) with the same tag/warn treatment. The HTML template serves
  them only when the operator asks for the page.
- **Already decided and linear** → no picker. End on one crisp `Next: <exact action>`
  line so the suggestion chip mirrors it (Tab = approve).

This is the Lovable-style loop: deliverable → bubbles → new run list → repeat. A
session using this skill should never end on "let me know if you want anything else."

## Failure modes to avoid

- Bundling at decision time. (Control theft — the original sin this skill exists to fix.)
- Launching without announcing the agent count. (Budget trust.)
- Letting a teammate answer with the deliverable pasted into chat. (Files, always.)
- Fabricated metrics anywhere in the corpus. (One invented number poisons trust in
  all 120 real ones.)
- Ending without bubbles. (The wall of files is where momentum goes to die.)
- Re-prompting inside a decided run. (The launch gate is the one call; after it, Tab.)
- Ratification pickers. The picker chooses what runs; it never asks the operator to
  sign off on what already ran — report results, surface real forks only.
- Hand-substituting `__DATA__`, a `runs/` directory at the repo root, or an HTML
  picker presented as a new surface.
- Rendering or handing over `picker.html` when the operator did not ask for the page.
  (A terminal cannot open it; the run list goes out as native pickers.)
- Launching a dependent wave on artifacts still inside an isolated lane's worktree, or
  removing that worktree before the harvest.
- A hand-written wave script, or a failed lane left out of the index.
- Sending another CLI's row to a Claude teammate because it was convenient.
