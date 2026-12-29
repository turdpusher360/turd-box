// @ts-check
'use strict';

/**
 * reconcile-digest.cjs
 *
 * The read-only digest behind the /4ge:reconcile live charter. It reads the sources
 * named in `.4ge/reconcile-sources.json` (the census ledger, TASKING.md, the operator
 * queue, the decisions log and its archive, and the commits on one ref) and writes
 * exactly two files: `_runs/reconcile/S<N>/digest.json` and `digest.md`, N being the
 * frame (the highest `sn` in the decisions log).
 *
 * It never writes a source, never writes git, never touches the network, and starts
 * no child process that mutates anything (git is read through fast-git's gitRead).
 * Every listed source that is missing stops the run with `SOURCE MISSING: <path>`
 * and no digest is written.
 *
 * The `spec` command turns approved proposals (rows of the digest's candidate list)
 * into a ledger-apply spec file. ledger-apply.cjs stays the one ledger writer: the
 * lead runs its `dry` step, reads the drafts, then runs `write`.
 *
 * Usage:
 *   node reconcile-digest.cjs [--root <dir>]
 *   node reconcile-digest.cjs spec --digest <digest.json> --proposals <file.json>
 *                                  --out <ledger_apply_dir>/spec<N>.json [--root <dir>]
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { gitRead } = require('../../fast-git.cjs');
const caps = require('./continuity-caps.cjs');
const { parseOperatorQueue } = require('./operator-queue.cjs');

const SOURCES_FILE = '.4ge/reconcile-sources.json';
const RUNS_DIR = '_runs';
const FILE_SOURCES = ['ledger', 'tasking', 'operator_queue', 'decisions'];
const OPTIONAL_FILE_SOURCES = ['decisions_archive'];
const DEFAULTS = { commits_ref: 'origin/main', window_sessions: 10, top: 20, dormant_days: 30, ledger_apply_dir: null };
const NUMBER_KEYS = ['window_sessions', 'top', 'dormant_days'];
const OPEN_STATUSES = new Set(['open', 'needs-verify']);
const CLOSED_STATUS = 'closed';
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3, none: 9 };
const KIND_RANK = { 'maybe-shipped': 0, 'related-closed': 1, dormant: 2 };
const PROPOSAL_KEYS = new Set(['id', 'set', 'note_add', 'reason']);
const COMMIT_LIMIT = 5000;
const EVIDENCE_LIMIT = 3;
const DAY_MS = 86400000;

const SESSION_RE = /\bS(\d+)\b/g;
const ROW_REF_RE = /\bBL-(\d+)\b/g;
const PR_RE = /#(\d{1,6})\b/g;
const HEX_RE = /\b[0-9a-f]{8,40}\b/g;
const SPEC_NAME_RE = /^spec\d+\.json$/;

class DigestError extends Error {
  /**
   * @param {string} code
   * @param {string|string[]} detail one line, or one line per problem
   */
  constructor(code, detail) {
    const lines = Array.isArray(detail) ? detail : [detail];
    super(lines.map((l) => `${code}: ${l}`).join('\n'));
    this.name = 'DigestError';
    this.code = code;
    this.lines = lines;
  }
}

/** @param {number} n */
const sessionTag = (n) => 'S' + n;
/** @param {number} n */
const rowId = (n) => 'BL-' + String(n).padStart(3, '0');
/** @param {Buffer|string} buf */
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
/** @param {unknown} v @returns {v is Record<string, any>} */
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {string} p */
const posix = (p) => p.split(path.sep).join('/');

/** @param {string} s @returns {number|null} */
function sessionNumber(s) {
  const m = /^S(\d+)$/.exec(String(s || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Resolve a configured path; it must be relative and stay inside the root.
 * @param {string} root
 * @param {string} rel
 * @param {string} key
 */
function resolveInside(root, rel, key) {
  if (typeof rel !== 'string' || rel === '' || path.isAbsolute(rel)) {
    throw new DigestError('BAD CONFIG', `${key} must be a path relative to the repo root`);
  }
  const abs = path.resolve(root, rel);
  const back = path.relative(root, abs);
  if (back === '' || back.startsWith('..') || path.isAbsolute(back)) {
    throw new DigestError('BAD CONFIG', `${key} must stay inside the repo root`);
  }
  return abs;
}

/** Read and check `.4ge/reconcile-sources.json`. @param {string} root */
function loadConfig(root) {
  const file = path.join(root, SOURCES_FILE);
  if (!fs.existsSync(file)) throw new DigestError('SOURCE MISSING', SOURCES_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new DigestError('BAD CONFIG', `${SOURCES_FILE} is not valid JSON`);
  }
  if (!isPlainObject(raw)) throw new DigestError('BAD CONFIG', `${SOURCES_FILE} is not a JSON object`);
  /** @type {Record<string, any>} */
  const cfg = { ...DEFAULTS, ...raw };
  for (const k of FILE_SOURCES) resolveInside(root, cfg[k], k);
  for (const k of OPTIONAL_FILE_SOURCES) if (cfg[k] != null) resolveInside(root, cfg[k], k);
  if (cfg.ledger_apply_dir != null) resolveInside(root, cfg.ledger_apply_dir, 'ledger_apply_dir');
  for (const k of NUMBER_KEYS) {
    if (!Number.isSafeInteger(cfg[k]) || cfg[k] < 1) throw new DigestError('BAD CONFIG', `${k} must be a positive integer`);
  }
  if (typeof cfg.commits_ref !== 'string' || cfg.commits_ref === '' || cfg.commits_ref.startsWith('-')) {
    throw new DigestError('BAD CONFIG', 'commits_ref must name a git ref');
  }
  return cfg;
}

/**
 * Read every file source as bytes. A missing required source is collected, and all of
 * them stop the run together; a missing optional source is recorded as absent.
 * @param {string} root
 * @param {Record<string, any>} cfg
 */
function readSources(root, cfg) {
  /** @type {Record<string, string>} */
  const texts = {};
  const sources = [];
  const missing = [];
  for (const name of [...FILE_SOURCES, ...OPTIONAL_FILE_SOURCES]) {
    const rel = cfg[name];
    if (rel == null) continue;
    const abs = resolveInside(root, rel, name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      if (FILE_SOURCES.includes(name)) missing.push(rel);
      else sources.push({ name, path: rel, absent: true });
      continue;
    }
    const buf = fs.readFileSync(abs);
    texts[name] = buf.toString('utf8');
    sources.push({ name, path: rel, sha256: sha256(buf), bytes: buf.length });
  }
  if (missing.length) throw new DigestError('SOURCE MISSING', missing);
  return { texts, sources };
}

/**
 * Parse the census ledger and report its integrity. Rows are counted the way
 * ledger-apply counts them (one per line before the final newline).
 * @param {string} text
 */
function parseLedger(text) {
  const findings = [];
  if (text !== '' && !text.endsWith('\n')) findings.push({ kind: 'no-final-newline' });
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = body === '' ? [] : body.split('\n');
  const rows = [];
  /** @type {Map<string, number[]>} */
  const seen = new Map();
  lines.forEach((line, i) => {
    const n = i + 1;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      findings.push({ kind: 'unparsable', line: n });
      return;
    }
    if (!isPlainObject(r)) {
      findings.push({ kind: 'unparsable', line: n });
      return;
    }
    if (typeof r.id !== 'string' || r.id === '') {
      findings.push({ kind: 'no-id', line: n });
      return;
    }
    if (typeof r.status !== 'string' || r.status === '') findings.push({ kind: 'no-status', id: r.id, line: n });
    if (seen.has(r.id)) seen.get(r.id).push(n);
    else seen.set(r.id, [n]);
    rows.push({ line: n, row: r });
  });
  for (const [id, ls] of seen) if (ls.length > 1) findings.push({ kind: 'duplicate-id', id, lines: ls });
  return { rows, count: lines.length, findings };
}

/** @param {string} text @returns {Record<string, any>[]} */
function parseJsonl(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const r = JSON.parse(line);
      if (isPlainObject(r)) out.push(r);
    } catch {
      // A broken decisions line is skipped; the ledger is the integrity target.
    }
  }
  return out;
}

/** The BL ids a text cites, normalized to the ledger's id form. @param {string} text */
function rowRefs(text) {
  const ids = new Set();
  for (const m of String(text || '').matchAll(ROW_REF_RE)) ids.add(rowId(Number(m[1])));
  return ids;
}

/**
 * Tokens that tie a queue item to a decision: a BL id, a PR number, or a commit sha
 * (8 to 40 hex characters with at least one letter and one digit, compared on its
 * first 8 characters).
 * @param {string} text
 */
function answerTokens(text) {
  const t = new Set();
  const s = String(text || '');
  for (const id of rowRefs(s)) t.add(id);
  for (const m of s.matchAll(PR_RE)) t.add('#' + Number(m[1]));
  for (const m of s.toLowerCase().matchAll(HEX_RE)) {
    if (/[a-f]/.test(m[0]) && /\d/.test(m[0])) t.add('sha:' + m[0].slice(0, 8));
  }
  return t;
}

/** @param {unknown} p */
function normPriority(p) {
  return typeof p === 'string' && /^P[0-3]$/.test(p) ? p : 'none';
}

/** Read the commits on the configured ref through gitRead (read-only). */
function gitCommits({ root, ref, since }) {
  const head = gitRead(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root, timeout: 30000 });
  const sha = String(head.stdout || '').trim();
  if (head.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new DigestError('SOURCE MISSING', `git ${ref}`);
  const args = ['log', '--no-color', '--format=%H%x1f%s%x1f%b%x1e', '-n', String(COMMIT_LIMIT)];
  if (since) args.push(`--since=${since}`);
  args.push(sha, '--');
  const log = gitRead(args, { cwd: root, timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (log.status !== 0) throw new DigestError('SOURCE MISSING', `git log ${ref}`);
  const commits = String(log.stdout || '')
    .split('\x1e')
    .map((rec) => rec.replace(/^\n/, ''))
    .filter((rec) => rec.trim() !== '')
    .map((rec) => {
      const [c, subject = '', body = ''] = rec.split('\x1f');
      return { sha: c.trim(), subject, body };
    });
  return { head: sha, commits };
}

/** List `_runs/` names once. @param {string} root @returns {string[]} */
function runsEntries(root) {
  try {
    return fs.readdirSync(path.join(root, RUNS_DIR));
  } catch {
    return [];
  }
}

/** @param {Record<string, any>} a @param {Record<string, any>} b */
function compareCandidates(a, b) {
  const pa = PRIORITY_RANK[a.priority] ?? 9;
  const pb = PRIORITY_RANK[b.priority] ?? 9;
  if (pa !== pb) return pa - pb;
  const ka = KIND_RANK[a.kind] ?? 9;
  const kb = KIND_RANK[b.kind] ?? 9;
  if (ka !== kb) return ka - kb;
  const ta = Date.parse(a.status_ts);
  const tb = Date.parse(b.status_ts);
  const fa = Number.isFinite(ta);
  const fb = Number.isFinite(tb);
  if (fa && fb && ta !== tb) return ta - tb;
  if (fa !== fb) return fa ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Build the digest. Pure apart from reads: it writes nothing.
 * @param {{ root: string, now?: Date, readCommits?: (q: { root: string, ref: string, since: string|null }) => { head: string|null, commits: { sha: string, subject: string, body: string }[] } }} opts
 */
function buildDigest({ root, now = new Date(), readCommits = gitCommits }) {
  const nowMs = now.getTime();
  const cfg = loadConfig(root);
  const { texts, sources } = readSources(root, cfg);

  // Frame and window.
  const liveDecisions = parseJsonl(texts.decisions);
  const allDecisions = liveDecisions.concat(parseJsonl(texts.decisions_archive || ''));
  let frame = null;
  for (const r of liveDecisions) {
    const n = sessionNumber(r.sn);
    if (n !== null && (frame === null || n > frame)) frame = n;
  }
  if (frame === null) throw new DigestError('FRAME UNKNOWN', `no decisions row in ${cfg.decisions} names a frame`);
  const entries = runsEntries(root);
  let anchor = null;
  for (const name of entries) {
    const m = /^reconcile-S(\d+)\.md$/.exec(name);
    if (m && Number(m[1]) <= frame && (anchor === null || Number(m[1]) > anchor)) anchor = Number(m[1]);
  }
  const floor = Math.max(0, frame - cfg.window_sessions);
  const start = anchor !== null && anchor > floor ? anchor : floor;
  const inWindow = (/** @type {number|null} */ n) => n !== null && n >= start && n <= frame;
  const windowRows = allDecisions.filter((r) => inWindow(sessionNumber(r.sn)));
  let since = null;
  for (const r of windowRows) {
    const t = Date.parse(r.ts);
    if (Number.isFinite(t) && (since === null || t < since)) since = t;
  }
  const sinceIso = since === null ? null : new Date(since).toISOString();
  const handoffs = entries
    .map((name) => ({ name, m: /^HANDOFF-S(\d+)(?:-[\w.-]+)?\.md$/.exec(name) }))
    .filter((e) => e.m && inWindow(Number(e.m[1])))
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]) || (a.name < b.name ? -1 : 1))
    .map((e) => `${RUNS_DIR}/${e.name}`);

  // Commits.
  const got = readCommits({ root, ref: cfg.commits_ref, since: sinceIso });
  const commits = Array.isArray(got && got.commits) ? got.commits : [];
  /** @type {Map<string, string[]>} */
  const cites = new Map();
  for (const c of commits) {
    for (const id of rowRefs(`${c.subject}\n${c.body}`)) {
      if (!cites.has(id)) cites.set(id, []);
      cites.get(id).push(c.sha);
    }
  }

  // Ledger.
  const ledger = parseLedger(texts.ledger);
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  for (const { row } of ledger.rows) if (!byId.has(row.id)) byId.set(row.id, row);
  /** @type {Record<string, number>} */
  const statusCounts = {};
  for (const r of byId.values()) statusCounts[r.status || 'none'] = (statusCounts[r.status || 'none'] || 0) + 1;
  const candidates = [];
  for (const [id, r] of byId) {
    if (!OPEN_STATUSES.has(r.status)) continue;
    const base = {
      id,
      priority: normPriority(r.priority),
      status: r.status,
      status_ts: Object.prototype.hasOwnProperty.call(r, 'status_ts') ? r.status_ts : null,
      title: String(r.title || ''),
    };
    const shipped = cites.get(id);
    if (shipped) candidates.push({ kind: 'maybe-shipped', ...base, evidence: shipped.slice(0, EVIDENCE_LIMIT) });
    const related = Array.isArray(r.related_to)
      ? r.related_to.filter((x) => typeof x === 'string' && byId.has(x) && byId.get(x).status === CLOSED_STATUS)
      : [];
    if (related.length) candidates.push({ kind: 'related-closed', ...base, evidence: related });
    const t = Date.parse(r.status_ts);
    if (Number.isFinite(t) && nowMs - t > cfg.dormant_days * DAY_MS) {
      candidates.push({ kind: 'dormant', ...base, evidence: [`status_ts ${r.status_ts}`], age_days: Math.floor((nowMs - t) / DAY_MS) });
    }
  }
  candidates.sort(compareCandidates);

  // TASKING.md.
  const tasking = [];
  const tLines = texts.tasking.split('\n');
  const found = caps.findSprintRows(tLines);
  if (found.sprintIdx === -1) {
    tasking.push({ kind: 'no-sprint-heading' });
  } else {
    const rows = found.rowStarts.length;
    if (rows > caps.KEEP_ROWS) tasking.push({ kind: 'rotate', rows, cap: caps.KEEP_ROWS, over: rows - caps.KEEP_ROWS });
    let newest = null;
    for (const i of found.rowStarts) {
      for (const m of tLines[i].matchAll(SESSION_RE)) if (newest === null || Number(m[1]) > newest) newest = Number(m[1]);
    }
    if (newest !== null && newest < start) {
      tasking.push({ kind: 'tasking-dormant', newest: sessionTag(newest), window_start: sessionTag(start) });
    }
    found.rowStarts.forEach((rs, k) => {
      const stop = k + 1 < found.rowStarts.length ? found.rowStarts[k + 1] : found.end;
      for (const id of rowRefs(tLines.slice(rs, stop).join('\n'))) {
        if (byId.has(id) && byId.get(id).status === CLOSED_STATUS) tasking.push({ kind: 'cites-closed', id, line: rs + 1 });
      }
    });
  }

  // Operator queue.
  const operatorRows = allDecisions
    .filter((r) => r.authority === 'operator')
    .map((r) => ({ id: String(r.id || r.ts || ''), t: Date.parse(r.ts), tokens: answerTokens(`${r.topic || ''} ${r.decision || ''} ${r.why || ''}`) }))
    .filter((r) => Number.isFinite(r.t) && r.tokens.size > 0);
  const queue = parseOperatorQueue(texts.operator_queue).map((it) => {
    const t0 = it.added ? Date.parse(it.added) : NaN;
    const tokens = answerTokens(`${it.ask} ${it.source}`);
    const evidence = [];
    if (Number.isFinite(t0) && tokens.size) {
      for (const r of operatorRows) {
        if (r.t >= t0 && [...tokens].some((tok) => r.tokens.has(tok))) evidence.push(r.id);
      }
    }
    return {
      kind: evidence.length ? 'maybe-answered' : 'open',
      added: it.added,
      age_days: Number.isFinite(t0) ? Math.max(0, Math.floor((nowMs - t0) / DAY_MS)) : null,
      class: it.class,
      ask: it.ask,
      source: it.source,
      evidence: evidence.slice(0, EVIDENCE_LIMIT),
    };
  });

  const digest = {
    schema: 1,
    generated_at: now.toISOString(),
    frame: sessionTag(frame),
    window: {
      start: sessionTag(start),
      end: sessionTag(frame),
      sessions: cfg.window_sessions,
      anchor: anchor === null ? null : `${RUNS_DIR}/reconcile-${sessionTag(anchor)}.md`,
      since: sinceIso,
    },
    sources,
    commits: { ref: cfg.commits_ref, head: (got && got.head) || null, since: sinceIso, count: commits.length },
    ledger: { path: cfg.ledger, rows: ledger.count, status_counts: statusCounts },
    ledger_apply_dir: cfg.ledger_apply_dir,
    top: cfg.top,
    integrity: ledger.findings,
    candidates,
    tasking,
    queue,
    handoffs,
    decisions_in_window: windowRows.length,
  };
  return { digest, markdown: renderMarkdown(digest) };
}

/** @param {unknown} s @param {number} [max] */
function cell(s, max = 120) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** @param {Record<string, any>} d */
function renderMarkdown(d) {
  const L = [];
  L.push(`# Reconcile digest ${d.frame}`, '');
  L.push(
    `Generated ${d.generated_at}. Window ${d.window.start} to ${d.window.end}` +
      (d.window.anchor ? ` (opened at \`${d.window.anchor}\`)` : ` (no reconcile report in the last ${d.window.sessions} sessions)`) +
      (d.window.since ? `, decisions since ${d.window.since}` : '') +
      '. This digest is read-only: no source was changed.',
    '',
  );
  L.push('## Sources', '', '| Source | Path | sha256 | Bytes |', '|---|---|---|---|');
  for (const s of d.sources) {
    L.push(s.absent ? `| ${s.name} | \`${s.path}\` | absent | - |` : `| ${s.name} | \`${s.path}\` | \`${s.sha256.slice(0, 16)}\` | ${s.bytes} |`);
  }
  L.push(`| commits | ${d.commits.ref} | \`${String(d.commits.head || '').slice(0, 12)}\` | ${d.commits.count} commits |`, '');

  const counts = Object.entries(d.ledger.status_counts).map(([k, v]) => `${k} ${v}`).join(', ');
  L.push(`## Ledger (${d.ledger.rows} rows: ${counts})`, '');
  L.push('### Integrity', '');
  if (!d.integrity.length) L.push('No finding.');
  for (const f of d.integrity) {
    if (f.kind === 'duplicate-id') L.push(`- duplicate-id: ${f.id} on lines ${f.lines.join(', ')}`);
    else if (f.kind === 'no-final-newline') L.push('- no-final-newline: the ledger does not end with a newline (ledger-apply refuses it)');
    else L.push(`- ${f.kind}: line ${f.line}${f.id ? ` (${f.id})` : ''}`);
  }
  const shown = d.candidates.slice(0, d.top);
  L.push('', `### Candidates (top ${shown.length} of ${d.candidates.length}; the full list is in digest.json)`, '');
  if (shown.length) {
    L.push('| # | Priority | Kind | Row | Status | Evidence | Title |', '|---|---|---|---|---|---|---|');
    shown.forEach((c, i) => {
      const ev = c.evidence.map((e) => (/^[0-9a-f]{40,64}$/.test(e) ? e.slice(0, 12) : e)).join(', ');
      L.push(`| ${i + 1} | ${c.priority} | ${c.kind} | ${c.id} | ${cell(`${c.status} ${c.status_ts || ''}`)} | ${cell(ev)} | ${cell(c.title)} |`);
    });
  } else {
    L.push('No candidate.');
  }

  L.push('', '## TASKING.md', '');
  if (!d.tasking.length) L.push('No finding.');
  for (const f of d.tasking) {
    if (f.kind === 'rotate') L.push(`- rotate: ${f.rows} sprint rows against a cap of ${f.cap}; the next rotator run moves the oldest ${f.over}.`);
    else if (f.kind === 'tasking-dormant') L.push(`- tasking-dormant: the newest sprint row is ${f.newest}, before the window start ${f.window_start}.`);
    else if (f.kind === 'cites-closed') L.push(`- cites-closed: the sprint row at line ${f.line} cites ${f.id}, which is closed.`);
    else L.push(`- ${f.kind}`);
  }

  const answered = d.queue.filter((q) => q.kind === 'maybe-answered').length;
  L.push('', `## Operator queue (${d.queue.length} open, ${answered} maybe answered)`, '');
  if (d.queue.length) {
    L.push('| Added | Age (days) | Class | Kind | Ask | Evidence |', '|---|---|---|---|---|---|');
    for (const q of d.queue) {
      L.push(`| ${q.added || '?'} | ${q.age_days == null ? '?' : q.age_days} | ${cell(q.class, 20)} | ${q.kind} | ${cell(q.ask)} | ${cell(q.evidence.join(', '))} |`);
    }
  } else {
    L.push('The queue has no open item.');
  }

  L.push('', `## In the window: ${d.handoffs.length} handoffs, ${d.decisions_in_window} decision rows`, '');
  for (const h of d.handoffs) L.push(`- \`${h}\``);
  L.push('');
  return L.join('\n');
}

/**
 * Write the digest's two files under `_runs/reconcile/S<N>/`.
 * @param {string} root
 * @param {Record<string, any>} digest
 * @param {string} markdown
 */
function writeDigest(root, digest, markdown) {
  const rel = `${RUNS_DIR}/reconcile/${digest.frame}`;
  const dir = path.join(root, ...rel.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'digest.json'), JSON.stringify(digest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'digest.md'), markdown);
  return { json: `${rel}/digest.json`, md: `${rel}/digest.md` };
}

/**
 * Turn approved proposals into a ledger-apply spec. Each proposal names a digest
 * candidate; its `expect` is the status and status_ts the digest saw, so ledger-apply
 * refuses the edit if the row moved since.
 * @param {Record<string, any>} digest
 * @param {unknown} proposals
 */
function buildLedgerSpec(digest, proposals) {
  const list = isPlainObject(proposals) && Array.isArray(proposals.proposals) ? proposals.proposals : proposals;
  if (!Array.isArray(list) || list.length === 0) throw new DigestError('BAD PROPOSALS', 'no proposals');
  const ledgerSrc = (digest.sources || []).find((s) => s.name === 'ledger');
  if (!ledgerSrc || !ledgerSrc.sha256) throw new DigestError('BAD PROPOSALS', 'the digest records no ledger hash');
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  for (const c of digest.candidates || []) if (!byId.has(c.id)) byId.set(c.id, c);
  /** @type {Record<string, any>} */
  const edits = {};
  const problems = [];
  for (const p of list) {
    if (!isPlainObject(p) || typeof p.id !== 'string') {
      problems.push('a proposal needs an id');
      continue;
    }
    const extra = Object.keys(p).filter((k) => !PROPOSAL_KEYS.has(k));
    if (extra.length) problems.push(`${p.id}: unknown keys ${extra.join(', ')}`);
    const c = byId.get(p.id);
    if (!c) problems.push(`${p.id}: not a candidate in the digest`);
    if (Object.prototype.hasOwnProperty.call(edits, p.id)) problems.push(`${p.id}: proposed twice`);
    if (!isPlainObject(p.set) || Object.keys(p.set).length === 0) problems.push(`${p.id}: set must be a non-empty object`);
    else if (Object.prototype.hasOwnProperty.call(p.set, 'id')) problems.push(`${p.id}: set may not change id`);
    if ('note_add' in p && typeof p.note_add !== 'string') problems.push(`${p.id}: note_add must be a string`);
    if (problems.length || !c) continue;
    edits[p.id] = { expect: { status: c.status, status_ts: c.status_ts }, set: p.set };
    if ('note_add' in p) edits[p.id].note_add = p.note_add;
  }
  if (problems.length) throw new DigestError('BAD PROPOSALS', problems);
  return {
    _about: `built by reconcile-digest from the ${digest.frame} digest of ${digest.generated_at}`,
    base_sha: ledgerSrc.sha256,
    base_rows: digest.ledger.rows,
    edits,
  };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = { cmd: 'digest', root: process.cwd(), digest: null, proposals: null, out: null };
  const rest = argv.slice();
  if (rest[0] === 'spec') {
    args.cmd = 'spec';
    rest.shift();
  }
  const takes = args.cmd === 'spec' ? ['--root', '--digest', '--proposals', '--out'] : ['--root'];
  while (rest.length) {
    const k = rest.shift();
    const v = rest.shift();
    if (!takes.includes(k) || v === undefined || v.startsWith('--')) {
      throw new DigestError('USAGE', 'reconcile-digest.cjs [--root <dir>] | spec --digest <digest.json> --proposals <file.json> --out <dir>/spec<N>.json [--root <dir>]');
    }
    args[k.slice(2)] = v;
  }
  if (args.cmd === 'spec' && (!args.digest || !args.proposals || !args.out)) {
    throw new DigestError('USAGE', 'spec needs --digest, --proposals and --out');
  }
  args.root = path.resolve(args.root);
  return args;
}

/** @param {string} file @param {string} what */
function readJsonFile(file, what) {
  if (!fs.existsSync(file)) throw new DigestError('SOURCE MISSING', file);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new DigestError('REFUSED', `${what} is not valid JSON: ${file}`);
  }
}

/** The spec command: refuses a wrong name, a missing folder, an existing file and a stale digest. */
function runSpec(args) {
  const out = path.resolve(args.root, args.out);
  if (!SPEC_NAME_RE.test(path.basename(out))) throw new DigestError('REFUSED', `the spec file must be named spec<N>.json: ${args.out}`);
  if (!fs.existsSync(path.dirname(out)) || !fs.statSync(path.dirname(out)).isDirectory()) {
    throw new DigestError('REFUSED', `the folder for the spec does not exist: ${path.dirname(args.out)}`);
  }
  if (fs.existsSync(out)) throw new DigestError('REFUSED', `the spec file already exists: ${args.out}`);
  const digest = readJsonFile(path.resolve(args.root, args.digest), 'the digest');
  const proposals = readJsonFile(path.resolve(args.root, args.proposals), 'the proposals');
  const ledgerSrc = isPlainObject(digest) && Array.isArray(digest.sources) ? digest.sources.find((s) => s.name === 'ledger') : null;
  if (!ledgerSrc) throw new DigestError('REFUSED', 'the digest records no ledger source');
  const ledgerAbs = resolveInside(args.root, ledgerSrc.path, 'ledger');
  if (!fs.existsSync(ledgerAbs)) throw new DigestError('SOURCE MISSING', ledgerSrc.path);
  if (sha256(fs.readFileSync(ledgerAbs)) !== ledgerSrc.sha256) {
    throw new DigestError('STALE DIGEST', `${ledgerSrc.path} changed after the digest; run the digest again`);
  }
  const spec = buildLedgerSpec(digest, proposals);
  fs.writeFileSync(out, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' });
  return { spec: posix(path.relative(args.root, out)), edits: Object.keys(spec.edits).length };
}

/**
 * @param {string[]} argv
 * @param {{ now?: Date, readCommits?: any, stdout?: (s: string) => void, stderr?: (s: string) => void }} [deps]
 * @returns {number} the exit code
 */
function main(argv, deps = {}) {
  const stdout = deps.stdout || ((s) => process.stdout.write(s));
  const stderr = deps.stderr || ((s) => process.stderr.write(s));
  try {
    const args = parseArgs(argv);
    if (args.cmd === 'spec') {
      const r = runSpec(args);
      stdout(`spec: ${r.spec} (${r.edits} edits)\n`);
      return 0;
    }
    const { digest, markdown } = buildDigest({ root: args.root, now: deps.now || new Date(), readCommits: deps.readCommits || gitCommits });
    const paths = writeDigest(args.root, digest, markdown);
    stdout(`digest: ${paths.json}\ndigest: ${paths.md}\n`);
    stdout(
      `${digest.frame}: ${digest.candidates.length} ledger candidates, ${digest.integrity.length} integrity findings, ` +
        `${digest.tasking.length} TASKING findings, ${digest.queue.filter((q) => q.kind === 'maybe-answered').length} queue items maybe answered\n`,
    );
    return 0;
  } catch (e) {
    if (e instanceof DigestError) {
      stderr(e.message + '\n');
      return e.code === 'USAGE' ? 2 : 1;
    }
    throw e;
  }
}

module.exports = {
  SOURCES_FILE,
  DigestError,
  loadConfig,
  parseLedger,
  answerTokens,
  buildDigest,
  renderMarkdown,
  writeDigest,
  buildLedgerSpec,
  parseArgs,
  main,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
