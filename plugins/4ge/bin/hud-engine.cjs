#!/usr/bin/env node
'use strict';

// --- Statusline fast path (runs before the heavy requires below) ---
// CC polls `--mode=statusline` every 2 s per session. Read stdin synchronously,
// and when this session's cached frame is fresh and its inputs unchanged,
// print it and stop before loading ~25 modules and reading drvfs state.
// Any failure (TTY, EAGAIN, no cache, bad JSON) falls through to the normal
// full render; the pre-read stdin is then reused by the CLI entry below.
// A miss takes the session's render lock first: while another render for the
// same session is in flight, this poll serves that session's last frame.
let PREREAD_STDIN = null;
let STATUSLINE_CACHE = null;
let STATUSLINE_LOCK = null;
function isStatuslineArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode=statusline') return true;
    if (argv[i] === '--mode' && argv[i + 1] === 'statusline') return true;
  }
  return false;
}
// Environment keys the statusline render reads (width, color, context line,
// companion state path, project root, launcher role for the S788 role badge).
// Any change to one is a cache miss.
const STATUSLINE_ENV_KEYS = [
  'CLAUDE_PROJECT_DIR', 'COLUMNS', 'LINES', 'TERM', 'COLORTERM', 'NO_COLOR',
  'CLICOLOR', 'CLICOLOR_FORCE', 'COMPANION_STATE_PATH', 'GO_CLAUDE_ROLE',
];
function statuslineCacheExtra(argv) {
  const pe = process.env;
  const vars = {};
  for (const k of STATUSLINE_ENV_KEYS) if (pe[k] !== undefined) vars[k] = pe[k];
  for (const k of Object.keys(pe).sort()) {
    if (k.startsWith('FORGE_HUD_') && k !== 'FORGE_HUD_STATUSLINE_CACHE_DIR') vars[k] = pe[k];
  }
  return { argv, vars };
}
// Cache dir override (tests). Under Vitest the cache is off unless a test
// names its own dir, so spawned CLI tests never share the live tmp cache.
function statuslineCacheDir() {
  const dir = process.env.FORGE_HUD_STATUSLINE_CACHE_DIR;
  if (dir) return dir;
  return process.env.VITEST ? null : undefined;
}
if (require.main === module && isStatuslineArgv(process.argv.slice(2))) {
  try {
    if (!require('node:tty').isatty(0) && statuslineCacheDir() !== null) {
      PREREAD_STDIN = require('node:fs').readFileSync(0, 'utf8');
      STATUSLINE_CACHE = require('../lib/hud-statusline-cache.cjs');
      const parsed = STATUSLINE_CACHE.parseStdin(PREREAD_STDIN);
      const cacheOpts = { dir: statuslineCacheDir(), extra: statuslineCacheExtra(process.argv.slice(2)) };
      let hit = parsed ? STATUSLINE_CACHE.lookup(parsed, cacheOpts) : null;
      if (hit === null && parsed) {
        STATUSLINE_LOCK = STATUSLINE_CACHE.acquireRender(parsed, cacheOpts);
        if (STATUSLINE_LOCK === null) hit = STATUSLINE_CACHE.lookupStale(parsed, cacheOpts);
        else process.on('exit', () => STATUSLINE_LOCK.release());
      }
      if (hit !== null) {
        process.stdout.write(hit);
        return; // module-scope return (CJS wrapper): skip the full render
      }
    }
  } catch { /* fast path unavailable: render in full */ }
}

const { colorize, stripAnsi, displayWidth, fitAnsi } = require('./hud-palette.cjs');
const { buildCanonicalState, countNotReady } = require('./hud-state.cjs');
const { createCanvas, paintRows, allocateVerticalZones, render } = require('./hud-canvas.cjs');
const { renderHealthZone, ZONE_META: HEALTH_META, computeHealthScore } = require('./hud-zone-health.cjs');
const { renderColoredOrb } = require('./hud-braille-orb.cjs');
const path = require('node:path');
const { isActive: isSessionActive, getFreezeTime } = require('../lib/hud-active-flag.cjs');
const { renderRateLimitZone, renderRateLimitCompact, RATE_META, rateVisible } = require('./hud-zone-rate-limit.cjs');
const { renderRigZone, renderRigCompact, RIG_META, rigContextVisible } = require('./hud-zone-rig.cjs');
const { renderBoardZone, ZONE_META: BOARD_META, boardVisible } = require('./hud-zone-board.cjs');
// Zones an ordinary statusline tick never draws (only full, zone and strip modes, or a
// reactive event that names them) load on first use, like substrate and scene below. A
// full statusline render spent about 60% of its wall time opening modules on drvfs.
const lazyZone = (file) => () => require(file);
const faceZone = lazyZone('./hud-zone-face.cjs');
const contextZone = lazyZone('./hud-zone-context.cjs');
const forgeZone = lazyZone('./hud-zone-forge.cjs');
const capsZone = lazyZone('./hud-zone-caps.cjs');
const badgesZone = lazyZone('./hud-zone-badges.cjs');
const sessionZone = lazyZone('./hud-zone-session.cjs');
const cardsZone = lazyZone('./hud-zone-cards.cjs');
const activityZone = lazyZone('./hud-zone-activity.cjs');
const forgeProgressZone = lazyZone('./hud-zone-forge-progress.cjs');
const gitStatusZone = lazyZone('./hud-zone-git-status.cjs');
const moonphaseZone = lazyZone('./hud-zone-moonphase.cjs');
const weasleyZone = lazyZone('./hud-zone-weasley.cjs');
const { loadHudData, mergeHarnessStdin, resolveSessionUptime, applySessionIsolation } = require('./hud-data-loader.cjs');
const { countSessionToolUses } = require('./hud-tool-count.cjs');
// Substrate and scene modes are never reached from the statusline: load them on first use so
// a tick does not pay their file opens (each is slow on the drvfs checkout).
const renderSubstrateZone = (...args) => require('./hud-zone-substrate.cjs').renderSubstrateZone(...args);
const composeScene = (...args) => require('./scene-compositor.cjs').composeScene(...args);
const {
  statuslineZoneMap,
  statuslineRoleMap,
  zoneBoostMap,
  compactCompanionHintMap,
  compactMessageMap,
} = require('../lib/hud-events.cjs');

function firstNonEmptyPath(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function resolveProjectRoot({
  envProjectDir = process.env.CLAUDE_PROJECT_DIR,
  workspaceProjectDir = '',
  stdinCwd = '',
  fallbackRoot = process.cwd(),
} = {}) {
  return firstNonEmptyPath(envProjectDir, workspaceProjectDir, stdinCwd, fallbackRoot, process.cwd());
}

const ZONE_CATALOG = [
  { key: 'face', get meta() { return faceZone().ZONE_META; }, render: (...a) => faceZone().renderFaceZone(...a) },
  // No `compact` renderer: the statusline's one context readout is row 1's
  // `◈ %`; a compact `ctx budget` feed row repeated it (operator report
  // 2026-09-28). renderContextCompact stays exported from hud-zone-context.cjs.
  { key: 'context', get meta() { return contextZone().ZONE_META; }, render: (...a) => contextZone().renderContextZone(...a) },
  {
    key: 'health',
    meta: HEALTH_META,
    render: renderHealthZone,
    renderZone: (state, palette) => renderHealthZone(state, palette, { detailed: true }),
  },
  { key: 'board', meta: BOARD_META, render: renderBoardZone, visible: boardVisible },
  { key: 'rig', aliases: ['rig-context'], meta: RIG_META, render: renderRigZone, compact: renderRigCompact, visible: rigContextVisible },
  { key: 'caps', aliases: ['capabilities'], get meta() { return capsZone().ZONE_META; }, render: (...a) => capsZone().renderCapsZone(...a), composite: false },
  { key: 'forge', get meta() { return forgeZone().ZONE_META; }, render: (...a) => forgeZone().renderForgeZone(...a), visible: (state) => !!(state.forge && state.forge.active) },
  { key: 'badges', get meta() { return badgesZone().ZONE_META; }, render: (...a) => badgesZone().renderBadgesZone(...a), composite: false },
  {
    key: 'cards',
    get meta() { return cardsZone().ZONE_META; },
    render: (state) => cardsZone().renderCommandCards(state, (state.terminal && state.terminal.cols) || 80),
    composite: false,
  },
  { key: 'session', get meta() { return sessionZone().ZONE_META; }, render: (...a) => sessionZone().renderSessionZone(...a), composite: false },
  { key: 'rate', meta: RATE_META, render: renderRateLimitZone, compact: renderRateLimitCompact, visible: rateVisible },
  {
    key: 'activity',
    get meta() { return activityZone().ZONE_META; },
    render: (...a) => activityZone().renderActivityZone(...a),
    visible: (state) => activityZone().activityVisible(state),
    composite: false,
  },
  {
    key: 'forgeProgress',
    aliases: ['forge-progress'],
    get meta() { return forgeProgressZone().ZONE_META; },
    render: (...a) => forgeProgressZone().renderForgeProgressZone(...a),
    visible: (state) => forgeProgressZone().forgeProgressVisible(state),
    composite: false,
  },
  {
    key: 'gitStatus',
    aliases: ['git-status', 'git'],
    get meta() { return gitStatusZone().ZONE_META; },
    render: (...a) => gitStatusZone().renderGitStatusZone(...a),
    visible: (state) => gitStatusZone().gitStatusVisible(state),
  },
  {
    key: 'moonphase',
    get meta() { return moonphaseZone().ZONE_META; },
    render: (...a) => moonphaseZone().renderMoonphaseZone(...a),
    visible: (state) => moonphaseZone().moonphaseVisible(state),
  },
  {
    key: 'weasley',
    get meta() { return weasleyZone().ZONE_META; },
    render: (...a) => weasleyZone().renderWeasleyZone(...a),
    visible: (state) => weasleyZone().weasleyVisible(state),
  },
];

const REACTIVE_STATUSLINE_ZONES = statuslineZoneMap();
const REACTIVE_STATUSLINE_ROLE = statuslineRoleMap();
const REACTIVE_ZONE_BOOST = zoneBoostMap();
const COMPACT_EVENT_MESSAGES = compactMessageMap();

function getZoneEntry(zoneName) {
  const wanted = zoneName || 'face';
  return ZONE_CATALOG.find((entry) => (
    entry.key === wanted ||
    (Array.isArray(entry.aliases) && entry.aliases.includes(wanted))
  )) || ZONE_CATALOG[0];
}

function getCompositeZoneEntries(state) {
  return ZONE_CATALOG.filter((entry) => (
    entry.composite !== false && (!entry.visible || entry.visible(state))
  ));
}

function renderCatalogEntry(entry, state, palette, options = {}) {
  if (options.zoneMode && typeof entry.renderZone === 'function') {
    return entry.renderZone(state, palette);
  }
  return entry.render(state, palette);
}

function getReactiveStatuslineZoneEntries(state) {
  const reactive = state && state.reactive;
  if (!reactive || !reactive.event) return [];
  const zoneKeys = REACTIVE_STATUSLINE_ZONES[reactive.event] || ['context'];
  const seen = new Set();
  const entries = [];
  for (const zoneKey of zoneKeys) {
    const entry = getZoneEntry(zoneKey);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    if (entry.visible && !entry.visible(state)) continue;
    entries.push(entry);
  }
  return entries;
}

function formatReactiveAge(ageMs) {
  const age = Math.max(0, Number(ageMs) || 0);
  if (age < 1000) return 'now';
  const seconds = Math.floor(age / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m`;
}

// Feed rows (anomaly / reactive / compact) align under the header BODY text,
// which sits past the creature sprite gutter (face + orb). The statusline
// assembler passes the live gutter width (prefixWidth); standalone / test
// callers default to a 2-space indent. Single source of truth for feed-row
// left-alignment — keeps the ctx-trend row lined up with the header text feed.
const DEFAULT_FEED_GUTTER = '  ';
function reindentFeedRow(line, gutter) {
  return (gutter || DEFAULT_FEED_GUTTER) + String(line).replace(/^\s+/, '');
}

function renderReactiveStatuslineRows(state, palette, maxRows, gutter = DEFAULT_FEED_GUTTER) {
  if (!state || !state.reactive || !state.reactive.event || maxRows <= 0) return [];
  const event = state.reactive.event;
  const role = REACTIVE_STATUSLINE_ROLE[event] || 'accent';
  const rows = [
    gutter +
      colorize(palette, 'muted', 'reactive ') +
      colorize(palette, role, event) +
      colorize(palette, 'muted', ` ${formatReactiveAge(state.reactive.ageMs)} ago`),
  ];

  for (const entry of getReactiveStatuslineZoneEntries(state)) {
    if (rows.length >= maxRows) break;
    let lines = [];
    try {
      lines = renderCatalogEntry(entry, state, palette, { zoneMode: true });
    } catch {
      lines = [];
    }
    for (const line of lines) {
      if (rows.length >= maxRows) break;
      if (!stripAnsi(line).trim()) continue;
      rows.push(reindentFeedRow(line, gutter));
    }
  }

  return rows.slice(0, maxRows);
}

function clipStatusText(value, max = 96) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 3).trimEnd() + '...';
}

// Statusline degrade rule (C2.2 A2), following row 3, which gives ground from
// the right: drop whole lowest-priority (rightmost) segments until the row fits
// `cols`. The first segment is the row's anchor and always stays; if it alone
// overflows, renderStatusLine's final fitAnsi pass truncates it with '…'.
function fitSegments(prefix, segments, sep, cols) {
  const kept = segments.slice();
  while (kept.length > 1 && displayWidth(prefix + kept.join(sep)) > cols) kept.pop();
  return prefix + kept.join(sep);
}

// Row 1's `◈` reads against the operator's manual compact line, not the 1M window:
// DISABLE_AUTO_COMPACT=1 leaves compaction to the operator, who compacts at 320k and
// is warned at 282k (operator rule, memory feedback_context-budget-353k; line moved
// 353k -> 320k by operator ruling 2026-09-30T05:40:43Z; the same two numbers as
// scripts/context-now.cjs:29-30). FORGE_HUD_CONTEXT_LINE and
// FORGE_HUD_CONTEXT_WARN override them (whole tokens; anything else is ignored).
const RIG_CONTEXT_LINE = 320000;
const RIG_CONTEXT_WARN = 282000;

function positiveIntOr(raw, fallback) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const n = /^\d+$/.test(text) ? Number(text) : 0;
  return n > 0 ? n : fallback;
}

function resolveContextLine(env = process.env) {
  const line = positiveIntOr(env.FORGE_HUD_CONTEXT_LINE, RIG_CONTEXT_LINE);
  return { line, warn: Math.min(positiveIntOr(env.FORGE_HUD_CONTEXT_WARN, RIG_CONTEXT_WARN), line) };
}

// `300k/320k` with a palette role for its severity, or null when stdin gave no usable
// token figure (the caller keeps the plain `N%`). Used tokens floor to the k, so the
// label never reads at a threshold it has not reached; `~` marks a percent-derived
// estimate. At or over the line it reads `325k/320k compact`: the word is the nudge
// that survives NO_COLOR, where the palette roles are empty. `plain` is the same figure
// without the word, for row 1's refit when the word would push `◈` off the row.
// `session` is the raw session: the canonical state drops these fields.
function contextLineReadout(session, env = process.env) {
  const tokens = session && session.contextTokens;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return null;
  const { line, warn } = resolveContextLine(env);
  const windowSize = session.contextWindowSize;
  // A window smaller than the line can never reach it, so the plain percent is the honest readout.
  if (typeof windowSize === 'number' && windowSize > 0 && windowSize < line) return null;
  const k = (n, round) => (n < 1000 ? String(n) : `${round(n / 1000)}k`);
  const over = tokens >= line;
  const plain = `${session.contextTokensApprox ? '~' : ''}${k(tokens, Math.floor)}/${k(line, Math.round)}`;
  return {
    text: over ? `${plain} compact` : plain,
    plain,
    role: over ? 'error' : tokens >= warn ? 'warn' : 'ok',
  };
}

// Dirty marker after the branch: `+N` for a counted dirty tree, nothing for a clean
// one, `+?` when the probe never answered (git-state.json keeps dirty:null when
// `git status` outlasts its budget). Unknown must not read as clean.
function dirtyMarker(git) {
  if (!git || git.dirty === false) return '';
  const files = Number(git.uncommittedFiles);
  return git.dirty === true && files > 0 ? `+${files}` : '+?';
}

function renderAnomalyStatuslineRows(state, palette, maxRows, gutter = DEFAULT_FEED_GUTTER) {
  if (maxRows <= 0) return [];
  const anomaly = state && state.anomaly;
  if (!anomaly || !anomaly.type || !anomaly.reason) return [];
  const severity = anomaly.severity === 'critical' || anomaly.severity === 'flash'
    ? anomaly.severity
    : 'signal';
  const role = severity === 'critical' ? 'error' : severity === 'flash' ? 'muted' : 'warn';
  const type = clipStatusText(anomaly.type, 48);
  const reason = clipStatusText(anomaly.reason, 96);
  return [
    gutter +
      colorize(palette, 'muted', 'anomaly ') +
      colorize(palette, role, severity) +
      colorize(palette, 'muted', ' ') +
      colorize(palette, role, type) +
      colorize(palette, 'muted', ': ') +
      colorize(palette, 'text', reason),
  ].slice(0, maxRows);
}

function renderCompactStatuslineRows(state, palette, maxRows, gutter = DEFAULT_FEED_GUTTER) {
  if (maxRows <= 0) return [];
  const rows = [];
  for (const entry of ZONE_CATALOG) {
    if (rows.length >= maxRows) break;
    if (typeof entry.compact !== 'function') continue;
    if (entry.visible && !entry.visible(state)) continue;
    let lines = [];
    try {
      lines = entry.compact(state, palette);
    } catch {
      lines = [];
    }
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (rows.length >= maxRows) break;
      if (typeof line !== 'string' || !stripAnsi(line).trim()) continue;
      rows.push(reindentFeedRow(line, gutter));
    }
  }
  return rows;
}

// Lead-authored board rows for the live statusline. Reads state.board (loaded +
// freshness-filtered by hud-data-loader) and renders it through the board zone,
// clamped to the remaining row budget. Fail-invisible: any error → no rows.
function renderBoardStatuslineRows(state, palette, maxRows, gutter = DEFAULT_FEED_GUTTER) {
  if (maxRows <= 0) return [];
  if (!boardVisible(state)) return [];
  let lines = [];
  try {
    lines = renderBoardZone(state, palette, { maxRows, gutter });
  } catch {
    lines = [];
  }
  return Array.isArray(lines) ? lines.slice(0, maxRows) : [];
}

// Breathing block: single character that cycles height based on health + time.
// Healthy = slow deep breaths (full range). Degraded = fast shallow. Critical = flatline.
const BREATH_FRAMES = ['\u2581', '\u2582', '\u2583', '\u2584', '\u2585', '\u2586', '\u2587', '\u2588', '\u2587', '\u2586', '\u2585', '\u2584', '\u2583', '\u2582'];
function breathingBlock(healthPct) {
  if (healthPct < 10) return '\u2581'; // flatline
  // Cycle period: healthy=3s, degraded=1.5s, critical=0.8s
  const period = healthPct >= 75 ? 3000 : healthPct >= 35 ? 1500 : 800;
  // Amplitude: healthy=full range, degraded=half, critical=bottom quarter
  const maxIdx = healthPct >= 75 ? BREATH_FRAMES.length - 1
               : healthPct >= 35 ? 9
               : 5;
  const t = (Date.now() % period) / period;
  const idx = Math.round(t * maxIdx);
  return BREATH_FRAMES[Math.min(idx, BREATH_FRAMES.length - 1)];
}

// --- Full Mode Renderer ---
// Creates a filled canvas, allocates zones, paints face + health, outputs ANSI.
function renderFull(rawState) {
  const state = buildCanonicalState(rawState);
  const palette = state.palette;
  const cols = state.terminal.cols;
  const rows = state.terminal.rows;

  // Define active composite zones — allocator sorts by priority, drops low-priority when space is tight
  // S396 companion-led restraint: the full HUD is a clean glance — companion eyes +
  // a tight data ledger, not a 30-row carnival.
  // DROPPED from the COMPOSITE (still reachable on demand via `/4ge os <zone>`):
  //   caps grid/histogram, badge grid, command-card sprites (the banned yellow
  //   block-face), session history, and the activity zone (which leaked the render
  //   command into the boot HUD).
  // KEPT but self-hiding (visibility-gated alerts/status): forge, git, rate,
  // moonphase, and weasley. Non-composite zones stay callable through renderZone.
  const activeRenderers = getCompositeZoneEntries(state);
  const zones = activeRenderers.map(z => ({ ...z.meta, key: z.key }));

  // Context-aware zone priority boosting.
  // Adjust priority values based on the current event without mutating ZONE_META constants.
  const event = (state.context && state.context.event) || '';
  if (event) {
    const boost = REACTIVE_ZONE_BOOST[event];
    if (boost) {
      for (const zone of zones) {
        if (boost[zone.key] !== undefined) {
          zone.priority = boost[zone.key];
        }
      }
    }
  }

  // Allocate vertical space — determines which zones to drop
  const maxCanvasRows = Math.min(rows - 2, 30);
  const allocation = allocateVerticalZones(zones, maxCanvasRows);

  // Render all non-dropped zones, trim trailing blanks, pack tightly
  const renderedZones = [];
  for (const zr of activeRenderers) {
    const alloc = allocation.find(a => a.key === zr.key);
    if (alloc && !alloc.dropped) {
      const lines = zr.render(state, palette);
      while (lines.length > 0 && stripAnsi(lines[lines.length - 1]).trim() === '') {
        lines.pop();
      }
      if (lines.length > 0) {
        renderedZones.push({ key: zr.key, lines });
      }
    }
  }

  // Packed canvas: sum of actual content + 1 trailing bg row
  const totalRows = renderedZones.reduce((sum, z) => sum + z.lines.length, 0) + 1;
  const canvas = createCanvas(totalRows, cols, palette);

  let cursor = 0;
  for (const z of renderedZones) {
    if (cursor >= totalRows) break;
    paintRows(canvas, cursor, z.lines, palette);
    cursor += z.lines.length;
  }

  return render(canvas);
}

// --- Strip Mode Renderer ---
// Single-line output for StatusLine slot.
// Format: face + context% + health grade + forge state
// Face is driven by companion-state.cjs expression state machine (DIS-ARC-005).
// When healthy, a model-specific face is shown (W5 T5.1); when degraded, expression system takes over.

const MODEL_FACE = {
  'claude-fable-5-2':    { expr: 'determined', color: 'accent' },  // Fable 5.2: on the ask list since 2026-11-10
  'claude-fable-5-1':    { expr: 'determined', color: 'accent' },  // Fable 5.1: operator target since CC 2.1.257
  'claude-fable-5':      { expr: 'determined', color: 'accent' },  // S398: Mythos-class flagship
  'claude-mythos-5-2':   { expr: 'determined', color: 'accent' },  // Mythos 5.2: same tier as Fable 5.2
  'claude-mythos-5-1':   { expr: 'determined', color: 'accent' },  // S706: Mythos 5.1 follows the Fable treatment
  'claude-opus-5-6':     { expr: 'determined', color: 'accent' },  // Opus 5.6: added in CC 2.1.354, 1M
  'claude-opus-5-5':     { expr: 'determined', color: 'accent' },  // Opus 5.5: default Opus since CC 2.1.280
  'claude-opus-5':       { expr: 'determined', color: 'accent' },
  'claude-opus-4-8':     { expr: 'determined', color: 'accent' },  // S398: explicit entry
  'claude-opus-4-7':     { expr: 'determined', color: 'accent' },  // S332: explicit entry
  'claude-opus-4-6':     { expr: 'determined', color: 'accent' },
  'claude-opus-4-6[1m]': { expr: 'determined', color: 'accent' },
  'claude-sonnet-4-6':   { expr: 'thinking',    color: 'accent' },
  'claude-sonnet-5-6':   { expr: 'thinking',   color: 'accent' },  // Sonnet 5.6: added in CC 2.1.354, 1M
  'claude-sonnet-5-5':   { expr: 'thinking',    color: 'accent' },  // Sonnet 5.5: default Sonnet on the Anthropic API since CC 2.1.284, 1M
  'claude-sonnet-5':     { expr: 'thinking',    color: 'accent' },  // Sonnet 5: adaptive thinking, 1M
  'claude-haiku-5-5':    { expr: 'sleepy',     color: 'muted' },  // Haiku 5.5: the only Haiku in use
  'claude-haiku-4-5':    { expr: 'sleepy',     color: 'muted' },
};

// Prefix-match fallback so model ID version bumps still resolve
function resolveModelFace(modelId) {
  if (!modelId) return null;
  // Exact match first
  if (MODEL_FACE[modelId]) return MODEL_FACE[modelId];
  // Prefix match
  if (modelId.startsWith('claude-fable'))  return MODEL_FACE['claude-fable-5'];
  if (modelId.startsWith('claude-mythos')) return MODEL_FACE['claude-mythos-5-1'];
  if (modelId.startsWith('claude-opus'))   return MODEL_FACE['claude-opus-4-6'];
  if (modelId.startsWith('claude-sonnet')) return MODEL_FACE['claude-sonnet-4-6'];
  if (modelId.startsWith('claude-haiku'))  return MODEL_FACE['claude-haiku-4-5'];
  return null;
}

// S398: the Fable flagship gets a rainbow model label — a STATIC ROYGBIV gradient
// across each visible glyph. Declared in docs/reference/hud-vocabulary.md §10/§32.
// Static (not animated) by design: idle renders stay byte-identical so the mobile
// Termius freeze invariant (§5) holds. Spaces keep no hue. The cyan trio
// (opus/sonnet/haiku) keep their solid spectrum colors, except the S706 and S795 labels below.
const FABLE_RAINBOW = [196, 208, 226, 46, 51, 27, 129];  // red→orange→yellow→green→cyan→blue→violet
function rainbowize(text, steps = FABLE_RAINBOW) {
  let out = '';
  let i = 0;
  for (const ch of text) {
    if (ch === ' ') { out += ch; continue; }
    out += `\x1b[38;5;${steps[i % steps.length]}m${ch}`;
    i++;
  }
  return out + '\x1b[0m';
}

// S706 (operator ask): Mythos follows the Fable rainbow on its family word, but its
// version renders solid red; Opus 5.5 gets a gold-to-amber run across family word and
// version. Both static, under the same freeze invariant. Other Opus versions stay 117,
// except 5.6 (S795, below).
const MYTHOS_VERSION_RED = 196;
const OPUS_55_GOLD = [220, 214, 178, 172];  // gold→amber
// S788 (operator ask): Fable 5.2 gets its own run, "aurora": hot pink through violet
// and blue to mint, one hue per glyph of "fable 5.2". Static, same freeze invariant.
// Every other Fable version keeps FABLE_RAINBOW.
const FABLE_52_AURORA = [199, 171, 135, 99, 63, 39, 45, 49];  // pink→orchid→violet→indigo→blue→azure→cyan→mint
// S788 (operator pick): Mythos 5.2 gets "solar": yellow through orange and coral to
// magenta-pink, one hue per glyph of "mythos 5.2" (nine, so the run never wraps).
// Static, same freeze invariant. Every other Mythos version keeps the S706 label.
const MYTHOS_52_SOLAR = [227, 221, 215, 209, 203, 197, 198, 199, 200];  // yellow→gold→peach→orange→coral→red-pink→deep pink→hot pink→magenta-pink
// S795 (operator ask: Opus 5.6 picks its own color, like Opus 5.5's own run): "evergreen" is deep
// emerald through mint to snow, one hue per glyph of "opus 5.6" (seven), each brighter than
// the one before, so the digit that tells 5.6 from 5.5 is the brightest. Static, same
// freeze invariant.
const OPUS_56_EVERGREEN = [35, 42, 48, 85, 121, 158, 194];  // emerald→jade→spring→mint→pale mint→frost→snow
function renderModelLabel(family, ver, solidColor) {
  const text = `${family}${ver ? ` ${ver}` : ''}`;
  if (family === 'fable' && ver === '5.2') return rainbowize(text, FABLE_52_AURORA);
  if (family === 'fable') return rainbowize(text);
  if (family === 'mythos' && ver === '5.2') return rainbowize(text, MYTHOS_52_SOLAR);
  if (family === 'mythos') {
    return ver ? `${rainbowize(family)} \x1b[38;5;${MYTHOS_VERSION_RED}m${ver}\x1b[0m` : rainbowize(family);
  }
  if (family === 'opus' && ver === '5.6') return rainbowize(text, OPUS_56_EVERGREEN);
  if (family === 'opus' && ver === '5.5') return rainbowize(text, OPUS_55_GOLD);
  return `${solidColor}${text}\x1b[0m`;
}

const COMPACT_FACES = {
  neutral:        '[\u2585 \u2585]',  // ▅ ▅ — default open eyes
  'neutral alive': '[\u2585 \u2584]', // ▅ ▄ — slight asymmetry = alive
  happy:          '[\u02C7 \u02C7]',  // ˇ ˇ — cheek push (bottom-only)
  sad:            '[\u0327 \u0327]',  // eyes with soft droop
  angry:          '[\u2571 \u2572]',  // ╱ ╲ — inward furrowed
  surprised:      '[O O]',            // wide open
  fear:           '[O O]',            // wide open (same shape, different context)
  worried:        '[\u2571 \u2585]',  // ╱ ▅ — asymmetric
  curious:        '[\u2585 \u25E0]',  // ▅ ◠ — one narrowed
  thinking:       '[\u25E0 \u2585]',  // ◠ ▅ — other narrowed
  suspicious:     '[\u2571 \u2585]',  // ╱ ▅ — one squinted
  determined:     '[\u2501 \u2501]',  // ━ ━ — focused
  anxious:        '[\u2585 \u2571]',  // ▅ ╱ — unsettled
  alert:          '[\u25CF \u25CF]',  // ● ● — wide and attentive
  excited:        '[\u2605 \u2605]',  // ★ ★ — lit up
  'proud joy':    '[\u2588 \u2586]',  // █ ▆ — full open, sharper asymmetry
  sleepy:         '[\u2500 \u2500]',  // ─ ─ — drooping
  exhausted:      '[\u2583 \u2582]',  // ▃ ▂ — both eyes fighting to stay open, asymmetric dreamy
  blink:          '[\u2500 \u2500]',  // ─ ─ — closed
  dead:           '[x x]',            // closed slits
  wink:           '[\u2585 \u2500]',  // ▅ ─ — one open one closed
  intrigued:      '[\u2585 \u25E0]',  // same as curious
  patient:        '[\u25E0 \u25E0]',  // ◠ ◠ — relaxed half-lids
  guilt:          '[\u2571 \u2584]',  // ╱ ▄ — averted
  'nodding off':  '[\u2504 \u2500]',  // ┄ ─ — asymmetric drowsy
};

const COMPACT_FACE_ALIASES = {
  focused: 'determined',
  winking: 'wink',
  blinking: 'blink',
};

const COMPACT_COMPANION_EVENT_HINTS = compactCompanionHintMap();

function compactFaceForExpression(expression) {
  const key = COMPACT_FACES[expression]
    ? expression
    : (COMPACT_FACE_ALIASES[expression] || expression);
  return COMPACT_FACES[key] || COMPACT_FACES.neutral;
}

function resolveCompactExpressionName(rawState, state) {
  const event = (state.context && state.context.event) || '';
  const eventHint = COMPACT_COMPANION_EVENT_HINTS[event] || null;
  if (eventHint) {
    try {
      const companion = require('./companion-state.cjs');
      return companion.resolveExpression(rawState || state, eventHint).expression;
    } catch { /* fall through to legacy compact rules */ }
  }

  try {
    const { getExpressionName } = require('./hud-expressions.cjs');
    return getExpressionName(state);
  } catch {
    return 'neutral alive';
  }
}

// Gradient face: left eye purple (57), right eye blue (39)
const FACE_LEFT = '\x1b[38;5;63m';   // muted indigo (brackets + small eye)
const FACE_RIGHT = '\x1b[38;5;39m';  // sky blue (brackets + big eye)
const FACE_RESET = '\x1b[0m';

function renderGradientFace(leftGlyph, rightGlyph) {
  // Big eye (left) = blue, small eye (right) = purple
  // Brackets cross: [ = purple (on blue side), ] = blue (on purple side)
  return FACE_LEFT + '[' + FACE_RIGHT + leftGlyph + FACE_RESET + ' ' + FACE_LEFT + rightGlyph + FACE_RIGHT + ']' + FACE_RESET;
}

function applyGazeToGlyphs(expression, leftGlyph, rightGlyph, gaze) {
  if (gaze !== 'left' && gaze !== 'right') return [leftGlyph, rightGlyph];
  if (expression === 'thinking' || expression === 'exhausted') return [leftGlyph, rightGlyph];

  const gazeMap = gaze === 'left'
    ? {
        left: { '\u2588': '\u258C', '\u2586': '\u2586', '\u2585': '\u258C', '\u2584': '\u2582', '\u25CF': '\u25D0' },
        right: { '\u2588': '\u2588', '\u2586': '\u2586', '\u2585': '\u2585', '\u2584': '\u2582', '\u25CF': '\u25D0' },
      }
    : {
        left: { '\u2588': '\u2588', '\u2586': '\u2586', '\u2585': '\u2585', '\u2584': '\u2582', '\u25CF': '\u25D1' },
        right: { '\u2588': '\u2590', '\u2586': '\u2590', '\u2585': '\u2590', '\u2584': '\u2582', '\u25CF': '\u25D1' },
      };

  return [
    (gazeMap.left && gazeMap.left[leftGlyph]) || leftGlyph,
    (gazeMap.right && gazeMap.right[rightGlyph]) || rightGlyph,
  ];
}

function resolveCompanionFace(rawState, palette, modelFace, options = {}) {
  try {
    const companion = require('./companion-state.cjs');
    const stdinJson = rawState || {};

    // Read companion config once: animate (master freeze) + faceMotion (eye-swap).
    let animate = true;
    let faceMotion = false;
    try {
      const cc = require('./companion-config.cjs').loadCompanionConfig();
      animate = cc.animate !== false;
      faceMotion = (cc.faceMotion === true && cc.zen !== true);
    } catch { animate = true; faceMotion = false; }

    // animate gate (S441 mobile freeze): when animate is OFF the face must be
    // byte-identical across renders. resolveExpression() evolves on wall-clock
    // dwell/decay timers — it oscillates between expressions (e.g. idle↔context-warn)
    // on identical input and applies gaze drift. That was the residual mobile
    // scroll-bounce source after the orb color-wave + breath/shimmer were frozen.
    // Render a STATIC model-identity face and skip the time-evolving state machine.
    if (!animate) {
      const face = (modelFace && COMPACT_FACES[modelFace.expr]) || COMPACT_FACES.neutral;
      const glyphs = face.match(/^\[(.+) (.+)\]$/);
      if (glyphs) return renderGradientFace(glyphs[1], glyphs[2]);
      return colorize(palette, (modelFace && modelFace.color) || 'accent', face);
    }

    // renderStatusLine resolves once per tick and passes the result in: every
    // resolveExpression call is a read-modify-write of the shared companion state.
    const resolved = Object.prototype.hasOwnProperty.call(options, 'resolved')
      ? options.resolved
      : companion.resolveExpression(stdinJson);
    if (!resolved) throw new Error('companion expression unavailable');

    // faceMotion gate (Wave 1): the per-tool eye SWAP for thinking/exhausted is
    // the e4d905d2 regression. It is OFF by default — calm steady eyes. The swap
    // only runs when the operator opts in (companion.faceMotion === true) AND zen
    // is not engaged. When OFF we restore the PRE-e4d905d2 STEADY behavior:
    //   thinking  → a stable model-specific face (or COMPACT_FACES.thinking)
    //   exhausted → steady base glyph (falls through to compactFaceForExpression)

    if (faceMotion) {
      // When actively thinking (tool-running), eyes swap on each tool call — not a clock.
      if (resolved.expression === 'thinking') {
        const tc = (resolved.toolCount || resolved.lastToolAt || 0);
        const even = tc % 2 === 0;
        const leftGlyph = even ? '\u2585' : '\u2583';   // ▅ or ▃
        const rightGlyph = even ? '\u2583' : '\u2585';   // ▃ or ▅
        return renderGradientFace(leftGlyph, rightGlyph);
      }

      // Exhausted: eyes drift on each action. Too tired to hold a face.
      if (resolved.expression === 'exhausted') {
        const tc = (resolved.toolCount || resolved.lastToolAt || 0);
        const even = tc % 2 === 0;
        const leftGlyph = even ? '\u2583' : '\u2582';   // ▃ or ▂
        const rightGlyph = even ? '\u2582' : '\u2583';   // ▂ or ▃
        return renderGradientFace(leftGlyph, rightGlyph);
      }
    } else if (resolved.expression === 'thinking') {
      // STEADY thinking face (pre-e4d905d2): stable model-specific eyes, no swap.
      const face = (modelFace && COMPACT_FACES[modelFace.expr]) || COMPACT_FACES.thinking;
      const glyphs = face.match(/^\[(.+) (.+)\]$/);
      if (glyphs) return renderGradientFace(glyphs[1], glyphs[2]);
      return colorize(palette, (modelFace && modelFace.color) || 'accent', face);
    }
    // exhausted (faceMotion off) intentionally falls through to the generic
    // compactFaceForExpression path below → steady COMPACT_FACES.exhausted.

    const face = compactFaceForExpression(resolved.expression);
    const glyphs = face.match(/^\[(.+) (.+)\]$/);
    if (glyphs) {
      const [leftGlyph, rightGlyph] = options.projectGaze === true
        ? applyGazeToGlyphs(
            resolved.expression,
            glyphs[1],
            glyphs[2],
            resolved.gaze,
          )
        : [glyphs[1], glyphs[2]];
      return renderGradientFace(leftGlyph, rightGlyph);
    }
    return colorize(palette, 'accent', face);
  } catch {
    // Failure fallback shows the companion's true idle face (asymmetric), not
    // the symmetric reset face.
    return renderGradientFace('\u2585', '\u2584');
  }
}

function renderStrip(rawState) {
  const state = buildCanonicalState(rawState);
  const palette = state.palette;
  const caps = (state.os && state.os.capabilities) || {};

  // Face — always companion-driven. Idle shows neutral alive [▅ ▄].
  // Tool-running substitutes model-specific eyes (Opus: [━ ━], Sonnet: [◠ ▅]).
  // Events show reactive expressions (happy, worried, anxious, etc.).
  const modelFace = resolveModelFace(state.session.modelId);
  const faceStr = resolveCompanionFace(rawState, palette, modelFace);

  // Model (short label)
  const modelId = state.session.modelId || state.session.model || '';
  const modelLabel = modelId.includes('fable') ? 'fable' : modelId.includes('mythos') ? 'mythos' : modelId.includes('opus') ? 'opus' : modelId.includes('sonnet') ? 'sonnet' : modelId.includes('haiku') ? 'haiku' : '';
  const modelStr = modelLabel ? colorize(palette, 'accent', modelLabel) : '';

  // Context %
  const ctxPct = state.session.contextPct;
  const ctxColor = ctxPct < 60 ? 'ok' : ctxPct <= 80 ? 'warn' : 'error';
  const ctxStr = colorize(palette, ctxColor, `ctx ${ctxPct}%`);

  // Health pulse — breathing block replaces letter grade
  const score = computeHealthScore(caps);
  const gradeColor = score >= 75 ? 'ok' : score >= 35 ? 'warn' : 'error';
  const gradeStr = colorize(palette, gradeColor, breathingBlock(score));

  // Caps. An unobserved capability (no boolean ok) is not ready; a shelved
  // ok:false still is (hud-state countNotReady).
  const capTotal = Object.keys(caps).length;
  const notReadyCount = countNotReady(caps);
  const capsStr = `${capTotal - notReadyCount}/${capTotal}`;

  // Git — branch, dirty count, ahead/behind remote
  const git = state.git || {};
  const branch = git.branch || '';
  const dirty = dirtyMarker(git);
  const ahead = Number(git.ahead) || 0;
  const behind = Number(git.behind) || 0;
  let gitStr = '';
  if (branch) {
    gitStr = colorize(palette, 'accent', branch);
    if (dirty) gitStr += colorize(palette, 'warn', dirty);
    if (ahead > 0) gitStr += colorize(palette, 'accent', `\u2009\u2191${ahead}`);
    if (behind > 0) gitStr += colorize(palette, 'warn', `\u2009\u2193${behind}`);
  }

  // Forge state
  const forgeActive = state.forge.active;
  const forgePhase = state.forge.phase;
  const forgeStr = forgeActive
    ? colorize(palette, 'accent', `forge:${forgePhase || '?'}`)
    : '';

  // Rate limits
  const rl = state.session.rateLimits;
  let rateStr = '';
  if (rl && typeof rl === 'object') {
    const fh = rl.fiveHour;
    const sd = rl.sevenDay;
    if (typeof fh === 'number' && fh > 0) {
      const rlColor = fh > 80 ? 'error' : fh > 50 ? 'warn' : 'muted';
      rateStr = colorize(palette, rlColor, `5h:${fh}%`);
    }
    if (typeof sd === 'number' && sd > 0) {
      const sdColor = sd > 80 ? 'error' : sd > 50 ? 'warn' : 'muted';
      rateStr += (rateStr ? ' ' : '') + colorize(palette, sdColor, `7d:${sd}%`);
    }
  }

  // Tools
  const toolCount = state.session.toolCount || 0;
  const toolStr = toolCount > 0 ? colorize(palette, 'muted', `${toolCount}t`) : '';

  // Cost
  const cost = state.session.cost || 0;
  const costStr = cost > 0 ? colorize(palette, cost > 5 ? 'warn' : 'text', `$${cost.toFixed(2)}`) : '';

  // Uptime
  const uptime = state.session.uptime || 0;
  const uptimeStr = colorize(palette, 'muted', `${Math.floor(uptime / 60000)}m`);

  // Assemble strip: face + key info only
  const sep = colorize(palette, 'muted', '\u00B7');
  const parts = [faceStr];
  if (modelStr) parts.push(modelStr);
  parts.push(ctxStr, gradeStr, capsStr);
  if (gitStr) parts.push(gitStr);
  if (forgeStr) parts.push(forgeStr);
  const effortLevelStrip = state.session.effortLevel || '';
  if (effortLevelStrip && effortLevelStrip !== 'high') {
    parts.push(colorize(palette, effortLevelStrip === 'max' ? 'ok' : 'accent', `effort:${effortLevelStrip}`));
  }
  if (state.session.thinkingEnabled === false) parts.push(colorize(palette, 'muted', 'think:off'));
  if (rateStr) parts.push(rateStr);
  if (toolStr) parts.push(toolStr);
  if (costStr) parts.push(costStr);
  parts.push(uptimeStr);

  return parts.join(` ${sep} `);
}

// --- Zone Mode Renderer ---
// Renders a single named zone. Used by /4ge os health, /4ge os caps, etc.
function renderZone(rawState) {
  const state = buildCanonicalState(rawState);
  const zone = (state.context && state.context.zone) || 'face';
  const p = state.palette;
  const entry = getZoneEntry(zone);
  return renderCatalogEntry(entry, state, p, { zoneMode: true }).join('\n');
}

// --- Compact Mode Renderer ---
// Single-block reactive card. Shows event-relevant info in 2-4 lines.
// Used by hud-reactive.cjs after commits, test runs, forge transitions.
function renderCompact(rawState) {
  const state = buildCanonicalState(rawState);
  const p = state.palette;
  const caps = (state.os && state.os.capabilities) || {};
  const score = computeHealthScore(caps);
  const pulse = breathingBlock(score);
  const event = (state.context && state.context.event) || '';
  const notReadyCount = countNotReady(caps);

  // Face inline. Prefer the live companion-state resolver for companion-owned
  // events, with legacy compact rules kept only for compact-only events until
  // the larger expression-engine deletion lane lands.
  const expr = resolveCompactExpressionName(rawState, state);
  const face = compactFaceForExpression(expr);
  const faceColor = notReadyCount > 0 ? 'warn' : 'accent';

  // Health bar (short)
  const barLen = 12;
  const filled = Math.round((score / 100) * barLen);
  const hColor = score >= 75 ? 'ok' : score >= 35 ? 'warn' : 'error';
  const bar = colorize(p, hColor, '\u2550'.repeat(filled)) + colorize(p, 'muted', '\u2500'.repeat(barLen - filled));

  const msg = COMPACT_EVENT_MESSAGES[event] || '';

  // Agent-type compact card emphasis (W5 T5.2)
  // Named-agent map drives color; substring fallback handles unknown agent types.
  const AGENT_EMPHASIS = {
    'master-auditor':         hColor,
    'master-auditor-46':      hColor,
    'opus-audit':             hColor,
    'opus-review':            hColor,
    'opus-planner':           'accent',
    'sonnet-execute':         'accent',
    'sonnet-research':        'muted',
    'DFE':                    hColor,
    'forge-brainstorm':       'accent',
    'forge-planner':          'accent',
    'forge-shipper':          'accent',
  };
  const agentType = (state.context && state.context.agentType) || '';
  const agentName = (state.context && state.context.agentName) || '';
  const agentLabel = agentName || agentType;
  let titleColor = 'muted';
  if (AGENT_EMPHASIS[agentName]) titleColor = AGENT_EMPHASIS[agentName];
  else if (AGENT_EMPHASIS[agentType]) titleColor = AGENT_EMPHASIS[agentType];
  else if (agentType === 'audit' || agentName.includes('audit')) titleColor = hColor;
  else if (agentType === 'implementation' || agentName.includes('implementation')) titleColor = 'accent';

  // Build compact card
  const titlePart = agentLabel ? ` ${colorize(p, titleColor, agentLabel)}` : '';
  const line1 = `  ${colorize(p, faceColor, face)} ${colorize(p, 'muted', 'Health:')} ${colorize(p, 'text', String(score))} ${colorize(p, hColor, pulse)} [${bar}]${titlePart}`;
  const line2 = msg ? `  ${colorize(p, 'muted', msg)}` : '';

  return line2 ? `${line1}\n${line2}` : line1;
}

// --- StatusLine Mode Renderer ---
// Face on row 1 (gradient eyes), dense info rows below.
// Designed for the statusLine slot with --max-rows=N.
// Rung D (S590 boot-coherence ladder): lazily load the read-only coherence formatter.
// Prefer the vendored copy (the only tree that exists in an installed plugin), fall back
// to the repo source (dev checkout). Cached after the first resolve. Any failure yields
// null so the statusline simply omits the coherence flag — it never throws.
let _bootCoherenceMod;
function loadBootCoherence() {
  if (_bootCoherenceMod !== undefined) return _bootCoherenceMod;
  const candidates = [
    '../vendor/lib/os/services/boot-coherence.cjs',
    '../../../lib/os/services/boot-coherence.cjs',
  ];
  _bootCoherenceMod = null;
  for (const rel of candidates) {
    try {
      _bootCoherenceMod = require(rel);
      break;
    } catch { /* try the next candidate */ }
  }
  return _bootCoherenceMod;
}

// Role badge spec ({ text, ramp } or { text, solid }, validated by hud-state's
// coerceRoleBadge) to ANSI: a ramp runs one hue per glyph via rainbowize.
function renderRoleBadge(badge) {
  if (!badge || typeof badge.text !== 'string' || !badge.text) return '';
  if (Array.isArray(badge.ramp) && badge.ramp.length > 0) return rainbowize(badge.text, badge.ramp);
  if (Number.isInteger(badge.solid)) return `\x1b[38;5;${badge.solid}m${badge.text}\x1b[0m`;
  return '';
}

function renderStatusLine(rawState, maxRows) {
  // The statusline render mode gets its own width cap (hud-state
  // MAX_STATUSLINE_COLS); every row below is fitted to state.terminal.cols.
  const state = buildCanonicalState(rawState, { renderMode: 'statusline' });
  // S595 per-instance isolation flags (set by applySessionIsolation on the
  // statusline CLI path; absent → legacy behavior, everything renders).
  const iso = (rawState && rawState.sessionIsolation) || null;
  const projectRoot = resolveProjectRoot({
    envProjectDir: rawState && rawState.projectRoot,
    fallbackRoot: process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, '..', '..', '..'),
  });
  const palette = state.palette;
  const caps = (state.os && state.os.capabilities) || {};
  const git = state.git || {};
  const session = state.session || {};
  const forge = state.forge || {};

  // Row 1: Face + model + caps + ctx (grade removed — orb replaces it)
  const modelFace = resolveModelFace(session.modelId);
  // One companion resolve per tick, shared by the face (row 1) and the orb (rows 2-3).
  // Each resolve rewrites the shared state file, so the two calls doubled the writes
  // (SP1 D1/D4). A failed resolve leaves the orb at its default spin and the face at
  // its failure fallback, as before.
  let companionState = null;
  try {
    companionState = require('./companion-state.cjs').resolveExpression(rawState);
  } catch { /* no companion = default spin */ }
  const faceStr = resolveCompanionFace(rawState, palette, modelFace, { resolved: companionState });
  const modelId = session.modelId || session.model || '';
  const modelFamily = modelId.includes('fable') ? 'fable' : modelId.includes('mythos') ? 'mythos' : modelId.includes('opus') ? 'opus' : modelId.includes('sonnet') ? 'sonnet' : modelId.includes('haiku') ? 'haiku' : '';
  // Per-model color (fable, mythos, opus 5.5 and opus 5.6 bypass this — see renderModelLabel)
  const modelColors = { opus: '\x1b[38;5;117m', sonnet: '\x1b[38;5;75m', haiku: '\x1b[38;5;110m' };  // brightest, bright, medium
  const modelColor = modelColors[modelFamily] || '\x1b[38;5;252m';
  // Extract version: two-part (opus-4-6 → 4.6) or single-part (fable-5 → 5)
  const verMatch = modelId.match(/(\d+)-(\d+)/);
  let modelVer = verMatch ? `${verMatch[1]}.${verMatch[2]}` : '';
  if (!modelVer) { const sv = modelId.match(/-(\d+)(?:\[|$)/); if (sv) modelVer = sv[1]; }
  // Session number from session-meta.json (set by os-boot.cjs). Foreign meta
  // (another session's stamp) never renders its S-label here (S595 isolation).
  let sessionNumber = 0;
  if (!iso || iso.metaOwn !== false) {
    try {
      const metaPath = require('node:path').join(projectRoot, '_runs', 'os', 'session-meta.json');
      const meta = JSON.parse(require('node:fs').readFileSync(metaPath, 'utf8'));
      sessionNumber = meta.session_number || 0;
    } catch { /* no session number */ }
  }
  const sessionLabel = sessionNumber > 0 ? `\x1b[38;5;103mS${sessionNumber}\x1b[0m` : '';
  // Repo label from project-root basename \u2014 lets concurrent sessions across
  // repos and worktrees self-identify at a glance. Same root resolution as the
  // session-number block above; degrades to no-label if empty.
  let repoName = '';
  try {
    repoName = require('node:path').basename(projectRoot);
  } catch { /* no repo label */ }
  const repoLabel = repoName ? `\x1b[38;5;108m${repoName}\x1b[0m` : '';
  // fable → rainbow (flagship signature), fable 5.2 → aurora run; mythos → rainbow +
  // red version, mythos 5.2 → solar run; opus 5.5 → gold run, opus 5.6 →
  // evergreen run; all others → their solid spectrum color
  const modelRender = renderModelLabel(modelFamily, modelVer, modelColor);
  const idCore = `${modelRender}${sessionLabel ? ` \x1b[38;5;237m\u00B7\x1b[0m ${sessionLabel}` : ''}`;
  const repoIdCore = repoLabel ? `${repoLabel} \x1b[38;5;237m\u00B7\x1b[0m ${idCore}` : idCore;
  // Role badge (S788): the launcher role, so lead / og feed / og personal read apart at a
  // glance. It is its own row-1 segment right after `\u25C8` (operator, S788: after the context
  // metric, not before the repo). Static bytes per session (no tick input); no spec, no
  // badge. A narrow row cuts it below from the same row inputs, so idle renders keep their bytes.
  const roleBadge = state.session && state.session.roleBadge;
  const roleBadgeStr = renderRoleBadge(roleBadge);
  const ctxPct = session.contextPct || 0;
  const score = computeHealthScore(caps);

  // Companion spectrum — spread by brightness for hierarchy
  // Bright (primary): 117, 75, 39  Mid (data): 69, 111, 74  Dim (secondary): 60, 67  Accent: 63, 99, 105
  const HI = '\x1b[38;5;39m';   // sky blue — branch
  const LO = '\x1b[38;5;67m';   // steel — caps, 5h
  const DM = '\x1b[38;5;60m';   // dark slate — timers
  const WN = '\x1b[38;5;99m';   // deep purple — dirty (stands out at purple end)
  const SEP = '\x1b[38;5;237m'; // dark — separators
  const RST = '\x1b[0m';
  const dot = `${SEP}\u00B7${RST}`;

  // Health orb: 3 chars x 2 rows, sits under the face on rows 2-3.
  // Reads the companion state resolved above for reactive spin speed.
  // Gate time-based animations on session-active flag. When idle, pass the
  // freeze timestamp (captured when session went idle) so the orb holds the
  // frame it was last on rather than snapping to rest. Output bytes stay
  // stable across CC's 2s statusLine polls — mobile Termius bounce fix.
  // The flag and the companion config belong to the session's project, not to the folder
  // this file sits in: an engine run from the plugin cache would otherwise never see the
  // repo's active flag, and the orb would differ from the checkout engine on every tick.
  const engineCwd = projectRoot;
  const animate = require('./companion-config.cjs').loadCompanionConfig(engineCwd).animate;
  // animate OFF → force the idle/frozen branch regardless of session activity
  const outerActive = animate ? isSessionActive(engineCwd) : false;
  // animate OFF (mobile escape hatch) → force a null freeze time so the orb uses
  // its REST pose (breathScale=min, shimmer disabled) and is fully byte-stable.
  // getFreezeTime() can return a moving value while the session is live, which
  // re-introduced breath/shimmer churn under animate:false (S441 mobile-bounce fix).
  const freezeTimeMs = !animate ? null : (outerActive ? null : getFreezeTime(engineCwd));
  const orbLines = renderColoredOrb(score, { companionState, outerActive, freezeTimeMs });

  // Shared data
  const capTotal = Object.keys(caps).length;
  const notReadyCount = countNotReady(caps);
  const rl = (session.rateLimits && typeof session.rateLimits === 'object') ? session.rateLimits : null;
  const toolCount = session.toolCount || 0;
  const cost = session.cost || 0;
  const uptime = session.uptime || 0;

  // Countdown formatter: epoch seconds (number) or ISO string
  function countdown(resetsAt) {
    if (resetsAt == null) return '';
    const targetMs = typeof resetsAt === 'number'
      ? resetsAt * 1000
      : new Date(resetsAt).getTime();
    if (Number.isNaN(targetMs)) return '';
    const ms = targetMs - Date.now();
    if (ms <= 0) return '';
    const mins = Math.ceil(ms / 60000);
    const hrs = Math.floor(mins / 60);
    const days = Math.floor(hrs / 24);
    if (days > 0) return `${days}d${hrs % 24}h`;
    if (hrs > 0) return `${hrs}h${String(mins % 60).padStart(2, '0')}m`;
    return `${mins}m`;
  }

  // Token formatter (accurate decimals)
  const totalTokens = (session.inputTokens || 0) + (session.outputTokens || 0)
    + (session.cacheReadTokens || 0) + (session.cacheCreationTokens || 0);
  function fmtTok(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
    if (n >= 100000) return (n / 1000).toFixed(1) + 'K';
    if (n >= 1000) return (n / 1000).toFixed(2) + 'K';
    return String(n);
  }

  // Human-equivalent hours, estimator E2 (og 2026-09-30, operator "Σ stays,
  // improve its estimate"; spec _runs/2026-09-30/og/ctx320/result.md Part 2):
  // 2 min per top-level tool call plus 2 min per changed line in a non-scratch
  // file, at most 60 lines per call, both from this session's transcript
  // (hud-tool-count.cjs). The line total rides on the raw session because
  // buildCanonicalState keeps only known fields. Stdin's line counter no longer
  // feeds Σ (it counts _runs/ reports and scratch); with no transcript count
  // the line term is 0. Any work still shows at least ~1h, as before.
  const rawLines = rawState && rawState.session && rawState.session.deliverableLines;
  const deliverableLines = (typeof rawLines === 'number' && rawLines > 0) ? rawLines : 0;
  const workMinutes = 2 * toolCount + 2 * deliverableLines;
  const humanHours = workMinutes > 0 ? Math.max(1, Math.round(workMinutes / 60)) : 0;

  // Braille blank (survives harness trim, unlike normal spaces)
  const BB = '\u2800';
  const orbRow0 = `${BB}${orbLines[0]}   `;
  const orbRow1 = `${BB}${orbLines[1]}   `;
  const termCols = (state.terminal && state.terminal.cols) || 80;

  // Right-align with living Braille field in the gap.
  // pct (0-100) controls density gradient. Every cell has dots — denser in the
  // "filled" region, sparser in the "unfilled" region. Pattern shifts each
  // render cycle (2s refresh) so the field breathes.
  // --- Braille field: uniform density bar driven by a single metric ---
  // Not random — each cell's dots are deterministic from position + row + metric.
  // Higher pct = more dots lit. Pattern is stable between refreshes at the same pct.
  // --- All left-aligned, consistent dot separators, no right-align tricks ---
  const SEP2 = `  ${dot}  `;  // standard separator: space-dot-space

  const branch = git.branch || '';
  const dirty = dirtyMarker(git);
  const lastCommitSubj = (Array.isArray(git.recentCommits) && git.recentCommits[0] && git.recentCommits[0].subject) || '';
  const uptimeMins = Math.floor(uptime / 60000);
  const uptimeStr = `${uptimeMins}m`;

  // Align all 3 rows: face and orb prefixes padded to same visible width
  const faceWidth = stripAnsi(faceStr).length;
  const orbWidth = stripAnsi(orbRow0).length;
  const prefixWidth = Math.max(faceWidth + 3, orbWidth);  // +3 for face's trailing gap
  const facePad = ' '.repeat(Math.max(0, prefixWidth - faceWidth));
  const orbPad0 = orbRow0 + ' '.repeat(Math.max(0, prefixWidth - orbWidth));
  const orbPad1 = orbRow1 + ' '.repeat(Math.max(0, prefixWidth - orbWidth));
  // Feed rows (anomaly/reactive/compact) get a blank gutter the same width as the
  // creature sprite, so their text lines up under the header body column. It leads with
  // the braille blank (BB) like rows 2-3: the harness trims leading normal spaces from
  // every line, which flushed every feed row to column 0.
  const feedGutter = BB + ' '.repeat(Math.max(0, prefixWidth - 1));

  // Row 1: face repo · model · S<N> · caps · ◈ ctx · role badge · effort · think:off
  const r1 = [
    `${faceStr}${facePad}${repoIdCore}`,
  ];
  // Caps ratio reads shared boot/health state \u2014 a foreign-owned boot never
  // renders its capability count on this session's statusline (S595).
  if (!iso || iso.bootOwn !== false) {
    r1.push(`${LO}${capTotal - notReadyCount}/${capTotal}${RST}`);
  }
  // Normal keeps the sky blue; warn and alert take the palette roles. No token
  // figure on stdin keeps the plain percent, byte for byte.
  const ctxReadout = contextLineReadout(rawState && rawState.session);
  const ctxColor = ctxReadout && ctxReadout.role !== 'ok' ? (palette[ctxReadout.role] || '') : '\x1b[38;5;75m';
  const ctxSegment = (text) => `\x1b[1m${ctxColor}\u25C8${RST} ${ctxColor}${text}${RST}`;
  const ctxIndex = r1.push(ctxSegment(ctxReadout ? ctxReadout.text : `${ctxPct}%`)) - 1;
  // The badge rides right after `◈`. fitSegments drops from the right, so the badge gives
  // ground before `◈` by construction; effort and think:off give ground before the badge.
  const badgeIndex = roleBadgeStr ? r1.push(roleBadgeStr) - 1 : -1;
  // Usage: 7d only, last on row 2 (operator 2026-11-02: no 5h on the statusline).
  // The bubble takes row 3, so 7d stays on the statusline while the companion
  // speaks. The bare figure (no countdown) is the narrow-width fallback.
  let usage7 = null;
  let usage7Bare = null;
  if (rl && typeof rl.sevenDay === 'number') {
    const c7 = rl.sevenDay > 80 ? '\x1b[38;5;63m' : '\x1b[38;5;104m';  // companion indigo when critical, light indigo normal
    usage7 = usage7Bare = `${c7}7d:${Math.round(rl.sevenDay)}%${RST}`;
    const cd7 = countdown(rl.sevenDayResetsAt);
    if (cd7) usage7 += ` \x1b[38;5;68m\u21BB${cd7}${RST}`;
  }
  const effortLevel = session.effortLevel || '';
  if (effortLevel && effortLevel !== 'high') {
    const effortColor = effortLevel === 'max' ? '\x1b[38;5;51m' : effortLevel === 'xhigh' ? '\x1b[38;5;117m' : '\x1b[38;5;153m';
    r1.push(`${effortColor}effort:${effortLevel}${RST}`);
  }
  if (session.thinkingEnabled === false) r1.push(`${DM}think:off${RST}`);

  let row1 = fitSegments('', r1, SEP2, termCols);
  // `◈` never drops for the nudge (og ruling 2026-09-30, GATE 1): if the fit lost the
  // readout, refit once with the plain figure, same color, without the word.
  if (ctxReadout && ctxReadout.plain !== ctxReadout.text && !row1.includes(r1[ctxIndex])) {
    r1[ctxIndex] = ctxSegment(ctxReadout.plain);
    row1 = fitSegments('', r1, SEP2, termCols);
  }
  // A long role badge gives ground before `◈` (Codex P2 on #593, lead ruling (a)): the fit
  // above drops it before `◈`, and the compact word keeps its place ahead of it. When `◈`
  // made the row but the whole badge did not, cut the badge with `…` to the room left (at
  // least one glyph and `…`, a trailing space trimmed), longest first; with no room for even
  // that, it stays dropped. When `◈` itself is gone, the badge goes with it. A candidate is
  // taken only when it keeps `◈` and the cut, so more than the anchor, and fitSegments stops
  // dropping only once such a row fits: the cut never overflows. Rows where the whole badge
  // fits never reach this branch, so their bytes are unchanged.
  if (badgeIndex >= 0 && row1.includes(r1[ctxIndex]) && !row1.includes(r1[badgeIndex])) {
    const glyphs = Array.from(roleBadge.text);
    for (let n = glyphs.length - 1; n >= 1; n--) {
      const head = glyphs.slice(0, n).join('').trimEnd();
      if (!head) continue;
      const cutStr = renderRoleBadge({ ...roleBadge, text: `${head}…` });
      const segs = r1.slice();
      segs[badgeIndex] = cutStr;
      const candidate = fitSegments('', segs, SEP2, termCols);
      if (candidate.includes(r1[ctxIndex]) && candidate.includes(cutStr)) {
        row1 = candidate;
        break;
      }
    }
  }

  // Row 2: orb · branch · Σ human · wallclock · ⊥tools · 7d% ↻timer
  // 7d sits last but drops last (operator 2026-11-02): the rate zone outranks the
  // git readouts (HUD-STANDARDS §4.1), so a full row gives up the other segments
  // from the right first, then 7d's countdown, and cuts 7d only when it alone
  // overflows. No ↑ ahead / ↓ behind segments (operator pick 2026-10-29, "Remove
  // only the arrows").
  const r2 = [];
  let branchSeg = null;
  if (branch) { branchSeg = HI + branch + RST; if (dirty) branchSeg += WN + dirty + RST; r2.push(branchSeg); }
  if (humanHours > 0) r2.push(`\x1b[1m\x1b[38;5;63m\u03A3${RST} \x1b[38;5;63m~${humanHours}h${RST}`);
  r2.push(`\x1b[38;5;153m${uptimeStr}${RST}`);
  if (toolCount > 0) r2.push(`\x1b[1m\x1b[38;5;69m\u22A5${RST} \x1b[38;5;69m${toolCount}${RST}`);
  if (forge.active) r2.push(`${HI}forge:${forge.phase || '?'}${RST}`);
  let row2;
  if (usage7) {
    // The other segments that fit ahead of `usage`, dropped from the right.
    const keptBefore = (usage) => {
      const kept = r2.slice();
      while (kept.length > 0 && displayWidth(orbPad0 + [...kept, usage].join(SEP2)) > termCols) kept.pop();
      return kept;
    };
    const usage = (usage7Bare !== usage7 && displayWidth(orbPad0 + usage7) > termCols) ? usage7Bare : usage7;
    const kept = keptBefore(usage);
    // The branch drops last of the others (it is first). One too long to fit
    // whole is cut with '…' to the room left before 7d, not dropped, and never
    // lands after 7d.
    const room = termCols - displayWidth(orbPad0 + SEP2 + usage);
    if (branchSeg && kept.length === 0 && room >= 2) kept.push(fitAnsi(branchSeg, room));
    row2 = orbPad0 + [...kept, usage].join(SEP2);
  } else {
    row2 = fitSegments(orbPad0, r2, SEP2, termCols);
  }

  // Row 3: orb · $cost · tokens · commit subject
  // Human hours moved to row 2 second slot; commit subject gets the breathing room.
  const r3 = [];
  if (cost > 0) r3.push(`\x1b[1m\x1b[38;5;39m$${RST} \x1b[38;5;39m${cost.toFixed(2)}${RST}`);
  if (totalTokens > 0) r3.push(`\x1b[38;5;67m${fmtTok(totalTokens)}${RST}`);
  if (lastCommitSubj) {
    const usedCols = displayWidth(orbPad1 + r3.join(SEP2)) + (r3.length > 0 ? 5 : 0);
    const remaining = Math.max(0, termCols - usedCols - 2);
    if (remaining >= 12) {
      const trunc = fitAnsi(lastCommitSubj, remaining);
      r3.push(`\x1b[38;5;241m${trunc}${RST}`);
    }
  }
  const row3 = fitSegments(orbPad1, r3, SEP2, termCols);

  // Companion message check. When active, the speech bubble takes row 3 (cost,
  // tokens, commit subject) beside the orb; rows 1-2 keep the model, context,
  // usage and git readouts. Single source of voice: when the companion has
  // something to say, it speaks; row 3's data returns when the message TTL
  // expires (flash 15s, signal 30s, critical 120s).
  const ceiling = maxRows || 8;
  let rows = [row1, row2, row3];

  // The bubble speaks only for this session: its own message slot, then
  // the unscoped one. The live stdin id wins over a disk-derived session.id.
  const liveSid = (iso && iso.liveSessionId) || session.id || null;

  let msg = null;
  try {
    const cs = require('./companion-state.cjs');
    const am = cs.activeMessage(liveSid);
    if (am) msg = am;
  } catch { /* no companion */ }

  if (!msg) {
    try {
      const { getInsight } = require('./companion-insights.cjs');
      const insight = getInsight(state, { sessionId: liveSid });
      if (insight) msg = { text: insight, tier: 'signal', age: 0 };
    } catch { /* no insights */ }
  }

  if (msg) {
    // Voice from the companion. No stamp glyph — the orb is its body, so
    // text on the orb's row reads as its speech. Italic ANSI gives
    // the spoken-voice quality. Trail of braille dots fades into the orb's
    // own Unicode range (U+2800+), suggesting the voice cooling/dispersing
    // back into the companion's body.
    //
    // Palette is the companion's cool spectrum — same indigo/sky/steel/cyan
    // family as the face and orb. No new vocabulary introduced.
    const ITAL = '\x1b[3m';
    const TIER_BRIGHT = '\x1b[38;5;51m';    // critical — bright cyan
    const TIER_LIGHT  = '\x1b[38;5;117m';   // signal — light blue
    const TIER_STEEL  = '\x1b[38;5;67m';    // flash — steel
    const SPARK_HI    = '\x1b[38;5;75m';    // bright blue
    const SPARK_MID   = '\x1b[38;5;67m';    // steel
    const SPARK_LO    = '\x1b[38;5;240m';   // dim grey
    // Color stays constant for the message's full lifetime — no mid-life
    // fade. The TTL itself controls visibility; while visible, color is loud.
    const TIER = ({ critical: TIER_BRIGHT, signal: TIER_LIGHT, flash: TIER_STEEL }[msg.tier] || TIER_LIGHT);
    // Mirrored dot ramps bracket the message: dim → bright → TEXT → bright → dim.
    // Inner (bright) ends sit close to the text; outer (dim) ends fade away.
    // Same braille range (U+2800+) as the orb body — voice trailing in and out
    // of the companion.
    const rampIn  = `${SPARK_LO}\u2804${RST} ${SPARK_MID}\u2802${RST} ${SPARK_HI}\u2801${RST}`;
    const rampOut = `${SPARK_HI}\u2801${RST} ${SPARK_MID}\u2802${RST} ${SPARK_LO}\u2804${RST}`;
    const rampCols = 5; // "⠄ ⠂ ⠁"
    // Em dash prefix — literary dialogue convention ("— Yes," he said).
    const dashCols = 2; // "— "
    // Spaces: ramp→text (1) + text→ramp (1)
    // The voice takes row 3, or the last row a lower --max-rows ceiling renders,
    // beside the face or orb on that row (PR #566 review).
    const voiceRow = Math.max(0, Math.min(2, ceiling - 1));
    const voicePrefix = [`${faceStr}${facePad}`, orbPad0, orbPad1][voiceRow];
    const remaining = Math.max(0, termCols - displayWidth(voicePrefix) - dashCols - rampCols * 2 - 2);
    const text = fitAnsi(msg.text, remaining);
    rows = rows.slice(0, voiceRow);
    rows.push(`${voicePrefix}${TIER}\u2014${RST} ${rampIn} ${ITAL}${TIER}${text}${RST} ${rampOut}`);
  }

  // Boot-coherence flag (rung D, S590): is the boot-status this HUD is rendering actually
  // THIS session's, or a foreign/killed/out-of-band write we would otherwise trust silently?
  // Read-only; renders a single warning row ONLY when the check is red, so steady state stays
  // silent. Placed above the auto-feeds because it qualifies every OS-health signal below it.
  // Fail-safe: any failure disables the flag and never breaks the statusline.
  // S595 isolation: a foreign-owned boot-status is SUPPRESSED, not labeled —
  // the d1/d2 red banner belongs to sessions that own the boot they distrust.
  // Own-boot alarms (d3 dead sentinel / d4 divergence / d5 no attribution)
  // still render because bootOwn stays true for them.
  try {
    const bc = (!iso || iso.bootOwn !== false) ? loadBootCoherence() : null;
    if (bc && typeof bc.formatBootCoherenceLine === 'function' && rows.length < ceiling) {
      const coh = bc.formatBootCoherenceLine({
        stateDir: require('node:path').join(projectRoot, '_runs', 'os'),
        liveSessionId: session.id,
      });
      if (coh && coh.red && coh.reason) {
        const role = coh.checks && coh.checks.severe ? 'error' : 'warn';
        const cohRow = feedGutter
          + colorize(palette, 'muted', 'boot ')
          + colorize(palette, role, clipStatusText(coh.reason, 96));
        // Sit just below the header/companion rows, above anomaly/board/feeds.
        rows.splice(Math.min(rows.length, 3), 0, cohRow);
      }
    }
  } catch { /* coherence flag unavailable — render the statusline normally */ }

  const anomalyRows = renderAnomalyStatuslineRows(state, palette, Math.max(0, ceiling - rows.length), feedGutter);
  if (anomalyRows.length > 0) {
    rows = rows.concat(anomalyRows);
  }

  // Lead-authored board — after anomaly (a fail-safe signal outranks an explainer),
  // before the auto-feeds (reactive/compact) so a deliberately pushed board is the
  // most prominent non-essential surface. Yields entirely to the boot-pulse below.
  const boardRows = renderBoardStatuslineRows(state, palette, Math.max(0, ceiling - rows.length), feedGutter);
  if (boardRows.length > 0) {
    rows = rows.concat(boardRows);
  }

  const reactiveRows = renderReactiveStatuslineRows(state, palette, Math.max(0, ceiling - rows.length), feedGutter);
  if (reactiveRows.length > 0) {
    rows = rows.concat(reactiveRows);
  }

  const compactRows = renderCompactStatuslineRows(state, palette, Math.max(0, ceiling - rows.length), feedGutter);
  if (compactRows.length > 0) {
    rows = rows.concat(compactRows);
  }

  // --- Boot-pulse: expanded layout within the first 12 s after OS boot ---
  // Stateless: reads boot-status.json; no flag/state file written.
  // Failsafe: missing / unreadable / malformed / old timestamp → skip (compact normal).
  try {
    const bootStatusPath = require('node:path').join(projectRoot, '_runs', 'os', 'boot-status.json');
    const bs = JSON.parse(require('node:fs').readFileSync(bootStatusPath, 'utf8'));
    const booted = Date.parse(bs && bs.booted_at);
    // S595 isolation: only the session that owns this boot gets the expanded
    // pulse — a foreign session's fresh boot must not hijack this statusline.
    const bootPulseOwn = !iso || iso.bootOwn !== false;
    if (bootPulseOwn && Number.isFinite(booted) && (Date.now() - booted) <= 12000) {
      // Fresh boot — expand to show capabilities + health + boot timing.
      const capsObj = (bs && bs.capabilities) || {};
      const capNames = Object.keys(capsObj);
      const capLines = capNames.slice(0, Math.max(0, ceiling - 2)).map(n => {
        const c = capsObj[n];
        const ok = c && (c.status === 'ready');
        const dot = ok ? `\x1b[38;5;77m●${RST}` : `\x1b[38;5;167m●${RST}`;
        const ms = (c && c.init_ms) ? ` \x1b[38;5;243m${c.init_ms}ms${RST}` : '';
        const reason = (!ok && c && c.reason) ? ` \x1b[38;5;167m${c.reason}${RST}` : '';
        return `  ${dot} \x1b[38;5;253m${n}${RST}${ms}${reason}`;
      });
      const totalMs = bs.total_boot_ms != null ? ` \x1b[38;5;240m(${bs.total_boot_ms}ms)${RST}` : '';
      const bootHeader = `\x1b[1m\x1b[38;5;75m⚡ OS BOOT${RST}${totalMs}  ${row1}`;
      rows = [bootHeader, ...capLines].slice(0, ceiling);
    }
  } catch { /* boot-pulse unavailable — render compact */ }

  // Every content row (header, speech, boot-coherence, anomaly, board, reactive,
  // compact, boot-pulse) is fitted to the terminal width in one pass; a row that
  // already fits is returned unchanged (C2.2 A2).
  // Trailing blank padding: claude-hud parity. CC's statusLine renderer treats
  // "content + N trailing blanks" as a self-contained pin region; without padding
  // the cursor lands on the last content row and mobile terminals (Termius) auto-
  // scroll content below the viewport, burying response text.
  return rows.slice(0, ceiling).map((row) => fitAnsi(row, termCols)).join('\n') + '\n\n\n\n';
}

// --- Substrate Mode Renderer ---
// Produces a response-text-format scene using Unicode substrate techniques:
// math alphanumerics, combining marks, half marks, enclosing marks, block elements,
// box drawing, and colored emoji. No ANSI escape codes.
function renderSubstrate(rawState) {
  const state = buildCanonicalState(rawState);
  return renderSubstrateZone(state);
}

// --- Scene Mode Renderer ---
// Atmospheric scene composition (DIS-ARC-005 Section 8). Selects scene via
// companion-state (idle/focused/alert) and composes background + character
// overlay + info line through scene-compositor.
function renderScene(rawState, maxRows) {
  const state = buildCanonicalState(rawState);
  const lines = composeScene(state, { maxLines: maxRows || 10 });
  return lines.join('\n');
}

// --- Mode Router ---
function renderByMode(rawState, mode, maxRows) {
  switch (mode) {
    case 'strip':      return renderStrip(rawState);
    case 'full':       return renderFull(rawState);
    case 'zone':       return renderZone(rawState);
    case 'compact':    return renderCompact(rawState);
    case 'statusline': return renderStatusLine(rawState, maxRows);
    case 'substrate':  return renderSubstrate(rawState);
    case 'scene':      return renderScene(rawState, maxRows);
    default:           return renderFull(rawState);
  }
}

// True when a reactive event's statusline rows include the activity zone. That zone is
// the one statusline row that reads state.transcript: renderReactiveStatuslineRows draws
// it through renderCatalogEntry, which falls back to its full renderer.
function reactiveNeedsTranscript(reactive) {
  const event = reactive && reactive.event;
  if (!event) return false;
  const zoneKeys = REACTIVE_STATUSLINE_ZONES[event] || ['context'];
  return zoneKeys.some((zoneKey) => {
    const entry = getZoneEntry(zoneKey);
    return !!entry && entry.key === 'activity';
  });
}

// Load options for the statusline CLI branch. A statusline renders one session, so it
// picks data by the live stdin session id, never by the shared session-meta.json session
// (another session's transcript). It parses a transcript only while a fresh reactive event
// shows the activity zone, and then only this session's own (the loader's strict pick).
function statuslineLoadOptions(stdinData, effectiveRoot) {
  return {
    stateDir: path.join(effectiveRoot, '_runs', 'os'),
    cwd: effectiveRoot,
    runExpensiveProbes: false,
    skipTranscript: (reactive) => !reactiveNeedsTranscript(reactive),
    sessionId: stdinData && typeof stdinData.session_id === 'string' ? stdinData.session_id : '',
  };
}

// --- CLI Entry ---
if (require.main === module) {
  const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');
  const PROJECT_ROOT = resolveProjectRoot({
    envProjectDir: process.env.CLAUDE_PROJECT_DIR,
    fallbackRoot: PLUGIN_ROOT,
  });

  // Parse --mode, --max-rows, and --zone args
  const args = process.argv.slice(2);
  let mode = 'full';
  let maxRows = 8;
  let zoneArg = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--mode=')) {
      mode = args[i].split('=')[1];
    } else if (args[i] === '--mode' && i + 1 < args.length) {
      mode = args[++i];
    } else if (args[i].startsWith('--max-rows=')) {
      maxRows = parseInt(args[i].split('=')[1], 10) || 8;
    } else if (args[i] === '--max-rows' && i + 1 < args.length) {
      maxRows = parseInt(args[++i], 10) || 8;
    } else if (args[i].startsWith('--zone=')) {
      zoneArg = args[i].split('=')[1];
    } else if (args[i] === '--zone' && i + 1 < args.length) {
      zoneArg = args[++i];
    }
  }

  // Read JSON from stdin (already read synchronously by the statusline fast
  // path when it ran; otherwise streamed).
  const handleInput = (input) => {
      let stdinData = null;
      try {
        if (input && input.trim()) stdinData = JSON.parse(input);
      } catch {
        // Empty or invalid stdin — fall through with no data
      }

      // Prefer the harness-provided project dir (stdin cwd / workspace.project_dir)
      // over the __dirname fallback, which resolves into the plugin cache dir for
      // cache installs (yielding a 'turd-box' repo label + missing _runs/os state).
      // A real CLAUDE_PROJECT_DIR env var, if the harness sets one, still wins.
      const effectiveRoot = resolveProjectRoot({
        envProjectDir: process.env.CLAUDE_PROJECT_DIR,
        workspaceProjectDir: stdinData && stdinData.workspace && stdinData.workspace.project_dir,
        stdinCwd: stdinData && stdinData.cwd,
        fallbackRoot: PROJECT_ROOT,
      });

      let rawState;
      if (mode === 'statusline') {
        // Statusline mode: load disk state without override, then apply harness merge
        rawState = loadHudData(statuslineLoadOptions(stdinData, effectiveRoot));
        if (stdinData) mergeHarnessStdin(rawState, stdinData);
        // S595 per-instance isolation (operator ruling S594): a statusline
        // speaks only for its own session — suppress foreign-session OS state
        // (boot/meta/rig singletons) instead of rendering or labeling it.
        // Statusline mode only; fleet/full modes keep foreign visibility.
        applySessionIsolation(rawState, {
          stateDir: require('node:path').join(effectiveRoot, '_runs', 'os'),
          liveSessionId: stdinData && stdinData.session_id,
          stdin: stdinData,
        });
        // Role badge (S788): GO_CLAUDE_ROLE from the go-claude launcher, the stdin
        // session_name (session.sessionName, set by mergeHarnessStdin above) as
        // fallback, the og seat from its READY receipt, colors from
        // .4ge/config.json hud.roleBadge. Any failure leaves the row unbadged.
        try {
          if (!rawState.session || typeof rawState.session !== 'object') rawState.session = {};
          rawState.session.roleBadge = require('./role-badge.cjs').resolveRoleBadge({
            projectRoot: effectiveRoot,
            sessionId: stdinData && stdinData.session_id,
            sessionName: rawState.session.sessionName,
            envRole: process.env.GO_CLAUDE_ROLE,
          });
        } catch { /* no badge */ }
      } else {
        // Other modes: generic shallow merge (stdin as state override)
        rawState = loadHudData({
          stateDir: require('node:path').join(effectiveRoot, '_runs', 'os'),
          cwd: effectiveRoot,
          runExpensiveProbes: mode === 'full',
          stdinOverride: stdinData,
          // The live session picks the transcript; no stdin id keeps the meta session pick.
          sessionId: stdinData && typeof stdinData.session_id === 'string' ? stdinData.session_id : undefined,
        });
      }

      // Anchor uptime + tool-count to THIS session (live CC session_id), not the
      // process boot. booted_at and tool_count_running both survive across
      // conversations in a long-lived terminal (S465 bug: a 15.8h-open terminal
      // showed 947m / ⊥ 2360). resolveSessionUptime resets on session_id change;
      // returns null with no live session_id, leaving the boot-time fallback.
      {
        const sess = resolveSessionUptime({
          stateDir: require('node:path').join(effectiveRoot, '_runs', 'os'),
          sessionId: rawState.session && rawState.session.id,
          toolCountRunning: rawState.session && rawState.session.toolCount,
        });
        if (sess) {
          rawState.session.uptime = sess.uptimeMs;
          if (sess.sessionToolCount !== null) rawState.session.toolCount = sess.sessionToolCount;
        }
      }

      // Statusline `⊥`: this session's tool_use blocks, counted incrementally
      // from its own transcript (stdin transcript_path). It replaces the
      // session-meta counter above, whose owner is whichever session booted
      // last (operator report 2026-09-28). An unknown count renders nothing:
      // never another session's figure, never a stand-in 0. The same pass
      // totals the calls' deliverable lines for Σ (estimator E2).
      if (mode === 'statusline' && stdinData) {
        let counted;
        try {
          counted = countSessionToolUses({
            transcriptPath: stdinData.transcript_path,
            sessionId: stdinData.session_id,
            stateDir: require('node:path').join(effectiveRoot, '_runs', 'os'),
          });
        } catch { counted = null; }
        rawState.session.toolCount = counted ? counted.count : 0;
        rawState.session.deliverableLines = counted ? counted.lines : 0;
      }

      if (zoneArg) {
        rawState.context = Object.assign({}, rawState.context, { zone: zoneArg });
      }
      const output = renderByMode(rawState, mode, maxRows);
      process.stdout.write(output);
      if (mode === 'statusline' && STATUSLINE_CACHE) {
        const fresh = STATUSLINE_CACHE.parseStdin(input);
        if (fresh) STATUSLINE_CACHE.store(fresh, output, { dir: statuslineCacheDir(), extra: statuslineCacheExtra(args) });
      }
      if (STATUSLINE_LOCK) STATUSLINE_LOCK.release();
  };

  if (PREREAD_STDIN !== null) {
    handleInput(PREREAD_STDIN);
  } else if (!process.stdin.isTTY) {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => handleInput(chunks.join('')));
  } else {
    // No stdin — assemble raw state from disk
    const rawState = loadHudData({
      stateDir: require('node:path').join(PROJECT_ROOT, '_runs', 'os'),
      cwd: PROJECT_ROOT,
      runExpensiveProbes: mode === 'full',
    });
    {
      const sess = resolveSessionUptime({
        stateDir: require('node:path').join(PROJECT_ROOT, '_runs', 'os'),
        sessionId: rawState.session && rawState.session.id,
        toolCountRunning: rawState.session && rawState.session.toolCount,
      });
      if (sess) {
        rawState.session.uptime = sess.uptimeMs;
        if (sess.sessionToolCount !== null) rawState.session.toolCount = sess.sessionToolCount;
      }
    }
    if (zoneArg) {
      rawState.context = Object.assign({}, rawState.context, { zone: zoneArg });
    }
    const output = renderByMode(rawState, mode, maxRows);
    process.stdout.write(output);
  }
}

module.exports = {
  renderFull,
  renderStrip,
  renderZone,
  renderCompact,
  renderStatusLine,
  renderSubstrate,
  renderByMode,
  resolveProjectRoot,
  statuslineLoadOptions,
  ZONE_CATALOG,
  getZoneEntry,
  getCompositeZoneEntries,
  getReactiveStatuslineZoneEntries,
  renderReactiveStatuslineRows,
  renderAnomalyStatuslineRows,
  renderCompactStatuslineRows,
  renderBoardStatuslineRows,
  MODEL_FACE,
  resolveModelFace,
  resolveCompanionFace,
  COMPACT_FACES,
};
