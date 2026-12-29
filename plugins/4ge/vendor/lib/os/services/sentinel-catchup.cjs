// @ts-check
'use strict';

/**
 * sentinel-catchup.cjs — relaunch the rig sentinel at boot when its cron minute was
 * missed (spec DOC-OPS-081 C5), and the sentinel run lock every entry path shares.
 *
 * scripts/rig-sentinel.cjs runs from the user crontab (08:15 local). When the rig is
 * off at that minute the day is skipped: no run between 2026-10-20 15:15Z and a manual
 * run on 2026-10-23. A check that only runs at a cron minute is not a check on this rig
 * (spec principle 4), so os-boot.cjs calls maybeRelaunchSentinel on every SessionStart.
 * This supersedes the upstream line that boot "NEVER runs a check itself": boot still runs
 * no check in-process; it launches the sentinel as a detached child.
 *
 * r4 (Codex deep review M-005, M-007, H-003/E-2): ownership of a run belongs to the RUN,
 * not to the boot that launched it. The runner (cron, manual or boot-launched) takes
 * _runs/os/.sentinel.lock at its start with acquireLock and releases it after the status
 * write, so two overlapping runs are impossible whatever their entry path; the boot
 * catch-up only checks the lock (lockState) before spawning and reports what it did:
 * "relaunched, pid N" means a child exists, and a second child spawned by a concurrent
 * boot exits on the lock. acquireLock treats an empty, freshly created lock as held (the
 * holder is between create and write), replaces a stale lock by an atomic rename, and
 * verifies the lock it wrote is still its own before reporting success; a future-dated
 * lock beyond a minute of skew is stale. A spawn that yields no pid is a failure, never
 * "relaunched, pid 0". The state root is the MAIN checkout (pass `cwd`; a worktree's
 * .git file is followed), and a worktree checkout never launches (spec SPEC-12).
 * Fail-open: a spawn failure is one line, never a throw.
 */

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { mainCheckoutRoot } = require('./continuity-reads.cjs');

const STALE_HOURS = 24;
const LOCK_TTL_MIN = 15;
const EMPTY_LOCK_GRACE_MS = 10e3;
const FUTURE_SKEW_MS = 60e3;
const LOCK_REL = path.join('_runs', 'os', '.sentinel.lock');

/** @param {string} file */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @param {number} pid */
function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === 'EPERM');
  }
}

/**
 * Whether the lock is held: a parsed lock younger than the TTL (and not future-dated
 * beyond a minute) whose pid is alive, or an unparseable lock file younger than
 * EMPTY_LOCK_GRACE_MS (its holder is between create and write).
 * @param {string} lockPath
 * @param {Date} now
 * @param {number} ttlMin
 * @param {(pid:number)=>boolean} pidAlive
 * @returns {{ held: boolean, exists: boolean, lock: any, reason?: string }}
 */
function lockState(lockPath, now, ttlMin, pidAlive) {
  let st;
  try { st = fs.statSync(lockPath); } catch { return { held: false, exists: false, lock: null }; }
  const lock = readJson(lockPath);
  if (!lock || typeof lock !== 'object') {
    const young = now.getTime() - st.mtimeMs < EMPTY_LOCK_GRACE_MS;
    return young ? { held: true, exists: true, lock: null, reason: 'being written' } : { held: false, exists: true, lock: null, reason: 'unparseable and old' };
  }
  const lockMs = lock.ts ? Date.parse(lock.ts) : NaN;
  const age = now.getTime() - lockMs;
  const fresh = Number.isFinite(lockMs) && age < ttlMin * 6e4 && age > -FUTURE_SKEW_MS;
  const alive = !!(Number.isInteger(lock.pid) && lock.pid > 0 && pidAlive(lock.pid));
  if (fresh && alive) return { held: true, exists: true, lock };
  return { held: false, exists: true, lock, reason: !fresh ? 'expired or future-dated' : 'holder dead' };
}

/**
 * Take the lock for `owner` (default this process). A held lock is honored; a stale one
 * is moved aside atomically and the create retried; the lock written is re-read and must
 * still name `owner`, or the acquisition is reported lost.
 * @param {string} lockPath
 * @param {Date} now
 * @param {number} ttlMin
 * @param {(pid:number)=>boolean} pidAlive
 * @param {{ owner?: number, by?: string }} [opts]
 * @returns {{ ok: boolean, held?: object|null, reason?: string }}
 */
function acquireLock(lockPath, now, ttlMin, pidAlive, opts) {
  const owner = opts && Number.isInteger(opts.owner) ? opts.owner : process.pid;
  const by = (opts && opts.by) || 'rig sentinel';
  const body = JSON.stringify({ pid: owner, ts: now.toISOString(), by }) + '\n';
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd = -1;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (!err || err.code !== 'EEXIST') return { ok: false, reason: err && err.message ? String(err.message).split('\n')[0] : 'lock error' };
      const st = lockState(lockPath, now, ttlMin, pidAlive);
      if (st.held) return { ok: false, held: st.lock };
      // Stale: move it aside atomically (only one contender's rename succeeds), then retry.
      try { fs.renameSync(lockPath, `${lockPath}.stale.${owner}`); } catch { /* another contender moved it */ }
      try { fs.unlinkSync(`${lockPath}.stale.${owner}`); } catch { /* best effort */ }
      continue;
    }
    try {
      fs.writeSync(fd, body);
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    const check = readJson(lockPath);
    if (check && check.pid === owner) return { ok: true };
    return { ok: false, held: check, reason: 'lock replaced by another writer' };
  }
  return { ok: false, reason: 'lock contended' };
}

/**
 * Release the lock if `owner` still holds it.
 * @param {string} lockPath
 * @param {number} [owner]
 * @returns {boolean} true when the lock was removed
 */
function releaseLock(lockPath, owner) {
  const me = Number.isInteger(owner) ? owner : process.pid;
  const lock = readJson(lockPath);
  if (!lock || lock.pid !== me) return false;
  try { fs.unlinkSync(lockPath); return true; } catch { return false; }
}

/** @param {string} p */
function realpathOr(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * @param {{ cwd?: string, repoRoot?: string, now?: Date, spawn?: Function, pidAlive?: (pid: number) => boolean, staleHours?: number, lockTtlMin?: number }} [opts]
 *   `cwd`: the booting checkout; its MAIN checkout is the state root and the run's cwd.
 *   `repoRoot`: the state root itself (tests).
 * @returns {{ line: string, spawned: boolean, stale: boolean }}
 */
function maybeRelaunchSentinel(opts) {
  const o = opts || {};
  const start = o.cwd || process.cwd();
  const root = o.repoRoot || mainCheckoutRoot(start);
  const now = o.now || new Date();
  const staleHours = typeof o.staleHours === 'number' ? o.staleHours : STALE_HOURS;
  const lockTtlMin = typeof o.lockTtlMin === 'number' ? o.lockTtlMin : LOCK_TTL_MIN;
  const spawn = o.spawn || childProcess.spawn;
  const pidAlive = o.pidAlive || defaultPidAlive;
  const osDir = path.join(root, '_runs', 'os');
  const statusPath = path.join(osDir, 'sentinel-status.json');
  const lockPath = path.join(root, LOCK_REL);
  const script = path.join(root, 'scripts', 'rig-sentinel.cjs');

  const status = readJson(statusPath);
  const ranAtMs = status && status.ran_at ? Date.parse(status.ran_at) : NaN;
  const ageH = Number.isFinite(ranAtMs) ? (now.getTime() - ranAtMs) / 36e5 : Infinity;
  if (ageH <= staleHours) return { line: '', spawned: false, stale: false };
  const ageText = ageH === Infinity ? 'never ran' : `last ${ageH.toFixed(1)} h ago`;

  const real = realpathOr(root);
  const fromWorktree = (!o.repoRoot && realpathOr(start) !== real) || /[\\/]\.worktrees[\\/]|-worktrees[\\/]/.test(real);
  if (fromWorktree) {
    return { line: `[sentinel] stale (${ageText}): not relaunched from a worktree checkout`, spawned: false, stale: true };
  }
  if (!fs.existsSync(script)) {
    return { line: `[sentinel] stale (${ageText}): scripts/rig-sentinel.cjs missing; not relaunched`, spawned: false, stale: true };
  }

  try {
    fs.mkdirSync(osDir, { recursive: true });
  } catch (err) {
    return { line: `[sentinel] stale (${ageText}): relaunch failed: ${err && err.message ? String(err.message).split('\n')[0] : 'mkdir failed'}`, spawned: false, stale: true };
  }
  const lock = lockState(lockPath, now, lockTtlMin, pidAlive);
  if (lock.held) {
    const l = lock.lock || {};
    return { line: `[sentinel] stale (${ageText}): a run is already in flight (pid ${l.pid || '?'}, lock ${l.ts || lock.reason})`, spawned: false, stale: true };
  }

  try {
    const child = spawn(process.execPath, [script, '--no-rearm'], { cwd: real, detached: true, stdio: 'ignore' });
    if (child && typeof child.on === 'function') child.on('error', () => { /* reported through the lock and status, not a crash */ });
    const pid = child && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : 0;
    if (!pid) {
      return { line: `[sentinel] stale (${ageText}): relaunch failed: the child has no pid (spawn error)`, spawned: false, stale: true };
    }
    if (typeof child.unref === 'function') child.unref();
    return { line: `[sentinel] stale (${ageText}): relaunched, pid ${pid} (the run takes the sentinel lock; a second child exits on it)`, spawned: true, stale: true };
  } catch (err) {
    const reason = err && err.message ? String(err.message).split('\n')[0] : 'spawn failed';
    return { line: `[sentinel] stale (${ageText}): relaunch failed: ${reason}`, spawned: false, stale: true };
  }
}

module.exports = {
  maybeRelaunchSentinel, acquireLock, releaseLock, lockState, defaultPidAlive,
  STALE_HOURS, LOCK_TTL_MIN, EMPTY_LOCK_GRACE_MS, FUTURE_SKEW_MS, LOCK_REL,
};
