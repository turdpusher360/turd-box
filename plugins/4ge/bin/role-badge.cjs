'use strict';

/**
 * role-badge.cjs: the statusline role badge (operator ask: lead, og feed and og
 * personal each load with their own color, like the gold "opus 5.5" label).
 *
 * The role comes from GO_CLAUDE_ROLE, which the go-claude launcher sets on the claude
 * argv, with the stdin session_name as the fallback: go-claude names a session
 * `<role>-S<N>` in a known frame, the bare role otherwise (shared-advisor always), and
 * a scratch session `scratch-<sid8>`. The lead's `LEAD-S<N>` and bare `LEAD` names
 * both resolve to the role `lead`. A configurator profile launches as GO_CLAUDE_ROLE=<name>
 * and the unframed -n <name>; a name in the configurator's §8.2 shape that is not reserved
 * gets the "other" badge.
 * Both og seats launch the same way, so the seat comes from the og's own READY receipt
 * `<seatReceiptDir>/<feed|personal>-<sid8>.md`, counted only when its first line is
 * `# og READY: FEED|PERSONAL`. The colors live in project config, `.4ge/config.json`
 * `hud.roleBadge`. With no config there is no badge, so the shipped plugin stays neutral.
 * Every role, og personal included, takes one fixed ramp or solid color (operator ask:
 * og personal is cyan for every session; the sid-picked pool is gone).
 *
 * The badge spec is data ({ role, text, ramp } or { role, text, solid }); hud-engine
 * draws it (rainbowize for a ramp) as the row-1 segment right after the context metric.
 * Static bytes: no time or tick input, so the statusline freeze invariant holds.
 */

const fs = require('node:fs');
const path = require('node:path');

const LAUNCHER_ROLE_RE = /^(lead|og|specs-lead|product-lead|shared-advisor|seat|scratch|lane-[1-9][0-9]{0,2})$/;
const SESSION_NAME_RE = /^(?:(lead|og|specs-lead|product-lead|shared-advisor|seat|lane-[1-9][0-9]{0,2})(?:-S[0-9]+)?|(scratch)(?:-[0-9a-f]{8})?)$/;
// go-claude shows the lead's name in capitals (LEAD-S<N>); that name carries the role lead.
const LEAD_SHOWN_RE = /^LEAD(?:-S[0-9]+)?$/;
// Profile names, configurator spec §8.2: copies of scripts/launch/go-claude-profile-core.cjs
// NAME_RE and RESERVED_RE (the plugin ships without scripts/launch). The repo-level
// scripts/__tests__/role-badge-profile-twin.test.js holds the copies equal.
const PROFILE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PROFILE_RESERVED_RE = /^((lead|lane|og|resume|profile|specs|product|shared-advisor)([0-9-].*)?|seat(-s[0-9]+)?|scratch(-[0-9a-f]{8})?)$/;
const SID8_RE = /^[0-9a-f]{8}$/;
const SEAT_HEADER_RE = /^# og READY: (FEED|PERSONAL)\b/;
const ROLE_KEYS = ['lead', 'og-feed', 'og-personal', 'og', 'lane', 'other'];
const MAX_TEXT = 24;
const MAX_RAMP = 16;
const HEADER_BYTES = 160;

function isColor(n) {
  return Number.isInteger(n) && n >= 0 && n <= 255;
}

function isRamp(a) {
  return Array.isArray(a) && a.length >= 1 && a.length <= MAX_RAMP && a.every(isColor);
}

// Badge text reaches the terminal raw: printable, short, no control or escape bytes.
function isBadgeText(s) {
  return typeof s === 'string' && s.length >= 1 && s.length <= MAX_TEXT && !/[\u0000-\u001f\u007f-\u009f]/.test(s);
}

function isProfileName(s) {
  return typeof s === 'string' && PROFILE_NAME_RE.test(s) && !PROFILE_RESERVED_RE.test(s);
}

/**
 * The launcher role: GO_CLAUDE_ROLE first, then the session_name, else ''. Each source is
 * read as a built-in role first, then as a profile name (go-claude-profile.sh never frames
 * a profile's -n name, so the bare name is the whole session_name).
 */
function deriveLauncherRole(envRole, sessionName) {
  if (typeof envRole === 'string' && LAUNCHER_ROLE_RE.test(envRole)) return envRole;
  if (isProfileName(envRole)) return envRole;
  if (typeof sessionName === 'string') {
    const m = SESSION_NAME_RE.exec(sessionName);
    if (m) return m[1] || m[2];
    if (LEAD_SHOWN_RE.test(sessionName)) return 'lead';
  }
  if (isProfileName(sessionName)) return sessionName;
  return '';
}

function sid8Of(sessionId) {
  if (typeof sessionId !== 'string') return '';
  const s = sessionId.slice(0, 8).toLowerCase();
  return SID8_RE.test(s) ? s : '';
}

function readHeader(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const n = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
    return buf.toString('utf8', 0, n).split('\n')[0];
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

/**
 * The og seat this session holds: 'feed', 'personal', or '' (no valid receipt yet, or
 * both seats claim it). A receipt counts only when its header names the same seat as
 * its file name; a SUPERSEDED header never counts.
 */
function readOgSeat(seatDir, sessionId) {
  const sid8 = sid8Of(sessionId);
  if (!sid8 || typeof seatDir !== 'string' || !seatDir) return '';
  const held = [];
  for (const seat of ['feed', 'personal']) {
    const m = SEAT_HEADER_RE.exec(readHeader(path.join(seatDir, `${seat}-${sid8}.md`)));
    if (m && m[1].toLowerCase() === seat) held.push(seat);
  }
  return held.length === 1 ? held[0] : '';
}

// A role entry: an optional text plus one ramp or one solid color. An entry with neither
// (an old og personal pool, say) is dropped.
function normalizeRole(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  if (raw.text !== undefined) {
    if (!isBadgeText(raw.text)) return null;
    out.text = raw.text;
  }
  if (isRamp(raw.ramp)) out.ramp = raw.ramp.slice();
  else if (isColor(raw.solid)) out.solid = raw.solid;
  else return null;
  return out;
}

/**
 * Validate a raw hud.roleBadge block against a project root. Bad entries are dropped,
 * not repaired. seatDir is '' unless seatReceiptDir is relative and stays inside root.
 */
function normalizeRoleBadgeConfig(raw, projectRoot) {
  if (!raw || typeof raw !== 'object' || raw.enabled === false) return null;
  const roles = {};
  const rawRoles = (raw.roles && typeof raw.roles === 'object') ? raw.roles : {};
  for (const key of ROLE_KEYS) {
    const role = normalizeRole(rawRoles[key]);
    if (role) roles[key] = role;
  }
  let seatDir = '';
  if (typeof raw.seatReceiptDir === 'string' && raw.seatReceiptDir
      && !path.isAbsolute(raw.seatReceiptDir) && typeof projectRoot === 'string' && projectRoot) {
    const root = path.resolve(projectRoot);
    const dir = path.resolve(root, raw.seatReceiptDir);
    if (dir.startsWith(root + path.sep)) seatDir = dir;
  }
  return { roles, seatDir };
}

/** The project's role-badge config, or null (no file, no block, disabled, bad JSON). */
function loadRoleBadgeConfig(projectRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot) return null;
  try {
    const whole = JSON.parse(fs.readFileSync(path.join(projectRoot, '.4ge', 'config.json'), 'utf8'));
    return normalizeRoleBadgeConfig(whole && whole.hud && whole.hud.roleBadge, projectRoot);
  } catch {
    return null;
  }
}

function specFrom(roleKey, text, entry) {
  if (entry.ramp) return { role: roleKey, text, ramp: entry.ramp };
  if (entry.solid !== undefined) return { role: roleKey, text, solid: entry.solid };
  return null;
}

/**
 * This session's badge spec, or null. `config` may be passed (tests, one load per
 * render); undefined loads it from projectRoot.
 */
function resolveRoleBadge({ projectRoot, sessionId, sessionName, envRole, config } = {}) {
  const cfg = config === undefined ? loadRoleBadgeConfig(projectRoot) : config;
  if (!cfg || !cfg.roles) return null;
  const role = deriveLauncherRole(envRole, sessionName);
  if (!role) return null;

  if (role === 'og') {
    const seat = readOgSeat(cfg.seatDir, sessionId);
    if (seat === 'feed' && cfg.roles['og-feed']) {
      const entry = cfg.roles['og-feed'];
      return specFrom('og-feed', entry.text || 'feed', entry);
    }
    if (seat === 'personal' && cfg.roles['og-personal']) {
      const entry = cfg.roles['og-personal'];
      return specFrom('og-personal', entry.text || 'og', entry);
    }
    const plain = cfg.roles.og;
    return plain ? specFrom('og', plain.text || 'og', plain) : null;
  }

  const key = role === 'lead' ? 'lead' : (role.startsWith('lane-') ? 'lane' : 'other');
  const entry = cfg.roles[key];
  if (!entry) return null;
  // A profile name runs to 32 chars; a text taken from the role name is cut to MAX_TEXT so
  // coerceRoleBadge keeps it. A configured text is already held to MAX_TEXT by normalizeRole.
  return specFrom(key, entry.text || role.slice(0, MAX_TEXT), entry);
}

/** Canonical-state guard: a well-formed spec passes through, anything else is null. */
function coerceRoleBadge(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.role !== 'string' || !isBadgeText(raw.text)) return null;
  if (isRamp(raw.ramp)) return { role: raw.role, text: raw.text, ramp: raw.ramp.slice() };
  if (isColor(raw.solid)) return { role: raw.role, text: raw.text, solid: raw.solid };
  return null;
}

module.exports = {
  PROFILE_NAME_RE,
  PROFILE_RESERVED_RE,
  deriveLauncherRole,
  readOgSeat,
  normalizeRoleBadgeConfig,
  loadRoleBadgeConfig,
  resolveRoleBadge,
  coerceRoleBadge,
};
