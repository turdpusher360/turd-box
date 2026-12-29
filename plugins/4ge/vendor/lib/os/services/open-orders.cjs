// @ts-check
'use strict';

/**
 * open-orders.cjs — Pure evaluation of operator orders from the decisions log.
 *
 * Every decisions row with operator authority since DEFAULT_SINCE (live log and
 * archive) is an order. Any later row may carry an `orders` list of marks; the
 * newest valid mark wins.
 *
 * States:
 *   open    — sorted, still to do (shown)
 *   running — needs `owner` (shown with owner)
 *   landed  — needs `repo` and `commit`; closes only when `commit` is on that
 *             repo's local origin/main ref (no fetch; repo paths from
 *             lib/os/registry/estate-registry.json). Otherwise stays shown as
 *             "claimed landed, not on main", or "claimed landed, not checked"
 *             when git could not answer in time.
 *   done    — needs `proof` (an existing file or an http/https URL); closes.
 *   closed  — needs `why` AND marking row has `authority: operator`; closes.
 *
 * No mark and no own `order` field means `unsorted`: it counts as open and is shown. The row's own `order` field is its first mark; `none` (the row holds no order) closes. A bad or unreadable mark closes nothing, and is
 * counted and named (`counts.unreadableRows`, `badMarkIds`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isOperatorRow, LIVE_REL, ARCHIVE_REL } = require('./rig-mode-policy.cjs');

const DEFAULT_SINCE = '2026-12-17T00:00:00Z';
const VALID_STATES = Object.freeze(['open', 'running', 'landed', 'done', 'closed']);
const VALID_STATE_SET = new Set(VALID_STATES);
const ESTATE_REGISTRY_REL = path.join('lib', 'os', 'registry', 'estate-registry.json');
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const GIT_TIMEOUT_MS = 10_000;
const TOPIC_MAX_LEN = 80;
const WITHOUT_STATE_MAX = 20;
const SELF_CLOSED_MAX = 10;
const SELF_CLOSED_WINDOW_MS = 48 * 3600 * 1000;

const GIT_REPO_ENV_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
]);

const GIT_CHILD_ENV_OVERRIDES = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_OPTIONAL_LOCKS: '0',
});

const FORBIDDEN_PROOF_PATTERNS = [
  /(?:^|[/\\])\.env(?:\.(?!example$)[^/\\]+)?$/i,
  /(?:^|[/\\])\.ssh(?:[/\\]|$)/i,
  /\.(?:pem|key)$/i,
];

/** @param {unknown} v @returns {v is Record<string, any>} */
function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** @param {string} s @param {number} n */
function clipTopic(s, n = TOPIC_MAX_LEN) {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** @param {NodeJS.ProcessEnv} [env] */
function cleanGitEnv(env = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !GIT_REPO_ENV_VARS.has(k.toUpperCase())) out[k] = v;
  }
  return out;
}

/**
 * Load estate-registry.json repos array. Pure read, never throws.
 * @param {string} root
 * @param {string|null} [registryPath]
 * @returns {Array<Record<string, any>>}
 */
function loadEstateRegistry(root, registryPath) {
  const file = registryPath || path.join(root, ESTATE_REGISTRY_REL);
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isRecord(doc) && Array.isArray(doc.repos) ? doc.repos.filter(isRecord) : [];
  } catch {
    return [];
  }
}

/**
 * Resolve a repo name/id against the loaded estate registry entries.
 * Never returns archived entries or entries without a local path.
 * @param {Array<Record<string, any>>} repos
 * @param {string} repoName
 * @returns {Record<string, any>|null}
 */
function findRepoInRegistry(repos, repoName) {
  if (!Array.isArray(repos) || typeof repoName !== 'string') return null;
  const raw = repoName.trim();
  if (!raw) return null;
  const active = repos.filter((r) => isRecord(r) && r.status !== 'archived' && typeof r.path === 'string' && r.path.trim());
  const exact = active.find((r) => r.id === raw);
  if (exact) return exact;
  const lower = raw.toLowerCase();
  const byIdCi = active.find((r) => typeof r.id === 'string' && r.id.toLowerCase() === lower);
  if (byIdCi) return byIdCi;
  const byGithub = active.find((r) => {
    if (typeof r.github !== 'string') return false;
    const g = r.github.toLowerCase();
    const slug = g.includes('/') ? g.slice(g.indexOf('/') + 1) : g;
    return g === lower || slug === lower;
  });
  if (byGithub) return byGithub;
  const byBase = active.find((r) => path.basename(String(r.path)).toLowerCase() === lower);
  if (byBase) return byBase;
  const byShortName = active.find((r) => {
    if (r.match_short_name === false || typeof r.name !== 'string') return false;
    const firstWord = r.name.trim().split(/[\s/(]+/)[0];
    return Boolean(firstWord) && firstWord.toLowerCase() === lower;
  });
  return byShortName || null;
}

// The first of these that git can list is the repo's main branch.
const MAIN_REFS = Object.freeze(['refs/remotes/origin/main', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master']);

/**
 * The commits on the repo's local `origin/main` (or `origin/HEAD`, or
 * `origin/master`), from one git process and with no fetch; with `since`, only
 * the recent ones, which is much faster on a slow drive. An unknown commit is not
 * in the list, so it never looks landed. Null when git gave no list: no such
 * folder or ref, a git error, or no answer within `timeoutMs`.
 * @param {string} repoPath
 * @param {{ spawn?: typeof spawnSync, timeoutMs?: number, since?: string|null }} [opts]
 * @returns {Set<string>|null}
 */
function readMainCommits(repoPath, opts) {
  const o = opts || {};
  const spawn = o.spawn || spawnSync;
  const until = Date.now() + (typeof o.timeoutMs === 'number' ? o.timeoutMs : GIT_TIMEOUT_MS);
  for (const ref of MAIN_REFS) {
    const timeout = until - Date.now();
    if (timeout <= 0) return null;
    let r;
    try {
      r = spawn('git', ['-C', repoPath, 'rev-list', ...(o.since ? [`--since=${o.since}`] : []), ref, '--'], {
        encoding: 'utf8',
        timeout,
        env: { ...cleanGitEnv(), ...GIT_CHILD_ENV_OVERRIDES },
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      return null;
    }
    if (!r || r.error || r.signal) return null;
    if (r.status === 0) return new Set(String(r.stdout || '').split('\n').filter(Boolean));
  }
  return null;
}

/**
 * True when `commit` is in the list; a short id must fit exactly one commit.
 * @param {Set<string>} commits @param {string} commit
 */
function listHasCommit(commits, commit) {
  const sha = commit.trim().toLowerCase();
  if (sha.length === 40) return commits.has(sha);
  let hits = 0;
  for (const c of commits) if (c.startsWith(sha) && ++hits > 1) return false;
  return hits === 1;
}

/**
 * For each `landed` claim: true (on main), false (not on main) or null (not
 * checked: unknown repo, no list from git, or `deadline` passed). One git list
 * per repo, of the commits since `recentSince`; the full list only for a short id
 * or a commit that is not in the first, so "not on main" is never said from a
 * part. The repo with the most claims goes first, so a short time limit still
 * answers most orders.
 * @param {Array<{ id: string, repo: string, commit: string }>} claims
 * @param {{
 *   root: string,
 *   registry?: Array<Record<string, any>>|null,
 *   registryPath?: string|null,
 *   isCommitOnMain?: ((repoPath: string, commit: string, repoId: string) => boolean)|null,
 *   spawn?: typeof spawnSync,
 *   deadline?: number|null,
 *   recentSince?: string|null,
 * }} o
 * @returns {Map<string, boolean|null>} by order id
 */
function checkLandedClaims(claims, o) {
  /** @type {Map<string, boolean|null>} */
  const out = new Map();
  if (!claims.length) return out;
  const repos = Array.isArray(o.registry) ? o.registry : loadEstateRegistry(o.root, o.registryPath || null);
  /** @type {Map<string, { repoId: string, claims: typeof claims }>} */
  const byRepo = new Map();
  for (const claim of claims) {
    out.set(claim.id, null);
    const entry = findRepoInRegistry(repos, claim.repo);
    if (!entry) continue;
    const group = byRepo.get(entry.path) || { repoId: String(entry.id || claim.repo), claims: [] };
    group.claims.push(claim);
    byRepo.set(entry.path, group);
  }
  const left = () => (typeof o.deadline === 'number' ? Math.min(GIT_TIMEOUT_MS, o.deadline - Date.now()) : GIT_TIMEOUT_MS);
  for (const [repoPath, group] of [...byRepo].sort((a, b) => b[1].claims.length - a[1].claims.length)) {
    if (left() <= 0) break;
    if (o.isCommitOnMain) {
      for (const c of group.claims) out.set(c.id, Boolean(o.isCommitOnMain(repoPath, c.commit, group.repoId)));
      continue;
    }
    const recent = readMainCommits(repoPath, { spawn: o.spawn, timeoutMs: left(), since: o.recentSince });
    if (!recent) continue;
    const rest = group.claims.filter((c) => !(c.commit.length === 40 && recent.has(c.commit.toLowerCase())));
    for (const c of group.claims) if (!rest.includes(c)) out.set(c.id, true);
    const full = rest.length ? readMainCommits(repoPath, { spawn: o.spawn, timeoutMs: left() }) : null;
    if (full) for (const c of rest) out.set(c.id, listHasCommit(full, c.commit));
  }
  return out;
}

/**
 * True when `proof` is a valid http/https URL whose host has a dot.
 * @param {string} proof
 * @returns {boolean}
 */
function isHttpUrl(proof) {
  if (typeof proof !== 'string') return false;
  const s = proof.trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && /[^.]\.[^.]/.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * True when `proof` is either a valid http/https URL or a non-forbidden path of
 * an existing file, not a folder (relative paths resolved from `root`).
 * @param {unknown} proof
 * @param {string} root
 * @param {((p: string) => boolean)|null} [pathExists]
 * @returns {boolean}
 */
function isValidProof(proof, root, pathExists = null) {
  if (typeof proof !== 'string') return false;
  const s = proof.trim();
  if (!s || /[\r\n]/.test(s)) return false;
  if (isHttpUrl(s)) return true;
  if (FORBIDDEN_PROOF_PATTERNS.some((re) => re.test(s))) return false;
  const resolved = path.isAbsolute(s) ? s : path.resolve(root || process.cwd(), s);
  const exists = typeof pathExists === 'function'
    ? pathExists
    : (/** @type {string} */ p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  return Boolean(exists(resolved));
}

/**
 * Validate a single order mark object against the state table.
 * @param {unknown} mark
 * @param {{
 *   knownRowsById?: Map<string, Record<string, any>>|null,
 *   markingAuthority?: string,
 *   markingRow?: Record<string, any>|null,
 *   root?: string,
 *   checkProofExists?: boolean,
 *   pathExists?: ((p: string) => boolean)|null,
 * }} [ctx]
 * @returns {{ ok: boolean, error?: string, normalized?: Record<string, any> }}
 */
function validateOrderMark(mark, ctx) {
  const c = ctx || {};
  if (!isRecord(mark)) return { ok: false, error: 'each order mark must be a JSON object' };
  const id = typeof mark.id === 'string' ? mark.id.trim() : '';
  if (!id) return { ok: false, error: 'order mark is missing non-empty id' };

  if (c.knownRowsById instanceof Map) {
    const target = c.knownRowsById.get(id);
    if (!target) return { ok: false, error: `unknown order id: ${id}` };
    if (!isOperatorRow(target)) return { ok: false, error: `order id ${id} is not an operator row` };
  }

  const state = typeof mark.state === 'string' ? mark.state.trim().toLowerCase() : '';
  if (!VALID_STATE_SET.has(state)) {
    return { ok: false, error: `order ${id}: invalid state ${JSON.stringify(mark.state)} (expected one of ${VALID_STATES.join(', ')})` };
  }

  /** @type {Record<string, any>} */
  const normalized = { id, state };

  if (state === 'open') {
    return { ok: true, normalized };
  }
  if (state === 'running') {
    const owner = typeof mark.owner === 'string' ? mark.owner.trim() : '';
    if (!owner) return { ok: false, error: `order ${id}: state "running" requires non-empty owner` };
    normalized.owner = owner;
    return { ok: true, normalized };
  }
  if (state === 'landed') {
    const repo = typeof mark.repo === 'string' ? mark.repo.trim() : '';
    const commit = typeof mark.commit === 'string' ? mark.commit.trim() : '';
    if (!repo) return { ok: false, error: `order ${id}: state "landed" requires non-empty repo` };
    if (!COMMIT_RE.test(commit)) return { ok: false, error: `order ${id}: state "landed" requires a valid hex commit SHA` };
    normalized.repo = repo;
    normalized.commit = commit;
    return { ok: true, normalized };
  }
  if (state === 'done') {
    const proof = typeof mark.proof === 'string' ? mark.proof.trim() : '';
    if (!proof) return { ok: false, error: `order ${id}: state "done" requires non-empty proof (an existing file or a URL)` };
    if (c.checkProofExists !== false && !isValidProof(proof, c.root || process.cwd(), c.pathExists || null)) {
      return { ok: false, error: `order ${id}: state "done" proof must be an existing file or an http/https URL (got ${JSON.stringify(proof)})` };
    }
    normalized.proof = proof;
    return { ok: true, normalized };
  }
  if (state === 'closed') {
    const why = typeof mark.why === 'string' ? mark.why.trim() : '';
    if (!why) return { ok: false, error: `order ${id}: state "closed" requires non-empty why` };
    const isOp = c.markingRow
      ? isOperatorRow(c.markingRow)
      : String(c.markingAuthority || '').trim().toLowerCase() === 'operator';
    if (!isOp) {
      return { ok: false, error: `order ${id}: state "closed" requires the marking row itself to have authority: operator` };
    }
    normalized.why = why;
    return { ok: true, normalized };
  }
  return { ok: false, error: `order ${id}: unhandled state ${state}` };
}

/**
 * Validate an entire `orders` field (for scripts/decide.cjs).
 * Accepts an array or JSON string encoding an array.
 * @param {unknown} rawOrders
 * @param {{
 *   knownRowsById: Map<string, Record<string, any>>,
 *   markingAuthority: string,
 *   root?: string,
 *   checkProofExists?: boolean,
 *   pathExists?: ((p: string) => boolean)|null,
 * }} ctx
 * @returns {{ ok: boolean, error?: string, orders?: Array<Record<string, any>> }}
 */
function validateOrdersField(rawOrders, ctx) {
  let list = rawOrders;
  if (typeof rawOrders === 'string') {
    try {
      list = JSON.parse(rawOrders);
    } catch {
      return { ok: false, error: '--orders must be valid JSON array of order marks' };
    }
  }
  if (!Array.isArray(list)) {
    return { ok: false, error: 'orders must be an array of order marks' };
  }
  /** @type {Array<Record<string, any>>} */
  const normalized = [];
  for (let i = 0; i < list.length; i++) {
    const res = validateOrderMark(list[i], ctx);
    if (!res.ok) return { ok: false, error: `orders[${i}]: ${res.error}` };
    normalized.push(/** @type {Record<string, any>} */ (res.normalized));
  }
  return { ok: true, orders: normalized };
}

const OWN_ORDER_ID = 'own';

/**
 * Read the `order` field of a row: what the writer says about the row's own
 * order. Text form (`open`, `running: <who>`, `landed: <repo>@<commit>`,
 * `done: <proof>`, `none: <why>`) or the stored object form. Null when it is
 * neither. The checks are in validateOwnOrder.
 * @param {unknown} value
 * @returns {Record<string, any>|null}
 */
function parseOwnOrder(value) {
  if (isRecord(value)) return { ...value };
  if (typeof value !== 'string') return null;
  const m = /^([a-z]+)(?:\s*:([\s\S]*))?$/i.exec(value.trim());
  if (!m) return null;
  const state = m[1].toLowerCase();
  const rest = (m[2] || '').trim();
  if (state === 'open') return rest ? null : { state };
  if (state === 'running') return { state, owner: rest };
  if (state === 'done') return { state, proof: rest };
  if (state === 'none' || state === 'closed') return { state, why: rest };
  if (state === 'landed') {
    const at = rest.lastIndexOf('@');
    return at < 0 ? { state, repo: rest, commit: '' } : { state, repo: rest.slice(0, at).trim(), commit: rest.slice(at + 1).trim() };
  }
  return null;
}

/**
 * Check the state of a row's own order, with the same proof and commit rules as
 * a mark. `none` (the row holds no order) exists only here; `closed` is for
 * marks on other rows.
 * @param {unknown} value
 * @param {{ root?: string, checkProofExists?: boolean, pathExists?: ((p: string) => boolean)|null }} [ctx]
 * @returns {{ ok: boolean, error?: string, order?: Record<string, any> }}
 */
function validateOwnOrder(value, ctx) {
  const mark = parseOwnOrder(value);
  if (!mark) return { ok: false, error: `order ${JSON.stringify(value)} is not one of the five forms` };
  const state = typeof mark.state === 'string' ? mark.state.trim().toLowerCase() : '';
  if (state === 'closed') return { ok: false, error: 'order: "closed" is for marks on other rows; use "none: <why this row holds no order>"' };
  if (state === 'none') {
    const why = typeof mark.why === 'string' ? mark.why.trim() : '';
    return why ? { ok: true, order: { state, why } } : { ok: false, error: 'order: state "none" requires a reason' };
  }
  const res = validateOrderMark({ ...mark, id: OWN_ORDER_ID }, ctx);
  if (!res.ok) return { ok: false, error: String(res.error).replace(`order ${OWN_ORDER_ID}: `, 'order: ') };
  const order = { .../** @type {Record<string, any>} */ (res.normalized) };
  delete order.id;
  return { ok: true, order };
}

/**
 * Parse JSONL text into row objects, optionally skipping lines whose `"ts"`
 * prefix clearly precedes `minDatePrefix` (YYYY-MM-DD) for fast scans over
 * multi-megabyte archives.
 * @param {string} text
 * @param {'archive'|'live'} source
 * @param {number} startPos
 * @param {string|null} [minDatePrefix]
 * @returns {{ entries: Array<{ row: Record<string, any>, source: 'archive'|'live', pos: number }>, nextPos: number, unreadable: number }}
 *   `unreadable` counts lines that are not a JSON object, such as a cut line.
 */
function parseDecisionLines(text, source, startPos, minDatePrefix = null) {
  /** @type {Array<{ row: Record<string, any>, source: 'archive'|'live', pos: number }>} */
  const entries = [];
  let pos = startPos;
  let unreadable = 0;
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    if (minDatePrefix) {
      const m = /"ts"\s*:\s*"(\d{4}-\d{2}-\d{2})/.exec(line);
      if (m && m[1] < minDatePrefix) continue;
    }
    let row;
    try { row = JSON.parse(line); } catch { row = null; }
    if (!isRecord(row)) { unreadable++; continue; }
    entries.push({ row, source, pos: pos++ });
  }
  return { entries, nextPos: pos, unreadable };
}

/**
 * Read live and archive decisions rows from `root` starting at or after `since`.
 * Pure read; missing archive is normal.
 * @param {string} root
 * @param {{ since?: string, decisionsPath?: string, archivePath?: string }} [opts]
 */
function readDecisionRowsSince(root, opts) {
  const o = opts || {};
  const since = typeof o.since === 'string' && o.since.trim() ? o.since.trim() : DEFAULT_SINCE;
  const sinceMs = Date.parse(since);
  // Allow one day of slack for timezone offsets on the fast string prefix filter.
  const minPrefix = Number.isFinite(sinceMs)
    ? new Date(sinceMs - 24 * 3600 * 1000).toISOString().slice(0, 10)
    : null;
  const liveFile = o.decisionsPath || path.join(root, LIVE_REL);
  const archFile = o.archivePath || path.join(root, ARCHIVE_REL);
  /** @type {Array<{ row: Record<string, any>, source: 'archive'|'live', pos: number }>} */
  const rows = [];
  let pos = 0;
  let liveReadable = false;
  let archiveReadable = true;
  let unreadable = 0;

  try {
    const text = fs.readFileSync(archFile, 'utf8');
    const parsed = parseDecisionLines(text, 'archive', pos, minPrefix);
    rows.push(...parsed.entries);
    pos = parsed.nextPos;
    unreadable += parsed.unreadable;
  } catch (e) {
    if (!(e && /** @type {any} */ (e).code === 'ENOENT')) archiveReadable = false;
  }

  try {
    const text = fs.readFileSync(liveFile, 'utf8');
    liveReadable = true;
    const parsed = parseDecisionLines(text, 'live', pos, null);
    rows.push(...parsed.entries);
    pos = parsed.nextPos;
    unreadable += parsed.unreadable;
  } catch {
    liveReadable = false;
  }

  return { rows, liveReadable, archiveReadable, unreadable, liveFile, archiveFile: archFile };
}

/**
 * Evaluate operator orders and their marks from pre-loaded rows.
 * Pure computation, except that a `landed` mark is checked with offline local git
 * (unless `opts.isCommitOnMain` is injected). Git is asked last, about the newest
 * valid mark of each order only, and not after `opts.deadline` (epoch ms).
 * @param {Array<Record<string, any>|{ row: Record<string, any>, source?: string, pos?: number }>} inputRows
 * @param {{
 *   root?: string,
 *   since?: string|number|Date,
 *   asOf?: string|number|Date|null,
 *   registry?: Array<Record<string, any>>|null,
 *   registryPath?: string|null,
 *   isCommitOnMain?: ((repoPath: string, commit: string, repoId: string) => boolean)|null,
 *   pathExists?: ((p: string) => boolean)|null,
 *   spawn?: typeof spawnSync,
 *   deadline?: number|null,
 *   unreadableLines?: number,
 * }} [opts]
 */
function evaluateOrders(inputRows, opts) {
  const o = opts || {};
  const root = o.root || process.cwd();
  const sinceRaw = o.since === undefined || o.since === null ? DEFAULT_SINCE : o.since;
  const sinceMs = sinceRaw instanceof Date ? sinceRaw.getTime() : typeof sinceRaw === 'number' ? sinceRaw : Date.parse(String(sinceRaw));
  const effectiveSinceMs = Number.isFinite(sinceMs) ? sinceMs : Date.parse(DEFAULT_SINCE);
  const sinceIso = new Date(effectiveSinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

  /** @type {number|null} */
  let asOfMs = null;
  /** @type {string|null} */
  let asOfIso = null;
  if (o.asOf !== undefined && o.asOf !== null && o.asOf !== '') {
    const parsed = o.asOf instanceof Date ? o.asOf.getTime() : typeof o.asOf === 'number' ? o.asOf : Date.parse(String(o.asOf));
    if (!Number.isFinite(parsed)) throw new Error(`open-orders: invalid --as-of timestamp ${JSON.stringify(o.asOf)}`);
    asOfMs = parsed;
    asOfIso = new Date(parsed).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  // Normalize rows and sort chronologically (oldest first, file position tie-break).
  /** @type {Array<{ row: Record<string, any>, pos: number, tsMs: number }>} */
  const normalized = [];
  let unreadableRows = typeof o.unreadableLines === 'number' ? o.unreadableLines : 0;
  for (let i = 0; i < (inputRows || []).length; i++) {
    const item = /** @type {Record<string, any>} */ (inputRows[i]);
    if (!item || typeof item !== 'object') continue;
    /** @type {Record<string, any>|null} */
    const row = isRecord(item.row) ? item.row : isRecord(item) ? item : null;
    if (!row) continue;
    const pos = typeof item.pos === 'number' ? item.pos : i;
    const tsMs = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(tsMs)) {
      // With no time it can be neither an order nor a mark; say so when it was meant as one.
      if (isOperatorRow(row) || row.orders !== undefined) unreadableRows++;
      continue;
    }
    if (asOfMs !== null && tsMs > asOfMs) continue;
    normalized.push({ row, pos, tsMs });
  }
  normalized.sort((a, b) => a.tsMs - b.tsMs || a.pos - b.pos);

  // Collect operator orders from effectiveSinceMs onward. A second order with the
  // same id replaces the first, and marks older than it no longer count.
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const entry of normalized) {
    const { row, pos, tsMs } = entry;
    if (tsMs < effectiveSinceMs) continue;
    if (!isOperatorRow(row)) continue;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id) continue;
    byId.set(id, {
      id,
      ts: String(row.ts),
      date: String(row.ts).slice(0, 10),
      tsMs,
      pos,
      by: typeof row.by === 'string' ? row.by : '',
      topic: String(row.topic || row.decision || '').replace(/\s+/g, ' ').trim(),
      state: 'unsorted',
      displayState: 'no state, counts as open',
      shown: true,
      closed: false,
      owner: null,
      repo: null,
      commit: null,
      proof: null,
      why: null,
      onMain: null,
      markedBy: null,
      markedAt: null,
      badMarks: [],
    });
  }

  // Find the newest valid mark of each order, in chronological order.
  /** @type {Map<string, { norm: Record<string, any>, row: Record<string, any> }>} */
  const newestMark = new Map();
  for (const entry of normalized) {
    const { row, pos, tsMs } = entry;
    // The row's own state is its first mark; a later mark replaces it.
    const own = row.order !== undefined && typeof row.id === 'string' ? byId.get(row.id.trim()) : undefined;
    if (own && own.pos === pos && own.tsMs === tsMs) {
      const check = validateOwnOrder(row.order, { root, checkProofExists: true, pathExists: o.pathExists || null });
      if (check.ok) newestMark.set(own.id, { norm: /** @type {Record<string, any>} */ (check.order), row });
      else own.badMarks.push({ by: row.id || null, ts: row.ts, error: check.error });
    }
    if (!Array.isArray(row.orders)) continue;
    for (const mark of row.orders) {
      if (!isRecord(mark)) continue;
      const targetId = typeof mark.id === 'string' ? mark.id.trim() : '';
      if (!targetId) continue;
      const order = byId.get(targetId);
      if (!order) continue;
      // Only a later row can mark an order.
      if (tsMs < order.tsMs || (tsMs === order.tsMs && pos <= order.pos)) continue;

      const check = validateOrderMark(mark, {
        markingRow: row,
        root,
        checkProofExists: true,
        pathExists: o.pathExists || null,
      });
      if (!check.ok) {
        order.badMarks.push({ by: row.id || null, ts: row.ts, error: check.error });
        continue;
      }
      newestMark.set(targetId, { norm: /** @type {Record<string, any>} */ (check.normalized), row });
      // A bad mark that a later good one replaces is history.
      order.badMarks = [];
    }
  }

  const claims = [...newestMark]
    .filter(([, m]) => m.norm.state === 'landed')
    .map(([id, m]) => ({ id, repo: m.norm.repo, commit: m.norm.commit }));
  const onMainById = checkLandedClaims(claims, {
    root,
    registry: o.registry,
    registryPath: o.registryPath,
    isCommitOnMain: o.isCommitOnMain,
    spawn: o.spawn,
    deadline: o.deadline,
    // A week before the first order: a claim is nearly always newer than that.
    recentSince: new Date(effectiveSinceMs - 7 * 24 * 3600 * 1000).toISOString(),
  });
  for (const [id, { norm, row }] of newestMark) {
    const order = byId.get(id);
    order.state = norm.state;
    order.displayState = norm.state === 'running' ? `running (${norm.owner})` : norm.state === 'none' ? 'no order' : norm.state;
    for (const key of ['owner', 'repo', 'commit', 'proof', 'why']) order[key] = norm[key] === undefined ? null : norm[key];
    order.closed = norm.state === 'done' || norm.state === 'closed' || norm.state === 'none';
    if (norm.state === 'landed') {
      const onMain = onMainById.get(id);
      order.onMain = onMain === undefined ? null : onMain;
      order.closed = onMain === true;
      if (!order.closed) {
        order.state = 'claimed-landed';
        order.displayState = order.onMain === false ? 'claimed landed, not on main' : 'claimed landed, not checked';
      }
    }
    order.shown = !order.closed;
    order.markedBy = typeof row.id === 'string' ? row.id : null;
    order.markedAt = String(row.ts);
  }

  const all = [...byId.values()].sort((a, b) => a.tsMs - b.tsMs || a.pos - b.pos);
  const shown = all.filter((x) => x.shown);
  const open = all.filter((x) => x.state === 'open');
  const running = all.filter((x) => x.state === 'running');
  const claimedLanded = all.filter((x) => x.state === 'claimed-landed');
  const unsorted = all.filter((x) => x.state === 'unsorted');
  const landed = all.filter((x) => x.state === 'landed');
  const done = all.filter((x) => x.state === 'done');
  const closedByOp = all.filter((x) => x.state === 'closed');
  const closed = all.filter((x) => x.closed);
  const noOrder = all.filter((x) => x.state === 'none');
  // Closed by its own row (none, done, or landed on main): no seat ever saw it open.
  const selfClosed = all.filter((x) => x.closed && x.markedBy === x.id);
  const recentFrom = (asOfMs === null ? Date.now() : asOfMs) - SELF_CLOSED_WINDOW_MS;
  const selfClosedRecent = selfClosed.filter((x) => x.tsMs >= recentFrom)
    .map((x) => ({ id: x.id, why: `${x.state}: ${x.why || x.proof || `${x.repo}@${x.commit}`}` }));

  return {
    schema: 1,
    since: sinceIso,
    asOf: asOfIso,
    counts: {
      total: all.length,
      shown: shown.length,
      open: open.length,
      running: running.length,
      claimedLanded: claimedLanded.length,
      notChecked: claimedLanded.filter((x) => x.onMain === null).length,
      unsorted: unsorted.length,
      landed: landed.length,
      done: done.length,
      closedByOperator: closedByOp.length,
      closed: closed.length,
      noOrder: noOrder.length,
      selfClosed: selfClosed.length,
      unreadableRows,
    },
    badMarkIds: all.filter((x) => x.badMarks.length > 0).map((x) => x.id),
    withoutState: unsorted.map((x) => x.id),
    selfClosedRecent,
    orders: all,
    shown,
    open,
    running,
    claimedLanded,
    unsorted,
    closed,
  };
}

/**
 * Convenience loader: reads live + archive decisions from `root` and evaluates.
 * @param {string} root
 * @param {Parameters<typeof evaluateOrders>[1] & { decisionsPath?: string, archivePath?: string }} [opts]
 */
function loadOpenOrders(root, opts) {
  const o = opts || {};
  const since = typeof o.since === 'string' ? o.since : DEFAULT_SINCE;
  const read = readDecisionRowsSince(root, {
    since,
    decisionsPath: o.decisionsPath,
    archivePath: o.archivePath,
  });
  const res = evaluateOrders(read.rows, { ...o, root, unreadableLines: read.unreadable });
  return {
    ...res,
    liveReadable: read.liveReadable,
    archiveReadable: read.archiveReadable,
    unreadableFiles: [...(read.liveReadable ? [] : [read.liveFile]), ...(read.archiveReadable ? [] : [read.archiveFile])],
  };
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * The `# ` and `## ` blocks of a notes file, in file order, skipping a leading
 * `# ` file title in the first lines and `# ` lines inside fenced code blocks
 * (`## ` keeps its existing behavior); the whole text as one block (with no
 * heading) when it has no block heading.
 * @param {string} text
 * @returns {Array<{ startLine: number, endLine: number, heading: string, text: string }>}
 */
function splitBlocks(text) {
  const lines = String(text || '').split(/\r?\n/);
  const firstNonBlank = lines.findIndex((l) => l.trim().length > 0);
  const titleLine = firstNonBlank >= 0
    && lines[firstNonBlank].startsWith('# ')
    && (!isHandoverHeading(lines[firstNonBlank])
      || (!HEADING_TIME_RE.test(lines[firstNonBlank])
        && lines.some((l, k) => k > firstNonBlank && isHandoverHeading(l) && HEADING_TIME_RE.test(l))))
    && !/^#\s+CLOSED\b/i.test(lines[firstNonBlank])
    ? firstNonBlank
    : -1;
  /** @type {number[]} */
  const starts = [];
  /** @type {string|null} */
  let fenceChar = null;
  let fenceLen = 0;
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    if (fenceChar === null) {
      const open = FENCE_OPEN_RE.exec(l);
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      if (l.startsWith('## ') || (k !== titleLine && l.startsWith('# '))) starts.push(k);
    } else {
      const close = FENCE_CLOSE_RE.exec(l);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
      if (l.startsWith('## ')) starts.push(k);
    }
  }
  const hadStarts = starts.length > 0;
  if (!hadStarts) starts.push(0);
  return starts.map((from, n) => {
    let end = n + 1 < starts.length ? starts[n + 1] : lines.length;
    while (end > from + 1 && !lines[end - 1].trim()) end--;
    return {
      startLine: from + 1,
      endLine: end,
      heading: hadStarts ? lines[from].trim() : '',
      text: lines.slice(from, end).join('\n'),
    };
  });
}

/**
 * True for a heading that opens a hand-over block. The word must stand in the
 * heading's own name, before its time, id or first `:` `(` `;`, so "CHECKPOINT
 * 01:20Z: hand-over received" is not one; nor is a hand-over that was only
 * planned, called off or received, or one about the lead seat.
 * @param {string} heading
 * @param {{ leadAnchor?: boolean }} [opts]
 */
function isHandoverHeading(heading, opts) {
  const m = /^##?\s+(.*)$/.exec(String(heading || ''));
  if (!m) return false;
  const lead = Boolean(opts && opts.leadAnchor);
  let name = m[1].trim().replace(/^\d{4}-\d{2}-\d{2}(?:T[\dx:]*Z?)?\s*/i, '');
  // On the lead anchor "LEAD 8b2abf01 ROTATION OUT" is the seat's own hand-over.
  if (lead) name = name.replace(/\b[0-9a-f]{8}\b\s*/gi, '');
  name = name.split(/[0-9:(;]/)[0];
  if (/^CLOSED\b|\b(?:RECEIVED|CANCELL?ED|VOID|PENDING|PLAN|PREP)\b/i.test(name)) return false;
  if (!lead && /\bLEAD\s+ROTATION\b/i.test(name)) return false;
  return /^(?:rotation|hand[- ]?over)\b/i.test(name) || /\b(?:ROTATION|HAND[- ]?OVER)\b/.test(name);
}

/** @param {string} heading */
function isPreCompactHeading(heading) {
  return /^##?\s+PRE-COMPACT\b/i.test(String(heading || ''));
}

/**
 * Which block of a hand-over file the check reads. On the lead anchor every
 * seat writes "wins over every older block", so the newest time counts there
 * whatever the heading says. Elsewhere PRE-COMPACT counts as a hand-over too.
 * The packet does not use this: it finds the lead's block with `writer`.
 * @param {string} file
 * @returns {{ anyHeading?: boolean, preCompact?: boolean }}
 */
function blockOptionsFor(file) {
  return /(?:^|[\\/])ANCHOR-lead\.md$/.test(String(file || '')) ? { anyHeading: true } : { preCompact: true };
}

const HEADING_TIME_RE = /(?<![\d-])(?:(\d{4})-)?(\d{2})-(\d{2})(?:T|\s+(?:(?:about|after|at|near)\s+)?~?)(\d{2}):?([0-5])([\dx])(?::\d{2})?\s*Z/i;

/**
 * The first UTC time in a heading, as seats write them: `2026-12-23T00:15Z`,
 * `12-21 after 23:45Z`, `2026-12-23T01:0xZ` (an unknown last digit reads as
 * `unknownDigit`). With no year it is the newest such date not after `nowMs`.
 * @param {string} heading @param {number} nowMs @param {string} [unknownDigit]
 * @returns {number|null}
 */
function headingTime(heading, nowMs, unknownDigit = '0') {
  const m = HEADING_TIME_RE.exec(heading);
  if (!m) return null;
  const minute = Number(m[5] + (/x/i.test(m[6]) ? unknownDigit : m[6]));
  const at = (/** @type {number} */ year) => Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), minute);
  if (m[1]) return at(Number(m[1]));
  const year = new Date(nowMs).getUTCFullYear();
  return at(year) > nowMs + 24 * 3600 * 1000 ? at(year - 1) : at(year);
}

/**
 * The newest hand-over block of a notes file: of the ROTATION and HAND-OVER
 * headings, the one with the newest time, wherever it stands. A heading with no
 * time counts as old as the next hand-over below it, because most files grow at
 * the top. With no hand-over heading: the first block.
 *
 * `preCompact`: PRE-COMPACT headings count too. A file title `# PRE-COMPACT ...` counts only
 * when no other heading is a hand-over; then the whole file is the block. Known limit: any
 * hand-over heading below such a title is read in its place, also an older one, so an order
 * that only the title's own lines name counts as missing, and one that only the older block
 * names counts as named.
 *
 * `writer` is for a file that several sessions write (the lead anchor): the
 * session id whose hand-over is wanted. A hand-over that does not name it gives
 * way to a first block with a newer time.
 * @param {string} text
 * @param {{ nowMs?: number, truncated?: boolean, writer?: string|null, anyHeading?: boolean, preCompact?: boolean }} [opts]
 * @returns {{ startLine: number, endLine: number|null, heading: string, text: string, isHandover: boolean, at: number|null }}
 *   `endLine` is null when the block runs past the text read (`truncated`)
 */
function newestBlock(text, opts) {
  const o = opts || {};
  const nowMs = typeof o.nowMs === 'number' ? o.nowMs : Date.now();
  const blocks = splitBlocks(text);
  if (o.anyHeading) {
    let best = blocks[0];
    let bestAt = -Infinity;
    for (const block of blocks) {
      const time = headingTime(block.heading, nowMs);
      if (time !== null && time > bestAt) { best = block; bestAt = time; }
    }
    const isLast = best === blocks[blocks.length - 1];
    return { ...best, endLine: isLast && o.truncated ? null : best.endLine, isHandover: isHandoverHeading(best.heading, { leadAnchor: true }), at: Number.isFinite(bestAt) ? bestAt : null };
  }
  let below = -Infinity;
  let pick = blocks[0];
  let at = -Infinity;
  let isHandover = false;
  for (const block of blocks.slice().reverse()) {
    if (!isHandoverHeading(block.heading) && !(o.preCompact && isPreCompactHeading(block.heading))) continue;
    const time = headingTime(block.heading, nowMs);
    if (time !== null) below = time;
    // Read from the bottom up, `>=` lets the higher of two equal ones win.
    if (below >= at) { pick = block; at = below; isHandover = true; }
  }
  if (!isHandover && o.preCompact) {
    // A file title `# PRE-COMPACT ...` opens no block of its own: the whole file is that hand-over.
    const lines = String(text || '').split(/\r?\n/);
    const first = lines.findIndex((l) => l.trim().length > 0);
    if (first >= 0 && isPreCompactHeading(lines[first])) {
      return {
        startLine: first + 1, endLine: o.truncated ? null : blocks[blocks.length - 1].endLine, heading: lines[first].trim(),
        text: lines.slice(first).join('\n'), isHandover: true, at: headingTime(lines[first], nowMs),
      };
    }
  }
  if (isHandover && o.writer && !pick.heading.includes(o.writer)) {
    const firstAt = headingTime(blocks[0].heading, nowMs);
    if (firstAt !== null && firstAt > at) { pick = blocks[0]; at = firstAt; isHandover = false; }
  }
  const last = pick === blocks[blocks.length - 1];
  return { ...pick, endLine: last && o.truncated ? null : pick.endLine, isHandover, at: Number.isFinite(at) ? at : null };
}

/** @param {string} s */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when `text` names `orderId` either in full (`S795.og-abc.1`) or without
 * its leading `S<N>.` prefix (`og-abc.1`), using token boundaries so `.1` does
 * not match `.10` and `S794.og-abc.1` does not match `S795.og-abc.1`.
 * @param {string} text
 * @param {string} orderId
 * @returns {boolean}
 */
function textNamesOrderId(text, orderId) {
  if (typeof text !== 'string' || !text || typeof orderId !== 'string') return false;
  const full = orderId.trim();
  if (!full) return false;
  const fullRe = new RegExp(`(?<![A-Za-z0-9._-])${escapeRe(full)}(?![A-Za-z0-9])`);
  if (fullRe.test(text)) return true;
  const short = full.replace(/^S\d+\./, '');
  if (short && short !== full) {
    const shortRe = new RegExp(`(?<![A-Za-z0-9._-])${escapeRe(short)}(?![A-Za-z0-9])`);
    if (shortRe.test(text)) return true;
  }
  return false;
}

/**
 * Check which shown orders (`open`, `running`, `claimed-landed`) are missing
 * from a hand-over text. By default inspects only the newest hand-over block
 * (`newestBlock`), returned as `read`; pass
 * `{ wholeText: true }` for frame pickup files (`HANDOFF-S<N>-PICKUP.md`) or
 * already-extracted newest-block excerpts.
 * @param {string} text
 * @param {Array<{ id: string, [k: string]: any }>} shownOrders
 * @param {{ wholeText?: boolean, nowMs?: number, anyHeading?: boolean, preCompact?: boolean }} [opts]
 * @returns {{ ok: boolean, missing: Array<any>, missingIds: string[], checkedCount: number, read: ReturnType<typeof newestBlock>|null }}
 */
function checkOrdersNamed(text, shownOrders, opts) {
  const list = Array.isArray(shownOrders) ? shownOrders : [];
  const o = opts || {};
  const read = o.wholeText ? null : newestBlock(text, { nowMs: o.nowMs, anyHeading: o.anyHeading, preCompact: o.preCompact });
  const scope = read ? read.text : String(text || '');
  const missing = list.filter((o) => o && typeof o.id === 'string' && !textNamesOrderId(scope, o.id));
  return {
    ok: missing.length === 0,
    missing,
    missingIds: missing.map((o) => o.id),
    checkedCount: list.length,
    read,
  };
}

const REMINDER_IDS_MAX = 40;
// What the hook may print. Topics, headings and file text never reach the seat
// through it, so a planted row or file name cannot carry an instruction.
const PRINTABLE_ID_RE = /^S\d+\.[A-Za-z0-9][A-Za-z0-9_.-]{0,80}\.\d+$/;
const PRINTABLE_PATH_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * What to tell a seat about the hand-over block it just wrote. Null: nothing to
 * check (no hand-over heading, a block of another session, a heading that was
 * checked before, or a log that cannot be read). `message` is null when all
 * orders are named.
 * @param {{
 *   head: string, truncated: boolean, relPath: string, sid8: string, onlySid8: string|null, seen: string[], nowMs?: number,
 *   loadOrders: () => { unreadableFiles: string[], shown: Array<Record<string, any>> },
 * }} i `onlySid8` limits the orders to those given in that session (a Desktop tab)
 * @returns {{ heading: string, message: string|null }|null}
 */
function handoverReminder(i) {
  const where = blockOptionsFor(i.relPath);
  const block = newestBlock(i.head, { nowMs: i.nowMs, truncated: i.truncated, ...where });
  const heading = block.heading;
  if (!isPreCompactHeading(heading) && !isHandoverHeading(heading, { leadAnchor: Boolean(where.anyHeading) })) return null;
  if (where.anyHeading && !heading.includes(i.sid8)) return null;
  if (i.seen.includes(heading)) return null;
  const result = i.loadOrders();
  if (result.unreadableFiles.length > 0) return null;
  const only = i.onlySid8;
  const mine = only ? result.shown.filter((o) => String(o.id).includes(only) || String(o.owner || '').includes(only)) : result.shown;
  const judged = mine.filter((o) => !(o.state === 'claimed-landed' && o.onMain === null));
  const missing = judged.map((o) => String(o.id)).filter((id) => PRINTABLE_ID_RE.test(id) && !textNamesOrderId(block.text, id));
  if (missing.length === 0) return { heading, message: null };
  const file = PRINTABLE_PATH_RE.test(i.relPath) ? i.relPath : '<this file>';
  const ids = missing.slice(0, REMINDER_IDS_MAX).join(', ') + (missing.length > REMINDER_IDS_MAX ? ` (+${missing.length - REMINDER_IDS_MAX} more)` : '');
  const skipped = mine.length - judged.length;
  return {
    heading,
    message: `[open-orders] The hand-over block you just wrote (lines ${block.startLine}-${block.endLine === null ? '?' : block.endLine} of ${file}) does not name ${missing.length} open operator orders: ${ids}. `
      + `Add their ids to this block, then run: node scripts/open-orders.cjs check ${file}. A reminder; nothing is blocked.`
      + (skipped ? ` ${skipped} landed claim(s) could not be checked here.` : ''),
  };
}

/**
 * The newest operator row of this session in the log's tail that has no `order`
 * field and was not reported yet. The writer never stores such a row, so it went
 * around it. The byte form proves nothing: Python can write the same bytes. What
 * counts as an operator row is the reader's rule, also without `authority`.
 * @param {{ tail: string, sid8: string, sinceMs: number, reported: string[] }} i
 * @returns {{ id: string, message: string }|null}
 */
function handWrittenRow(i) {
  for (const line of i.tail.split('\n').reverse()) {
    /** @type {any} */
    let row = null;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row) || !isOperatorRow(row) || row.order !== undefined || typeof row.id !== 'string' || !row.id.includes(i.sid8)) continue;
    if (!(Date.parse(String(row.ts)) >= i.sinceMs) || i.reported.includes(row.id) || !PRINTABLE_ID_RE.test(row.id)) continue;
    return { id: row.id, message: `Row ${row.id} has no order state: it was not written with scripts/decide.cjs. Use the writer and a row file, and mark this order's state.` };
  }
  return null;
}

/**
 * Format one order line: date, id, state or owner, topic up to 80 characters.
 * @param {{ date?: string, ts?: string, id: string, state: string, displayState?: string, owner?: string|null, topic?: string }} order
 * @param {{ topicMax?: number, redact?: (s: string) => string }} [opts]
 * @returns {string}
 */
function formatOrderLine(order, opts) {
  const o = opts || {};
  const clean = (/** @type {string} */ s) => String(typeof o.redact === 'function' ? o.redact(s) : s).replace(/\s+/g, ' ').trim();
  const date = clean(order.date || String(order.ts || '').slice(0, 10) || '?');
  const stateLabel = order.state === 'running' && order.owner
    ? `running: ${clean(order.owner)}`
    : clean(order.displayState || order.state || '?');
  const topic = clipTopic(clean(order.topic || ''), o.topicMax || TOPIC_MAX_LEN);
  return `${date} ${clean(order.id)} [${stateLabel}] ${topic}`;
}

/**
 * One line for each thing that can hide an order: rows that could not be read,
 * and orders whose newest mark was refused, so that an older state still stands.
 * @param {{ counts?: { unreadableRows?: number }, badMarkIds?: string[] }} result
 * @returns {string[]}
 */
function orderWarnings(result) {
  const rows = result.counts && result.counts.unreadableRows ? result.counts.unreadableRows : 0;
  const ids = Array.isArray(result.badMarkIds) ? result.badMarkIds : [];
  return [
    ...(rows ? [`unreadable rows: ${rows}`] : []),
    ...(ids.length ? [`newest mark refused, older state stands: ${ids.join(', ')}`] : []),
  ];
}

/**
 * The two ways an order can leave the list without work, kept in sight: rows
 * without a state (they count as open), and orders that their own row closed as
 * it was written (none, done, landed). That is the writer's claim, and nobody saw
 * the order open, so it is shown for two days and not trusted.
 * @param {{ withoutState?: string[], selfClosedRecent?: Array<{ id: string, why: string|null }> }} r
 * @returns {string[]}
 */
function stateNotes(r) {
  const more = (/** @type {number} */ n, /** @type {number} */ max) => (n > max ? ` (+${n - max} more)` : '');
  const bare = Array.isArray(r.withoutState) ? r.withoutState : [];
  const gone = Array.isArray(r.selfClosedRecent) ? r.selfClosedRecent : [];
  return [
    `${bare.length} order(s) without a state${bare.length ? `: ${bare.slice(0, WITHOUT_STATE_MAX).join(', ')}${more(bare.length, WITHOUT_STATE_MAX)}` : ''}`,
    ...(bare.length ? ['Write the state with scripts/decide.cjs.'] : []),
    ...(gone.length ? [`orders closed by their own row, last 48 h: ${gone.slice(0, SELF_CLOSED_MAX).map((n) => `${n.id} (${clipTopic(n.why || '', 60)})`).join('; ')}${more(gone.length, SELF_CLOSED_MAX)}`] : []),
  ];
}

/**
 * Format the default or `--unsorted` plain-text output for scripts/open-orders.cjs.
 * @param {ReturnType<typeof evaluateOrders>} result
 * @param {{ unsorted?: boolean }} [opts]
 * @returns {string}
 */
function formatOpenOrdersText(result, opts) {
  const showUnsorted = Boolean(opts && opts.unsorted);
  const items = showUnsorted ? result.unsorted : result.shown;
  const lines = items.map((item) => formatOrderLine(item));
  lines.push(...stateNotes(result), ...orderWarnings(result));
  return lines.join('\n') + '\n';
}

/**
 * One-line count summary for live check output.
 * @param {ReturnType<typeof evaluateOrders>} result
 * @returns {string}
 */
function formatOpenOrdersLiveLine(result) {
  const c = result.counts;
  const notOnMain = c.claimedLanded - c.notChecked;
  const claimed = `${notOnMain ? `, ${notOnMain} claimed landed not on main` : ''}${c.notChecked ? `, ${c.notChecked} claimed landed not checked` : ''}`;
  return [`open orders: ${c.open} open, ${c.running} running${claimed}, ${c.unsorted} unsorted`, ...orderWarnings(result)].join('; ');
}

module.exports = {
  DEFAULT_SINCE,
  VALID_STATES,
  ESTATE_REGISTRY_REL,
  COMMIT_RE,
  TOPIC_MAX_LEN,
  clipTopic,
  loadEstateRegistry,
  findRepoInRegistry,
  readMainCommits,
  isHttpUrl,
  isValidProof,
  validateOrderMark,
  validateOrdersField,
  parseOwnOrder,
  validateOwnOrder,
  parseDecisionLines,
  readDecisionRowsSince,
  evaluateOrders,
  loadOpenOrders,
  splitBlocks,
  isHandoverHeading,
  isPreCompactHeading,
  blockOptionsFor,
  handoverReminder,
  handWrittenRow,
  headingTime,
  newestBlock,
  textNamesOrderId,
  checkOrdersNamed,
  formatOrderLine,
  orderWarnings,
  stateNotes,
  formatOpenOrdersText,
  formatOpenOrdersLiveLine,
};
