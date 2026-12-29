// @ts-check
'use strict';

/**
 * rig-mode-policy.cjs — one reading of the rig's rulings for boot AND enforcement
 * (spec DOC-OPS-081 r4; Codex deep review H-003, M-006, M-008, M-009).
 *
 * The r2 build read the rulings twice: the spawn gate (.claude/hooks/rig-mode-gate.cjs)
 * from the main checkout with its own operator predicate and its own policy fallback,
 * the boot brief (rig-mode-brief.cjs) from the live decisions file only with a looser
 * predicate and the raw `helper_policy`. The same record carried different authority
 * depending on the reader, the brief could show `open` while the gate enforced
 * `codex-first`, and a ruling rotated into the archive vanished from the brief. This
 * module is the single resolver both call:
 *
 *   isOperatorRow(row)             the operator predicate (structured `authority` wins;
 *                                  legacy rows need `by` to START with "operator")
 *   readDecisionRows(root, opts)   the archive tail then the live file, in file order
 *   newestOperatorRows(root, n)    operator rows newest first by VALID timestamp, file
 *                                  position as the tie-break (never append order alone)
 *   operatorRowsAmong(ids, root)   which cited row ids are operator rows (live + archive)
 *   effectivePolicy(mode, root)    the policy the gate enforces and why it differs from
 *                                  the raw value (unknown value, unresolved set_by, a file
 *                                  that does not match its operator ratification)
 *   usageWindow(usage, nowMs)      the weekly figure a ceiling may act on, or the reason
 *                                  it is ignored (missing, unavailable, stale, reset passed)
 *   policyHash(mode)               sha256 over every field but set_by/updated/note, keys
 *                                  sorted: what an operator row's `policy_sha256` carries
 *   scanCited(ids, root)           one pass over live + whole archive: which cited ids are
 *                                  operator rows, and the newest operator ratification row
 *
 * Binding (upstream, Sonnet r4 P2-4): `set_by` resolving to operator rows proved who set the
 * mode once, not that the file still says what they set. The operator row that ratifies a
 * mode carries `policy_sha256` (scripts/decide.cjs --policy-file); once any such row exists
 * the file must hash to the NEWEST one and `set_by` must cite it, else the strict policy
 * applies and allowed_lanes/allowed_types are suspended. Before the first ratification the
 * check is advisory (binding 'none'): nothing exists to compare against. Re-citing an older
 * ratification never satisfies it, so a lead cannot drop back to advisory or revert.
 *
 * Pure reads, never a throw: an unreadable file is an empty list and the strict policy.
 */

const fs = require('node:fs');
const path = require('node:path');

const KNOWN_POLICIES = ['codex-first', 'open'];
const STRICT_POLICY = 'codex-first';
const ROW_ID = /S\d+\.[A-Za-z0-9_.-]+?\.\d+/g;
const USAGE_MAX_AGE_H = 12;
const ARCHIVE_TAIL_LINES = 1000;
const LIVE_REL = path.join('_runs', '.decisions.jsonl');
const ARCHIVE_REL = path.join('_runs', '.decisions.archive.jsonl');
// Fields outside the hash: provenance and prose. Every other key is policy, so a key added
// to the file later is bound without a list to update.
const POLICY_UNHASHED = ['set_by', 'updated', 'note'];
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * A decisions row the operator ruled: a structured authority field (scripts/decide.cjs)
 * wins over the text of `by`; a legacy row counts only when `by` starts with "operator".
 * @param {any} row
 */
function isOperatorRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.authority === 'string') return row.authority === 'operator';
  return /^operator\b/i.test(String(row.by || '').trim());
}

/**
 * Decisions rows from the archive's tail and then the live file, in file order.
 * @param {string} root the state root (main checkout)
 * @param {{ archiveTail?: number }} [opts] archive lines read (default 1000; Infinity for all)
 * `archiveReadable` is false only when the archive exists and cannot be read (a missing
 * archive is normal before the first rotation).
 * @returns {{ rows: Array<{ row: any, source: 'archive'|'live', pos: number }>, liveReadable: boolean, archiveReadable: boolean }}
 */
function readDecisionRows(root, opts) {
  const tail = opts && typeof opts.archiveTail === 'number' && opts.archiveTail > 0 ? opts.archiveTail : ARCHIVE_TAIL_LINES;
  /** @type {Array<{ row: any, source: 'archive'|'live', pos: number }>} */
  const rows = [];
  let liveReadable = false;
  let archiveReadable = true;
  let pos = 0;
  /** @type {Array<[string, 'archive'|'live', number]>} */
  const files = [[ARCHIVE_REL, 'archive', tail], [LIVE_REL, 'live', Infinity]];
  for (const [rel, source, limit] of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (e) {
      if (source === 'archive' && !(e && /** @type {any} */ (e).code === 'ENOENT')) archiveReadable = false;
      continue;
    }
    if (source === 'live') liveReadable = true;
    let lines = text.split('\n').filter((l) => l.trim());
    if (limit !== Infinity && lines.length > limit) lines = lines.slice(-limit);
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      rows.push({ row, source, pos: pos++ });
    }
  }
  return { rows, liveReadable, archiveReadable };
}

/**
 * Newest first: a valid `ts` sorts before an invalid one, later `ts` first, and file
 * position (later wins) breaks ties.
 * @param {{ row: any, pos: number }} a
 * @param {{ row: any, pos: number }} b
 */
function newerFirst(a, b) {
  const ta = Date.parse(a.row.ts || '');
  const tb = Date.parse(b.row.ts || '');
  const va = Number.isFinite(ta);
  const vb = Number.isFinite(tb);
  if (va && vb && ta !== tb) return tb - ta;
  if (va !== vb) return va ? -1 : 1;
  return b.pos - a.pos;
}

/**
 * Operator rows newest first (newerFirst), so a row appended late with an earlier clock
 * never displaces a newer ruling (M-008).
 * @param {string} root
 * @param {number} n how many to show
 * @param {{ archiveTail?: number }} [opts]
 * @returns {{ shown: any[], all: any[], newest: any|null, liveReadable: boolean }}
 */
function newestOperatorRows(root, n, opts) {
  const { rows, liveReadable } = readDecisionRows(root, opts);
  const ops = rows.filter((r) => isOperatorRow(r.row));
  ops.sort(newerFirst);
  const all = ops.map((r) => r.row);
  return { shown: all.slice(0, Math.max(0, n | 0)), all, newest: all.length ? all[0] : null, liveReadable };
}

/**
 * The row's `policy_sha256` when it is a well-formed sha256 hex digest, else ''.
 * @param {any} row
 */
function rowPolicyHash(row) {
  const h = row && typeof row.policy_sha256 === 'string' ? row.policy_sha256.trim().toLowerCase() : '';
  return SHA256_HEX.test(h) ? h : '';
}

/**
 * One pass over the live file and the whole archive: the cited ids that are operator rows,
 * and the newest operator row anywhere carrying a well-formed `policy_sha256` (the current
 * ratification; null before the first one).
 * @param {string[]} ids
 * @param {string} root
 * @returns {{ operatorIds: Set<string>, newestHashRow: any|null, liveReadable: boolean, archiveReadable: boolean }}
 */
function scanCited(ids, root) {
  const want = new Set(ids);
  /** @type {Set<string>} */
  const operatorIds = new Set();
  /** @type {{ row: any, pos: number }|null} */
  let newest = null;
  const read = readDecisionRows(root, { archiveTail: Infinity });
  for (const r of read.rows) {
    if (!isOperatorRow(r.row)) continue;
    if (typeof r.row.id === 'string' && want.has(r.row.id)) operatorIds.add(r.row.id);
    if (rowPolicyHash(r.row) && (!newest || newerFirst(r, newest) < 0)) newest = r;
  }
  return { operatorIds, newestHashRow: newest ? newest.row : null, liveReadable: read.liveReadable, archiveReadable: read.archiveReadable };
}

/**
 * Ids among `ids` that name operator rows in the live file or the whole archive.
 * @param {string[]} ids
 * @param {string} root
 * @returns {Set<string>}
 */
function operatorRowsAmong(ids, root) {
  if (!ids.length) return new Set();
  return scanCited(ids, root).operatorIds;
}

/**
 * JSON with object keys sorted at every depth (array order kept): equal policies hash
 * equal whatever order a writer put the keys in.
 * @param {any} v
 * @returns {string}
 */
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * sha256 hex over the mode's policy fields (every key but POLICY_UNHASHED), '' when the
 * mode is not an object. scripts/decide.cjs --policy-file and effectivePolicy both call it.
 * @param {any} mode
 */
function policyHash(mode) {
  if (!mode || typeof mode !== 'object' || Array.isArray(mode)) return '';
  // A null-prototype holder keeps an own `__proto__` key a key (Sonnet r5 P3).
  /** @type {Record<string, any>} */
  const fields = Object.create(null);
  for (const [k, v] of Object.entries(mode)) if (!POLICY_UNHASHED.includes(k)) fields[k] = v;
  // canonicalJson recurses: a file nested past the stack is unhashable, never a throw
  // (Sonnet r5 P1: a throw here reached the dispatcher's fail-open path).
  try {
    return require('node:crypto').createHash('sha256').update(canonicalJson(fields)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * String(v), or '' when the conversion throws (a nested array past the stack; Sonnet r6 P3).
 * @param {any} v
 */
function safeString(v) {
  try { return String(v); } catch { return ''; }
}

/**
 * The policy the gate enforces for a mode file. `raw` is the file's value; `policy` is
 * what applies: an unknown value or a `set_by` that does not resolve to operator rows
 * (every cited id must) falls back to the strict policy (spec DFE SPEC-16). Binding
 * (P2-4): once an operator ratification row exists (`enforced`), a file that is not
 * `bound` to the newest one also gets the strict policy and `lanesTrusted: false`.
 * @param {any} mode the parsed rig-mode.json object, or null when missing or bad
 * @param {string} root
 * @param {{ operatorRows?: (ids: string[]) => Set<string>, scan?: (ids: string[]) => { operatorIds: Set<string>, newestHashRow: any|null, liveReadable?: boolean, archiveReadable?: boolean } }} [opts]
 *   test seams: `scan` replaces the one-pass read; `operatorRows` alone (the r4 seam)
 *   resolves trust and reports no ratification row, so binding stays advisory
 * @returns {{ policy: string, raw: string, unknown: boolean, trusted: boolean, ids: string[], setBy: string,
 *   hash: string, binding: 'none'|'bound'|'uncited'|'mismatch', bindingRow: string, enforced: boolean, lanesTrusted: boolean, bindingReason: string }}
 */
function effectivePolicy(mode, root, opts) {
  if (!mode || typeof mode !== 'object') {
    return { policy: STRICT_POLICY, raw: '', unknown: false, trusted: false, ids: [], setBy: '', hash: '', binding: 'none', bindingRow: '', enforced: false, lanesTrusted: true, bindingReason: '' };
  }
  const raw = safeString(mode.helper_policy || '');
  let policy = raw.trim().toLowerCase().replace(/_/g, '-');
  const unknown = !KNOWN_POLICIES.includes(policy);
  if (unknown) policy = STRICT_POLICY;
  const setBy = mode.set_by ? safeString(mode.set_by) : '';
  const ids = [...new Set(setBy.match(ROW_ID) || [])];
  const o = opts || {};
  /** @type {(list: string[]) => { operatorIds: Set<string>, newestHashRow: any|null, liveReadable?: boolean, archiveReadable?: boolean }} */
  const scan = typeof o.scan === 'function'
    ? o.scan
    : typeof o.operatorRows === 'function'
      ? (list) => ({ operatorIds: /** @type {any} */ (o.operatorRows)(list), newestHashRow: null })
      : (list) => scanCited(list, root);
  /** @type {{ operatorIds: Set<string>, newestHashRow: any|null, liveReadable?: boolean, archiveReadable?: boolean }|null} */
  let found = null;
  try { found = scan(ids); } catch { found = null; }
  // An unreadable live file or archive cannot show the file is bound (Sonnet r5 P2, r6 P2:
  // a swallowed I/O error read as "no ratification" and reopened the lanes).
  if (found && (found.liveReadable === false || found.archiveReadable === false)) found = null;
  const trusted = !!found && ids.length > 0 && found.operatorIds.size === ids.length;
  if (!trusted) policy = STRICT_POLICY;

  const hash = policyHash(mode);
  // A failed read or an unhashable file cannot show the file is bound: enforced and unbound.
  const ratification = found ? found.newestHashRow : null;
  const enforced = !found || !hash || !!ratification;
  /** @type {'none'|'bound'|'uncited'|'mismatch'} */
  let binding = 'none';
  let bindingReason = '';
  const bindingRow = ratification && typeof ratification.id === 'string' ? ratification.id : '';
  if (!found) {
    binding = 'mismatch';
    bindingReason = 'the decisions files could not be read';
  } else if (!hash) {
    binding = 'mismatch';
    bindingReason = 'the mode file cannot be hashed (nested too deep or not an object)';
  } else if (ratification) {
    if (!bindingRow || !ids.includes(bindingRow)) {
      binding = 'uncited';
      bindingReason = `set_by does not cite ${bindingRow || 'the newest operator ratification row'}, the newest operator row carrying policy_sha256`;
    } else if (rowPolicyHash(ratification) !== hash) {
      binding = 'mismatch';
      bindingReason = `the file hashes to ${hash.slice(0, 12)}, ${bindingRow} ratified ${rowPolicyHash(ratification).slice(0, 12)}`;
    } else {
      binding = 'bound';
    }
  }
  const lanesTrusted = !enforced || binding === 'bound';
  if (!lanesTrusted) policy = STRICT_POLICY;
  return { policy, raw, unknown, trusted, ids, setBy, hash, binding, bindingRow, enforced, lanesTrusted, bindingReason };
}

/**
 * The weekly usage a ceiling may act on (spec DFE SPEC-08): the state must carry a
 * number, be marked available, be at most USAGE_MAX_AGE_H old and have its reset ahead.
 * @param {any} usage the parsed usage-state.json, or null
 * @param {number} nowMs
 * @param {number} [maxAgeH]
 * @returns {{ weekly: number|null, reason: string|null }}
 */
function usageWindow(usage, nowMs, maxAgeH) {
  const maxAge = typeof maxAgeH === 'number' ? maxAgeH : USAGE_MAX_AGE_H;
  const pct = usage && usage.seven_day ? usage.seven_day.pct : undefined;
  if (typeof pct !== 'number') return { weekly: null, reason: 'no usage state (_runs/os/usage-state.json)' };
  if (usage.available !== true) return { weekly: null, reason: 'usage state is not marked available (probe failure or custom endpoint)' };
  const updated = Date.parse(usage.updated_at || '');
  const ageH = Number.isFinite(updated) ? (nowMs - updated) / 36e5 : Infinity;
  if (ageH < -1) return { weekly: null, reason: `usage state is dated ${(-ageH).toFixed(1)} h in the future (clock skew; Sonnet r4 P3-10)` };
  if (ageH > maxAge) return { weekly: null, reason: `usage state is ${ageH === Infinity ? 'undated' : ageH.toFixed(1) + ' h old'} (> ${maxAge} h)` };
  const resets = Date.parse((usage.seven_day && usage.seven_day.resets_at) || '');
  if (!(Number.isFinite(resets) && resets > nowMs)) return { weekly: null, reason: `usage state's weekly reset is not ahead (resets_at ${usage.seven_day.resets_at || 'missing'})` };
  return { weekly: pct, reason: null };
}

module.exports = {
  isOperatorRow, readDecisionRows, newestOperatorRows, operatorRowsAmong, scanCited, effectivePolicy, usageWindow,
  policyHash, canonicalJson, rowPolicyHash,
  KNOWN_POLICIES, STRICT_POLICY, ROW_ID, USAGE_MAX_AGE_H, ARCHIVE_TAIL_LINES, LIVE_REL, ARCHIVE_REL, POLICY_UNHASHED,
};
