'use strict';
// companion-ack.cjs — update-aware preference popup (anti-silent-drift), Wave 1.
//
// When the plugin version bumps, the operator's calm/motion settings may have been
// re-defaulted or new knobs added silently. This helper detects that drift and
// produces a persistent high-tier companion notice telling the user their current
// posture and how to change it. The /hud setter stamps the ack so it stays quiet
// until the NEXT version bump (then re-fires).
//
// Storage: <project>/_runs/os/.companion-ack.json → { ackedVersion: "<x.y.z>" },
// one file per project. The project root is opts.projectRoot when a caller
// passes it, else CLAUDE_PROJECT_DIR, else the process cwd; COMPANION_ACK_PATH
// overrides the whole path (tests). Before 2.11.15 the path was resolved from
// this file's own location. An installed plugin loads this file from two
// places (os-boot from the plugin data folder, /hud from the plugin cache), so
// the boot check read one file and /hud wrote another, both shared by every
// project; neither file is read now.
// Cached reads (version + ack), NOT every tick. Fail-silent everywhere.

const fs = require('fs');
const path = require('path');

let writeFileAtomic;
try {
  writeFileAtomic = require('../lib/atomic-write.cjs').writeFileAtomic;
} catch {
  writeFileAtomic = function (targetPath, content) {
    const tmp = `${targetPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, targetPath);
  };
}

function ackPath(opts) {
  if (process.env.COMPANION_ACK_PATH) return process.env.COMPANION_ACK_PATH;
  const root = (opts && typeof opts.projectRoot === 'string' && opts.projectRoot)
    || process.env.CLAUDE_PROJECT_DIR
    || process.cwd();
  return path.resolve(root, '_runs', 'os', '.companion-ack.json');
}

// The persistent update notice. Kept short enough to render in full (~100 chars)
// when posted with an elevated maxLen (the default 60-cap would cut it mid-word).
const UPDATE_NOTICE = '⚙ Face/motion settings updated — yours: calm. Change: /hud face lively · /hud zen · keep: /hud face ok';

// ── Cached version + ack reads (NOT per-tick) ──
let _verCache = null;
let _verCachedAt = 0;
// Ack reads cached per ack file: path -> { acked, at }.
const _ackCache = new Map();
const CACHE_TTL = 10000;

function _pluginVersion() {
  const now = Date.now();
  if (_verCache !== null && (now - _verCachedAt) < CACHE_TTL) return _verCache;
  let ver = null;
  try {
    const pj = require('../.claude-plugin/plugin.json');
    if (pj && typeof pj.version === 'string') ver = pj.version;
  } catch { ver = null; }
  // os-boot loads this file from the plugin data folder, which holds only
  // hooks/, lib/ and bin/; read the version from the plugin root there.
  if (!ver && process.env.CLAUDE_PLUGIN_ROOT) {
    try {
      const file = path.join(process.env.CLAUDE_PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
      const pj = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (pj && typeof pj.version === 'string') ver = pj.version;
    } catch { ver = null; }
  }
  _verCache = ver;
  _verCachedAt = now;
  return ver;
}

function _readAck(opts) {
  const now = Date.now();
  const file = ackPath(opts);
  const hit = _ackCache.get(file);
  if (hit && (now - hit.at) < CACHE_TTL) return hit.acked;
  let acked = null;
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw.ackedVersion === 'string') acked = raw.ackedVersion;
    }
  } catch { acked = null; }
  _ackCache.set(file, { acked, at: now });
  return acked;
}

/**
 * Returns true when the current plugin version differs from the version acked
 * in this project, i.e. the operator has not acknowledged the settings here
 * under this version yet. Fail-silent: any error → false (no drift, no notice).
 * @param {object} [opts] - { projectRoot } (default: CLAUDE_PROJECT_DIR, else cwd)
 */
function hasVersionDrift(opts) {
  const ver = _pluginVersion();
  if (!ver) return false;
  const acked = _readAck(opts);
  return acked !== ver;
}

/**
 * The update notice string to surface when there is drift, else null.
 * @param {object} [opts] - { projectRoot }
 */
function driftNotice(opts) {
  return hasVersionDrift(opts) ? UPDATE_NOTICE : null;
}

/**
 * Stamp ackedVersion = current plugin version in this project, silencing the
 * notice here until the next bump. Called by the /hud setter subcommands.
 * Fail-silent.
 * @param {object} [opts] - { projectRoot }
 * @returns {string|null} the acked version, or null on failure.
 */
function ackVersion(opts) {
  const ver = _pluginVersion();
  if (!ver) return null;
  try {
    const file = ackPath(opts);
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(file, JSON.stringify({ ackedVersion: ver }, null, 2));
    _ackCache.set(file, { acked: ver, at: Date.now() });
    return ver;
  } catch {
    return null;
  }
}

/**
 * One-shot drift surfacing — post the update notice as a companion message when
 * there is version drift. Intended for a SessionStart caller (os-boot), which is
 * inherently once-per-session, so NO sentinel/throttle is needed: each boot
 * re-checks drift; unacked → post (rides the 120s critical TTL); acked → silent;
 * next plugin bump → drift true again → re-posts.
 *
 * NOTE: this is a CRITICAL system notice and intentionally bypasses the
 * companion.messages level filter (it is the channel through which the user
 * learns how to set that very filter). It posts with an elevated maxLen so the
 * ~100-char control hint renders in full (the default 60-cap would cut mid-word).
 *
 * Fail-silent. Returns true if a notice was posted, false otherwise.
 *
 * @param {object} [companionState] - injectable companion-state module (for tests);
 *                                    defaults to require('./companion-state.cjs').
 * @param {object} [opts]
 *   {string} [sessionId] - the booting session; the notice goes to its own
 *     bubble slot. Without one it goes to the unscoped slot.
 *   {string} [projectRoot] - the project whose ack is checked (default:
 *     CLAUDE_PROJECT_DIR, else cwd).
 */
function postDriftNoticeIfNeeded(companionState, opts) {
  try {
    if (!hasVersionDrift(opts)) return false;
    const cs = companionState || require('./companion-state.cjs');
    if (!cs || typeof cs.signalMessage !== 'function') return false;
    const msgOpts = { tier: 'critical', maxLen: 110 };
    if (opts && typeof opts.sessionId === 'string' && opts.sessionId) msgOpts.sessionId = opts.sessionId;
    cs.signalMessage(UPDATE_NOTICE, msgOpts);
    return true;
  } catch {
    return false;
  }
}

function clearCache() {
  _verCache = null; _verCachedAt = 0;
  _ackCache.clear();
}

module.exports = {
  hasVersionDrift,
  driftNotice,
  postDriftNoticeIfNeeded,
  ackVersion,
  clearCache,
  ackPath,
  UPDATE_NOTICE,
  _pluginVersion,
};
