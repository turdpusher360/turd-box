---
name: cc-update
description: "Update cc, cc upgrade, new version, version audit, claude code update, CC upgraded, harness update. Use when Claude Code has been updated to a new version and the codebase needs to be audited for impact."
tools: Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

# /cc-update — CC Version Audit Workflow

8-phase workflow for auditing Claude Code upgrades and keeping `harness-internals.md` current. The audit is not done until its Phase 8 PR has merged.

Run after any CC version bump to detect breaking changes, stale refs, and new capabilities.

## Parse $ARGUMENTS

| Pattern | Action |
|---------|--------|
| `--from <ver>` | Override "previous version" instead of reading from memory/harness-internals.md |
| `--dry-run` | Run all detection phases but skip writes and commits |
| (empty) | Full 8-phase audit (Phase 8 LAND is required) |

---

## Phase 1: DETECT

Capture the current installed version:

```bash
claude --version
```

Determine the previous version from two sources (first wins):

1. Search memory: `memory_search query="CC version harness-internals" limit=3`
2. Read the version stamp at the top of `docs/harness-internals.md` — on this rig it is the sentence `Installed runtime (session-verified, stamp-only …): vX.Y.Z (YYYY-MM-DD, S-label …)` inside the header paragraph; the separate "Changelog overlay current to" floor and the deep-mechanics source floor are NOT the installed version — do not confuse them.

Compute the delta:
- If current == previous: report "No version change detected. Nothing to do." and stop.
- If current > previous: proceed to Phase 2 with `PREV_VER` and `NEW_VER` set.

---

## Phase 2: RESEARCH

Primary source on this rig: Claude Code's own changelog cache `~/.claude/cache/changelog.md` — read every `## <ver>` section between `NEW_VER` and `PREV_VER` end-to-end (not every version number is published, e.g. .242/.244/.249/.253–.256 at the .257 ingest and .313 at the .314 ingest; some, e.g. 2.1.243, exist only in the changelog and not as a GitHub release). The cache is refreshed at the first session start on the new version, so check its `## NEW_VER` heading and mtime before calling a section missing. Use the GitHub Releases API only for versions the cache lacks; `gh api` is an `ask` rule in this rig's user settings, so in auto/headless lanes use `curl https://api.github.com/repos/anthropics/claude-code/releases` instead. Then, for cross-check, fetch official release notes for every version between `PREV_VER` and `NEW_VER` (inclusive of new):

```bash
gh api repos/anthropics/claude-code/releases --jq '.[].tag_name' 2>/dev/null | head -10
```

For each new release tag, fetch its body:

```bash
gh api repos/anthropics/claude-code/releases/tags/<TAG> --jq '.body' 2>/dev/null
```

Also search memory for prior CC version context and known issues:

```
memory_search query="harness hooks permission cascade" limit=5
memory_search query="agent frontmatter fields effort model" limit=5
```

Compile a **Delta Summary** covering these feature categories (mark each as NEW / CHANGED / REMOVED / NO CHANGE):

| Category | Status | Notes |
|----------|--------|-------|
| Hook events (new/removed hookable events) | | |
| Agent frontmatter fields (new keys, new defaults) | | |
| hookSpecificOutput capabilities (new output fields) | | |
| Permission cascade changes | | |
| New env vars or settings.json keys | | |
| New effort levels or default changes | | |
| Deprecated / removed commands or tools | | |
| Auto-compact algorithm changes | | |
| Subagent budget or turn limit changes | | |
| MCP protocol changes | | |
| GrowthBook / feature flag changes | | |
| Security or permission model changes | | |

---

## Phase 3: IMPACT SCAN

Scan the codebase for stale references introduced by the version delta.

### 3a. Keybinding and command refs

```bash
# Check for removed/renamed CLI commands or flags in hook files and skills
# NOTE (2.1.257): `claude agents` is the BACKGROUND-session manager, not an agent-definition
# lister — the definition listing plane is the in-session available-agent roster; `claude plugin validate <dir>`
# (2.1.233+) validates plugin manifests and bare .claude/skills frontmatter.
grep -rn --include='*.cjs' --include='*.md' \
  -E 'claude (agents|update|powerup|fork|batch|loop)' \
  .claude/ plugins/ 2>/dev/null | head -20
```

### 3b. settings.json keys

```bash
# Compare known settings keys against current settings.json
cat .claude/settings.json 2>/dev/null
```

Check release notes for any deprecated or newly required keys. Flag mismatches.

### 3c. Agent frontmatter fields

```bash
# Scan all agent .md files for frontmatter
grep -rn --include='*.md' -E '^(model|effort|tools|isolation|maxTurns|memory|disable-model-invocation):' \
  .claude/agents/ plugins/4ge/skills/ 2>/dev/null | head -40
```

Cross-reference against release notes for new fields like `keep-coding-instructions`, `initialPrompt`, `sessionTitle`, or changed defaults. Flag agents missing newly required fields or using removed fields.

### 3d. Hook event references

```bash
# Check hooks-contract.md and settings.json for event names
grep -n 'PreToolUse\|PostToolUse\|SessionStart\|SessionEnd\|SubagentStop\|TaskCreated\|TeammateIdle\|InstructionsLoaded\|PermissionDenied\|WorktreeCreate\|FileChanged' \
  docs/hooks-contract.md .claude/settings.json 2>/dev/null
```

Flag any events that are new (not yet in hooks-contract.md) or removed (wired but no longer valid).

### 3e. harness-internals.md stale sections

Read `docs/harness-internals.md` and cross-reference each numbered section against the release notes delta. Identify sections requiring updates:

- Section 1: Permission cascade steps
- Section 2: Hook event table (count and names)
- Section 3: Tool loading / deferred tool behavior
- Section 4: Auto-compact algorithm
- Section 5: Subagent budgets
- Section 6/6b: Release-specific notable changes (add new section for `NEW_VER`)
- Section 8: Feature flag status
- Section 9: GrowthBook runtime flags

### 3f. Binary and gate evidence (rig practice since the .304 audit)

Compare the installed ELF with the previous one still on disk in `~/.local/share/claude/versions/` (state plainly which versions are absent; the diff then covers only the pair on disk). Capture help, `update --help`, the `hook_event_name` list and the `tengu_*` inventory, then run `node scripts/harness-gate-check.cjs` from a session whose process binary is the new version (check `/proc/<pid>/exe`; the launcher symlink alone is not enough). Rig notes: the shell `grep` is a ugrep function, so use `command grep` for bundle windows such as `'.{0,400}'`; prefix each command with `LC_ALL=C` instead of `export`; regenerate the previous version's files first and `cmp` them with the earlier audit's copies to check the method. The gate check cannot see code-level changes, only cached flag values: list any gate region whose content changed beyond identifier renames as open.

Rig notes (2.1.310 audit): these commands reproduce the .309 inventories and gate-region files byte for byte. Hook events: `LC_ALL=C command grep -oaE 'hook_event_name:"[A-Za-z]+"' <bin> | sort | uniq -c`. Tengu: `LC_ALL=C command grep -oaE 'tengu_[a-z0-9_]+' <bin> | sort -u`. Region per literal: `LC_ALL=C command grep -oaE ".{0,40}\"<lit>.{0,400}" <bin> | LC_ALL=C perl -pe 'chomp; tr/\x20-\x7e/./c; s/chunk-[A-Za-z0-9]+\.js/chunk-N.js/g; $_.="\n"'`. Normalised copy: `perl -pe 's/(?<![A-Za-z0-9_\$])[A-Za-z_\$][A-Za-z0-9_\$]{0,3}(?![A-Za-z0-9_\$])/I/g'`. A tengu name whose last character, removed, leaves a real name in the same build is a minifier concatenation: count real names separately. When a region differs, read the function it sits in from both builds. Names of up to three characters repeat across chunks, so resolve a callee through its chunk's `import{…}from"…"` list before you read its body.

Rig notes (2.1.312 audit): an earlier audit that never landed is carried, not redone. Check its freezes with `git apply --check` on the new base, apply them with `--exclude=<path>` for any file main has changed since, re-edit those files by hand, and regenerate `plugins/4ge/vendor/os-manifest.json` with `node scripts/sync-plugin-os.cjs`, never by patch. To find the real caller of a short minified name, search only its own chunk: in Perl, take the offset of the definition with `index`, the chunk bounds with `rindex`/`index` of `// @bun`, and match the name with a `(?<![A-Za-z0-9_$.])` lookbehind inside that substring. Before an anchor-count drift counts as open, check whether the extra or missing hit is an embedded changelog bullet: grep a plain phrase from the bullet in both builds. Split version pairs with `${a%:*}`/`${a#*:}`; a Bash call using `set --` was denied here.

Output a **Stale Ref Report**:

```
## Impact Scan Results

### Settings.json: [N issues / CLEAN]
[list any deprecated keys or missing required keys]

### Agent Frontmatter: [N issues / CLEAN]
[list agents with stale or missing fields]

### Hook Events: [N issues / CLEAN]
[list new events not yet wired; retired events still wired]

### harness-internals.md sections needing update: [N / NONE]
[list section numbers and what changed]

### Other stale refs: [N / NONE]
[list any command/flag refs that are no longer valid]
```

---

## Phase 4: SMOKE TEST

Run the verification triad and capture output:

```bash
npx tsc --noEmit 2>&1 | tail -5
```

```bash
npx vitest run 2>&1 | tail -10
```

```bash
# hook-utils.cjs smoke test — verify require() works
node -e "const u = require('./lib/hook-utils.cjs'); console.log('hook-utils OK, exports:', Object.keys(u).join(', '));"
```

Rig notes (2.1.257 audit): `hook-utils.cjs` lives at `lib/hook-utils.cjs` — `.claude/hooks/hook-utils.cjs` is a ghost path removed at startup, so a smoke against it always fails. If the main checkout's vitest cannot start (the rolldown-binding break), run vitest in an ext4 worktree with a fresh `npm ci` and state plainly that it tests HEAD (plus whatever you copied in), not the dirty tree.

Rig notes (2.1.308 audit): a fresh `git worktree` has no `node_modules`, so run `npm ci --ignore-scripts` (root `.npmrc` sets `ignore-scripts=true`), and also `npm ci --prefix claude-commander --legacy-peer-deps --ignore-scripts` before the full suite: `plugins/4ge/__tests__/session-tasking-skill.test.js` loads `jsdom` from `claude-commander/node_modules` and fails to load without it (an environment gap, not a regression). Check `vmstat 1 5` idle >= 40% before each heavy run and run them one at a time.

Record baseline counts:
- TypeScript errors before fixes: N
- Test pass/fail counts: N passing, N failing
- hook-utils.cjs: OK / FAIL

If tsc or hook-utils.cjs fails → note as **blocking** (must fix before Phase 6 can pass).
If vitest fails → compare against known pre-existing failures (check `.maintain-baseline.json` if present).

---

## Phase 5: FIX

**Cost-routing note:** Phase 5 runs in the parent session context (Opus). For batch
fix work (≥5 files or ≥100 lines total), dispatch to `@sonnet-execute` via the
`implement-feature` or relevant `fix-*` skill — this routes the heavy edit volume
to Sonnet rates while keeping orchestration here. For isolated single-file fixes,
edit inline (Opus rates, but tiny scope).

**Rig deviation (commits are operator-signed via 1Password):** do not make the per-fix `git commit`s below. Record each fix in a staging list (`_runs/<date>/<lane>/staging-list.md`: the exact `git add` paths per commit, grouped docs / skills / register / gate, plus `git status --short` as proof), and commit once, signed, in Phase 8. A lane that cannot sign hands its frozen diff to the session that invoked `/cc-update`, which lands it in Phase 8. A staging list alone is never the end state: the 2.1.310 audit stranded that way from 2026-10-23 to 2026-10-27. `.claude/`, `~/.claude/`, `.codex/`, `~/.codex/` and `.gemini/` are hook-guarded and operator-gated: for those, emit unified diffs under `_runs/<date>/<lane>/patches/NN-<surface>.diff` proven with `git apply --check` (repo files) or `patch --dry-run` (home files), never direct edits. They stay out of the Phase 8 commit and are listed for the operator's file-level approval. Tracked docs, skills and `lib/os/registry/*.json` may be edited directly.

Apply fixes for each item flagged in Phase 3, in priority order:

**Priority 1 — Blocking (tsc errors, hook-utils failure):**
Fix first. Each fix gets its own commit:

```bash
git add <specific-files>
git commit -m "fix(<scope>): <what> after CC vX.Y.Z upgrade"
```

**Priority 2 — harness-internals.md update:**

Update `docs/harness-internals.md`:

1. Change the installed-runtime stamp on line 5, the bold sentence that begins
   `**Installed runtime (session-verified, stamp-only — NOT a deep-mechanics review): v<OLD_VER> (…`.
   Set it to `v<NEW_VER> (<TODAY_DATE>, <lane> — <install provenance>` and move the old version to the head of its "prior stamps" list. Keep the exact `Installed runtime (…): vX.Y.Z` shape: `scripts/checks/cc-stamp-currency.cjs` parses it (Phase 8).

2. Add a new section `## 6c. v<NEW_VER> Notable Changes` (or increment the letter — follow the existing pattern). List each notable change from the release notes that affects our hooks, agents, or workflow.

3. Update any stale rows in the hook event table (Section 2), feature flag table (Section 8), or GrowthBook table (Section 9) if the release notes confirm changes.

4. Update "Future Work" table (Section 10) — mark items DONE if the new version ships them natively.

Commit:

```bash
git add docs/harness-internals.md
git commit -m "docs(harness): update to v<NEW_VER> — <brief summary of key changes>"
```

**Priority 3 — Agent frontmatter and settings.json fixes:**

For each stale frontmatter field: Edit the relevant agent `.md` file using Write (full rewrite to avoid corruption). Commit per agent file.

For settings.json changes: Edit `.claude/settings.json`. Commit separately.

**Priority 4 — Hook event wiring:**

For new events worth wiring: note them but do NOT wire automatically. Add to the "Future Work" section of harness-internals.md and report to user for decision.

For retired events still wired: remove from `.claude/settings.json` hook bindings. Commit.

If `--dry-run` is set, skip all writes and commits. Report what would change.

---

## Phase 6: VERIFY

Re-run the smoke test suite from Phase 4:

```bash
npx tsc --noEmit 2>&1 | tail -5
npx vitest run 2>&1 | tail -10
node -e "const u = require('./lib/hook-utils.cjs'); console.log('hook-utils OK');"
```

Compare against Phase 4 baseline:
- TypeScript errors: must be 0 (or same count if pre-existing and unrelated to upgrade)
- Test counts: must match or improve (no new failures introduced)
- hook-utils.cjs: must be OK

If any new failures appear → diagnose and fix before proceeding. Do not proceed to Phase 7 with new regressions.

---

## Phase 7: STORE

Store a version delta summary in memory (a headless lane with no MCP attached hands back "memory candidates" + the exact MEMORY.md line replacement in its report instead; the lead stores them after verification):

```
memory_store content="CC upgraded from v<PREV_VER> to v<NEW_VER> on <TODAY_DATE>. Delta: <N> hook events, <N> frontmatter changes, <N> stale refs fixed. Notable: <top 2-3 changes from release notes>. harness-internals.md updated. Tests: <N> passing." importance=0.8 tags=["cc-version","harness","upgrade"]
```

Update the Settings line in `~/.claude/projects/-mnt-o-Sand-Box-Dev/memory/MEMORY.md` (the WSL project slug; `O--Sand-Box-Dev` was the archived Windows-native brain):

Find the line starting with `- Model:` and update the CC version reference from `v<PREV_VER>` to `v<NEW_VER>` (the line currently reads `CC v<PREV_VER> (upgraded...)`).

As of the 2.1.308 audit (2026-10-22) MEMORY.md has no `- Model:` line and no CC-version reference at all (the installed-runtime stamp lives in `docs/harness-internals.md` line 5). When the anchor is absent, do not invent a line in place: report it and hand the lead a proposed line as a memory candidate. A headless lane never edits MEMORY.md.

Print the final audit summary:

```
## CC UPDATE AUDIT — v<PREV_VER> → v<NEW_VER> — <TODAY_DATE>

| Phase | Result |
|-------|--------|
| Detect | v<NEW_VER> confirmed |
| Research | <N> releases scanned, <N> relevant changes |
| Impact Scan | <N> stale refs, <N> sections to update |
| Smoke Test (before) | <tsc errors> errors, <N>T/<N>F |
| Fix | <N> files in the staging list, harness-internals updated |
| Smoke Test (after) | 0 errors, <N>T/<N>F |
| Store | memory stored, MEMORY.md updated |
| Land | signed commit <sha>, PR <URL>, merge <sha> (required; see Phase 8) |

### New capabilities to evaluate:
<list any NEW items from Delta Summary that we haven't wired yet — new events, new frontmatter fields, new hookSpecificOutput keys>

### Deferred (Future Work added to harness-internals.md):
<list items noted but not actioned>
```

---

## Phase 8: LAND (required)

Owned by the session that invoked `/cc-update`. The audit is **done when its PR is merged**: the check below clears only once the new stamp reaches `main` in the primary checkout. Open the PR in the same run, and never end or rotate the invoking session while a frozen audit is uncommitted. If the PR is still open, or the signed commit cannot be made, when the session ends, record the worktree, branch, frozen diff sha256 and PR URL (if any) in the handoff's Open Resources ledger so the successor inherits the landing.

With `--dry-run`, the audit ends with Phase 7's report: Phase 8 does not run (no worktree, branch, commit, push or PR).

0. **Land from a worktree.** Never apply the frozen diff or edit tracked files in the primary checkout (`docs/agent-reference/forge-operation-reference.md#git-lifecycle-and-continuity`: the primary stays on `main`, clean), and never push `main`. If the Phase 5 changes already sit in a `.worktrees/` worktree on a branch off `origin/main`, land from it. Otherwise freeze them where they are first (step 1's commands, run in that source tree, sha256 recorded), then create a worktree under `.worktrees/` on a new branch off `origin/main`, named per that section (`git fetch origin`, then `git worktree add .worktrees/<branch> -b <branch> origin/main`), and apply that frozen diff there. Every step below runs in the landing worktree.
1. **Freeze.** Freeze the whole candidate: staged, unstaged and untracked changes, nothing under `_runs/`. Concatenate `git diff --binary HEAD -- . ':(exclude)_runs'` (tracked changes, staged or not, against HEAD) with one `git diff --no-index --binary /dev/null <file>` hunk per file from `git ls-files --others --exclude-standard -- . ':(exclude)_runs'` (`git diff --no-index` exits 1 whenever the files differ, which is always true for a new file, so do not chain the hash step after it with `&&`), and record the sha256 of the concatenation in the run folder. Do not use `git add -N` to make new files visible to `git diff`. The freeze is always this hash, never a commit: no commit is made before steps 2 and 3 pass (`AGENTS.md` › Verification). Split per commit (docs, then gate) when gate code changed.
2. **Verify the frozen tree.** Run the full `npx tsc --noEmit` and `npx vitest run` (Phase 6) in that worktree, on exactly the frozen candidate. Retake the freeze with the same commands afterwards and record that the sha256 was the same before and after the suite.
3. **Audit gate code.** If the change touches gate or guard code, run the read-only audit in `AGENTS.md` › Model Routing before the commit. A docs-only change or a baseline data re-pin needs none.
4. **Commit, push, PR.** Make the signed commit(s) with exact-path `git add` from the staging list and a `type(scope): description` message (`COMMIT-MSG.txt`). Push the worktree's branch, then open the PR against `main` with `PR-BODY.md` as its body (summary, delta, verification counts, attribution footer).
5. **Report.** Add the commit sha and PR URL to the report and to the Phase 7 table, and the merge SHA once the PR merges.

A lane that cannot sign stops after step 3. It hands the invoking session the frozen diff, its sha256, `staging-list.md`, `COMMIT-MSG.txt` and `PR-BODY.md`, and the invoking session lands them from its own worktree (step 0) before it ends or rotates. Patches for `.claude/` and home surfaces are not part of the commit: list them for the operator's file-level approval.

This phase is enforced by the second check of the `harness-gate-drift` register entry, `scripts/checks/cc-stamp-currency.cjs`. It reds when the installed version has been newer than the `docs/harness-internals.md` installed-runtime stamp in the primary working tree for more than 3 days. When `lib/os/registry/harness-gate-baseline.json` `cc_version` is older than the installed version (for example when AOT gate values cannot be re-read), it prints a standing informational line without changing the exit code; baseline version drift stays reported by `scripts/harness-gate-check.cjs`. It also reds when CC has pruned the stamp's own version file, or when the version file that dates the lag carries an mtime later than now, because the start of the lag can then no longer be dated.
