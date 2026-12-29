# 4ge observe-only native Mod

On retry, a still-hosted pane keeps its last snapshot labelled as previous.
A failed open does not request a new read on redraw. Press **r** to refresh.
A confirmed close clears the projection. A failed session lookup leaves the
last completed snapshot visible with a retry notice. A completed read replaces
all cards, including corrupt or missing sources. Windows and WSL paths remain
distinct unless a separate source confirms their identity. The legacy HUD file
cannot establish whether the active display is working.

For a local timing sample, run the Mod shadow test with process-local
`FOUR_GE_PROFILE_FIXTURE=1`. It excludes one warmup round, rotates and reverses
the order of three arms for 30 rounds and reports trace means in microseconds
per event. Each arm forwards the same 512 frozen events. The test requires
identical continuation order, results, bounded storage and zero observer errors.
Timings cover in-process handlers with a fixed clock and no host calls. Classic
hook execution, UI latency and live startup require separate measurement.

This module is registered through `hooks/hooks.json` alongside the unchanged
classic hooks. R4 schedules classic startup through `session-start.cjs`: it
finishes synchronization before launching the five existing consumers, with
their original individual timeouts. Copy failure reports an error and skips
consumers; consumer failures stay visible while successful context is retained.
All other classic events and the native module are unchanged.
`/4ge-ops` opens a read-only native Pane when entered by a person
in the composer or a Remote Control bridge. The Mod registers no tool and cannot
launch agents, make model calls, approve permissions, write files, spawn
processes, change configuration, or start network services.

For help resuming earlier work, enter `/4ge-ops suggest resume`. The reply suggests
`/4ge:recall` for you to run. The suggestion uses only the explicit intent word.
It does not open the pane, read project files, or execute the suggested command.
Other `suggest` requests display the supported syntax.

## What the pane means

Activity counters are observations **since this Mod loaded**, including attempted
tool calls and agent spawns. They do not establish successful execution. The Mod
retains 128 recent rows and a private 256-entry identity window for best-effort
deduplication; the pane renders eight recent rows. Prompts, models, tool arguments
and results, transcripts, raw IDs, exception messages and source free text are
not retained in the view. A cold or just-compacted context may lack token usage;
that remains unknown until a usable measurement arrives. Actual observer errors
remain visible until reload.

The native engine owns focus, scrolling and placement. Tab selects controls;
`r` refreshes evidence; `q` or Escape closes the pane. A narrow pane stacks its
controls. No pane opens at startup, on an SDK/plugin/peer command, or in a session
without UI surfaces. No polling timer is registered. Observed events invalidate
an open pane. On Claude Code 2.1.303, an open result with `isPlaced: false`
means hosted but undrawn: the view remains pending without reading evidence.
Only confirmed placement allows the human-requested snapshot; a later native
render completes a pending open. Rejections and indeterminate results do not
claim placement. Host reasons and errors are never displayed as free text.
Canonical file reads happen only on that human-requested placement or refresh.
A generation-bound first-draw marker carries that request. Failed retries and
failed or retained closes do not authorize reads on a later render. A close
keeps the completed evidence snapshot until the host confirms the pane is gone.

## Canonical evidence ownership

| Read source, relative to the active project | Existing owner | Projection |
| --- | --- | --- |
| `_runs/forge-board/latest.json` | `plugins/4ge/lib/forge-board.cjs`, `lib/forge-board/board-state.cjs` | Reported mode, status, decision, proof-reference counts |
| `_runs/os/forge-progress.json` | `plugins/4ge/lib/forge-progress-writer.cjs` | Reported wave/agent/package counts and consistency of totals |
| `_runs/os/hud-board.json` | `plugins/4ge/lib/hud-board-store.cjs` | Line/alert counts and canonical TTL |
| `_runs/review/index.json` | `lib/dfe/diagnostics-index.cjs`, packaged compatibility copy | Reported verdict, six-pass coverage and severity consistency |

This first slice deliberately reads the project **latest** Forge board. It does
not fall back to a different session or manufacture history/current records.
Native session IDs and producer `S...` frame labels are not interchangeable:
unbound labels are shown as unverified, and differing native IDs or project roots
are mismatched. Refresh after changing project or session; the file snapshot is
associated with the identities observed during that read.

Every accepted canonical file remains **unverified** as evidence. The current
producer schemas do not supply independently authenticated source provenance or
an exact revision/served-model binding. Missing, corrupt, incomplete, changed,
stale, mismatched, oversized or unsafe-path sources stay explicit. No status in
this Mod means installed, deployed, certified, or healthy. A producer's `CLEAN`,
`ship`, `shipped`, or HUD `ok` label does not change that rule.

The DFE adapter requires all six distinct pass names, rejects `.BLOCKED.md`
reports, and checks at most six contained report files by **stat only**. It never
reads report bodies or served-model transcripts. It cannot authenticate a review
from filenames or a self-declared PASS receipt. The diagnostics producer's epoch
`generated_at` is not used as freshness evidence. File mtime is advisory; the
projection uses a 15-minute freshness window, with HUD's own TTL for its card.

## Boundaries and limitations

Each refresh accepts at most four 256 KiB JSON snapshots and stats at most six
reports. Preflight rejects stable oversized files; a racing whole-file native
read can copy up to the host's 4 MiB limit before the adapter rejects it. Double
presses do not start a second refresh within a generation. Close/re-open
invalidates in-flight results, and a project/session change during a read discards
the snapshot. The view retains projections only, not parsed source documents.
Close status is reconciled against the engine's own pane list. A denied close,
a successful-looking short circuit that retains the pane, or an unavailable
pane list preserves the operator content and shows an explicit close notice.

Paths must be absolute local paths. The adapter rejects traversal, network/device
paths, alternate data streams, missing real paths, symlinked files and redirected
ancestors. It verifies size/path/mtime again after reading. Native `fs.stat` and
`fs.read` do not share an atomic open handle: these checks cannot eliminate every
filesystem race or establish independent trust against another Mod or a local
writer. Runtime hooks may also intercept native API results. This is an advisory
observer, not a permission boundary or a certification engine.

Host open/close mutations are ordered independently of evidence reads. A newer
operation supersedes older local results; an old refresh cannot clear the newer
generation's read lock. A fresh generation may read while superseded host I/O
settles, but stale results are discarded. There is no Mod-owned timer or read
deadline. The native
budget bounds active handler time, not stalled host I/O: its clock pauses while
waiting on `$` or `next`. Slow or cancelled reads may leave a pending view until
completion or reload. No execution-observation handler waits for filesystem reads.

## Verification surfaces

Native tests use `claude-code/testing` in `*.test.tsx`; the existing root Vitest
configuration excludes that extension. Unit/contract tests are
`plugins/4ge/__tests__/mod-*.test.js`. The source contract tests intentionally pin
the original hooks/manifest at repository HEAD
`421b80ac99a9e7e1a4242c3cdceb3f49a570e3a5`. The R4 check expands the startup
registry back to the original commands, arguments and timeouts before hashing,
so only the scheduling boundary changes. Other canonical changes require review.

The root TypeScript configuration does not include these native TS/TSX files.
Run a separate strict check with the installed Claude version's generated
declarations, as well as `claude plugin validate` and `claude plugin test`.
Public declarations from an older version are provisional compatibility evidence.
Native test-kit mounting proves hook/tree/callback behavior with supplied fixture
responses. Live terminal painting, real keyboard/focus/resize behavior, WSL paths,
reload and installed hook coexistence require a separately authorized live test.

No activation, permission bridge, installation script, manifest version bump, or
replacement for `/forge`, `/4ge`, `/dfe`, `/recall`, `/respawn`, or the classic HUD
is introduced here.
