// @ts-check
'use strict';

/**
 * rig-mode-brief.cjs — the boot brief's first lines (spec DOC-OPS-081 C4).
 *
 * Misses 4 and 5 (2026-10-22/23): a lead booted on the F7 product line although a
 * newer operator ruling said one item at a time, and a lead booted from a pickup
 * file older than the newest operator row. Boot never read the newest rulings and
 * never compared the pickup to them. This module does both and os-boot.cjs prints
 * the result before anything else in the brief.
 *
 * r4 (Codex deep review H-003, M-006, M-008, M-009): the brief reads the SAME state
 * the spawn gate enforces. The caller passes its `cwd`; the state root is that
 * checkout's main checkout (a worktree's .git file is followed to its common dir), so
 * a worktree boot prints the live rulings, not a branch snapshot or "no mode file".
 * The operator rows come from rig-mode-policy.cjs: the archive tail plus the live
 * file, the gate's operator predicate, newest first by VALID timestamp (file position
 * only breaks ties). The mode line prints the policy the gate ENFORCES and why it
 * differs from the file, and a weekly figure only when the gate would act on it.
 *
 * It reads ONLY: _runs/os/rig-mode.json, _runs/os/usage-state.json, the decisions
 * files and the mtime of the newest _runs/HANDOFF-S<N>-PICKUP.md. Fail-open: a missing
 * or unreadable file yields a line that says so, never a throw. Like
 * sentinel-heartbeat.cjs it never runs a check itself.
 */

const fs = require('node:fs');
const path = require('node:path');
const policy = require('./rig-mode-policy.cjs');
const { mainCheckoutRoot } = require('./continuity-reads.cjs');

const OPERATOR_ROWS_SHOWN = 3;

/**
 * A row's frame number from its sn: the number N (decide.cjs rows before the string
 * form) or the string "S<N>" (decide.cjs since then, and hand-written rows). NaN otherwise.
 * @param {unknown} sn @returns {number}
 */
function frameOf(sn) {
  if (typeof sn === 'number') return Number.isInteger(sn) && sn > 0 ? sn : NaN;
  const m = typeof sn === 'string' ? /^S?([0-9]+)$/i.exec(sn.trim()) : null;
  return m ? Number(m[1]) : NaN;
}

/** @param {string} file @returns {{ missing: boolean, value: any }} */
function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { missing: true, value: null };
  }
  try {
    return { missing: false, value: JSON.parse(text) };
  } catch {
    return { missing: false, value: null };
  }
}

/**
 * Operator rows of ONE decisions file, oldest first, by the shared predicate; null when
 * unreadable. Kept for callers that hold a single file; the brief itself uses
 * rig-mode-policy.cjs newestOperatorRows (live + archive, sorted).
 * @param {string} decisionsPath
 * @returns {object[]|null}
 */
function operatorRows(decisionsPath) {
  let text;
  try {
    text = fs.readFileSync(decisionsPath, 'utf8');
  } catch {
    return null;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (policy.isOperatorRow(row)) rows.push(row);
  }
  return rows;
}

/**
 * The pickup with the highest S number under runsDir, or null.
 * @param {string} runsDir
 * @returns {{ name: string, n: number, mtimeMs: number }|null}
 */
function newestPickup(runsDir) {
  let names;
  try {
    names = fs.readdirSync(runsDir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const m = /^HANDOFF-S(\d+)-PICKUP\.md$/i.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (!best || n > best.n) best = { n, name };
  }
  if (!best) return null;
  try {
    const st = fs.statSync(path.join(runsDir, best.name));
    return { name: best.name, n: best.n, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** @param {unknown} ts */
function shortTs(ts) {
  const s = String(ts || '');
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(s);
  return m ? `${m[1]} ${m[2]}Z` : s;
}

/** @param {string} p */
function realpathOr(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * @param {{ cwd?: string, repoRoot?: string, modePath?: string, usagePath?: string, runsDir?: string, now?: Date, archiveTail?: number }} [opts]
 *   `cwd`: the booting checkout; its MAIN checkout is the state root. `repoRoot`: the
 *   state root itself (tests). Neither: process.cwd() resolved the same way.
 * @returns {{ lines: string[], stale: boolean, mode: object|null, stateRoot: string, fromWorktree: boolean }}
 */
function formatRigModeBrief(opts) {
  const o = opts || {};
  const start = o.cwd || process.cwd();
  const root = o.repoRoot || mainCheckoutRoot(start);
  const fromWorktree = !o.repoRoot && realpathOr(start) !== realpathOr(root);
  const runsDir = o.runsDir || path.join(root, '_runs');
  const now = o.now || new Date();
  const lines = [];

  // 1. The mode line: what the gate enforces, with the reason when that is not what the file says.
  const modeFile = readJsonFile(o.modePath || path.join(runsDir, 'os', 'rig-mode.json'));
  const mode = modeFile.value && typeof modeFile.value === 'object' && !Array.isArray(modeFile.value) ? modeFile.value : null;
  const worktreeNote = fromWorktree ? ` · state: main checkout ${root} (this cwd is a worktree)` : '';
  if (!mode && modeFile.missing) {
    lines.push(`[rig-mode] no _runs/os/rig-mode.json: the spawn gate runs unchecked; seed it from the newest operator ruling (spec DOC-OPS-081 section 5)${worktreeNote}`);
  } else if (!mode) {
    lines.push(`[rig-mode] _runs/os/rig-mode.json is not a JSON object: the spawn gate enforces codex-first until it is repaired${worktreeNote}`);
  } else {
    // A value the conversions below cannot handle (a nested array past the stack) must not
    // blank the whole brief: os-boot swallows a throw (Sonnet r6 P3).
    try {
      const eff = policy.effectivePolicy(mode, root);
      const parts = [];
      parts.push(`one item at a time: ${mode.one_at_a_time ? 'ON' : 'off'}`);
      const why = [];
      if (eff.unknown) why.push(`helper_policy '${eff.raw || '(empty)'}' is not a known value`);
      if (!eff.trusted) why.push('set_by does not resolve to operator rows');
      if (eff.lanesTrusted === false) why.push(`mode file differs from the operator rows that set it (${eff.bindingReason}); allowed lanes suspended`);
      parts.push(why.length ? `helpers: ${eff.policy} (enforced: ${why.join('; ')}; file says '${eff.raw || 'unset'}')` : `helpers: ${eff.policy}`);
      const ceiling = Number(mode.usage_ceiling_pct);
      if (Number.isFinite(ceiling) && ceiling > 0) {
        const usage = readJsonFile(o.usagePath || path.join(runsDir, 'os', 'usage-state.json')).value;
        const win = policy.usageWindow(usage, now.getTime());
        if (win.weekly === null) parts.push(`usage ceiling ${ceiling}% (not enforced: ${win.reason})`);
        else if (win.weekly >= ceiling) parts.push(`usage ceiling ${ceiling}% (weekly ${win.weekly}%: Claude spawns DENIED)`);
        else parts.push(`usage ceiling ${ceiling}% (weekly ${win.weekly}%)`);
      } else {
        parts.push("usage ceiling: none (operator's call)");
      }
      if (eff.setBy) parts.push(`set by ${eff.setBy}`);
      if (eff.binding === 'bound') parts.push(`bound to ${eff.bindingRow}`);
      lines.push(`[rig-mode] ${parts.join(' · ')}${worktreeNote}`);
    } catch (err) {
      lines.push(`[rig-mode] _runs/os/rig-mode.json cannot be evaluated (${err && err.name ? err.name : 'error'}): the spawn gate denies lead-tier spawns until it is repaired${worktreeNote}`);
    }
  }

  // 2. The newest operator rows, live file plus archive tail, newest first by timestamp.
  // "Operator" here is the row's own label: decide.cjs derives `authority` from the
  // free-text --by (or takes --authority from any caller), and every such row so far
  // was typed by an agent, often with the lead's reading folded in beside the quote.
  // The header says so (DFE ADV-15, upstream review) until decide.cjs stores the verbatim
  // operator words and the lead's reading as separate fields.
  const rows = policy.newestOperatorRows(root, OPERATOR_ROWS_SHOWN, { archiveTail: o.archiveTail });
  const newestRow = rows.newest;
  if (!rows.liveReadable && rows.all.length === 0) {
    lines.push('[rulings] _runs/.decisions.jsonl unreadable: newest operator rows unknown');
  } else if (rows.all.length === 0) {
    lines.push('[rulings] no operator rows in _runs/.decisions.jsonl or the archive tail');
  } else {
    lines.push('[rulings] newest operator-attested rows (agent-transcribed; read these before any pickup or product line):');
    for (const r of rows.shown) {
      lines.push(`  ${shortTs(r.ts)} · ${r.id || '(no id)'} · ${String(r.topic || r.decision || '').slice(0, 110)}`);
    }
  }

  // 3. The pickup against operator rows from OTHER frames. Rows stamped with the
  // pickup's own frame (or a later one) were written by sessions that booted from it,
  // so they cannot make it stale (spec DFE SPEC-11); an older frame's row (an og lane
  // ruling after the pickup was written) can.
  let stale = false;
  const pickup = newestPickup(runsDir);
  if (!pickup) {
    lines.push('[pickup] no _runs/HANDOFF-S<N>-PICKUP.md found');
  } else if (newestRow) {
    let newerOlderFrame = null;
    for (const r of rows.all) {
      const sn = frameOf(r.sn);
      if (Number.isFinite(sn) && sn >= pickup.n) continue;
      const ms = Date.parse(r.ts || '');
      if (Number.isFinite(ms) && ms > pickup.mtimeMs && (!newerOlderFrame || ms > Date.parse(newerOlderFrame.ts))) newerOlderFrame = r;
    }
    if (newerOlderFrame) {
      stale = true;
      lines.push(`[pickup] STALE PICKUP: ${pickup.name} (${shortTs(new Date(pickup.mtimeMs).toISOString())}) is older than operator row ${newerOlderFrame.id || shortTs(newerOlderFrame.ts)} (${shortTs(newerOlderFrame.ts)}, frame S${Number.isFinite(frameOf(newerOlderFrame.sn)) ? frameOf(newerOlderFrame.sn) : '?'}): the rows above win`);
    } else {
      lines.push(`[pickup] ${pickup.name}: no operator row from another frame postdates it`);
    }
  } else {
    lines.push(`[pickup] ${pickup.name} (no operator row to compare against)`);
  }

  return { lines, stale, mode, stateRoot: root, fromWorktree };
}

module.exports = { formatRigModeBrief, operatorRows, newestPickup, frameOf, OPERATOR_ROWS_SHOWN };
