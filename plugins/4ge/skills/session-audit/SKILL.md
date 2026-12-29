---
name: session-audit
description: "Session quality audit — task hygiene, hook violations, uncommitted changes, verification gaps"
tools: Bash, Read, Glob, Grep
disable-model-invocation: true
---

# session-audit — Session Quality Auditor

Checks the current Claude Code session against quality gates and outputs a health scorecard.

Every check reads this session's own records. Never search all of `_runs/`: it holds thousands of entries from other sessions, and `_runs/telemetry/` must not be searched broadly.

## Step 0: Find This Session's Records

The hooks write one record per session id. The skill gets the id from the `${CLAUDE_SESSION_ID}` substitution.

| Record | Written by | Path in this repo | Path in a Blueprint-installed repo |
|---|---|---|---|
| Files edited this session | `track-session-files.cjs` (each Edit and Write) | `_runs/os/.session/claude-session-files-<id>.json` | `$TMPDIR/claude-session-files-<id>.json` |
| `memory_store` was called | `memory-store-marker.cjs` | `_runs/os/.session/claude-memory-stored-<id>.marker` | none: no Blueprint hook writes one |
| tsc / vitest / eslint passed | `superpowers-remind.cjs` | `$TMPDIR/blueprint-verified-<id>.json` | same |

`$TMPDIR` falls back to `/tmp`.

```bash
SID="${CLAUDE_SESSION_ID}"
TMP="${TMPDIR:-/tmp}"
FILES=""
for p in "_runs/os/.session/claude-session-files-$SID.json" "$TMP/claude-session-files-$SID.json"; do
  [ -n "$SID" ] && [ -f "$p" ] && { FILES="$p"; break; }
done
echo "session=${SID:-unknown} edited-files-record=${FILES:-none}"
[ -n "$FILES" ] && cat "$FILES"
```

If the session id is empty, mark Steps 3, 4 and 5 N/A with the note "session id unknown". Do not use the newest record instead. Parallel sessions write to the same folders, so the newest record can belong to another session.

## Step 1: Git Status Check

```bash
git status --short --branch | head -40
git status --short | wc -l
```

Classify findings:
- Modified tracked files: note the count and the file list.
- Untracked files under `.claude/`, `plugins/`, `lib/`, `scripts/`, `claude-commander/`: flag them as potential missing commits.
- `_runs/` is gitignored, so a `_runs/` file shows here only when it is force-tracked. A modified force-tracked continuity file (decisions log, handoff, cartridge) is not a missing commit: list it and do not flag it.
- Nothing to commit: PASS.

## Step 2: Task List Hygiene

Read your own task list for this session (the TodoWrite or Task tools), if you used one. There is no task file on disk to scan.

- An item still `in_progress` or `pending` at audit time, with no work on it in the last hour: WARN and list it.
- No task list used this session: N/A.

## Step 3: Memory Protocol Compliance

Check that `memory_store` was called when this session changed code.

Code changes are the `.cjs`, `.js`, `.mjs`, `.ts` and `.tsx` files in the edited-files record from Step 0. With no record, use `git diff --name-only HEAD`.

```bash
M="_runs/os/.session/claude-memory-stored-$SID.marker"
if [ -z "$SID" ]; then echo "memory-stored: N/A (session id unknown)"
elif [ ! -f .claude/hooks/memory-store-marker.cjs ]; then echo "memory-stored: not recorded in this install"
elif [ -e "$M" ]; then echo "memory-stored: $M"
else echo "memory-stored: no marker"; fi
```

- No `memory-store-marker.cjs` hook (a Blueprint-installed repo): N/A with the note "this install does not record memory_store calls". A missing marker there proves nothing.
- Code changed and a marker exists: PASS.
- Code changed and no marker: WARN. In this repo `memory-protocol-check.cjs` also blocks the next `git commit` when the edits touch `lib/`, `.claude/`, `.gemini/` or `.codex/`; say so in the note.
- No code changed: PASS.

## Step 4: Verification Gate Status

Read the marker that the commit gate (`superpowers-remind.cjs`) writes after a passing run:

```bash
V="$TMP/blueprint-verified-$SID.json"
[ -n "$SID" ] && [ -f "$V" ] && cat "$V" || echo "no verification record for this session"
[ -n "$FILES" ] && echo "last edit: $(date -u -r "$FILES" +%Y-%m-%dT%H:%M:%SZ)"
```

The marker holds `tests`, `types`, `lint` and `updatedAt`. It records a run only when the program sat at command position and the call exited 0. It is never reset by a later edit.

- No TypeScript or JavaScript edited this session: PASS.
- Code edited and both `types` and `tests` are `true`: PASS. If the last edit is newer than `updatedAt`, WARN: "edited after the last recorded pass".
- Code edited and `types` or `tests` is missing or `false`: WARN and name which.
- `lint: false` alone is a note, not a WARN: eslint is advisory in this repo.

## Step 5: Agent Report Completeness

Check only the `_runs/` files in the edited-files record from Step 0. Never search all of `_runs/`.

```bash
[ -n "$FILES" ] && node -e '
  const fs = require("fs");
  const files = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).files || [];
  for (const f of files) {
    if (!/[\\/]_runs[\\/].+\.md$/.test(f) || !fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, "utf8");
    const last = text.trimEnd().split("\n").pop() || "";
    const pending = /^#{1,3} (PENDING|IN PROGRESS)\b|^status: *(pending|in progress) *$/im.test(text);
    const result = /(^|[\\/])RESULT[^\\/]*\.md$/.test(f);
    if (pending || (result && !/^(DONE|BLOCKED)\b/.test(last))) process.stdout.write(f + "\n");
  }' "$FILES"
```

A file is incomplete when a whole line is a PENDING or IN PROGRESS header (or `status: pending`), or when it is a `RESULT*.md` whose last line does not start with `DONE` or `BLOCKED` (the lane protocol here). Count the incomplete files and list them.

## Step 6: Output Session Health Scorecard

Present results as a formatted scorecard:

```
## SESSION HEALTH SCORECARD — [DATE]

| Category              | Status | Notes                              |
|-----------------------|--------|------------------------------------|
| Uncommitted Changes   | [PASS/WARN/FAIL] | [N files modified / clean] |
| Task List Hygiene     | [PASS/WARN/N/A]  | [N abandoned / clean]      |
| Memory Protocol       | [PASS/WARN/N/A]  | [stored / no evidence]     |
| Verification Gate     | [PASS/WARN/N/A]  | [ran / not detected]       |
| Agent Reports         | [PASS/WARN/N/A]  | [N incomplete / clean]     |

### Overall: [HEALTHY / NEEDS ATTENTION / ACTION REQUIRED]
```

**Overall verdict rules:**
- Any FAIL → ACTION REQUIRED
- 2+ WARN → NEEDS ATTENTION
- 0-1 WARN, no FAIL → HEALTHY
- N/A counts as neither.

### Recommended Actions

List specific follow-up actions for each WARN or FAIL item:
- Uncommitted changes → stage exact paths (`git add <path> <path>`, never `git add .`), then commit with a message
- Memory protocol → call `memory_store` with the durable facts and decisions from this session (not session state)
- Verification gate → run `npx tsc --noEmit` and `npx vitest run`, each as its own call (the commit gate does not count a run that is piped, backgrounded, inside `$(...)`, or followed by `;`, `||` or a new line); `npx eslint .` is advisory
- Incomplete reports → finish the file and end it with a DONE or BLOCKED line, or discard it
