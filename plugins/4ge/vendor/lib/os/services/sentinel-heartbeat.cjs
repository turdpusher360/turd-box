// @ts-check
'use strict';

/**
 * sentinel-heartbeat.cjs
 *
 * The boot-line alarm surface. Reads _runs/os/sentinel-status.json (and, when a register
 * exists at repoRoot/registerPath, lib/os/registry/constraint-register.json for current
 * alarm ownership and hold dates) — NEVER spawns a check itself at boot.
 *
 * Boot prints ONLY failing entries that carry an `alarm` field (not held by `hold_until`),
 * one line each: what is wrong in plain words, the number, the owner, and the next command.
 * When no active alarm is failing, boot prints a single all-quiet line. An alarm check that the
 * last run skipped, timed out or did not know is named as "not checked" on the first line and
 * is never called quiet. Required checks that fail without an alarm are counted on that line,
 * not named. The full check list stays in the daily report written by
 * scripts/rig-sentinel.cjs.
 *
 * Freshness / "SENTINEL DEAD" detection lives HERE, not in rig-sentinel.cjs itself, because a
 * dead sentinel can't be trusted to report its own death.
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadRegister, defaultRegisterPath, isValidIsoDay } = require('../registry/register-loader.cjs');

const DEAD_THRESHOLD_HOURS = 48;

function defaultStatusPath(repoRoot) {
  return path.join(repoRoot || process.cwd(), '_runs', 'os', 'sentinel-status.json');
}

/** @param {string} text */
function sanitizeOneLine(text) {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * True when an alarm carries a valid hold_until date strictly after today's UTC date.
 * On hold_until itself, the hold ends and the alarm fires again.
 * @param {any} alarm
 * @param {Date} now
 * @returns {boolean}
 */
function isAlarmHeld(alarm, now) {
  if (!alarm || typeof alarm.hold_until !== 'string' || !isValidIsoDay(alarm.hold_until)) return false;
  const todayUtc = now.toISOString().slice(0, 10);
  return todayUtc < alarm.hold_until;
}

/**
 * Cheap local-only fallback for gh-minutes-sentinel when reading a status file written
 * before rig-sentinel recorded entry.metric. Never spawns a process or touches the network.
 * @param {string} repoRoot
 * @param {Date} now
 * @returns {string|null}
 */
function readMinutesMetricFallback(repoRoot, now) {
  const statePath = path.join(repoRoot, '_runs', 'os', 'gh-usage-state.json');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
  if (!state || typeof state !== 'object' || !state.runs || typeof state.runs !== 'object') return null;
  let usage = 0;
  for (const r of Object.values(state.runs)) {
    const mins = r && typeof r === 'object' && r.agg && typeof r.agg.usageMinutes === 'number' ? r.agg.usageMinutes : NaN;
    if (Number.isFinite(mins) && mins >= 0) usage += mins;
  }
  // 1-core runner minutes are thirds; same rounding as gh-minutes-cache.cjs.
  usage = Math.round(usage * 100) / 100;
  const quota = 3000;
  const pct = ((usage / quota) * 100).toFixed(1);
  const receipt = state.receipt && typeof state.receipt === 'object' ? state.receipt : {};
  const complete = receipt.in_progress === false && receipt.scan_complete === true && receipt.runs_pending === 0 && receipt.error_class === null;
  const plus = complete ? '' : '+';
  const parts = [`${usage}${plus}/${quota} min (${pct}%)`];
  const successMs = typeof receipt.last_success_at === 'string' ? Date.parse(receipt.last_success_at) : NaN;
  if (Number.isFinite(successMs)) {
    const ageH = Math.max(0, Math.floor((now.getTime() - successMs) / 3600000));
    if (ageH > 36) parts.push(`last scan ${ageH}h ago (since ${new Date(successMs).toISOString().slice(0, 10)})`);
  } else {
    parts.push('no complete scan');
  }
  return parts.join(', ');
}

/**
 * Extract a bounded plain-words number/summary for a failing alarm entry.
 * Prefers entry.metric written by rig-sentinel; falls back safely for older status files.
 * @param {any} entry
 * @param {string|undefined} repoRoot
 * @param {Date} now
 * @returns {string}
 */
function resolveEntryMetric(entry, repoRoot, now) {
  if (typeof entry.metric === 'string' && entry.metric.trim().length > 0) {
    return sanitizeOneLine(entry.metric);
  }
  const detail = typeof entry.detail === 'string' ? entry.detail : '';
  if (entry.id === 'advisory-drift-watch') {
    const m = /advisory-watch: coverage (\d+\/\d+); (\d+) red; (\d+) STALE/.exec(detail);
    if (m) {
      const redCount = Number(m[2]);
      const staleCount = Number(m[3]);
      if (redCount > 0) return `${redCount} gate${redCount === 1 ? '' : 's'} red (${m[1]} checked${staleCount > 0 ? `, ${staleCount} stale` : ''})`;
      return `${staleCount} gate${staleCount === 1 ? '' : 's'} stale (${m[1]} checked, 0 red)`;
    }
  }
  if (entry.id === 'gh-minutes-sentinel' && repoRoot) {
    const fallback = readMinutesMetricFallback(repoRoot, now);
    if (fallback) return fallback;
  }
  const numM = /stdoutNumber=([0-9.]+) atMost ([0-9.]+)/.exec(detail);
  if (numM) return `${numM[1]} over limit ${numM[2]}`;
  const ageM = /age=([0-9.]+h) \(max ([0-9.]+h)\)/.exec(detail);
  if (ageM) return `age ${ageM[1]} (max ${ageM[2]})`;
  const exitM = /exit=(\d+)/.exec(detail);
  if (exitM) return `failed (exit ${exitM[1]})`;
  return 'check failed';
}

/**
 * @param {{ repoRoot?: string, statusPath?: string, registerPath?: string, now?: Date }} [opts]
 * @returns {{ line: string, red: boolean }}
 */
function formatSentinelLine(opts) {
  const options = opts || {};
  const statusPath = options.statusPath || defaultStatusPath(options.repoRoot);
  const now = options.now || new Date();

  let raw;
  try {
    raw = fs.readFileSync(statusPath, 'utf8');
  } catch {
    return {
      line: '[alarms] never run (no _runs/os/sentinel-status.json — crontab not installed yet, or first run pending)',
      red: true,
    };
  }

  let status;
  try {
    status = JSON.parse(raw);
  } catch {
    return { line: '[alarms] SENTINEL DEAD — status file unreadable/corrupt', red: true };
  }

  if (status && status.fatal_error) {
    return { line: `[alarms] SENTINEL DEAD — last run failed to load the register: ${String(status.fatal_error).slice(0, 120)}`, red: true };
  }

  const ranAtMs = status && status.ran_at ? Date.parse(status.ran_at) : NaN;
  if (!Number.isFinite(ranAtMs)) {
    return { line: '[alarms] SENTINEL DEAD — status file has no valid ran_at', red: true };
  }

  const ageHours = (now.getTime() - ranAtMs) / 3600000;
  if (ageHours > DEAD_THRESHOLD_HOURS) {
    return {
      line: `[alarms] SENTINEL DEAD — crontab check (last ran ${ageHours.toFixed(1)}h ago, > ${DEAD_THRESHOLD_HOURS}h)`,
      red: true,
    };
  }

  /** @type {Map<string, any>} */
  const registerAlarms = new Map();
  let regPathToLoad = null;
  if (options.registerPath) {
    regPathToLoad = options.registerPath;
  } else if (options.repoRoot) {
    const candidate = defaultRegisterPath(options.repoRoot);
    if (fs.existsSync(candidate)) regPathToLoad = candidate;
  }
  if (regPathToLoad) {
    try {
      const reg = loadRegister(regPathToLoad);
      for (const entry of reg.constraints) {
        if (entry && typeof entry.id === 'string' && entry.alarm && typeof entry.alarm === 'object') {
          registerAlarms.set(entry.id, entry.alarm);
        }
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      return { line: `[alarms] SENTINEL DEAD — register invalid: ${sanitizeOneLine(msg).slice(0, 140)}`, red: true };
    }
  }

  const agoText = ageHours < 1 ? `${Math.max(1, Math.round(ageHours * 60))}m ago` : `${ageHours.toFixed(1)}h ago`;
  const entries = Array.isArray(status && status.entries) ? status.entries : [];
  const todayUtc = now.toISOString().slice(0, 10);
  const alarmLines = [];
  let heldCount = 0;
  let otherFailing = 0;
  let otherNoResult = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
    if (entry.status === 'retiring') continue;
    const alarm = registerAlarms.get(entry.id) || (entry.alarm && typeof entry.alarm === 'object' ? entry.alarm : null);
    if (entry.unknown === true || entry.timedOut === true || entry.budgetSkipped === true) {
      if (!alarm && entry.status === 'enforced') otherNoResult += 1; // alarms are named in notChecked
      continue;
    }
    if (entry.checked !== true || entry.ok !== false) continue;
    if (!alarm || typeof alarm.owner !== 'string' || typeof alarm.next_command !== 'string') {
      if (entry.status === 'enforced') otherFailing += 1;
      continue;
    }

    if (isAlarmHeld(alarm, now)) {
      heldCount += 1;
      continue;
    }

    const label = sanitizeOneLine(alarm.label || entry.id);
    const metric = resolveEntryMetric(entry, options.repoRoot, now);
    const holdExpired = typeof alarm.hold_until === 'string' && isValidIsoDay(alarm.hold_until) && todayUtc >= alarm.hold_until
      ? ` (hold ended ${alarm.hold_until})`
      : '';
    const cmd = sanitizeOneLine(alarm.next_command);
    alarmLines.push(`  ${label}: ${metric}${holdExpired} -> ${alarm.owner}: ${cmd}`);
  }

  // Lost coverage is not "quiet" (see buildSummary in rig-sentinel.cjs). The register's alarms
  // win over the copies in the status file, which may be a day older.
  /** @type {Map<string, any>} */
  const rows = new Map(entries.filter((e) => e && typeof e.id === 'string').map((e) => [e.id, e]));
  /** @type {Map<string, any>} */
  const allAlarms = new Map([...rows].filter(([, e]) => e.alarm && typeof e.alarm === 'object').map(([id, e]) => [id, e.alarm]));
  for (const [id, alarm] of registerAlarms) allAlarms.set(id, alarm);
  const notChecked = [...allAlarms]
    .filter(([id, alarm]) => {
      const row = rows.get(id);
      return (!row || (row.checked !== true && row.status !== 'retiring')) && !isAlarmHeld(alarm, now);
    })
    .map(([id, alarm]) => sanitizeOneLine(alarm.label || id));
  const notCheckedText = notChecked.length > 0 ? ` · ${notChecked.length} not checked (${notChecked.join(', ')})` : '';

  const otherChecks = `other ${(otherFailing || otherNoResult) === 1 ? 'check' : 'checks'}`;
  const otherParts = [
    otherFailing > 0 ? `${otherFailing} ${otherChecks} failing` : '',
    otherNoResult > 0 ? `${otherNoResult}${otherFailing > 0 ? '' : ` ${otherChecks}`} without a result` : '',
  ].filter(Boolean);
  const otherText = otherParts.length > 0 ? ` · ${otherParts.join(', ')}, see the daily report` : '';

  const heldText = heldCount > 0 ? ` (${heldCount} held)` : '';
  if (alarmLines.length === 0 && notChecked.length > 0) {
    return { line: `[alarms] no alarm needs action${heldText}${notCheckedText}${otherText} · checked ${agoText}`, red: true };
  }
  if (alarmLines.length === 0) {
    return {
      line: `[alarms] ${otherText ? 'no alarm needs action' : 'all quiet'}${heldText}${otherText} · checked ${agoText}`,
      red: otherText !== '',
    };
  }

  const verb = alarmLines.length === 1 ? 'needs' : 'need';
  return {
    line: [`[alarms] ${alarmLines.length} ${verb} action${heldText}${notCheckedText}${otherText} · checked ${agoText}`, ...alarmLines].join('\n'),
    red: true,
  };
}

module.exports = { formatSentinelLine, defaultStatusPath, isAlarmHeld, DEAD_THRESHOLD_HOURS };
