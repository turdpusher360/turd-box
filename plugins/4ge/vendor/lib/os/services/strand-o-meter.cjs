// @ts-check
'use strict';

/**
 * strand-o-meter.cjs
 *
 * Postmortem P2 (_runs/2026-07-02/postmortem-ecosystem-stranded-work.md):
 * work strands portfolio-wide (unpushed branches, dirty trees, sole-copy
 * stashes) with no liveness signal until an operator notices by intuition.
 * This module gives that class a heartbeat: per configured repo, it reports
 * branches ahead of their upstream, branches with no upstream (never pushed,
 * or their upstream is gone) that hold work the default branch lacks, the
 * newest branch names of both kinds, dirty-tree entry count + oldest-file
 * age, and stash count + oldest age.
 *
 * A branch pushed to its own remote branch and in sync with it (the head of
 * an open pull request) is not a local strand, so the branch scan never
 * counts it. The background refresh therefore also reads each GitHub repo's
 * open pull requests (one bulk read-only `gh pr list` per repo, see
 * fetchOpenPrs) and the boot summary names each one on an `[open-prs]` line.
 * `--open-prs` prints a live list for /signoff.
 *
 * PERFORMANCE CONTRACT: scanning N repos with several `git` subprocess calls
 * each is too slow for the SessionStart boot budget, especially on drvfs
 * (Windows drive) mounts where git can take seconds per call (see file-integrity's
 * boot() comment on the same class of slowness). This module is therefore
 * split into a fast, boot-safe read path and a slow, detached write path:
 *
 *   - `loadCachedStatus()` / `summarizeStrandStatus()` — read the last scan
 *     result from `_runs/os/strand-status.json`. Near-instant.
 *   - `isCacheStale()` — true when the cache is missing or older than
 *     `DEFAULT_STALENESS_HOURS` (6h). Documents the staleness window: a
 *     strand can be up to ~6h old before the boot brief reflects it, in
 *     exchange for zero synchronous scan cost at boot.
 *   - `kickBackgroundRefresh()` — spawns THIS FILE as a detached,
 *     stdio-ignored child process with `--refresh`, which runs the actual
 *     `scanPortfolio()` work and writes the cache atomically, then exits.
 *     Debounced via a `.strand-refreshing` sentinel (10 min) so rapid
 *     SessionStarts (compact, /clear) don't stack concurrent scans.
 *
 * The SessionStart caller (os-boot.cjs) should call `loadCachedStatus()` +
 * `summarizeStrandStatus()` for the brief line, and separately call
 * `isCacheStale()` + `kickBackgroundRefresh()` to queue the next scan — but
 * MUST NOT await the refresh or call `scanPortfolio()` inline at boot.
 *
 * Fail-open throughout: a missing repo, a non-git directory, or a timed-out
 * git call is skipped with a `note`, never thrown. This is an advisory
 * instrument, not a gate.
 *
 * SAFETY HARDENING (upstream, post-incident — see git blame / heartbeats-build-
 * report.md §9 for the full incident writeup):
 *   - Every git call runs with `GIT_OPTIONAL_LOCKS=0` — never take the index
 *     lock (a live incident: a background scan's stray git process left a
 *     stale `.git/index.lock` that blocked all commits for 38 minutes).
 *   - Dirty-tree scanning uses `--untracked-files=normal`, not `=all` — the
 *     deep per-file untracked enumeration was the dominant cost of a
 *     measured 24.9s worst-case `git status` call on this repo.
 *   - `scanPortfolio([])` and `kickBackgroundRefresh()` both treat an empty
 *     repo list as "nothing to scan, exit immediately" — no git call, no
 *     spawn. (A prior bug conflated "explicit empty array" with "no array
 *     provided" and silently fell back to the real default config, which is
 *     exactly how an empty-repos TEST fixture leaked two real, long-running
 *     scans of this rig's actual portfolio.)
 *   - The `--refresh` CLI child self-terminates past `MAX_RUNTIME_MS` and
 *     writes its own pid into the sentinel file for diagnosability — see
 *     the honest limitations noted at `MAX_RUNTIME_MS`'s definition.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { gitRead } = require('../../fast-git.cjs');

// upstream fix: the repo list is WORKSPACE-scoped rig data (absolute host
// paths), not shippable code — it previously lived at lib/os/config/
// portfolio-repos.json, which sync-plugin-os.cjs vendors into the public
// plugin, and its internal-reference tripwire correctly refused to ship it
// (one of the configured rig paths matched an existing forbidden-pattern
// anchor). `.4ge/` sits entirely outside the vendored dirs (lib/os,
// lib/aisle) — same reasoning as the infra.cjs container registry, which
// loads its rig-specific stack list from `.4ge/config.json`
// `infra.containers` rather than a hardcoded array.
// Resolved as a function (not a module-load-time constant) so it always
// reflects the CALLER's cwd, matching tier-gate.cjs's `_licensePath()`
// pattern ("resolved dynamically so cwd/homedir mocks work in tests").
function defaultConfigPath() {
  return path.join(process.cwd(), '.4ge', 'portfolio-repos.json');
}

const CACHE_FILENAME = 'strand-status.json';
const SENTINEL_FILENAME = '.strand-refreshing';
const DEFAULT_STALENESS_HOURS = 6;
// Measured live on this repo (upstream): `git status --porcelain --untracked-
// files=all` alone took 24.9s on Windows-mounted drvfs — consistent with the
// postmortem's file-integrity.cjs precedent ("13-20s CONSISTENTLY"). A
// 15s timeout silently produced dirtyCount:null (timed out, not clean) in
// the same smoke test. 45s comfortably covers that with headroom, and costs
// nothing at boot because this only runs in the detached background
// process — never in the SessionStart hook itself.
const GIT_TIMEOUT_MS = 45000;
const REFRESH_DEBOUNCE_MS = 10 * 60 * 1000;
// Upper bound on one refresh child's total wall-clock: 7 repos x 3 git
// calls each x 45s worst-case GIT_TIMEOUT_MS = ~15.75min pathological
// ceiling if every single call maxed out. 15min gives no extra headroom on
// purpose — this is a last-resort self-terminate for a genuinely runaway
// scan, not a normal-case bound. HONEST LIMITATION: this timer can only
// fire once control returns to the event loop between synchronous
// `spawnSync` git calls — it cannot preempt a single git call already
// blocked in kernel D-state (uninterruptible I/O wait, e.g. a wedged drvfs
// mount), which is the exact state the 40+min leaked processes were found
// in. For that class, GIT_OPTIONAL_LOCKS=0 (above) is the effective
// defense — it stops the hung process from EVER holding .git/index.lock in
// the first place, independent of whether the process itself terminates.
const MAX_RUNTIME_MS = 15 * 60 * 1000;
// Upper bound on the number of candidate branches to run the per-branch
// `git cherry` merged-residue refinement over (see countAheadBranches). The
// cap counts candidates left after the one-call `--no-merged` prefilter, not
// every local branch: it bounds the cherry forks, which is its purpose. Above
// it, the refinement is skipped and the prefiltered raw count is used.
const BRANCH_REFINE_CAP = 200;
// How many branch names a scan keeps per list (newest first) and how many the
// boot summary prints per list. The counts always carry the full totals.
const BRANCH_NAME_KEEP = 50;
const SUMMARY_NAMES_SHOWN = 3;

/**
 * Load the list of portfolio repo roots from a JSON config file. Defaults to
 * `<cwd>/.4ge/portfolio-repos.json` — a workspace-local, gitignored file
 * (rig-specific absolute paths). Fail-open: a fresh install / missing file /
 * malformed content / non-array shape all return [] (no scan, no crash) —
 * `summarizeStrandStatus()` already renders that as "no scan yet".
 *
 * @param {string} [configPath]
 * @returns {string[]}
 */
function loadPortfolioConfig(configPath) {
  const p = configPath || defaultConfigPath();
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x) => typeof x === 'string' && x.length > 0);
  } catch {
    return [];
  }
}

/**
 * Run a git subcommand in a given repo, tolerating timeout/spawn failure.
 * Distinguishes a real failure from a clean/empty result — mirrors the
 * file-integrity.cjs pattern of not conflating "git could not run" with "git
 * ran and found nothing".
 *
 * @param {string[]} args
 * @param {string} cwd
 * @returns {{ ok: boolean, stdout: string, reason: string|null }}
 */
function runGit(args, cwd) {
  try {
    const result = gitRead(args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      // A background/status-style scan must NEVER take git's optional locks
      // (index refresh, untracked-cache write-back) — a background caller
      // holding .git/index.lock, even briefly, collides with real git work
      // (commits, `git status` from the operator) and can strand a stale
      // lock if the background process is killed mid-write. This is the
      // standard mechanism for exactly this class of caller (VS Code's git
      // integration sets the same env var for its background status polls).
      // Real incident, this session: a strand-o-meter-era git process left
      // a 0-byte .git/index.lock that blocked all commits for 38 minutes.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    if (result.error || result.signal) {
      const reason = result.error ? (/** @type {NodeJS.ErrnoException} */(result.error).code || result.error.message) : `killed:${result.signal}`;
      return { ok: false, stdout: '', reason };
    }
    if (result.status !== 0) {
      const reason = (result.stderr || '').trim().split('\n')[0] || `exit:${result.status}`;
      return { ok: false, stdout: result.stdout || '', reason };
    }
    return { ok: true, stdout: result.stdout || '', reason: null };
  } catch (err) {
    return { ok: false, stdout: '', reason: (err && err.message) || 'unknown error' };
  }
}

/**
 * Resolve a repo's default branch ref (e.g. "origin/main") for the merged-residue
 * refinement below. Tries origin/HEAD, then common fallbacks. Returns null when
 * none resolves — callers then keep the raw ahead-count (fail-open).
 *
 * @param {string} repoPath
 * @returns {string|null}
 */
function resolveDefaultBranch(repoPath) {
  const head = runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoPath);
  if (head.ok && head.stdout.trim()) return head.stdout.trim();
  for (const cand of ['origin/main', 'origin/master', 'main', 'master']) {
    const v = runGit(['rev-parse', '--verify', '--quiet', `${cand}^{commit}`], repoPath);
    if (v.ok && v.stdout.trim()) return cand;
  }
  return null;
}

/**
 * Count local branches that hold genuinely-unmerged work ahead of the portfolio.
 *
 * Two kinds of CANDIDATE, kept apart in the result:
 *   - ahead: its configured upstream reports it "ahead" (`count`, `names`);
 *   - no upstream: no upstream is configured, or the configured one is gone
 *     (`[gone]`), so no remote copy is known (`noUpstream`, `noUpstreamNames`).
 * A branch in sync with (or only behind) an upstream that exists is not a
 * candidate: its work has a remote copy.
 *
 * Before the cherry pass, one `git for-each-ref --no-merged=<default>` call drops
 * every candidate whose tip is already an ancestor of the default branch (a
 * true merge or fast-forward leaves nothing unique). This keeps the cherry pass
 * small on repos with many old local branches.
 *
 * An ahead candidate's upstream reports it "ahead". But a
 * branch that was squash- or rebase-merged into the default branch stays "ahead
 * of upstream" forever — its original commits still exist locally even though
 * their content already landed. Counting those as stranded is a persistent false
 * positive (upstream: 13/13 branches flagged on drop_stream were all merged PRs).
 *
 * Refinement: for each candidate, `git cherry <default> <branch>` compares by
 * PATCH-ID. A '-' line means that commit is already patch-applied in the default
 * branch; '+' means it is not. A branch whose ahead-commits are ALL '-' is merge
 * residue and is NOT counted; a branch with any '+' commit has real unmerged work
 * and IS counted.
 *
 * HONEST LIMITATION (upstream): patch-id equality only holds when the merged content
 * still matches. A squash-merge whose lines were further changed on the default
 * branch afterwards has a DIFFERENT patch-id, so `git cherry` (and any diff- or
 * merge-tree comparison) cannot recognize it as merged — only the PR/merge event
 * can. Those diverged squash-merges stay counted here. That is a conservative
 * over-count (this instrument never HIDES a strand), not a silent drop.
 *
 * Bounded + fail-open: with no resolvable default branch, or more than
 * BRANCH_REFINE_CAP candidates left after the prefilter, the cherry pass is
 * skipped and the raw candidates count; a failed prefilter keeps every
 * candidate; any git failure counts the branch (better to over-flag than to
 * hide a strand).
 *
 * Fields are separated by NUL (`%00`) because a branch name may contain '|'.
 * Rows come newest first (`--sort=-committerdate`), so the kept names are the
 * newest strands.
 *
 * @param {string} repoPath
 * @returns {{ count: number|null, names: string[], noUpstream: number|null, noUpstreamNames: string[], reason: string|null }}
 */
function countAheadBranches(repoPath) {
  const r = runGit(
    ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%00%(upstream)%00%(upstream:track)', 'refs/heads'],
    repoPath,
  );
  if (!r.ok) return { count: null, names: [], noUpstream: null, noUpstreamNames: [], reason: r.reason };

  /** @type {Array<{ name: string, kind: 'ahead'|'noUpstream' }>} */
  const candidates = [];
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const [name, upstream = '', track = ''] = line.split('\0');
    if (!name) continue;
    if (!upstream || track.includes('[gone]')) {
      candidates.push({ name, kind: 'noUpstream' });
      continue;
    }
    const m = track.match(/ahead (\d+)/);
    if (m && parseInt(m[1], 10) > 0) candidates.push({ name, kind: 'ahead' });
  }

  let kept = candidates;
  const def = candidates.length > 0 ? resolveDefaultBranch(repoPath) : null;
  if (def) {
    const nm = runGit(['for-each-ref', `--no-merged=${def}`, '--format=%(refname:short)', 'refs/heads'], repoPath);
    if (nm.ok) {
      const unmerged = new Set(nm.stdout.split('\n').filter(Boolean));
      kept = kept.filter((c) => unmerged.has(c.name));
    }
    if (kept.length <= BRANCH_REFINE_CAP) {
      kept = kept.filter((c) => {
        const ch = runGit(['cherry', def, c.name], repoPath);
        if (!ch.ok) return true; // fail-open: can't prove merged -> count it
        // Any '+' line is a commit not patch-present in the default branch -> a real
        // strand. All-'-' (or empty) means every ahead-commit already landed -> residue.
        return ch.stdout.split('\n').some((l) => l.startsWith('+'));
      });
    }
  }

  const ahead = kept.filter((c) => c.kind === 'ahead').map((c) => c.name);
  const noUp = kept.filter((c) => c.kind === 'noUpstream').map((c) => c.name);
  return {
    count: ahead.length,
    names: ahead.slice(0, BRANCH_NAME_KEEP),
    noUpstream: noUp.length,
    noUpstreamNames: noUp.slice(0, BRANCH_NAME_KEEP),
    reason: null,
  };
}

/**
 * Count dirty-tree entries (modified/staged files, plus untracked files —
 * untracked DIRECTORIES count as one entry, not recursively expanded) and
 * the age in days of the oldest one.
 *
 * Uses git's default `--untracked-files=normal` (one line per untracked dir,
 * not per file inside it) rather than `=all`. Measured live on this repo
 * (upstream): the deep `=all` enumeration was the dominant cost of the 24.9s
 * worst-case `git status` call this module's timeout is sized around — a
 * large untracked directory (build output, caches) forces git to stat every
 * file inside it individually. `=normal` trades exact untracked-file-count
 * precision for a bounded, much cheaper scan; a stranded untracked directory
 * still shows up as (at least) one flagged entry, which is enough for the
 * heartbeat's purpose (detect that something is there, not enumerate it).
 *
 * @param {string} repoPath
 * @returns {{ count: number|null, oldestAgeDays: number|null, reason: string|null }}
 */
function scanDirtyTree(repoPath) {
  const r = runGit(['status', '--porcelain', '--untracked-files=normal'], repoPath);
  if (!r.ok) return { count: null, oldestAgeDays: null, reason: r.reason };
  const lines = r.stdout.split('\n').filter(Boolean);
  let oldestMtime = null;
  for (const line of lines) {
    // Porcelain v1: "XY PATH" or "XY PATH -> PATH2" (renames use the new path).
    let rel = line.length > 3 ? line.slice(3) : '';
    const arrow = rel.indexOf(' -> ');
    if (arrow !== -1) rel = rel.slice(arrow + 4);
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    if (!rel) continue;
    try {
      const st = fs.statSync(path.join(repoPath, rel));
      if (oldestMtime === null || st.mtimeMs < oldestMtime) oldestMtime = st.mtimeMs;
    } catch {
      // Deleted/renamed-away path — still counts as a dirty entry, just has
      // no age contribution.
    }
  }
  const oldestAgeDays = oldestMtime === null ? null : Math.floor((Date.now() - oldestMtime) / 86400000);
  return { count: lines.length, oldestAgeDays, reason: null };
}

/**
 * Count stashes and the age in days of the oldest one.
 *
 * @param {string} repoPath
 * @returns {{ count: number|null, oldestAgeDays: number|null, reason: string|null }}
 */
function scanStashes(repoPath) {
  const r = runGit(['stash', 'list', '--format=%gd|%ci'], repoPath);
  if (!r.ok) return { count: null, oldestAgeDays: null, reason: r.reason };
  const lines = r.stdout.split('\n').filter(Boolean);
  let oldestMs = null;
  for (const line of lines) {
    const sep = line.indexOf('|');
    if (sep === -1) continue;
    const dateStr = line.slice(sep + 1);
    const t = Date.parse(dateStr);
    if (Number.isFinite(t) && (oldestMs === null || t < oldestMs)) oldestMs = t;
  }
  const oldestAgeDays = oldestMs === null ? null : Math.floor((Date.now() - oldestMs) / 86400000);
  return { count: lines.length, oldestAgeDays, reason: null };
}

/**
 * Scan one repo. Fail-open: a missing path, a non-git directory, or a git
 * failure across all three checks produces `{ ok: false, note }` rather than
 * throwing.
 *
 * @param {string} repoPath
 * @returns {object}
 */
function scanRepo(repoPath) {
  if (!repoPath || typeof repoPath !== 'string') {
    return { repo: String(repoPath), path: repoPath || null, ok: false, note: 'invalid repo path' };
  }
  const name = path.basename(repoPath);
  try {
    if (!fs.existsSync(repoPath)) {
      return { repo: name, path: repoPath, ok: false, note: 'repo not found' };
    }
    if (!fs.existsSync(path.join(repoPath, '.git'))) {
      return { repo: name, path: repoPath, ok: false, note: 'not a git repo' };
    }
  } catch {
    return { repo: name, path: repoPath, ok: false, note: 'stat failed' };
  }

  const ahead = countAheadBranches(repoPath);
  const dirty = scanDirtyTree(repoPath);
  const stash = scanStashes(repoPath);

  if (ahead.count === null && dirty.count === null && stash.count === null) {
    const reason = ahead.reason || dirty.reason || stash.reason || 'unknown';
    return { repo: name, path: repoPath, ok: false, note: `git unavailable (${reason})` };
  }

  return {
    repo: name,
    path: repoPath,
    ok: true,
    branchesAhead: ahead.count,
    branchesAheadNames: ahead.names,
    branchesNoUpstream: ahead.noUpstream,
    branchesNoUpstreamNames: ahead.noUpstreamNames,
    dirtyCount: dirty.count,
    dirtyOldestAgeDays: dirty.oldestAgeDays,
    stashCount: stash.count,
    stashOldestAgeDays: stash.oldestAgeDays,
  };
}

/**
 * Scan every configured repo. This is the SLOW path — never call inline
 * from a SessionStart hook; run it via `kickBackgroundRefresh()` instead.
 *
 * `repoPaths` is honored EXACTLY as passed when it's an array — an explicit
 * `[]` means "scan zero repos" and returns instantly with no git calls.
 * Only `undefined`/non-array falls back to `loadPortfolioConfig()`. (upstream:
 * a prior version checked `repoPaths.length` as part of the discriminator,
 * which silently treated a real, intentional `[]` the same as "not
 * provided" and re-read the DEFAULT config instead — the exact mechanism
 * that turned an empty-repos test fixture into a real scan of this rig's
 * actual portfolio, leaking two long-running `git status` processes.)
 *
 * @param {string[]} [repoPaths] - defaults to `loadPortfolioConfig()`
 * @param {{ configPath?: string }} [opts]
 * @returns {{ scannedAt: string, results: object[] }}
 */
function scanPortfolio(repoPaths, opts) {
  const options = opts || {};
  const paths = Array.isArray(repoPaths) ? repoPaths : loadPortfolioConfig(options.configPath);
  const results = paths.map(scanRepo);
  return { scannedAt: new Date().toISOString(), results };
}

// ---------------------------------------------------------------------------
// Open pull requests. Read only by the detached refresh child and by the
// `--open-prs` CLI, never on the boot hot path. Fail-open: a repo whose read
// fails is recorded as unread, never dropped.
// ---------------------------------------------------------------------------
const GH_TIMEOUT_MS = 90 * 1000;
const OPEN_PR_BUDGET_MS = 6 * 60 * 1000;
const OPEN_PR_LIMIT = 100;
const PR_TEXT_MAX = 80;
const PR_JSON_FIELDS = 'number,title,headRefName,isDraft,author,updatedAt';

/**
 * "owner/name" from a GitHub remote URL (https, ssh or scp form), else null.
 *
 * @param {unknown} url
 * @returns {string|null}
 */
function parseGitHubSlug(url) {
  if (typeof url !== 'string') return null;
  const m = url.trim().match(/github\.com[:/]([^/\s:]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Third-party text (titles, branch names): no control characters, bounded. */
function cleanText(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, PR_TEXT_MAX) : '';
}

/**
 * One bounded, non-interactive, read-only gh call.
 *
 * @param {string[]} args
 * @returns {{ ok: boolean, stdout: string, reason: string|null }}
 */
function runGhDefault(args) {
  try {
    const r = spawnSync('gh', args, {
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
    });
    if (r.error) {
      const code = /** @type {NodeJS.ErrnoException} */ (r.error).code;
      return { ok: false, stdout: '', reason: code === 'ETIMEDOUT' ? 'gh timed out' : `gh did not run (${code || 'error'})` };
    }
    if (r.status !== 0) return { ok: false, stdout: '', reason: `gh exit ${r.status === null ? 'signal' : r.status}` };
    return { ok: true, stdout: r.stdout || '', reason: null };
  } catch {
    return { ok: false, stdout: '', reason: 'gh did not run' };
  }
}

/**
 * Read the open pull requests of every GitHub repo behind `repoPaths` (by the
 * `origin` remote), one bulk `gh pr list` per distinct repo. Non-GitHub and
 * remote-less repos are skipped.
 *
 * Bounded: each gh call is killed after GH_TIMEOUT_MS, and once `budgetMs`
 * has passed the remaining repos are recorded as not read, so the refresh
 * child finishes well inside MAX_RUNTIME_MS.
 *
 * @param {string[]} repoPaths
 * @param {{ runGh?: (args: string[]) => { ok: boolean, stdout: string, reason: string|null }, originUrl?: (repoPath: string) => string|null, budgetMs?: number, now?: () => number }} [opts]
 * @returns {{ fetchedAt: string, repos: object[] }}
 */
function fetchOpenPrs(repoPaths, opts) {
  const options = opts || {};
  const runGh = options.runGh || runGhDefault;
  const now = options.now || Date.now;
  const budgetMs = typeof options.budgetMs === 'number' && Number.isFinite(options.budgetMs) ? options.budgetMs : OPEN_PR_BUDGET_MS;
  const started = now();
  const originUrl = options.originUrl || ((p) => {
    const r = runGit(['remote', 'get-url', 'origin'], p);
    return r.ok ? r.stdout.trim() : null;
  });
  const seen = new Set();
  /** @type {object[]} */
  const repos = [];
  for (const repoPath of Array.isArray(repoPaths) ? repoPaths : []) {
    let slug = null;
    try { slug = parseGitHubSlug(originUrl(repoPath)); } catch { slug = null; }
    if (!slug || seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    const repo = slug.split('/')[1];
    if (now() - started > budgetMs) { repos.push({ repo, slug, ok: false, note: 'not read (time budget spent)' }); continue; }
    const r = runGh(['pr', 'list', '--repo', slug, '--state', 'open', '--limit', String(OPEN_PR_LIMIT), '--json', PR_JSON_FIELDS]);
    if (!r.ok) { repos.push({ repo, slug, ok: false, note: r.reason || 'gh failed' }); continue; }
    let list = null;
    try { list = JSON.parse(r.stdout); } catch { list = null; }
    if (!Array.isArray(list)) { repos.push({ repo, slug, ok: false, note: 'unreadable gh output' }); continue; }
    const prs = list
      .filter((p) => p && Number.isInteger(p.number))
      .map((p) => {
        const login = p.author && typeof p.author.login === 'string' ? p.author.login : '';
        return {
          number: p.number,
          title: cleanText(p.title),
          head: cleanText(p.headRefName),
          draft: p.isDraft === true,
          author: cleanText(login),
          bot: (p.author && p.author.is_bot === true) || /^app\/|\[bot\]$/.test(login),
          updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : null,
        };
      })
      .sort((a, b) => a.number - b.number);
    repos.push({ repo, slug, ok: true, truncated: list.length >= OPEN_PR_LIMIT, prs });
  }
  return { fetchedAt: new Date().toISOString(), repos };
}

/**
 * The `[open-prs]` boot line body, or null when no read is stored (a cache
 * written before open pull requests were read, or no GitHub repo). Prints
 * repo names and numbers only, never titles: titles are third-party text.
 *
 * @param {unknown} openPrs
 * @returns {string|null}
 */
function summarizeOpenPrs(openPrs) {
  const read = /** @type {{ fetchedAt?: string, repos?: any[] }|null} */ (openPrs && typeof openPrs === 'object' ? openPrs : null);
  if (!read || !Array.isArray(read.repos) || read.repos.length === 0) return null;
  const fetchedMs = Date.parse(String(read.fetchedAt));
  const ageLabel = describeAge(Number.isFinite(fetchedMs) ? Date.now() - fetchedMs : 0);
  const num = (p) => `#${p.number}${p.draft ? '(draft)' : ''}`;
  let total = 0;
  let readOk = 0;
  const parts = [];
  for (const r of read.repos) {
    if (!r) continue;
    if (r.ok === false) { parts.push(`${r.repo}: unread (${r.note || 'gh failed'})`); continue; }
    readOk += 1;
    const prs = Array.isArray(r.prs) ? r.prs : [];
    if (prs.length === 0) continue;
    total += prs.length;
    // Every pull request a person opened is named; bot ones (Dependabot) are
    // counted, or they flood the line (107 of 158 on the first live read).
    // The /signoff list names every one.
    const people = prs.filter((p) => !p.bot).map(num);
    const botCount = prs.filter((p) => p.bot).length;
    const bits = [];
    if (people.length) bits.push(people.join(' '));
    if (botCount) bits.push(`+${botCount} bot`);
    parts.push(`${r.repo}: ${bits.join(', ')}${r.truncated ? ` (first ${OPEN_PR_LIMIT} only)` : ''}`);
  }
  const head = `${total} open across ${readOk} repo${readOk === 1 ? '' : 's'} read (read ${ageLabel} ago)`;
  return parts.length ? `${head} — ${parts.join('; ')}` : head;
}

/**
 * The `--open-prs` list for /signoff: one line per pull request, with its
 * branch, author and title (third-party text, cleaned and bounded).
 *
 * @param {{ fetchedAt?: string, repos?: any[] }} read
 * @returns {string}
 */
function formatOpenPrsList(read) {
  const repos = read && Array.isArray(read.repos) ? read.repos : [];
  const lines = [`Open pull requests (read live ${read && read.fetchedAt ? read.fetchedAt : 'now'}):`];
  let total = 0;
  for (const r of repos) {
    if (!r) continue;
    if (r.ok === false) { lines.push(`- ${r.repo}: unread (${r.note || 'gh failed'})`); continue; }
    for (const p of Array.isArray(r.prs) ? r.prs : []) {
      total += 1;
      const tags = [p.draft ? 'draft' : '', p.bot ? 'bot' : ''].filter(Boolean).join(', ');
      const updated = p.updatedAt ? `, updated ${String(p.updatedAt).slice(0, 10)}` : '';
      lines.push(`- ${r.repo} #${p.number} \`${p.head}\`${tags ? ` (${tags})` : ''} by ${p.author || 'unknown'}${updated}: ${p.title}`);
    }
    if (r.truncated) lines.push(`- ${r.repo}: first ${OPEN_PR_LIMIT} only; more are open`);
  }
  if (repos.length === 0) lines.push('- no GitHub repo in the portfolio list');
  else if (total === 0) lines.push('- none open in the repos read');
  return lines.join('\n') + '\n';
}

function cachePath(stateDir) {
  return path.join(stateDir || path.join(process.cwd(), '_runs', 'os'), CACHE_FILENAME);
}

/**
 * Read the last scan result. Fail-open: returns null on any missing/corrupt
 * file rather than throwing.
 *
 * @param {string} filePath - full path to strand-status.json
 * @returns {{ scannedAt: string, results: object[] }|null}
 */
function loadCachedStatus(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.results)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * @param {{scannedAt?:string}|null} cached
 * @param {{ thresholdHours?: number }} [opts]
 * @returns {boolean} true when a refresh should be kicked (missing, corrupt, or older than the threshold)
 */
function isCacheStale(cached, opts) {
  const options = opts || {};
  const thresholdHours = Number.isFinite(options.thresholdHours) ? options.thresholdHours : DEFAULT_STALENESS_HOURS;
  if (!cached || !cached.scannedAt) return true;
  const scannedMs = Date.parse(cached.scannedAt);
  if (!Number.isFinite(scannedMs)) return true;
  return (Date.now() - scannedMs) > thresholdHours * 3600000;
}

/**
 * " (a, b, c +N more)" for a branch count, from the newest names a scan kept.
 * Empty when the scan kept no names (a cache written before names were kept).
 *
 * @param {unknown} names
 * @param {number} total
 * @returns {string}
 */
function describeNames(names, total) {
  if (!Array.isArray(names)) return '';
  const shown = names.filter((n) => typeof n === 'string' && n).slice(0, SUMMARY_NAMES_SHOWN);
  if (shown.length === 0) return '';
  const more = total - shown.length;
  return ` (${shown.join(', ')}${more > 0 ? ` +${more} more` : ''})`;
}

function describeAge(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Build the one-line (or few-clause) boot-brief summary from a cached scan.
 * Never throws; degrades to an explanatory string when the cache is empty.
 *
 * @param {{scannedAt?:string, results?:object[], openPrs?:unknown}|null} cached
 * @returns {string}
 */
function summarizeStrandStatus(cached) {
  if (!cached || !Array.isArray(cached.results) || cached.results.length === 0) {
    return 'no scan yet — refresh queued';
  }
  const scannedMs = Date.parse(cached.scannedAt);
  const ageLabel = describeAge(Number.isFinite(scannedMs) ? Date.now() - scannedMs : 0);

  const flagged = [];
  let scannedOk = 0;
  let skipped = 0;
  for (const r of cached.results) {
    if (!r) continue;
    if (r.ok === false) { skipped += 1; continue; }
    scannedOk += 1;
    const bits = [];
    if (r.branchesAhead > 0) {
      bits.push(`${r.branchesAhead} branch${r.branchesAhead === 1 ? '' : 'es'} ahead${describeNames(r.branchesAheadNames, r.branchesAhead)}`);
    }
    if (r.branchesNoUpstream > 0) {
      bits.push(`${r.branchesNoUpstream} with no upstream${describeNames(r.branchesNoUpstreamNames, r.branchesNoUpstream)}`);
    }
    if (r.dirtyCount > 0) {
      const age = r.dirtyOldestAgeDays !== null && r.dirtyOldestAgeDays !== undefined ? ` (oldest ${r.dirtyOldestAgeDays}d)` : '';
      bits.push(`dirty ${r.dirtyCount}${age}`);
    }
    if (r.stashCount > 0) {
      const age = r.stashOldestAgeDays !== null && r.stashOldestAgeDays !== undefined ? ` (oldest ${r.stashOldestAgeDays}d)` : '';
      bits.push(`${r.stashCount} stash${r.stashCount === 1 ? '' : 'es'}${age}`);
    }
    if (bits.length) flagged.push(`${r.repo}: ${bits.join(', ')}`);
  }

  const skippedNote = skipped > 0 ? `, ${skipped} skipped` : '';
  const strandLine = flagged.length === 0
    ? `all ${scannedOk} repos clean (scanned ${ageLabel} ago${skippedNote})`
    : `${flagged.length}/${scannedOk} repos flagged (scanned ${ageLabel} ago${skippedNote}) — ${flagged.join('; ')}`;
  // The boot producer prints this text under its strand-o-meter tag; the open
  // pull requests ride as their own tagged second line, so the boot hook
  // needs no change to show them.
  const prLine = summarizeOpenPrs(cached.openPrs);
  return prLine ? `${strandLine}\n[open-prs] ${prLine}` : strandLine;
}

/**
 * Spawn this file as a detached, output-ignored refresh child. Debounced via
 * a sentinel file so repeated SessionStarts within `REFRESH_DEBOUNCE_MS`
 * don't stack concurrent scans. Never blocks — the child's own completion is
 * irrelevant to the caller; the NEXT boot's `loadCachedStatus()` picks up
 * whatever the child wrote.
 *
 * Nothing configured = nothing to scan: if the repo list resolves to zero
 * entries, returns immediately WITHOUT touching the sentinel or spawning
 * anything (upstream — second, independent guard against the same failure
 * class as the `scanPortfolio([])` fix above: a fresh install, or a test
 * fixture with an intentionally empty repo list, must never fork a process,
 * let alone shell out to git).
 *
 * @param {{ stateDir?: string, configPath?: string }} [opts]
 * @returns {{ kicked: boolean, reason?: string, pid?: number }}
 */
function kickBackgroundRefresh(opts) {
  const options = opts || {};
  const stateDir = options.stateDir || path.join(process.cwd(), '_runs', 'os');
  const configPath = options.configPath || defaultConfigPath();
  const sentinelPath = path.join(stateDir, SENTINEL_FILENAME);

  if (loadPortfolioConfig(configPath).length === 0) {
    return { kicked: false, reason: 'no repos configured' };
  }

  try {
    const st = fs.statSync(sentinelPath);
    if ((Date.now() - st.mtimeMs) < REFRESH_DEBOUNCE_MS) {
      return { kicked: false, reason: 'debounced' };
    }
  } catch {
    // no sentinel present — proceed
  }

  try {
    fs.mkdirSync(stateDir, { recursive: true });
    // Provisional pidfile-shaped sentinel — pid is null until the child
    // overwrites it with its own pid at startup (see the CLI entry below).
    // Written before spawning so a second caller racing in immediately
    // after still sees a fresh sentinel and debounces correctly.
    fs.writeFileSync(sentinelPath, JSON.stringify({ pid: null, startedAt: new Date().toISOString() }));
  } catch (err) {
    return { kicked: false, reason: (err && err.message) || 'cannot write sentinel' };
  }

  try {
    const child = spawn(
      process.execPath,
      [__filename, '--refresh', '--state-dir', stateDir, '--config-path', configPath],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
    return { kicked: true, pid: child.pid };
  } catch (err) {
    return { kicked: false, reason: (err && err.message) || 'spawn failed' };
  }
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

// ---------------------------------------------------------------------------
// CLI refresh entry point — invoked only via kickBackgroundRefresh() as a
// detached child. Not exercised by unit tests (which call scanPortfolio()
// directly); the CLI wrapper is intentionally a thin, untested shell.
// ---------------------------------------------------------------------------
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--open-prs')) {
    // Live read for /signoff: read-only, bounded per gh call, never writes.
    const configIdx = args.indexOf('--config-path');
    const configPath = configIdx !== -1 ? args[configIdx + 1] : defaultConfigPath();
    const read = fetchOpenPrs(loadPortfolioConfig(configPath));
    process.stdout.write(args.includes('--json') ? JSON.stringify(read, null, 2) + '\n' : formatOpenPrsList(read));
  } else if (args.includes('--refresh')) {
    const stateDirIdx = args.indexOf('--state-dir');
    const configIdx = args.indexOf('--config-path');
    const stateDir = stateDirIdx !== -1 ? args[stateDirIdx + 1] : path.join(process.cwd(), '_runs', 'os');
    const configPath = configIdx !== -1 ? args[configIdx + 1] : defaultConfigPath();
    const sentinelPath = path.join(stateDir, SENTINEL_FILENAME);

    // Defense-in-depth self-terminate — see MAX_RUNTIME_MS comment for its
    // honest scope (protects the ordinary/JS-hang case; a D-state-stuck git
    // call is a separate, kernel-level problem GIT_OPTIONAL_LOCKS=0 exists
    // to prevent in the first place). unref()'d so it never delays a normal
    // on-time exit.
    const killTimer = setTimeout(() => {
      try { fs.unlinkSync(sentinelPath); } catch { /* non-fatal */ }
      process.exit(1);
    }, MAX_RUNTIME_MS);
    killTimer.unref();

    // Overwrite the parent's provisional (pid:null) sentinel with this
    // process's real pid so a stuck scan is diagnosable: read the sentinel,
    // `ps -p <pid>` to check liveness, `kill <pid>` if it's genuinely dead
    // weight. Best-effort — a failed write still leaves the sentinel usable
    // for mtime-based debounce even without a pid.
    try {
      fs.writeFileSync(sentinelPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    } catch { /* non-fatal */ }

    try {
      const repoPaths = loadPortfolioConfig(configPath);
      const prior = loadCachedStatus(cachePath(stateDir));
      /** @type {any} */
      const status = scanPortfolio(repoPaths);
      // Write the git scan first, carrying the last pull-request read forward,
      // so a slow or stalled GitHub read never costs the scan.
      if (prior && /** @type {any} */ (prior).openPrs) status.openPrs = /** @type {any} */ (prior).openPrs;
      writeJsonAtomic(cachePath(stateDir), status);
      status.openPrs = fetchOpenPrs(repoPaths);
      writeJsonAtomic(cachePath(stateDir), status);
    } catch {
      // Best-effort refresh — a failed background scan simply leaves the
      // prior cache in place for the next boot to read.
    } finally {
      try { fs.unlinkSync(sentinelPath); } catch { /* non-fatal */ }
    }
  }
}

module.exports = {
  defaultConfigPath,
  DEFAULT_STALENESS_HOURS,
  loadPortfolioConfig,
  scanRepo,
  scanPortfolio,
  cachePath,
  loadCachedStatus,
  isCacheStale,
  summarizeStrandStatus,
  kickBackgroundRefresh,
  parseGitHubSlug,
  fetchOpenPrs,
  summarizeOpenPrs,
  formatOpenPrsList,
};
