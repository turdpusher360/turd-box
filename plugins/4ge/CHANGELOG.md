# Changelog

All notable public changes to the 4ge Claude Code plugin are documented here.
Versions follow Semantic Versioning.

## [2.11.31] - 2026-12-30

`/4ge:respawn` and `bin/context-phoenix-cli.cjs` now run from the plugin's own vendored extractor without project hooks, validate CLI arguments before writing, and strip hidden-channel Unicode across the full generated document.

### Fixed
- `/4ge:respawn` and `bin/context-phoenix-cli.cjs` now load the vendored extractor (`vendor/lib/dcd-extract.cjs`) and decision reader (`vendor/lib/decision-record.cjs`) shipped with the plugin instead of requiring the project's own `.claude/hooks/`. Without decision files, the document falls back to recent Git commits when available; outside Git it reports the branch and working-tree state as unknown.
- `/4ge:respawn dry-run` prints the decision chain without creating folders or writing files. A normal run creates `_runs/` if needed and writes `_runs/decision-chain-latest.md` via `_runs/decision-chain-latest.md.tmp.<pid>`, without writing a copy into `.claude/rules/`. A missing text cleaner or a failed save stops the command with an error instead of reporting success.
- `bin/context-phoenix-cli.cjs` prints usage on `--help` (with at most one folder argument) and exits with an error without writing files on unknown `-`-prefixed flags, more than one folder argument, or missing or non-directory project paths.
- Decision chain output now passes the full generated document and its `branch` and `phase` metadata through `lib/substrate-sanitize.cjs`, stripping its five hidden-channel Unicode ranges across Git, file, task, session, and decision/constraint text (ASCII C0 control characters are stripped only from JSONL string values; joined emoji and emoji variation marks are simplified in the output).
- The public tests exercise the shipped plugin directly and name the missing source files or optional packages when a comparison can only run in the development checkout. The native Mod tests use Claude's test kit.
- In the development checkout, `scripts/sync-plugin-os.cjs` now checks static relative `require()` paths in relocated vendored files without adding an implicit `.cjs` suffix and accepts an optional trailing comma before `)`.

## [2.11.30] - 2026-12-29

Three hooks now record failures and sessions with the right numbers.

### Fixed
- `rubber-duck-debugger.cjs` wrote each failed tool call to `_runs/tool-failures.jsonl` a second time when the project has its own failure tracker (`post-tool-failure-tracker.cjs`) in `.claude/settings.json`. It now only reads the file there. In a project without that tracker it still writes one row. It also reads only the last five minutes of the file, not the whole history.
- `feedback-queue-capture.cjs` takes the exit code from the first line of the error, so the field is no longer empty for Bash failures. A command that only names a `.cjs` file is no longer filed as a hook crash. Commands that start with `cd <folder> &&` are grouped by the command after it, not all under `cd`.
- `telemetry-session.cjs` counts the tools and agents of each turn once. Before, every second turn wrote no row, and the rows that it wrote held the counts of the whole session with the time of one turn.

## [2.11.29] - 2026-12-29

The plugin now names the real number of commands, and the vendored `pin-hooks.cjs` can compare its files with the signed list without writing a new list.

### Fixed
- The two root manifests (`.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`), the README and the architecture page named 40 or 39 commands. They now name the real number, 41.
- The sample board in `bin/examples/status-board.example.json` uses neutral item names.
- The help, the README and the command descriptions of `/4ge:secret` say that the model does not get the value while the hook of the command runs. Before, they promised it without that condition.
- `/4ge:forge` no longer names a fixed project when it stores its session summary.

### Added
- `pin-hooks.cjs --check` (the copy under `vendor/scripts/`) compares the pinned files with the signed list and writes no list; it can create an empty `.claude` folder in the project. The copy in the plugin compares the files of the plugin's own `vendor/` folder, not the hooks of your project. It checks the signature of the list first, then reports the files that were added, removed or changed. Exit code 0: the files match. 1: they differ. 2: it cannot tell, because there is no list, no key, the list cannot be read or its signature is not valid.
- `pin-hooks.cjs --help` prints the usage. Only a run with no argument writes the list and tries to sign it (without a key the list stays unsigned, and the script says so); an unknown argument writes nothing and exits with 2.
- `vendor/os-manifest.json` records the checksums of the new `pin-hooks.cjs`.

## [2.11.28] - 2026-12-28

`/4ge:secret` no longer hands the secret to the model.

### Security
- `/4ge:secret` and `/4ge:superdupersecret` stored the value and stopped the turn, but Claude Code kept the blocked prompt in the conversation: the model could read the value with the next message or after a resume, and the session file held it. The hook now answers in the form that leaves the prompt out, on every path (stored, refused, name missing, store fails). Measured on Claude Code 2.1.356 to 2.1.358; older versions were not tested.
- After the update, close every Claude Code session that was open before it, then start a new one. A session that stays open can keep the earlier plugin version and copy its old hook back for all sessions, for example when it compacts or after `/clear`.
- If you used `/4ge:secret` with an earlier version, treat that value as seen by the model and change it.
- Not in reach of the plugin: Claude Code writes what you type to its own files before any hook runs: in a terminal to the prompt history (`~/.claude/history.jsonl`, or `paste-cache/` for a large paste), and to the session file when you send it while Claude is busy or through a headless or SDK client. The command help and every reply of `/4ge:secret` say so.
- The reply shows a name or a file only when it looks like a usual one, so a value typed in its place is no longer printed. Not caught: a value in capitals that has a word such as KEY or PIN between underscores.
- The credential guard had the same fault: a prompt that it blocked for a credential was still in the conversation at the next message. It now gives the same answer, so the blocked prompt is no longer repeated on the screen; in a terminal you find it in your prompt history.

### Fixed
- `/4ge:dfe` and the spec review of `/4ge:forge` accept a review that ran on Opus 5.6 as well as on Opus 5.5. Before, every review in a session whose `opus` is Opus 5.6 was blocked. Each review must still run on one of the two from start to end; Opus 5, a fallback model and a change of model during the review stay blocked.

## [2.11.27] - 2026-12-26

The shipped agents match this project's own copies again, and a check keeps it so.

### Fixed
- The five `/4ge:dfe` review helpers write their report to the path the command gives them. Before, they could write to a different file name and the command did not find the report.
- `forge-brainstorm` and `forge-shipper` can use the memory tools that their instructions ask for, and `forge-planner` loads both of them.
- `forge-brainstorm` saves the spec with `-design` in the file name, as `/4ge:forge` expects.
- `forge-shipper` clears the HUD progress file and forge's own heartbeat file at the end of a run.
- `general-purpose` keeps project memory, like the other agents.
- Five agents no longer point to a routing table that does not ship with the plugin, and `sonnet-research` no longer lists a skill that belongs to `opus-planner`.
- The help of `status-board` says correctly which short forms the side pane shows.

### Security
- The DFE GitHub Action builds on Node 22.24.0 (versioned by the dfe-action tags, not the plugin).

## [2.11.26] - 2026-12-25

An operator order without a state now counts as open, and `/4ge:signoff` runs the repository's closeout check before it commits.

### Changed
- `/4ge:decide` writes a row file. A row of the operator needs one more field, `order`: `open`, `running: <who>`, `landed: <repo>@<commit>`, `done: <file or URL>` or `none: <why>`.
- The open-orders list, the hand-over check and the start packet show an order without a state as open, and name the orders that their own row closed in the last 48 hours.
- `/4ge:signoff` stages the rotated archives that Git tracks and the pickup of the current frame. When the repository has `scripts/closeout-check.cjs`, it runs that check and does not commit on a fault.
- `/4ge:reconcile` asks for the name of a check, or the reason why there is none, when it proposes to close a P0, P1 or P2 row.

### Fixed
- `/4ge:signoff` no longer takes a pickup file for the latest handoff.
- The hand-over check reads headings with one hash mark, and a file whose first line is a `# PRE-COMPACT` title. The title counts only when the file has no other hand-over heading, so an older heading below it is read in its place.

## [2.11.25] - 2026-12-24

The session cartridge now carries a checksum, and a new session uses it only when the checksum matches.

### Security
- `/4ge:signoff` stamps `_runs/session-cartridge.json` with a sha256 `digest`. Session start, the boot brief and the session pill leave out a cartridge whose checksum is missing or wrong, and session start says so in one fixed line.
- `/4ge:signoff` reads the old cartridge through the same check, and builds a new one from scratch when it does not pass.
- A file whose text is not what the stamp writes, for example one that holds the same key twice, counts as a wrong checksum.
- The checksum catches damage: a partial write, a stray edit, merge leftovers, another writer. It does not catch someone who can rewrite the file, because they can recompute it.

### Changed
- A cartridge written before this version has no checksum, so session start leaves it out. The next session end replaces an automatic one. A sign-off summary stays on disk, left out, until the next sign-off or for 48 hours.

## [2.11.24] - 2026-12-21

The secret redactor knows more shapes, so less can reach the files the plugin's hooks store.

### Security
- Text that hooks store (the tool ring, the feedback queue, the resource ledger) now also loses GitHub app, user and refresh tokens, GitLab, npm, Hugging Face, Google, Stripe test and restricted keys, webhook signing secrets, Slack refresh tokens, `Authorization: Basic`, `Token` and `ApiKey` values, `password: value` lines, `--password value` flags, `-u name:value` flags, `Cookie:` headers, signed-URL signatures, and a token used as a URL's user name.
- A long run of `eyJ` text no longer makes the redactor take seconds.

## [2.11.23] - 2026-12-07

The plugin's `sonnet-overflow-guard` hook now warns and never blocks, the same as the project copy it steps aside for.

### Changed
- `sonnet-overflow-guard` (PreToolUse on Agent and Workflow) no longer denies a Sonnet spawn that would fetch heavy output without writing to disk first. It allows the call and prints an advisory, because Sonnet 5.5 has a 1M-token window; its audit line records `advise`. It still steps aside, silent, when a project wires its own copy.
- `/help hooks` describes the hook as warn-only.

## [2.11.22] - 2026-11-26

### Changed
- Teammate briefs from `/4ge:session-tasking` and the `/4ge:forge` Phase 5 implementation, research, and review prompts now tell the teammate not to call the advisor tool.

## [2.11.21] - 2026-11-26

### Added
- `/4ge:fleet` shows a compact, read-only view of Claude Code, Codex, and agy sessions, waiting gates, and rig load.
- The local `fleet.cjs` CLI supports `--diff`, `--json`, `--watch`, and `--events` without changing sessions or sending notifications.

## [2.11.20] - 2026-11-26

`/4ge:session-tasking` now runs up to 16 teammates at once, the same number as the rig's agent cap.

### Changed
- `session-tasking` raises its teammate cap from 8 to 16 in the skill budget, the teammate contract and the wave script (`MAX_CONCURRENT = 16`; `maxConcurrent` takes 1 to 16). The number matches the agent cap in the project's `.claude/hooks/process-cap-gate.cjs` (operator pick row S791.lead-3d70b93a.6), which lands in the same change. A test keeps the wave cap at or under that agent cap.
- The skill now says the process cap also defers a spawn under CPU pressure, and that the Workflow tool has its own concurrency gate.

## [2.11.19] - 2026-11-26

The three Forge pipeline agents now declare a priority the OS kernel accepts. The outhouse wizard no longer asks agents for a turn cap, and `/prime implement` points at the console.log check that runs today.

### Changed
- The outhouse wizard no longer docks an agent for a missing `maxTurns`, and no longer proposes setting one (ruling G7: no agent turn caps). A test fails if a turn-cap threshold or proposal comes back.
- The Blueprint DFE, five DFE minion and master-auditor templates no longer set `maxTurns`.

### Fixed
- `forge-brainstorm`, `forge-planner` and `forge-shipper` declared `priority: P1`, which is not one of the kernel's priority values (`low`, `normal`, `high`, `critical`; `lib/os/kernel/contracts.cjs`). They now declare `priority: high`. The project copies in `.claude/agents/` get the same change.
- `/prime implement` named anti-patterns from `console-log-edit-warn`, a hook shelved since S566. It now names the console.log check in `post-edit-meta.cjs` (`checks/post-tool-dispatch.cjs`) and says the older hook is shelved.

## [2.11.18] - 2026-11-26

The session boot now names every open pull request, and `/signoff` gives each one a disposition in the pickup. The strand count also sees local branches that were never pushed.

### Added
- Boot `[open-prs]` line. The strand-o-meter background refresh reads the open pull requests of each GitHub repo in the portfolio list with one bulk read-only `gh pr list` call (each call is killed after 90 seconds, and the whole read stops after six minutes). The boot prints the number of each pull request a person opened, with drafts marked, a per-repo count of bot pull requests and the age of the read. A repo whose read fails is named as unread. The boot itself never calls GitHub.
- `/signoff` Step 4.5: a live list of open pull requests (`strand-o-meter.cjs --open-prs`) and one disposition line per pull request in the pickup (`land`, `wait-ci`, `wait-operator`, `wait-review`, `park` or `close`, with the next action and its owner). The step only reads; it never merges, closes or comments.

### Fixed
- The strand count missed local branches with no upstream (never pushed, or their upstream is gone). They now count when they hold work the default branch lacks, and the boot names the newest branches of each kind. The merged-residue check now also runs on repos with more than 200 local branches: one `--no-merged` call drops merged branches first, and the cap counts what is left.

## [2.11.17] - 2026-11-25

`/4ge:reconcile` no longer dead-ends on a frozen `BACKLOG.md`: when the repo lists its live sources, it runs a read-only digest of them and writes proposals. The self-check skills read the current session's own records, and the plugin's help, tour, audit and README text now match what the plugin ships.

### Added
- `/4ge:reconcile` live route. When `BACKLOG.md` is a frozen snapshot and the repo has `.4ge/reconcile-sources.json`, reconcile builds a read-only digest of the listed sources (the task ledger, `TASKING.md`, the operator queue, the decisions log and recent commits) and has one agent write proposals only. It flags ledger rows a commit cites while still open, dormant rows, ledger lines that cannot be parsed, are duplicated or have no id, a `TASKING.md` over its row cap or age window, and operator-queue items a later decision may answer. Ledger proposals are applied through the repo's ledger writer, never by the agent. `BACKLOG.md` stays as it is, and a listed source that is missing stops the run before any write with `SOURCE MISSING`. Without a source list, reconcile still stops on a frozen `BACKLOG.md` and writes nothing.
- One shared module holds the continuity caps and the `TASKING.md` sprint-row rule, so the continuity rotator and the reconcile digest count the same rows. The plugin's rotator loads the vendored copy first and stops without writing when no copy loads.

### Fixed
- `/4ge:reconcile` describes what it does on a frozen `BACKLOG.md` instead of promising a fold it cannot run.
- The session-audit and repo-hygiene self-checks start from the records the hooks write for the current session id (files edited, the memory marker, the verification marker) instead of searching all of `_runs/` and naming marker files no hook writes.
- The plugin description, `/4ge:help`, `/4ge:audit`, `/4ge:tour`, the README and the marketplace listing no longer carry outdated counts and descriptions: the plugin has 11 OS capabilities, and `/4ge:audit` is described by its quick, panel, domain and full modes. A test now checks the skill and capability counts against the plugin's own files.

## [2.11.16] - 2026-11-25

The help menu now leads to the main 4ge menus, audit and review commands ask what to review when no target is clear, and the usage screen no longer guesses which login owns the cached plan. Session hooks also redact more of the text they write to disk.

### Changed
- `/4ge:help` with no arguments opens menus for learning, building, operating, maintaining and shipping. It can also show a pick list of commands and skills. `/4ge:forge` with no arguments opens its guided menu instead of prompting for a task.
- `/4ge:audit` with no arguments asks what to review, then how deep to go. `/4ge:dfe` still checks unstaged changes first; if it finds nothing reviewable, it offers staged changes, the branch against the default branch, or all tracked reviewable files.
- Session tasking has named modes for brainstorming, research, audit, reconciliation, fixes, builds, landing and a command-and-skill sweep. Its native menus break large pick lists into smaller questions, and it makes an HTML picker only on request. Where the Workflow tool is available and allowed, it checks the wave before starting teammates and reports their results individually.
- Audit, review and maintenance commands now end with runnable `Next:` lines when there is a useful follow-up. The `/4ge:board` text fallback now allows up to 12 lines.
- The bundled harness-gate baseline now targets Claude Code 2.1.332.

### Fixed
- `/4ge:usage` links the cached plan to local usage only when the cache names a login and exactly one local account matches. Without a match, it still shows the cached plan bars but does not estimate runway or compare local use to that login's Fable and Mythos cap.
- `/4ge:design`, `/4ge:onboard` and `/4ge:reconcile` load their instructions directly instead of trying to start skills that cannot be invoked by the model. When design mode is unclear, `/4ge:design` uses a native picker for the available modes. Command hints in the plugin manifest now match the command files.
- AISLE startup labels an unsigned hook-pin manifest as integrity unverified, even when its file hashes match. A hash mismatch still blocks verification; an absent signature alone remains a warning.

### Security
- The tool history, feedback queue and accounting hooks redact sensitive text from commands, errors, output previews, read snippets and search patterns before truncating and storing those fields. Where redaction cannot run, those previews store a placeholder instead of raw text. The hooks also check the types of incoming data and saved state before using them.
- Accounting now redacts tracked read paths, search folders and stored agent model and service-tier text. It skips path tracking when a path cannot be redacted or exceeds the tracking limit, and ignores events with a malformed caller ID.

## [2.11.15] - 2026-11-13

The DFE analyzers no longer load the reviewed project's own TypeScript unless you allow it, the update notice is acknowledged per project, and the statusline's error checks, alerts and insight text now keep each session's data to that session.

### Changed
- The DFE analyzers (`ast-analyzer`, `complexity-scorer`, `call-graph`) no longer load TypeScript from the project under review by default. That copy is code from the checkout being reviewed, and loading it ran that code as you. Without a switch they report TypeScript unavailable (`status: "unavailable"`, exit 3). The result's next step tells the reader, which may be an agent, to report the tool as unavailable and not to set a switch itself, and it names the two switches the operator can set:
  - `FORGE_DFE_TYPESCRIPT=<absolute folder>` loads TypeScript from that package folder. The folder must lie outside the checkout under review, and so must the file it loads: as written, after symlinks are resolved, and by folder identity where the filesystem reports one, so a second spelling of a folder on a case-insensitive drive is refused too; a second mount of the same volume with a different device number is not caught. The checkout is the outermost folder at or above the project, as written or with symlinks resolved, that holds a `.git` entry, else the project folder, so with no `.git` entry anywhere above the project the switch can point at a TypeScript elsewhere in the same tree. A submodule, or a linked worktree whose folder sits inside its main repository's folder, counts as part of the repository that holds it, so a TypeScript inside an enclosing repository is refused. The loader checks parent folders only and does not follow a `.git` file's `gitdir:` pointer, so a linked worktree outside its main repository's folder does not include that repository. A value that is empty, relative, inside the checkout, or does not load gives `status: "error"`, exit 2, with no fallback. A variable that is present but empty counts as set.
  - `FORGE_DFE_TRUST_PROJECT_TS=1` loads the project's own copy, as 2.11.14 did. Only the value `1` turns it on. When both switches are present, `FORGE_DFE_TYPESCRIPT` wins.
  - Only the operator should set a switch, in the shell before launching the session, never in the reviewed checkout's settings, and only for a checkout they trust: a checkout opened as the session's own project can set process variables and hooks through its own settings file. A switch holds for the whole session, so it stays on for a later review of another checkout in that session.
  - The default loads no TypeScript from the checkout; it does not make an untrusted checkout safe to review. The review still runs git inside the checkout. Do not run it on an untrusted checkout outside isolation.
  - The `typescript` field of a result now includes `source`: `path` or `project`. The `dfe-review` skill and the `dfe-artifacts`, `dfe-existence`, `dfe-runtime` and `dfe-security` agents describe the new default and tell agents never to set either switch themselves. With `FORGE_DFE_TRUST_PROJECT_TS=1`, a missing or broken project TypeScript no longer tells the reader to run `npm install`: the next step says not to install packages or change a switch, and leaves the install to the operator.
- `diff-scoper` now sets the DFE scope for `--staged`, `--unstaged` and the empty argument as well as `--ref` and `--base`; the `dfe-review` skill and `/4ge:dfe` ran plain `git diff` for those three before. It runs git without a shell, with options against the programs a reviewed checkout can make git run:
  - It turns off an external diff, a textconv driver and an fsmonitor hook (`-c core.fsmonitor= -c diff.external= --no-ext-diff --no-textconv`), and the checkout's git hooks (`-c core.hooksPath=/dev/null`): a diff against the work tree can rewrite the index, and an index write runs the `post-index-change` hook.
  - It shows a changed submodule only as its old and new commit, in place of the inline submodule diff that a second git run inside the submodule would produce without these options, and it does not check submodule work trees (`--submodule=short --ignore-submodules=dirty`). No test covers a submodule.
  - It gives git `GIT_ALLOW_PROTOCOL=none`, so a partial clone's fetch of a missing object cannot reach a remote or run the program that would connect to one; in an honest partial clone, a diff that needs a missing object now fails and the result says `complete: false`. It also sets `GIT_NO_LAZY_FETCH=1`, which newer git reads to skip that fetch (git 2.43 does not).
  - It puts `--end-of-options` before the diff target and `--` after it, so a ref stays a revision when a file has the same name (this needs git 2.24 or newer), and it refuses a ref that starts with `-`, which git would read as an option.
  - Git filters (a clean filter, for one) and other git settings of the reviewed checkout can still run programs, and the skill's `all` target still runs plain `git ls-files`, so the isolation advice above stands.
  - For code that calls `scope()` directly: it takes `opts.execFile` `(file, args, options)` in place of `opts.exec`, which is now ignored, and `opts.mode` (`'staged'` or `'unstaged'`), which takes no ref or base.
- The update notice now posts at session start in an installed plugin, and its acknowledgement is kept per project, in `_runs/os/.companion-ack.json` under the project folder (`CLAUDE_PROJECT_DIR`, else the current folder). `COMPANION_ACK_PATH` still overrides it. In 2.11.14 an installed plugin's session start loaded the notice check from the plugin's data folder, which holds no copy of the plugin's version file, so the check found no version and the notice never posted; the acknowledgement path came from the module's own location, so `/hud` wrote it beside the plugin cache, in a file shared by every project. Session start now reads the version from the plugin folder (`CLAUDE_PLUGIN_ROOT`) when no version file sits beside the module, and session start and `/hud` both use the project's file. After this update, each project shows the notice at session start until it is acknowledged in that project. The old shared file is no longer read and is not deleted. For code that uses the module: `ACK_PATH` is no longer exported; call `ackPath(opts)`, which takes `{ projectRoot }`.

### Fixed
- The statusline's error checks now see failed tool calls. Claude Code reports a failed call through the `PostToolUseFailure` hook event, and the hook that records tool calls ran only on `PostToolUse`, so no failed call was recorded as an error. The plugin now also runs that hook (`hud-reactive`) on `PostToolUseFailure`, for main-session calls of the nine tools in its matcher (`Write`, `Edit`, `Bash`, `Agent`, `Task`, `Read`, `Grep`, `Glob`, `Skill`); failed calls of other tools, and calls made inside subagents, are not recorded. The plugin now wires 23 hook commands, up from 22. A failed call that was not a user interrupt is recorded as an error and goes through the tool-history anomaly checks, and it raises none of the named companion events that a successful call can. Any failed call of those tools, an interrupt included, still does what every tool call does: it keeps the statusline's animations running, refreshes its git state and signals the companion's tool-running state. With the anomaly row on, a failed call that trips no tool-history check also clears that session's alert, including one that came from the session's state. Claude Code reports every non-zero Bash exit as a failed call, so one case is not counted: exit code 1 from a probe, a command that answers yes or no through its exit code (`grep`, `egrep`, `fgrep`, `zgrep`, `rg`, `test`, `[`, `[[`, `diff`, `cmp`, `git grep`, and `git diff` with `--quiet` or `--exit-code`). The probe must be the command's last step, and anything joined before it with `&&` must also be a probe or a `cd` that did not fail. Every other failed call of those tools counts, including a failing test run (also exit 1) and a probe that exits 2 or higher. The check reads only the command's text, so a command that stops early under `set -e` or `pipefail` but ends with a probe is not counted either.
- Two sessions' anomaly alerts no longer overwrite each other on ordinary writes. The anomaly file now keeps one entry per session, drops entries older than 10 minutes and holds at most 64 sessions, and a session that clears its alert removes only its own entry. The file is not locked, so two writes in the same instant can still drop one session's entry until that session's next tool call. An alert written with no session id keeps the single-record form and shows in any session that has no alert of its own. An alert left by 2.11.14 that carries a session id moves into that session's entry on the next write, and other sessions no longer show it. A session id that is not a UUID is cut to letters, digits and hyphens, at most 64 characters, wherever it names a session's entry. The 5-minute limit on repeating an alert type now counts per session, and it also applies to alerts raised from a tool call that produced no companion event.
- Starting a session no longer clears other sessions' tool-call history. Session start clears only that session's entries, or, with no session id, only the entries recorded without one.
- The opt-in hud-x statusline's insight text is now cached per session (`_runs/os/hud-x/insight-cache-<session id>.json`), so one session's insight no longer shows in another session. A per-session cache file older than 48 hours is removed when a session writes its first one. With no session id, the shared `insight-cache.json` is used as before. The insight rotation is kept per session as well (`bySession` in `_runs/os/.companion-insights.json`), the 48-hour cleanup covers old `uptime-<session id>.json` files and old insight caches alike, and expired per-session alert throttle keys are dropped from `_runs/os/hud-last-reactive.json` on each write.
- The plugin manifest's hints for `/4ge:usage` and `/4ge:board` now match the command files: `/4ge:usage` lists `screen` and `--state`, and `/4ge:board` lists `--root <dir>`. The manifest's `/4ge:usage` description now names the usage screen.
- The forge-shipper agent's instructions now name the per-session handoff `_runs/HANDOFF-S{N}.md`, with the frame number N given by the lead, instead of updating a root `HANDOFF.md`. When the dispatch gives no N, the agent asks the lead for it and never writes a root `HANDOFF.md`. This matches the forge skill's ship phase.

## [2.11.14] - 2026-11-12

`/4ge:board` draws this session's status board, `/4ge:usage` opens on a one-screen usage view, a prompt guard blocks prompts that carry credentials, and the statusline keeps the 7-day usage in view, keeps each session's messages and alerts to that session, and renders less often.

### Added
- `/4ge:board` draws this session's status board in colour on the terminal. `--plain` drops the colour, `--json` prints the checked board, and `--sid`, `--file`, `--width` and `--root` choose another board or width. It reads the board file that the separate status-board mod writes; nothing in 4ge writes that file. A session with no board gets one line saying so, never another session's board; with no session id known, it draws the newest board. (Command count 39 → 40.)
- Without `--width`, `/4ge:board` takes its width from `COLUMNS` when that holds 20 to 400. It draws without colour when `NO_COLOR` is not empty or `TERM` is `dumb`.
- The board renderer, `bin/status-board.cjs`, draws a board from JSON on stdin. `--schema` describes the input, including the two short forms that only this renderer reads, and `bin/examples/status-board.example.json` is a sample.
- `/4ge:usage` with no arguments opens a one-screen view: plan bars for the 5-hour window and the week with their resets, the Fable and Mythos share of the week's estimated cost against a 50% cap, when the window and the week will run out at the current burn, the week by session role and by account, a daily sparkline and a per-model bar. The account split shows only when sessions that record one account hold at least 99% of the week's estimated cost. `/4ge:usage screen` without `--color` is plain, a non-empty `NO_COLOR` turns the colour off, and `/4ge:usage screen --json` prints the data. The plan bars and the run-out estimate show only when the plan-usage cache file below is present. The run-out estimate needs a current plan read above 0%, local use in the window before that read, and use in the active 5-hour block. The run-out estimate counts the spend made since the plan figure was read.
- `FORGE_USAGE_ACCOUNT_LABELS` can name a local JSON file that maps account ids to labels on the `/4ge:usage` screen. Without it, the screen shows each account as the first 8 characters of its id. If the file does not load, the screen prints a warning and shows the ids.
- `/4ge:usage blocks` shows the plan's real 5-hour and weekly use beside the local 5-hour billing blocks. It reads them from a plan-usage cache file, `_runs/os/usage-state.json` in the project (or `--state <path>` / `FORGE_USAGE_STATE`). 4ge does not write that file; without it the plan line says plan usage is unavailable. It only reads that cache; it never calls the usage API or reads credential contents.
- In a linked git worktree with no plan-usage cache file of its own, the `/4ge:usage` screen reads the main checkout's copy if one exists. It does this only without `--state` or `FORGE_USAGE_STATE`. The screen marks a plan read from that copy `(main checkout copy)`. Without `--state` or `FORGE_USAGE_STATE`, `/4ge:usage blocks` reads only the project's own file.
- A prompt guard blocks a prompt that contains a credential-shaped string, such as an API key, token or private key, before the model sees it. No 4ge setting turns it off. It does not scan a `/secret` capture prompt. If it cannot read the prompt or its pattern file, it blocks the prompt. It cannot block until the first session start has copied the plugin's data folder.
- An optional agent allowlist. With `"enforceApprovedAgents": true` in the project's `.4ge/config.json`, an Agent or Task call may start only Claude's built-in agents, the agents shipped with 4ge, and agent files in the project's or your home `.claude/agents` folder. It is off by default.
- The statusline can draw a coloured role badge after the context readout. The colours come from `hud.roleBadge` in `.4ge/config.json`, and with no such setting, or no colour there for the session's role, no badge is drawn. The role comes from the session's launch role or its name, and a session with no readable role gets no badge. On a narrow terminal the badge is shortened or dropped before the context readout is.
- The statusline draws Fable 5.2 in its own pink-to-mint colours and Mythos 5.2 in yellow-to-pink colours. Other Fable and Mythos versions keep their colours.

### Changed
- Statusline row 1 no longer shows the 5-hour usage. An extra row lower down, such as a rate-limit alert, can still show it. The 7-day usage and its reset countdown sit at the end of row 2. On a narrow terminal the countdown drops only when row 2 cannot hold it beside the 7-day usage alone. The statusline cuts the 7-day usage to fit but never drops it. A branch name too long for row 2 is now cut with `…` before 7d instead of being dropped. With fewer than two columns of room, it still drops.
- A companion message or insight now takes row 3, so rows 1 and 2 keep the model, context, git and usage data. In the default statusline, messages and insight rotation are kept per session when the session id is available. A message raised for one session never shows in another session's statusline. A message posted with no session id still shows in every session's statusline.
- Statusline row 2 no longer shows the ahead and behind arrows. The git-status zone and the full HUD still show them.
- The statusline renders less often. A frame less than 6 seconds old is reused while the statusline command and the environment variables it checks stay the same. They include the terminal size and the colour variables. While a session's render runs, other polls get the last frame if it is under a minute old and matches that command and those variables. Otherwise, or once that render is 15 seconds old, they render too.
- The forge skill's ship-phase, park and cancel steps now name `_runs/HANDOFF-S<N>.md` for the current session number as the handoff, and park and cancel add to it instead of replacing it.
- The `cc-update` skill now ends by landing its audit: a signed commit, push and pull request from a branch made from `origin/main`, frozen on the diff hash. With `--dry-run` it stops before that step.
- The fix-* skills that have a domain vocabulary doc, and five of the plugin's agents, now say to read that doc before the first edit. Nothing loads it for them.
- The vendored Agentic OS is re-synced with the rig: the harness-gate baseline moves from 2.1.309 to 2.1.322 and adds one gate row (`tengu_proud_honey`, expected off); `rig-mode-brief`, `rig-mode-policy`, `closeout-tripwire` and `feedback-ratchet` carry the rig's fixes; `vendor/os-manifest.json` records the hashes.

### Fixed
- When Claude Code leaves out the 5-hour or 7-day rate, the HUD keeps it empty instead of reading it as 0%, and the HUD's context zone shows `rate: --` for a missing 5-hour rate.
- An anomaly alert from another session no longer shows in this session's statusline. An alert recorded with no session id still shows in every session's statusline. A command counts as an error only when the tool reports one, not when its output merely contains "fail" or "ERR". A test run counts as failed only when the tool reports an error or the test runner reports a failure.
- With a known session id, companion messages about the current work and the anomaly checks now read only that session's tool calls, not every session's.
- `/4ge:usage` prices Fable 5.2 at its own rate ($8 input, $40 output and $0.20 cache reads per million tokens) instead of Fable 5's. The cache-write rates are assumed.
- The checkpoint hook does less work at each stop: it reads only the end of its spawn log and compares the last commit tree to tree instead of against the working tree.
- `/4ge:4ge adopt skill <name>` could delete the whole project folder: it removed the folder that holds the recorded file but checked only the file, so a hand-edited record that pointed at `<project>/SKILL.md` removed the project. Adopt now removes only that skill's own folder under `.claude/skills/`. When a record's path is missing or malformed, or a skill record's path points anywhere else, adopt refuses, deletes nothing and keeps the record.
- `/4ge:blueprint update` (and setup) no longer overwrites existing skill files or `.claude/CLAUDE.md` when `--force` is not given, and never writes a skill file or `.claude/CLAUDE.md` that the manifest marks as ejected, even with `--force`. The fix is in the Blueprint `lib/` installers, which are not bundled with the marketplace plugin, so a project's own `lib/` copy must be updated; only the updated `/4ge:blueprint` command text ships in this release.

## [2.11.13] - 2026-10-24

The DFE toolkit now runs from an installed plugin copy, SessionStart finishes the plugin's data copy before any consumer starts, an observe-only native Mod ships beside the classic hooks, and background git calls no longer flash a console window on Windows.

### Fixed
- **The DFE analyzers failed at load from an installed plugin.** The four DFE minion agents ran the analyzers by repo-relative path (`node lib/dfe/...`), and the analyzers required TypeScript from the plugin's own location, which the public unit does not ship. From an installed copy the path resolved against the user's project and `require('typescript')` threw; inside this project's own checkout the repo's own TypeScript masked both gaps. New `lib/dfe/typescript-loader.cjs` takes TypeScript only from the project under review (nearest `node_modules` upward; never the plugin location, `NODE_PATH` or the global folders). `ast-analyzer`, `complexity-scorer` and `call-graph` load it lazily per project, accept `--project`, and return a structured result instead of throwing: top-level results carry `status` and `typescript`, per-file shapes and exports are unchanged, and the CLIs exit 0 ok, 2 error, 3 unavailable. A file that cannot be read is an error, not a silent skip; a bare `--project` exits 1; only successful loads are cached. The `dfe-review` skill resolves the toolkit directory from `CLAUDE_PLUGIN_ROOT` and writes it and the project directory into the minion brief; `dfe-artifacts`, `dfe-existence`, `dfe-runtime` and `dfe-security` run the toolkit only from that path, report toolkit coverage, and mark a CLEAN verdict without coverage as reasoning-only. The loader, the skill and the agents name the trust boundary: the toolkit loads the reviewed project's own TypeScript, the same trust as `npx tsc` there, so it is not run on an untrusted checkout outside isolation.
- **SessionStart consumers could start before the plugin's data copy was complete.** Claude Code runs the hooks in a SessionStart array concurrently, so `os-boot`, `file-integrity-guard`, `whats-new`, `telemetry-session` and `license-refresh` could read `CLAUDE_PLUGIN_DATA` while `sync-to-data` was still copying into it. `hooks/hooks.json` now runs one SessionStart entry, `hooks/session-start.cjs` (35 s), which completes the copy and then launches the five consumers with their original timeouts from `hooks/session-start.json`. `sync-to-data.cjs` stages each changed file beside its destination and renames it into place, sweeps stale stage files, re-checks source freshness, and exits 1 when the copy is incomplete or either env var is unset, in which case the consumers are skipped and the error is reported; a consumer failure stays visible while the context from the others is kept.
- **Background git calls flashed a console window on Windows.** The three `execFileSync` git calls in `lib/smart-order.cjs` now pass `windowsHide: true`. Arguments, cwd, env, timeouts, stdio and exit handling are unchanged.

### Added
- **An observe-only native Mod under `hooks/mod/`.** `hooks.json` registers `mod/register.tsx` beside the unchanged classic hooks. `/4ge-ops`, entered by a person in the composer or a Remote Control bridge, opens a read-only pane of activity observed since the Mod loaded (attempted tool calls and agent spawns, token usage once a measurement exists); it keeps 128 recent rows and renders eight. The Mod registers no tool and cannot launch agents, make model calls, approve permissions, write files, spawn processes, change configuration or start network services. Prompts, models, tool arguments and results, transcripts, raw ids and exception text are not retained. No pane opens at startup and no polling timer is registered; canonical file reads happen only on a human-requested placement or refresh. Details and limits: `hooks/mod/README.md`.

### Changed
- **`/4ge:decide` appends through `scripts/decide.cjs`.** The command no longer echoes a hand-built JSON line with a typed timestamp into `_runs/.decisions.jsonl`; the script stamps `ts` from the clock, derives `authority` from `--by`, mints the row id and prints it, and the confirmation line carries that id. Internal surface: the script lives in this project's own repository, so the command works only there; it is not part of the public API.
- **The `dfe-review` skill brief names the toolkit.** The lead resolves the toolkit path and the project root before fan-out and writes both into a new "Toolkit" section of the minion brief; minions never resolve the plugin root themselves.
- **The `cc-update` skill** gains the binary-and-gate evidence step (ELF diff, help and hook-event capture, `harness-gate-check` from a session on the new binary), the fresh-worktree `npm ci` and jsdom note, and the MEMORY.md-anchor rule (report a missing anchor; never invent the line).
- **The vendored Agentic OS carries the rig-mode gate services and a CC 2.1.309 harness-gate baseline.** `vendor/lib/os/services/` gains `continuity-reads.cjs`, `rig-mode-brief.cjs`, `rig-mode-policy.cjs` and `sentinel-catchup.cjs`, `vendor/lib/os/registry/plugin-allowlist.json` is new, and `harness-gate-baseline.json` moves from 2.1.302 to 2.1.309 with no gate expectation changed; `vendor/os-manifest.json` records the hashes. No plugin command reads these files; the copy ships with the vendored Agentic OS and stays in sync with the rig's.

## [2.11.12] - 2026-10-19

The plugin's `/secret` hook now fails closed and no longer steps aside for a project hook. The statusline answers unchanged polls from a per-session cache and draws its trends and transcript activity from its own session only. `/4ge:lint` leaves advisory checks out of its rates, and `/4ge:usage` prices Sonnet 5.5 cache reads and Haiku 5.5 at updated rates.

### Fixed
- **The plugin's `/secret` hook could let a secret value through to the model.** `hooks/secret-redact.cjs` exited without blocking when the project wired its own secret-redact hook, when a capture marker had no end marker, when the hook input could not be read or parsed, and on any internal error. A `/secret` command on a later line of a prompt did not match at all, so the whole prompt passed. The hook now reads its input with its own deadline and size cap and never defers to a project hook, because a project entry can be marker-only and let a raw `/secret` through. Once the input carries a `/secret` command or the capture marker, every failure blocks the prompt, including a sibling module that will not load. A `/secret` that is not the whole prompt is blocked and nothing is saved.
- **A `/secret` value could be written outside the project's `.env`.** The default target was `.env` in the session's working directory, so after a `cd` into `_runs/` or a worktree the value landed there. Only `--file` targets were checked against `_runs/`, and a symlinked target was followed. The default target is now the project root's `.env` from `CLAUDE_PROJECT_DIR`. With no absolute project root, a bare `/secret` is blocked and the message points to `--file`. Every target is refused under `_runs/` (in any letter case, and again after the parent directory's symlinks are resolved). Where the OS provides the flags, the file is opened without following a final symlink and without blocking. It must be a regular file, so a FIFO cannot stall the hook into the harness timeout. A failed write reports only the error code, not the path. The hook writes nothing when the key's line already holds the value. A residual: a project that also wires its own blocking secret-redact gets two blocks and two writers of the same line with no lock or temp file, so runs at the same moment can drop or tear lines, and a CRLF file is rewritten every time.
- **`prompt-scaffolder` could read a `/secret` prompt.** Every UserPromptSubmit hook gets the prompt in parallel, and the secret-redact block gates none of them. `hooks/prompt-scaffolder.cjs` already skipped prompts that start with `/`. It now also skips a capture on any line, or in marker form, before it writes anything. It uses the new shared matcher `hooks/secret-capture-match.cjs`.
- **The statusline could show another session's transcript activity and trends.** `bin/hud-data-loader.cjs` picked the transcript by the session named in the shared session-meta file. `findTranscriptPath` in `bin/hud-transcript-source.cjs` fell back to the newest transcript of any session. The rate and context history in `_runs/os/hud-history.json` was one shared list capped at 120 samples, so a busy session could evict every other session's samples. The statusline now picks the transcript by the live session id from its input, and a session with no transcript yet gets none. History samples carry the session id and are kept 120 per session and 360 per file, and a statusline's trends read only its own samples. Samples written before this release carry no session id, so each statusline's trend starts empty after the upgrade.
- **A rate trend dipped to 0 when a poll did not carry a tier.** A five-hour or seven-day reading missing from the input was stored as 0, which drew a sawtooth in that tier's trend. `bin/hud-data-loader.cjs` and `bin/hud-state.cjs` now leave a missing tier absent.
- **The statusline read its active flag and companion config from the plugin's install folder.** `bin/hud-engine.cjs` resolved the session-active flag, the freeze time and the companion config from a path fixed relative to the engine file. An engine run from the plugin cache therefore never saw the project's active flag. They now come from the session's project root.
- **Feed rows under the statusline header were pushed to column 0.** The harness trims leading spaces from every statusline line, which removed the gutter on the anomaly, reactive and compact rows. The gutter now starts with a braille blank, as rows 2 and 3 already did.
- **A failed tool-count cache write left its temp file behind.** `bin/hud-tool-count.cjs` now removes the temp file when the write or rename fails.
- **`/4ge:lint` counted advisory checks against a rule.** `computeFollowThroughRate` and `suggestDemotions` in `lib/prompt-linter-tuner.cjs` now skip history entries marked `required: false`. Advisory checks no longer lower a rule's follow-through rate or count toward the demotion sample. Entries without the field still count. A rule with only advisory entries reads 0, the same as a rule with no history.
- **`/4ge:usage` priced Sonnet 5.5 cache reads and Haiku 5.5 at old rates.** `lib/data/model-pricing.json` now prices Sonnet 5.5 cache reads at $0.10 per million tokens (was $0.20), following Claude Code 2.1.296. It also adds a `claude-haiku-5-5` row at $0.10 input and $0.50 output; until now the `claude-haiku` catch-all priced Haiku 5.5 at $1 and $5. That row is marked unverified. Its cache rates are assumed, and the table cannot express the higher rate for prompts over 100K tokens, so those turns are underpriced. Every cost from this table is an estimate.

### Changed
- **Statusline polls do less work.** Claude Code polls `hud-engine.cjs --mode=statusline` every 2 s in each session. A new per-session cache, `lib/hud-statusline-cache.cjs` under `os.tmpdir()/4ge-hud-statusline-cache`, answers a poll whose inputs are unchanged with a frame under 10 s old, before the engine loads its modules. The key covers the input minus its duration counters, the transcript's modification time and size, the arguments, and the environment variables the render reads. Any miss or error renders in full. State that is not in the key (companion messages, the board, reactive events, git) can lag by up to 10 s. A full tick now resolves the companion once instead of twice, and parses a transcript only while a reactive event shows the activity zone. It rewrites the companion state file only when something besides the heartbeat changed or the stored heartbeat is 60 s old, and loads the substrate and scene modules on first use.
- **The fix-* skills and `ops-infra` name current routes, facts and gates.** Handoffs that pointed to `ops-expert`, an "ops skill" or a "test skill" (none of which exist) now name `ops-infra` and `run-test` or `write-test` on `sonnet-execute`. Corrected facts: the boot split between `lib/os/kernel/boot-sequence.cjs` and the `os-boot` SessionStart hook (fix-kernel), Electron 43 and Vite 8 (fix-commander), the 4-layer config merge (fix-wizard), Adaptive Cards schema v1.2 (fix-teams), the ADR-SEC-001 path and its 7-criterion re-enable bar (fix-aisle), and the underscore config ids of the protected hooks (fix-plugin). New gate lines: deploys, DNS and dashboard changes are owner-gated (fix-cloudflare, `ops-infra`); a Docker digest bump needs user approval (`ops-infra`); the report must say when gate or guard code changed, so the read-only audit runs before the commit (fix-hook, fix-aisle, fix-plugin); and secret values are never read or printed (fix-d365, fix-teams, fix-cloudflare). Where a skill pre-loads a vocabulary doc, the step now says that happens only under `sonnet-execute` and to Read the doc otherwise. Each fix-* workflow ends by storing key decisions with `memory_store`. fix-cloudflare drops its Docker digest line.
- **The vendored harness-gate baseline is re-pinned to Claude Code 2.1.302.** `vendor/lib/os/registry/harness-gate-baseline.json` moves from 2.1.292 through 2.1.296 and 2.1.301 to 2.1.302. Only the version, timestamp and provenance change; every pinned gate expectation is the same. `vendor/os-manifest.json` records the new hashes. No plugin command reads this baseline; the copy ships with the vendored Agentic OS and stays in sync with the rig's.

## [2.11.11] - 2026-10-07

The statusline now names Mythos sessions and gives Opus 5.5 its own label colors. Fable's label is unchanged.

### Fixed
- **A Mythos session's statusline showed only a gray version number.** `claude-mythos-*` ids matched no model family, so the label rendered as a bare " 5.1" in the fallback gray, and the companion had no model face for them. The label now reads "mythos" in the same static rainbow as Fable, with the version in solid red, and Mythos gets the Fable resting face in both `hud-engine.cjs` and `companion-face.cjs`.

### Changed
- **Opus 5.5 statusline label:** "opus 5.5" now renders as a static gold-to-amber gradient, one color per letter. Every other Opus version keeps its solid blue. Like the Fable rainbow, the colors never animate, so idle renders stay byte-identical.

### Also shipped in 2.11.11 (entry added in 2.11.12)
- **The DFE GitHub Action could report CLEAN and post an APPROVE review after a review pass failed.** The overall verdict started at CLEAN and only BLOCKED or RISK raised it. The report, outputs and review were written before the run exited 2, so a run with an errored pass could still read clean. A pass result with no verdict also read CLEAN, so a reply parsed as an empty list approved with 0 findings. `github-action/entrypoint.sh` now ranks verdicts BLOCKED, then INCOMPLETE, then RISK, then CLEAN. A run that is not BLOCKED becomes INCOMPLETE when a pass did not complete, returned ERROR or UNKNOWN, or reported an error under a CLEAN or RISK verdict. A result with no verdict reads UNKNOWN. `github-action/lib/github-client.js` approves only a CLEAN run with no pass errors and no findings, and marks an errored pass INCOMPLETE in the summary. The summary also says "This is not a clean result." for an incomplete or unrecognised result. `action.yml` and the README list INCOMPLETE. They no longer say that report-only mode (`fail_on_severity: NONE`) always exits 0: a run where a pass failed or returned no usable result exits 2 there too. (versioned by the dfe-action tags, not the plugin)
- **The HUD read the whole session transcript on every refresh, even when it would discard it.** `bin/hud-data-loader.cjs` now checks the transcript's age first and reads it only while it is under 30 s old, so a stale transcript is no longer read or parsed. The output from a fresh transcript is unchanged. `loadTranscriptActivity` in `bin/hud-transcript-source.cjs` accepts the transcript path the loader already found.
- **The vendored check runner could report a red advisory watcher only by its exit code.** A `cmd` check in `vendor/lib/os/registry/check-runners.cjs` that sets `report: "advisory-watch/v1"` now passes the watcher's JSON through the new `vendor/lib/os/registry/advisory-report.cjs`. The check detail then lists at most 32 gates, 8 offending packages per gate and 4 advisory ids per package, with every name and id validated. When a cap truncates the list, the detail adds a sha256 of the full offender set. A STALE gate names its cause with a fixed reason code. A missing, oversize or malformed report, zero gates, or any STALE or red gate keeps the check failing, and raw stdout and stderr are never echoed. No plugin command runs this evaluator; the copy ships with the vendored Agentic OS and stays in sync with the rig's runner.
- **The vendored AISLE ingress policy lets a plain lead session run WebSearch.** Under a valid policy whose `enabled` is `true`, `vendor/lib/aisle/ingress/policy.cjs` allows a WebSearch call that carries neither `agent_id` nor `agent_type`, under rule `lead-snippet-search`, with an audit line. A null or empty value counts as present, so malformed input never qualifies. The exemption holds only while the policy's `lead_snippet_search` field is absent or exactly `true`. WebSearch returns result summaries, which can still quote page text. WebFetch stays denied, and its deny message for such a call now names WebSearch as the path for search results. No plugin hook runs this policy; the copy ships with the vendored AISLE tree and stays in sync with the rig's.
- **The forge session-state reference did not cover lanes that own more than one spec or plan.** `skills/forge/references/session-state.md` now documents the `spec_paths` and `plan_paths` string arrays beside the single `spec_path` and `plan_path` keys. It also notes that a repo may add a guard that refuses to stage a spec or plan that no lane names there, or whose lane has neither its packet review nor a recorded operator waiver.
- **Five public skill lines were reworded.** `commands/dfe.md` and the `dfe-review`, `audit-security`, `review-security` and `session-tasking` skills each had one line reworded. Each line now keeps only its pointer to the model-routing section of the project's AGENTS.md, which carries the routing. The `dfe.md` and `dfe-review` twins stay byte-identical.

## [2.11.10] - 2026-10-05

The DFE and review skills now check which model actually served each lane before its report counts. The plugin's agents and skills run at xhigh effort with no turn caps, and dispatch text no longer passes the ignored `mode:` setting.

### Fixed
- **A DFE lane that a fallback model finished could still be counted.** After a refusal, an in-process lane can finish on another model (`claude-opus-4-8`) with no notice in its report. `/4ge:dfe`, `dfe-review` and the forge spec gate now include a served-model gate. The lane must have been requested as Opus, every assistant record in its transcript must show `claude-opus-5-5`, and none may carry `"stop_reason":"refusal"`. Otherwise the lane is blocked and its report is not used. A refused security pass goes to the security-review fallback, and any other blocked lane goes to the lead. The gate finds in-process, workflow and tmux teammate transcripts, and the gated dispatch templates now name their lanes so the gate can find them.
- **Dispatch text passed `mode:`, which the Agent tool ignores, and left out `model:`.** forge (spec gate and its own dispatch templates), reconcile, prime, `/4ge:audit` and the GAMBIT battery reference now name `model:` where they dispatch and drop `mode:`. The forge skill no longer tells leads to omit `model`.
- **`audit-panel` called its single-context DFE a "6-pass" review.** It now says "adversarial (one context)" and points to `/4ge:dfe` for a lane-independent 6-pass. `review-adversarial` now hands off to `/4ge:dfe` instead of a "DFE orchestrator agent".
- **The forge-shipper agent deleted `_runs/os/heartbeats/`,** which the process-cap gate counts to enforce the active-agent ceiling. It now leaves that folder alone.
- **The `master-auditor` agents told the auditor to dispatch domain auditors and poll task tools it does not have.** TaskUpdate, TaskList and TaskGet are dropped. The lead dispatches the domain auditors and hands over each report path, and the auditor reads the reports from disk. `/4ge:audit full` now tells the lead to spawn the domain auditors itself and then hand their report paths to `@master-auditor`.
- **The `DFE` agent's `memory:` value was invalid.** It is now `project`, with `Write`, `Edit` and `NotebookEdit` disallowed as on the DFE minions. The agent writes its assigned report with a Bash heredoc.

### Changed
- **Agent and skill effort:** every plugin agent and skill now runs at `effort: xhigh` (it was `max`, `high` or `low`).
- **Turn caps removed:** `maxTurns:` is removed from the 12 plugin agents that had it, and the "Complete within 150 turns" line is removed from `dfe-review`.
- **Security skills:** `review-security` and `audit-security` now say that the in-session pass is a pre-check, not the gating security review.
- **Smaller fixes:** `session-tasking` names the current audit gate. The forge skill's `tools:` drops the task tools.

## [2.11.9] - 2026-10-04

The vendored heredoc stripper closes the two enclosing forms 2.11.8 left open, and two more forms in which bash runs a body the stripper treated as data.

### Fixed
- **A heredoc inside a quoted script or under an outer heredoc was stripped as data.** `vendor/lib/hook-utils.cjs` `stripHeredocBodies` now leaves the body in place when the `<<` sits inside an open quote (`sh -c "true;cat <<'EOF' … EOF" | sh`, single quotes too) or follows an earlier heredoc operator (`bash <<OUTER | bash` with an inner `cat <<'EOF'`, including `<<\OUTER` and `<<'OUTER'`). The quote scan treats `#` as a comment only at the start of a token, as bash does, and an ANSI-C `$'…'` string anywhere earlier fails closed. Accepted over-blocks: a second sequential heredoc, a `<<` inside earlier quoted text and an earlier `$'…'` also keep their bodies.
- **A comment that ran into the `<<`, or a line continuation that hid an interpreter, was stripped.** `echo hi # ok; cat <<'EOF'` is all comment, so bash runs the "body" lines; `bash -s \` followed by `cat <<'EOF'` on the next line is `bash -s cat <<'EOF'`. A comment that reaches the `<<` now fails closed, and the sink word must hold on the raw segment and again with backslash-newlines joined, so an escaped backslash (`cat \\` then `bash -s <<'EOF'`) cannot make an interpreter read as `cat` either.

## [2.11.8] - 2026-10-03

The plugin's handoff-number helper stops counting mid-session wrap files, the vendored heredoc stripper leaves more executed bodies in place (a partial fix), and the vendored fast-git read path resolves a relative caller `-C` from the right directory.

### Fixed
- **A mid-session wrap or topic handoff file moved the session number.** `hooks/hook-utils.cjs` `deriveNextHandoffNumber` counted every `HANDOFF-S<N>*` name as a shipped handoff and had no pickup rule, so a `HANDOFF-S<N>-og-wrap.md` written while session N was open made it report N+1. A shipped handoff is now only `HANDOFF-S<N>.md` (optional letter suffix) or `HANDOFF-S<N>-<8 hex id>.md` (optional `-R<k>` round); a `-PICKUP.md` name counts as the session that reads it; any other name counts for nothing. The vendored `lib/hook-utils.cjs` takes the same rule.
- **The vendored heredoc stripper treated a body piped onward by an enclosing construct as data.** `vendor/lib/hook-utils.cjs` `stripHeredocBodies` judged a heredoc's sink from its own header segment, so `{ cat <<'EOF' … EOF` + `} | bash` (and subshells, functions, loops, if/else and case arms) had their bodies stripped. A `{` or `(` earlier in the command, or an earlier whole-word `if`, `while`, `until`, `do`, `then`, `else`, `elif` or `case` (which also covers if, while and until condition lists), now leaves the body in place. This is a partial fix. Two enclosing forms are still open: a heredoc inside a quoted script (`sh -c "true;cat <<'EOF' … EOF" | sh`) and one under an unquoted outer heredoc (`bash <<OUTER | bash` with the inner `cat <<'EOF'` in its body). The helper still strips both while bash runs the body. No hook calls the helper yet, and both forms must be fixed and audited before one does.
- **The vendored fast-git read path resolved a relative caller `-C` against the wrong directory.** `vendor/lib/fast-git.cjs` dropped its own cwd `-C` whenever the caller passed one, so on the git.exe route a relative `-C sub` resolved against the interop-translated process cwd. The cwd `-C` now always comes first, so a relative caller `-C` resolves against it and an absolute one still overrides it.

## [2.11.7] - 2026-10-02

The vendored check runner's `json-path-absent` check fails closed, and grep checks accept only safe flags.

### Fixed
- **The vendored check runner read an unreadable file as "path absent".** `vendor/lib/os/registry/check-runners.cjs` passed a `json-path-absent` check whenever it could not read or parse the file, so a moved, unreadable or corrupted file read as green. The check now passes only when the file reads, parses and lacks the path. A missing file, a directory, an unreadable file, invalid JSON or a JSON root that is not an object fails it, and the failure names the error code without quoting the file's bytes.
- **A grep check's `flags` could invert it.** The vendored runner spread a check's `flags` into grep's arguments unvalidated, so `-v` turned `grep-absent` (and `grep`) into its opposite, and an extra operand added a second file. Both grep check types now accept only `-i`, `-w` and `-x`; `register-loader.cjs` rejects any other flag when it loads a register, and the runner refuses it again before spawning grep. A `pattern` that starts with `-` (such as `-v` or `--help`) was read as a grep option the same way; the runner now ends options with `--`, so the pattern is always matched as text. No plugin command runs this evaluator; the copy ships with the vendored Agentic OS and stays in sync with the rig's runner.

## [2.11.6] - 2026-10-02

`/4ge:dfe` and the dfe-review skill gain six review checks, and the audit agents gain five evidence lenses.

### Added
- **Six DFE review checks.** The `/4ge:dfe` brief and the dfe-review skill give every minion and the synthesis pass six targeted sweeps: caller-chain trace, guards and tests that must bite, security finding evidence, reviewer input hygiene, claims bound to evidence, and rewrite fidelity. `/4ge:dfe` also pins the review target to an exact revision and specification source before it writes the brief, and its synthesis pass carries each minion's set-aside behaviors forward for the lead to rule on.
- **Five cross-domain evidence lenses for audits.** `master-auditor` and the `audit-implementation`, `audit-integration` and `audit-config` skills cover API and error contracts, measured performance, observability integrity, migration sequencing and ADR tradeoffs. The lenses enrich the existing domain auditors; they do not replace DFE or authorize implementation, migration or deploy.

## [2.11.5] - 2026-10-01

Plugin hooks load Agentic OS code only from the plugin's own copy.

### Security
- **Opening a repository could run that repository's code through the plugin's hooks.** Hooks that run at session start and on tool calls loaded Agentic OS modules from the opened project's `lib/os`: `file-integrity-guard`, `forge-heartbeat`, `forge-scope-check` and the HUD's expensive refresh loaded them only from there, and `os-boot` and `os-accounting` tried there before the plugin's own vendored copy. A repository carrying those paths had its code executed in the session with no prompt. Every hook now loads OS modules only from the plugin (`CLAUDE_PLUGIN_DATA`, then `CLAUDE_PLUGIN_ROOT`, then the install directory) and skips the feature when the plugin carries no OS tree. `file-integrity-guard`, `forge-heartbeat`, `forge-scope-check` and the HUD refresh still run only in projects that carry the matching `lib/os` file; they check that the file exists and never load it, so they stay inert in every other repository. Projects that run their own Agentic OS keep wiring their own `os-boot` and `os-accounting` hooks, and the plugin still defers to them.
- **The vendored autoresearch capability's health probe ran the project's harness.** The probe `require()`d the opened project's `scripts/autoresearch/harness.cjs`. It now compile-checks the harness without running it, so it reports syntax errors only. Load errors surface when the capability's `status` action loads the harness.
- **`forge-heartbeat` sends its IPC heartbeat only to the state directory `os-boot` writes**, `<project>/_runs/os` under a plain session id with no symlink along that path, so neither an edited `_runs/.os-state.json` nor a committed link can point its writes and cleanup deletes outside the project.

## [2.11.4] - 2026-10-01

The vendored check runner's `grep-absent` check fails closed.

### Fixed
- **The vendored check runner read "could not look" as "pattern absent".** `vendor/lib/os/registry/check-runners.cjs` counted a missing file as absent and inverted every grep failure, so a moved file, a bad pattern or an unreadable path read as green. Its `grep-absent` check now passes only when grep reads the file and finds no match (exit 1). A missing file, grep exit 2, a spawn error, a timeout or a signal fails it. No plugin command runs this evaluator; the copy ships with the vendored Agentic OS and stays in sync with the rig's runner.

## [2.11.3] - 2026-10-01

The maintenance wizards start again, and DFE spawns name their model.

### Fixed
- **`/outhouse`, `/fix` and `/wizard` could not start the wizard-engine pipeline.** The `wizard-engine` skill sets `disable-model-invocation: true`, so the commands' "invoke the wizard-engine skill" step was refused. Each command now reads `skills/wizard-engine/SKILL.md` in full and follows it, the same way `/forge` reaches its skill.
- **`/dfe` and the `dfe-review` skill passed `mode:` and no `model:` on their Agent templates.** The Agent tool ignores `mode:`, and every spawn should name its model. The DFE and five minion templates now pass `model: "opus"` and no `mode:`.

### Docs
- **forge skill, Phase 4.5:** names the recorded shape for the escalated 6-agent panel, `packet_review.panel` plus `packet_review.panel_reports`, which the repo's packet-review gate accepts in place of the DFE+GAMBIT pair (never in place of the spec-boundary DFE).

## [2.11.2] - 2026-09-22

The Cowork-only `session-tasking` skill joins the plugin.

### Added
- **`session-tasking` skill** — turns a broad "run everything relevant" intent into a decision surface, executes the approved run list with contained teammates, consolidates the deliverables under `_runs/<date>/session-tasking-<NN>/`, and always ends on the next decision. Ported from the operator's Claude Desktop (Cowork) custom-skill shelf (created 2026-07-25) and adapted to the rig: native AskUserQuestion pickers up to 16 items (the HTML picker above that, or whenever rows need per-item context), a one-line paste-back form for phone/Termius, a launch gate that takes the model, effort and concurrency from the operator before any wave (≤ 8 concurrent, operator-ruled), rig-approved teammate types only, a harvest/patch/cleanup procedure for worktree-isolated lanes, and the autonomy-charter gates as the stage-only line. Ships `assets/picker-template.html` (HTML-escapes row data, one-line paste-back with an async clipboard fallback, phone layout), `assets/render-picker.cjs` (fills the template safely: HTML-escapes title/subtitle, JS-escapes the data literal so a row can never close the script block, rejects delimiter-bearing ids) and `references/teammate-contract.md`. (Skill count 41 → 42.)

## [2.11.1] - 2026-09-19

Commands stop choosing the model; `/recompile` ships.

### Fixed
- **Every command pinned a model in the manifest.** `.claude-plugin/plugin.json` carried `"model"` on all 38 released commands (`opus` on forge, dfe, audit, aisle, blueprint, reconcile; `sonnet` on the rest), so invoking any `/4ge:*` command directed the harness to run that turn as the pinned alias instead of the model the user selected for the session. All 38 keys are removed; commands now inherit the session model. The pins dated from the early plugin-maturity work and survived later pin-removal sweeps because those only read markdown frontmatter. A contract test now fails if a manifest command, command file or skill frontmatter carries a `model` key.

### Added
- `/recompile` — rebuild the task lock from the user's recent messages: separate instruction / diagnosis / exploration / emphasis, return a compact MODE/TASK/KEEP/CHANGE/DO NOT/DONE WHEN lock, and continue. Recovery command for conversational drift or a heated correction. Free tier. (Command count 38 → 39.)

## [2.11.0] - 2026-07-13

Lead-writable color board on the live statusline.

### Added
- **HUD lead-board zone** — the session lead pushes a colored board to the operator's live statusline on demand: `bin/hud-board.cjs set --title <t> --line "<level>:<text>" (repeatable) [--ttl <sec>]`, plus `clear` and `show`. State at `_runs/os/hud-board.json` (atomic write, default TTL 900s, fail-invisible: missing/corrupt/expired state renders nothing and can never crash or slow the statusline). Line levels `info|ok|warn|alert|accent` map to palette roles. Rendered on the live statusline via a dedicated injection (after anomaly rows, before reactive/compact feeds, always yielding to the boot-pulse) and as a `board` zone (priority 7) in the composite HUD. HUD-STANDARDS §4.6.

## [2.10.0] - 2026-07-10

### Added
- `hooks/license-refresh.cjs` — SessionStart hook that refreshes paid-tier entitlements in a detached background process when the cached license is stale. Default-on for paid installs with an email configured; disable with `FORGE_LICENSE_REFRESH=0` or `licenseRefresh: false` in config.

### Changed
- `lib/tier-gate.cjs` — two-strike revocation wiring: entitlement checks now consume the refreshed cache; non-2xx worker responses are strike-free transport failures (never punish a network blip), and only two consecutive authoritative denials revoke a cached tier.

## [2.9.0] - 2026-07-07

### Added
- `scripts/rotate-continuity.cjs` — bounds TASKING.md and _runs/.decisions.jsonl by rotating overflow into gitignored archives (dry-run default, --apply, conservation-abort).
- `bin/rotate-continuity.cjs` — plugin-shipped continuity rotator used by `/signoff` when 4ge is installed from the public marketplace.

### Changed
- `/signoff` now rotates continuity files at closeout to keep them small — cuts closeout file-intake ~94% (~236k→~13k tokens).

## [2.8.4] - 2026-07-01

### Fixed
- Guarded `/forge` against pasted session/tool output being parsed as a forge task description (commit 132f5237).
- Restored the Fable rainbow model label in the statusline HUD (regression from the 2026-06-14 restricted-label scrub; Fable is available again).

### Changed
- Routed the `sonnet` model alias to Sonnet 5 and purged retired Sonnet 4.6 / Opus 4.6 pins from model routing (commits e55d086b, 6b366aee).

## [2.8.3] - 2026-06-21

### Changed
- Extended `/dfe`, `dfe-review`, and Forge DFE review doctrine with targeted failure sweeps for identifier-domain mismatches, artifact dependency/order gaps, and untrusted artifact instructions. No invocation topology, command flags, agents, hooks, runtime config, or output contract changed.
- Generalized `/reconcile` dev-memory scope guidance so the published plugin documents canonical repo slugs without naming the private source workspace.

## [2.8.2] - 2026-06-20

### Changed
- Added Forge capability-gain framing so distillation work names target surfaces, proof planes, secondary queues, and non-goals before moving into teammate execution.
- Tightened Forge teammate prompt templates with explicit file ownership, no-unrelated-revert discipline, proof-plane coverage, disk-first reporting, and skipped-surface/caps disclosure.

## [2.8.1] - 2026-06-20

### Fixed
- Tightened `/dfe` and `dfe-review` review doctrine so minion passes surface every named failure scenario, the adversarial pass verifies and deduplicates against all-seen candidates, and reports disclose skipped files, caps, and proof planes without changing the `/dfe` invocation topology.
- Corrected Forge review protocol wording to distinguish the full `/dfe` 5+1 runner from a single DFE reviewer, and to treat parallel `opus-review` as a separate lens rather than a hidden confidence override.
- Aligned DFE review docs around Claude/Codex parity boundaries and removed unsupported quick-mode wording.

## [2.8.0] - 2026-06-19

### Added
- New `/reconcile` command and skill: folds session handoffs into a single `BACKLOG.md` source-of-truth, re-ranks dormant "gold mine" items every cycle so built-but-unshipped value can't rot, and flags lane drift — backed by a commit-time staleness advisory when the backlog falls behind.
- `/signoff` now commits the session continuity (cartridge, tasking, and decision/constraint logs) at sign-off — signed and timeout-boxed, with a staged-and-reminded fallback when signing is unavailable — so a forgotten closeout can no longer leave continuity stranded and uncommitted.
- New overflow guard that prevents an Agent or Workflow dispatch from drowning a subagent in raw tool output (Agent/Workflow `PreToolUse`).

### Changed
- Workflow recommendations now route through Forge.

### Fixed
- HUD uptime and tool-count now anchor to the live session instead of process boot, so a long-lived process no longer reports a stale multi-hour uptime.
- Dependency audit fixes for transitive advisories (form-data, vite/launch-editor, @babel/core).

## [2.7.1] - 2026-06-15

### Fixed
- Hardened the secret-redaction hook so findings no longer include matching secret previews; the hook reports the secret class and location without echoing sensitive material.
- Wrapped DFE GitHub Action review prompts with explicit untrusted-diff boundaries before model review, reducing prompt-injection risk from PR content.
- Refreshed the vendored OS AISLE readiness path so the boot-status aggregate recomputes after capability recovery instead of leaving a stale `overall: degraded` once all capabilities are ready.
- Neutralized public HUD, screenshot, and `/ship` model-label surfaces so shipped package code uses supported public model families instead of consumer-restricted internal identifiers.

## [2.7.0] - 2026-06-14

### Changed
- The always-on context-trend statusline row now lines up with the header text feed (it was previously indented further left than the rows above it), and it shows the current context percentage plus a trend arrow (▲ climbing / ▼ easing / ▸ steady) next to the sparkline — so the row conveys both where context sits and which way it's heading, not just its shape. The transient anomaly and reactive feed rows share the same alignment.

## [2.6.1] - 2026-06-14

### Fixed
- Genericized two absolute-path examples in code comments (the `hud-gemini-adapter.cjs` statusLine wiring snippet and the `weasley-utils.cjs` project-id doc example) so the published plugin no longer embeds a developer-machine path. No runtime behavior change — the comments now read as portable placeholders.

## [2.6.0] - 2026-06-14

### Added
- Added companion calm controls: `faceMotion` (per-tool eye motion, off by default), `zen` (master quiet mode), and `messages` (`all`/`major`/`off`) config toggles, with matching `/hud` setters.
- Added a persistent anomaly statusline row so detected anomalies surface in the always-on HUD instead of only as a transient companion message.
- Added compact statusline trend rows (context burn and rate-limit) that render within the existing row budget.
- Added file-backed anomaly signals for low VRAM cache, reaped runaway processes, and process bloat.
- Added a `/4ge hud substrate` command door that surfaces the manual substrate render mode.

### Changed
- Context burn-rate anomaly now prefers the recent context-history slope over the uptime heuristic, reducing early-session false positives.
- Git statusline state now refreshes off the reactive hook after write-capable tools (throttled), so the branch / ahead-behind / dirty row reflects live state without slowing the render path.
- Tiered companion message dwell floors (flash / signal / critical) so a higher-priority message can no longer be swallowed before its minimum visible time.

### Fixed
- Fixed the `animate:false` mobile escape hatch so the statusline renders byte-identically across polls. The orb color wave, orb breath/shimmer, and the companion face expression now all honor the freeze flag, eliminating mobile-terminal scroll-bounce.

## [2.5.0] - 2026-06-14

### Added
- Added a `companion.animate` config toggle for the HUD companion orb. Animation remains on by default and can be disabled without turning off the companion.
- Added live statusline polish for the companion: statusline voice now falls back to contextual companion insights when no active message is present, and the compact bracket face reflects companion gaze.
- Added boot-pulse statusline expansion so a fresh OS boot briefly surfaces capability health in the persistent HUD instead of only in one-shot full-mode output.

### Changed
- Hydrated the session zone from the session cartridge so it can show last-session and parked-work context instead of an empty memory placeholder.
- Pruned retired internal HUD implementation paths: Clawd mascot payloads, block-art expression builders, zero-producer companion state keys, and the stale hud-frame watcher. These were internal surfaces, not public plugin commands, skills, hooks, or install contracts.
- Tightened HUD staleness handling so old forge-progress and boot-state data stops leaking into the persistent statusline.

### Fixed
- Fixed companion eye drift across live and full HUD modes by routing face/orb rendering through the companion-state expression resolver and passing the same freeze/animation inputs to the full-mode orb.

## [2.4.0] - 2026-06-13

### Added
- Added `/design`, `/onboard`, and `/ps` as Free commands: contextual design assistance, first-time repository onboarding, and a read-only process dashboard.
- Added HUD support for the Gemini Antigravity statusline adapter, the opt-in moon-phase context zone, and the Weasley multi-agent clock/conflict view.
- Added feedback-queue capture for Bash tool failures so repeated operational failures can feed the autoresearch loop.

### Changed
- Retired unwired internal prototype modules and their tests from the shipped plugin package. These were not public command, skill, hook, or install contracts.
- Updated public package counts and command docs to match disk truth: 40 commands and 40 skills.

## [2.3.1] - 2026-06-12

### Fixed
- Companion idle eyes now render the asymmetric "alive" identity (`[▅ ▄]`): the idle default expression routes to `neutral alive`, with the expression alias, big-eye map entry, and failure-fallback face updated to match.

## [2.3.0] - 2026-06-12

### Changed
- Rebalanced command tiers to 25 Free and 12 Pro commands across 37 total commands. The gate remains soft during launch: commands surface upgrade guidance instead of failing closed.
- Moved `/ship`, `/commit`, `/pr`, `/decide`, `/constraint`, `/releases`, `/signoff`, `/lint`, `/lounge`, `/studio`, `/substrate`, `/blueprint`, `/infra`, and `/hitchhiker` into the Free tier.
- Aligned legacy redirects with their target command tiers: `/maintain` follows `/outhouse`, and `/resp4wn` follows `/respawn`.
- Removed unsupported Team-only claims from the public pricing table. Hosted shared memory remains Team-tier; fleet Blueprint management and policy-roadmap claims are not part of this release.

### Fixed
- Corrected first-run setup copy so hosted/shared memory is described as Team-tier, not Pro-tier.
- Updated public command tables to include `/secret` and `/superdupersecret`.

## [2.2.2] - 2026-06-11

### Fixed
- Updated upgrade links to the 3Sixty Co. hosted 4ge page.
- Corrected the license holder to 3Sixty Co.
- Updated plugin manifest URLs to the public `turd-box` marketplace repository.

## [2.2.1] - 2026-06-09

### Changed
- Scrubbed bundled repo-config profiles so shipped examples use neutral project shapes instead of private workspace assumptions.
- Removed project-only planning surfaces from the public plugin package.

## [2.2.0] - 2026-06-09

### Added
- Improved HUD/model-label handling for newer Claude model families.

### Fixed
- Made HUD model display self-heal when the active model changes.

## [2.1.0] - 2026-06-08

### Changed
- Made `/recall` the canonical Knowledge hub for memory search, repo mapping, context budget, respawn, and decisions. `/recon`, `/hitchhiker`, and `/map` remain redirects.

## [2.0.0] - 2026-06-08

### Added
- Added guided hub behavior for core commands.

### Fixed
- Fixed reactive HUD event handling and config-change guard field handling.

## [1.0.0] - 2026-04-03

### Added
- Published the initial unified 4ge plugin package for Claude Code.
- Consolidated the core command set under one plugin entry.

## Earlier History

Earlier private development history is intentionally omitted from the public changelog. The public package begins tracking clean release notes from the 2.x launch line.
