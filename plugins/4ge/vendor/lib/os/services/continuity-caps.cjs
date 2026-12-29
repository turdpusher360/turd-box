// @ts-check
'use strict';

/**
 * continuity-caps.cjs
 *
 * The one source for the continuity rotation caps and the TASKING.md sprint-row rule.
 * Both rotators read it: scripts/rotate-continuity.cjs (the repo copy) and
 * plugins/4ge/bin/rotate-continuity.cjs (the plugin copy, which loads the vendored
 * copy of this file first and the dev checkout's second, and aborts when neither
 * loads). The reconcile digest reads it too, so its `rotate` finding uses the same
 * cap and the same row count as the rotators.
 *
 * Caps live here (not in config) on purpose: changing them is a reviewed diff.
 * Doctrine: docs/agent-reference/maintenance.md, section "Continuity rotation".
 */

/** Newest dated session rows kept live in `## Current Sprint`. */
const KEEP_ROWS = 6;
/** Newest `_runs/.decisions.jsonl` entries kept live. */
const KEEP_DECISIONS = 50;
/** Newest `_runs/.constraints.jsonl` entries kept live. */
const KEEP_CONSTRAINTS = 50;

/**
 * A sprint row starts with a date and a space. A multi-day row carries a range
 * (`2026-09-24/25`, `2026-09-30/10-01`) and still counts as one row; the
 * `<date> to <date>` form starts with a date and a space, so it counts too.
 */
const SPRINT_ROW_START_RE = /^\d{4}-\d{2}-\d{2}(?:\/(?:\d{2}-)?\d{2})? /;

const SPRINT_HEADING = '## Current Sprint';
const ARCHIVE_POINTER = '> **Archive pointer';

/**
 * @param {string} line
 * @returns {boolean}
 */
function isSprintRowStart(line) {
  return SPRINT_ROW_START_RE.test(line);
}

/**
 * Find the sprint rows in TASKING.md lines. The section runs from the
 * `## Current Sprint` heading to the next heading (levels 1-3) or the
 * archive-pointer line, whichever comes first.
 *
 * @param {string[]} lines
 * @returns {{ sprintIdx: number, rowStarts: number[], end: number }}
 *   sprintIdx is -1 when there is no sprint heading (rowStarts is then empty).
 */
function findSprintRows(lines) {
  const sprintIdx = lines.findIndex((l) => l.startsWith(SPRINT_HEADING));
  /** @type {number[]} */
  const rowStarts = [];
  let end = lines.length;
  if (sprintIdx === -1) return { sprintIdx, rowStarts, end };
  for (let i = sprintIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,3} /.test(l) || l.startsWith(ARCHIVE_POINTER)) {
      end = i;
      break;
    }
    if (isSprintRowStart(l)) rowStarts.push(i);
  }
  return { sprintIdx, rowStarts, end };
}

module.exports = Object.freeze({
  KEEP_ROWS,
  KEEP_DECISIONS,
  KEEP_CONSTRAINTS,
  SPRINT_ROW_START_RE,
  SPRINT_HEADING,
  ARCHIVE_POINTER,
  isSprintRowStart,
  findSprintRows,
});
