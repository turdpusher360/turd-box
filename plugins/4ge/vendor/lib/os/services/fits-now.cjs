// @ts-check
'use strict';

/**
 * fits-now.cjs
 *
 * The "what fits now" boot line. At session start it names up to MAX_ITEMS
 * commands that fit the current state, each with a short reason, and prints
 * nothing when nothing fits:
 *
 *   [fits-now] /4ge:cc-update (Claude Code 2.1.327 installed, last audit 2.1.326) · /4ge:reconcile (…)
 *
 * Each command has one trigger, tried in this fixed order:
 *   1. /4ge:cc-update            the installed Claude Code version is newer than the
 *                                audit stamp in docs/harness-internals.md (the same
 *                                stamp rule as scripts/checks/cc-stamp-currency.cjs,
 *                                without its grace period; a stuck gate baseline prints
 *                                no boot line).
 *   2. /4ge:reconcile            the backlog staleness result warns. The boot hook
 *                                passes the result it already has (opts.backlog), so
 *                                checkBacklogStaleness() runs once per boot.
 *   3. /4ge:session-tasking fix  the /4ge:fix inbox has open items from the last
 *                                30 days (countOpenInbox, a copy of the plugin inbox
 *                                reader's rule; a test keeps the two counts equal).
 *
 * Boot budget: local file reads and one realpath only. No git, no child process,
 * no network, and no module beyond node built-ins and ./backlog-staleness.cjs.
 * The harness doc read is bounded to DOC_HEAD_BYTES.
 *
 * The line holds only fixed command strings and numbers that were checked first,
 * never file text, so file content cannot inject text into the boot brief.
 *
 * Fail-open and silent: each trigger runs in its own try/catch and drops only its
 * own item; any other failure returns an empty line. This is advice, not a gate.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkBacklogStaleness } = require('./backlog-staleness.cjs');

const MAX_ITEMS = 3;

/** Bytes read from the head of docs/harness-internals.md; the stamp sits on line 5. */
const DOC_HEAD_BYTES = 16384;

/** Copy of STAMP_RE in scripts/checks/cc-stamp-currency.cjs (a test keeps them equal). */
const STAMP_RE = /Installed runtime \([^)]*\): v(\d+\.\d+\.\d+)/;
/** An x.y.z version with at most six digits per part, so a printed version stays short. */
const VER_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/** Inbox items older than this many days do not count (the reader's own window). */
const INBOX_WINDOW_DAYS = 30;

/** The two /4ge:fix inbox files, relative to the repo root (as in the plugin reader). */
const WIZARD_INBOX = '.4ge-wizard-inbox.jsonl';
const FIX_INBOX = path.join('_runs', '.fix-inbox.jsonl');

/**
 * Copy of CLOSED_STATUSES in plugins/4ge/lib/wizard-inbox-reader.cjs. A frozen array,
 * not a Set, so a module that requires this one cannot change what counts.
 */
const CLOSED_STATUSES = Object.freeze(['resolved', 'closed', 'applied', 'dismissed']);

/** Copy of CONTROL_CHAR_RE in plugins/4ge/lib/wizard-inbox-reader.cjs. */
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;

/**
 * Compare two x.y.z versions; same contract as cmpVer in cc-stamp-currency.cjs.
 * @param {string} a
 * @param {string} b
 * @returns {number} negative, zero or positive
 */
function cmpVer(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * Read at most `bytes` bytes from the start of a file.
 * @param {string} file
 * @param {number} bytes
 * @returns {string}
 */
function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @typedef {{ command: string, reason: string }} FitsItem
 * @typedef {{
 *   repoRoot?: string,
 *   launcher?: string,
 *   now?: number,
 *   backlog?: { warning?: unknown, gap?: unknown }|null,
 *   sources?: Array<(opts: FitsOptions) => FitsItem|null>,
 * }} FitsOptions
 */

/**
 * /4ge:cc-update fits when the installed version is newer than the audit stamp.
 * @param {FitsOptions} [opts]
 * @returns {FitsItem|null}
 */
function ccUpdateItem(opts) {
  const o = opts || {};
  try {
    const repoRoot = o.repoRoot || process.cwd();
    // Read the doc first: a repo without it (not this rig) throws ENOENT here and
    // never touches the launcher.
    const m = STAMP_RE.exec(readHead(path.join(repoRoot, 'docs', 'harness-internals.md'), DOC_HEAD_BYTES));
    if (!m || !VER_RE.test(m[1])) return null;
    const mark = m[1];
    const launcher = o.launcher || path.join(os.homedir(), '.local', 'bin', 'claude');
    const installed = path.basename(fs.realpathSync(launcher));
    if (!VER_RE.test(installed)) return null;
    if (cmpVer(installed, mark) <= 0) return null;
    return { command: '/4ge:cc-update', reason: `Claude Code ${installed} installed, last audit ${mark}` };
  } catch {
    return null;
  }
}

/**
 * /4ge:reconcile fits when the backlog staleness result warns. When opts has a
 * `backlog` key (the boot hook passes its own result, or null when its check
 * failed) that result is used as is and the check does not run again.
 * @param {FitsOptions} [opts]
 * @returns {FitsItem|null}
 */
function reconcileItem(opts) {
  const o = opts || {};
  try {
    const result = 'backlog' in o ? o.backlog : checkBacklogStaleness({ repoRoot: o.repoRoot || process.cwd() });
    if (!result || !result.warning) return null;
    if (result.gap === null || result.gap === undefined) {
      return { command: '/4ge:reconcile', reason: 'BACKLOG.md has no reconcile marker' };
    }
    if (!Number.isInteger(result.gap)) return null;
    return { command: '/4ge:reconcile', reason: `BACKLOG.md ${result.gap} sessions since its last reconcile` };
  } catch {
    return null;
  }
}

/**
 * Parsed values of one JSONL file; [] when the file does not exist. Blank and
 * malformed lines are skipped; any other read error throws.
 * Copy of readJsonlFile in plugins/4ge/lib/wizard-inbox-reader.cjs.
 * @param {string} file
 * @returns {unknown[]}
 */
function readJsonl(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return []; // as the reader: a null throw becomes a TypeError
    throw err;
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // skip a malformed line
    }
  }
  return out;
}

/**
 * The number of open, recent, distinct items in the two /4ge:fix inbox files:
 * a copy of readInbox(root, opts).total in plugins/4ge/lib/wizard-inbox-reader.cjs,
 * so the boot line loads no second module. fits-now.test.js runs the copy and the
 * reader on the same fixtures and fails when the counts differ. The rule:
 *   - an entry counts only if it is an object with a truthy description;
 *   - open: no status, or a status that is not in CLOSED_STATUSES (any case);
 *   - recent: not older than maxAgeDays (0 or less means no window); an undated
 *     or unparseable ts is kept;
 *   - distinct: one per description after control characters are stripped and
 *     the text is trimmed and lowercased; the first one is kept (primary file first).
 * It throws where the reader throws: an inbox that exists but cannot be read; an
 * open, recent entry whose description is not a string; a kept entry whose category
 * cannot become a property key (an object with its own toString); null options; and
 * a ts that cannot become a string while a window applies, including a window that
 * is truthy but not a number (such as '30d'). The caller fails open.
 * @param {string} repoRoot
 * @param {{ maxAgeDays?: number, now?: number }} [opts]
 * @returns {number}
 */
function countOpenInbox(repoRoot, opts) {
  const o = opts === undefined ? {} : opts; // as the reader's default: null throws below
  const maxAgeDays = o.maxAgeDays !== undefined ? o.maxAgeDays : INBOX_WINDOW_DAYS;
  const nowMs = o.now !== undefined ? o.now : Date.now();
  const files = [WIZARD_INBOX, FIX_INBOX].map((rel) => readJsonl(path.join(repoRoot, rel)));
  /** The category of the kept entry for each dedup key. */
  const kept = new Map();
  for (const entries of files) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const e = /** @type {{ ts?: unknown, description?: unknown, status?: unknown, category?: unknown }} */ (entry);
      if (!e.description) continue;
      if (e.status !== undefined && e.status !== null && CLOSED_STATUSES.includes(String(e.status).toLowerCase())) continue;
      if (maxAgeDays && !(maxAgeDays <= 0)) { // the reader's isExpired guard, so '30d' still dates entries
        const tsMs = Date.parse(/** @type {string} */ (e.ts || ''));
        if (!Number.isNaN(tsMs) && (nowMs - tsMs) / 86_400_000 > maxAgeDays) continue;
      }
      if (typeof e.description !== 'string') throw new TypeError('inbox description is not a string');
      const key = e.description.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
      if (!kept.has(key)) kept.set(key, e.category);
    }
  }
  // The reader tallies each kept entry under its category (wizard-inbox-reader.cjs:175-177).
  // The count does not use the tally, but the tally throws on a category that cannot
  // become a property key, so it runs here too and the copy throws where the reader does.
  /** @type {Record<string, number>} */
  const tally = {};
  for (const category of kept.values()) {
    const cat = /** @type {string} */ (category || 'uncategorized');
    tally[cat] = (tally[cat] || 0) + 1;
  }
  return kept.size;
}

/**
 * /4ge:session-tasking fix fits when the /4ge:fix inbox has open, recent items.
 * @param {FitsOptions} [opts]
 * @returns {FitsItem|null}
 */
function fixInboxItem(opts) {
  const o = opts || {};
  try {
    /** @type {{ maxAgeDays: number, now?: number }} */
    const countOpts = { maxAgeDays: INBOX_WINDOW_DAYS };
    if (typeof o.now === 'number' && Number.isFinite(o.now)) countOpts.now = o.now;
    const n = countOpenInbox(o.repoRoot || process.cwd(), countOpts);
    if (!Number.isInteger(n) || n < 1) return null;
    return {
      command: '/4ge:session-tasking fix',
      reason: `${n} open /4ge:fix item${n === 1 ? '' : 's'} from the last ${INBOX_WINDOW_DAYS} days`,
    };
  } catch {
    return null;
  }
}

const DEFAULT_SOURCES = Object.freeze([ccUpdateItem, reconcileItem, fixInboxItem]);

/**
 * Run each source in order and keep the first MAX_ITEMS items that fire.
 * A source that throws drops only its own item.
 * @param {FitsOptions} [opts]
 * @returns {FitsItem[]}
 */
function collectFitsNow(opts) {
  const o = opts || {};
  const sources = o.sources === undefined ? DEFAULT_SOURCES : o.sources;
  if (!Array.isArray(sources)) throw new TypeError('sources must be an array');
  const items = [];
  for (const source of sources) {
    if (items.length >= MAX_ITEMS) break;
    try {
      const item = source(o);
      if (item) items.push(item);
    } catch {
      // fail open: a broken source drops only its own item
    }
  }
  return items;
}

/**
 * Format items as one boot-brief line; '' when there is nothing to show.
 * Items whose fields are not strings are dropped.
 * @param {unknown} items
 * @returns {string}
 */
function formatFitsNowLine(items) {
  if (!Array.isArray(items)) return '';
  const parts = items
    .filter((i) => i && typeof i.command === 'string' && typeof i.reason === 'string')
    .slice(0, MAX_ITEMS)
    .map((i) => `${i.command} (${i.reason})`);
  return parts.length === 0 ? '' : `[fits-now] ${parts.join(' · ')}`;
}

/**
 * The boot line, or '' when nothing fits or anything fails. Never throws.
 * @param {FitsOptions} [opts]
 * @returns {string}
 */
function fitsNowLine(opts) {
  try {
    return formatFitsNowLine(collectFitsNow(opts));
  } catch {
    return '';
  }
}

module.exports = {
  MAX_ITEMS,
  DOC_HEAD_BYTES,
  STAMP_RE,
  VER_RE,
  INBOX_WINDOW_DAYS,
  WIZARD_INBOX,
  FIX_INBOX,
  CLOSED_STATUSES,
  cmpVer,
  ccUpdateItem,
  reconcileItem,
  fixInboxItem,
  countOpenInbox,
  collectFitsNow,
  formatFitsNowLine,
  fitsNowLine,
};
