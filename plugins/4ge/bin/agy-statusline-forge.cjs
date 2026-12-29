#!/usr/bin/env node
'use strict';

/**
 * agy-statusline-forge.cjs
 *
 * Standalone Antigravity CLI (`agy` 1.5.30+) Forge statusLine renderer.
 * Designed for Treatment C (Hybrid): native prompt divider carries `ctx N%`,
 * this script renders one compact/responsive replacement footer without
 * touching `hud-gemini-adapter.cjs`, Claude companion/session state, or `git`.
 *
 * Monotonic widening invariant:
 *   Upgrades are applied in a fixed, width-independent priority prefix order
 *   (stopping at the first step that exceeds `terminal_width - 1`). Widening
 *   the terminal never evicts an already-visible critical signal to expand
 *   lower-priority details.
 */

const fs = require('node:fs');
const {
  cleanStr,
  stripAnsi,
  cellWidth,
  truncateCells,
  scrubPayload,
  resolveWorkspaceDir,
  readGitBranchFast,
  extractLaneIdentity,
  formatLaneIdentity,
  resolveAgentState,
  normalizeModel,
  extractQuota,
  formatTokensShort,
} = require('./agy-ux-core.cjs');

const RESET = '\x1b[0m';

const PALETTES = {
  truecolor: {
    run: '\x1b[38;2;122;162;247m',       // Tokyo Night steel-blue
    wait: '\x1b[1;38;2;224;175;104m',    // Bold Forge amber (approval required)
    err: '\x1b[1;38;2;247;118;142m',     // Bold Forge coral-red
    ok: '\x1b[38;2;158;206;106m',        // Neutral calm sage (IDLE)
    init: '\x1b[38;2;120;124;153m',      // Muted slate (INIT / UNK)
    lane: '\x1b[1;38;2;192;202;245m',    // Bright frost-cream
    branch: '\x1b[38;2;125;207;255m',    // Cyan accent (branch / REV)
    mode: '\x1b[38;2;224;175;104m',      // Warm amber for non-default safety mode/sandbox
    model: '\x1b[38;2;187;154;247m',     // Soft violet
    warn: '\x1b[38;2;224;175;104m',      // Amber
    danger: '\x1b[1;38;2;247;118;142m',  // Bold coral
    text: '\x1b[38;2;169;177;214m',      // Body text
    muted: '\x1b[38;2;86;95;137m',       // Divider / secondary meta
    reset: RESET,
  },
  '256': {
    run: '\x1b[38;5;111m',
    wait: '\x1b[1;38;5;215m',
    err: '\x1b[1;38;5;203m',
    ok: '\x1b[38;5;114m',
    init: '\x1b[38;5;244m',
    lane: '\x1b[1;38;5;189m',
    branch: '\x1b[38;5;117m',
    mode: '\x1b[38;5;215m',
    model: '\x1b[38;5;141m',
    warn: '\x1b[38;5;215m',
    danger: '\x1b[1;38;5;203m',
    text: '\x1b[38;5;251m',
    muted: '\x1b[38;5;241m',
    reset: RESET,
  },
  '8': {
    run: '\x1b[34m',
    wait: '\x1b[1;33m',
    err: '\x1b[1;31m',
    ok: '\x1b[32m',
    init: '\x1b[90m',
    lane: '\x1b[1;37m',
    branch: '\x1b[36m',
    mode: '\x1b[33m',
    model: '\x1b[35m',
    warn: '\x1b[33m',
    danger: '\x1b[1;31m',
    text: '\x1b[37m',
    muted: '\x1b[90m',
    reset: RESET,
  },
  plain: {
    run: '', wait: '', err: '', ok: '', init: '', lane: '', branch: '',
    mode: '', model: '', warn: '', danger: '', text: '', muted: '', reset: '',
  },
};

function isNoColor(env = process.env) {
  return Boolean((env.NO_COLOR && env.NO_COLOR !== '') || env.CLICOLOR === '0' || env.TERM === 'dumb')
    && !env.CLICOLOR_FORCE;
}

function isAsciiMode(env = process.env) {
  return env.FORGE_HUD_ASCII === '1' || env.TERM === 'dumb';
}

function resolvePalette(env = process.env) {
  if (isNoColor(env)) return PALETTES.plain;
  if (env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit') return PALETTES.truecolor;
  if ((env.COLORTERM && env.COLORTERM.includes('256')) || (env.TERM && env.TERM.includes('256color'))) return PALETTES['256'];
  return PALETTES['8'];
}

function paint(pal, role, text) {
  if (!text) return '';
  const code = pal[role];
  return code ? `${code}${text}${pal.reset}` : text;
}

function formatBucket(b, suffix, isLow, isCrit, pal) {
  if (!b) return '';
  const bang = isLow ? '!' : '';
  const role = isCrit ? 'danger' : isLow ? 'warn' : 'text';
  if (b.kind === 'count') {
    return paint(pal, role, `${b.rem}rem${bang}`);
  }
  return paint(pal, role, `${b.rem}%${suffix}${bang}`);
}

function formatQuotaChip(quota, expanded, includeReset, pal) {
  if (!quota) return null;
  const poolLabel = paint(pal, quota.anyCrit ? 'danger' : quota.anyLow ? 'warn' : 'text', quota.pool);

  if (!expanded) {
    if (quota.bottleneck === 'both') {
      const ref = quota.b7 || quota.b5;
      const role = quota.anyCrit ? 'danger' : 'warn';
      const val = ref.kind === 'pct' ? `${ref.rem}%L/w!` : `${ref.rem}rem/w!`;
      return `${poolLabel} ${paint(pal, role, val)}`;
    }
    if (quota.bottleneck === '7d' && quota.b7) {
      if (quota.b7.kind === 'count') {
        const role = quota.crit7 ? 'danger' : quota.low7 ? 'warn' : 'text';
        return `${poolLabel} ${paint(pal, role, `${quota.b7.rem}rem-w${quota.low7 ? '!' : ''}`)}`;
      }
      const val = formatBucket(quota.b7, 'w', quota.low7, quota.crit7, pal);
      return `${poolLabel} ${val}`;
    }
    if (quota.b5) {
      const suffix = (quota.b5.kind === 'pct' && quota.low5) ? '5h' : '';
      const val = formatBucket(quota.b5, suffix, quota.low5, quota.crit5, pal);
      return `${poolLabel} ${val}`;
    }
    const val = formatBucket(quota.b7, 'w', quota.low7, quota.crit7, pal);
    return `${poolLabel} ${val}`;
  }

  const parts = [];
  if (quota.b5) parts.push(formatBucket(quota.b5, 'L', quota.low5, quota.crit5, pal));
  if (quota.b7) parts.push(formatBucket(quota.b7, 'w', quota.low7, quota.crit7, pal));
  const slash = paint(pal, 'muted', '/');
  let out = `${poolLabel} ${parts.join(slash)}`;
  if (includeReset && quota.anchor) {
    out += ' ' + paint(pal, 'muted', quota.anchor);
  }
  return out;
}

function formatModeChip(clean, full, pal) {
  const cycleMode = cleanStr(clean.cycle_mode);
  const modeShort = cycleMode === 'accept-edits' ? (full ? 'accept' : 'acc') : cycleMode;
  const sandboxOn = Boolean(clean.sandbox && clean.sandbox.enabled === true);
  const vimMode = clean.vim && cleanStr(clean.vim.mode);
  const vimShort = vimMode ? vimMode.slice(0, 3).toUpperCase() : '';

  const bits = [];
  if (vimShort) bits.push(vimShort);
  if (modeShort && sandboxOn) bits.push(`${modeShort}+SBX`);
  else {
    if (modeShort) bits.push(modeShort);
    if (sandboxOn) bits.push('SBX');
  }
  if (bits.length === 0) return null;
  const text = bits.join(' ');
  const isSafetyProminent = sandboxOn || cycleMode === 'auto' || cycleMode === 'accept-edits' || Boolean(vimShort);
  return {
    plain: text,
    text: paint(pal, isSafetyProminent ? 'mode' : 'muted', text),
    isSafetyProminent,
  };
}

function renderStatusLine(payload, options = {}) {
  const env = options.env || process.env;
  const layout = options.layout || 'hybrid'; // 'hybrid' | 'forge'
  const pal = resolvePalette(env);
  const ascii = isAsciiMode(env);
  const sepWidePlain = ascii ? ' | ' : ' · ';
  const sepWide = paint(pal, 'muted', sepWidePlain);
  const sepCompact = ' ';

  const clean = scrubPayload(payload && typeof payload === 'object' ? payload : {});
  const rawWidth = (typeof clean.terminal_width === 'number' && Number.isFinite(clean.terminal_width) && clean.terminal_width >= 20)
    ? Math.floor(clean.terminal_width)
    : 80;
  // Reserve 1 cell right margin to prevent soft-wrap on narrow emulators
  const budget = Math.max(19, rawWidth - 1);

  const st = resolveAgentState(clean, ascii);
  const wsDir = resolveWorkspaceDir(clean);
  const laneInfo = extractLaneIdentity(wsDir, clean, env);
  const lane = laneInfo.label;
  const laneMinCells = cellWidth(formatLaneIdentity(laneInfo, 5, ascii));
  const laneStdCells = cellWidth(formatLaneIdentity(laneInfo, 8, ascii));
  const laneFullCells = cellWidth(formatLaneIdentity(laneInfo, 18, ascii));
  const vcsBranch = (clean.vcs && typeof clean.vcs === 'object' && cleanStr(clean.vcs.branch))
    || cleanStr(clean.git_branch)
    || readGitBranchFast(wsDir);

  const modelCompact = normalizeModel(clean.model, st.kind === 'init', true, ascii);
  const modelFull = normalizeModel(clean.model, st.kind === 'init', false, ascii);
  const quota = extractQuota(clean, modelFull.is3p, options.tz);
  const modeCompact = formatModeChip(clean, false, pal);
  const modeFull = formatModeChip(clean, true, pal);

  // Context figures (1.5.30+: used_percentage = compaction-aligned; context_window_size = raw capacity)
  const cw = (clean.context_window && typeof clean.context_window === 'object') ? clean.context_window : null;
  const ctxPct = (cw && typeof cw.used_percentage === 'number' && Number.isFinite(cw.used_percentage))
    ? Math.max(0, Math.min(100, Math.round(cw.used_percentage)))
    : null;
  const cwSize = (cw && typeof cw.context_window_size === 'number' && cw.context_window_size > 0)
    ? cw.context_window_size
    : 0;
  const usage = (cw && cw.current_usage && typeof cw.current_usage === 'object') ? cw.current_usage : null;
  const resident = usage
    ? (Number(usage.input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0)
    : 0;

  const runningSubs = Array.isArray(clean.subagents)
    ? clean.subagents.filter((s) => s && cleanStr(s.status).toLowerCase() === 'running').length
    : 0;
  const taskCount = (typeof clean.task_count === 'number' && clean.task_count > 0) ? Math.floor(clean.task_count) : 0;
  const queuedInput = (typeof clean.pending_input_count === 'number' && clean.pending_input_count > 0) ? Math.floor(clean.pending_input_count) : 0;

  const actCompactBits = [];
  if (runningSubs > 0) actCompactBits.push(`${runningSubs}s`);
  if (taskCount > 0) actCompactBits.push(`+${taskCount}t`);
  const actCompact = actCompactBits.join(' ');

  const actFullBits = [];
  if (runningSubs > 0) actFullBits.push(`${runningSubs}sub`);
  if (taskCount > 0) actFullBits.push(`+${taskCount}t`);
  const actFull = actFullBits.join(' ');

  const stateChip = paint(pal, st.role, st.text);
  const modeAtEnd = rawWidth >= 72;

  function materialize(cfg) {
    const segs = [stateChip];

    if (cfg.showLane && lane) {
      let laneStr = paint(pal, 'lane', formatLaneIdentity(laneInfo, cfg.laneCap, ascii));
      if (cfg.showBranch && vcsBranch && vcsBranch !== lane) {
        const trimmedBranch = (laneInfo.isExplicit && vcsBranch.startsWith(`${lane}/`)) ? vcsBranch.slice(lane.length + 1) : vcsBranch;
        const shortBr = truncateCells(trimmedBranch, 20, ascii);
        laneStr += paint(pal, 'muted', ' (') + paint(pal, 'branch', shortBr) + paint(pal, 'muted', ')');
      }
      segs.push(laneStr);
    }

    const modeChip = cfg.showMode ? (cfg.modeFull ? modeFull : modeCompact) : null;
    if (modeChip && !modeAtEnd) {
      segs.push(modeChip.text);
    }

    if (cfg.showModel) {
      const mText = cfg.modelFull ? modelFull.text : modelCompact.text;
      if (mText) segs.push(paint(pal, 'model', mText));
    }

    if (cfg.showCtxForge && ctxPct !== null) {
      const bang = ctxPct >= 80 ? '!' : '';
      const role = ctxPct >= 80 ? 'danger' : ctxPct >= 60 ? 'warn' : 'ok';
      segs.push(paint(pal, role, `ctx ${ctxPct}%${bang}`));
    } else if (cfg.showRawCtx && resident > 0 && cwSize > 0) {
      segs.push(paint(pal, 'muted', `${formatTokensShort(resident)}/${formatTokensShort(cwSize)}`));
    }

    if (cfg.showQuota && quota) {
      const qStr = formatQuotaChip(quota, cfg.quotaExpanded, cfg.quotaReset, pal);
      if (qStr) segs.push(qStr);
    } else if (cfg.showQuotaNa) {
      segs.push(paint(pal, 'muted', ascii ? 'quota:--' : 'quota:—'));
    }

    if (cfg.showQueued && queuedInput > 0) {
      segs.push(paint(pal, 'warn', cfg.queuedFull ? `q:${queuedInput}` : `q${queuedInput}`));
    }

    if (cfg.showActivity) {
      const aStr = cfg.activityFull ? actFull : actCompact;
      if (aStr) segs.push(paint(pal, 'branch', aStr));
    }

    if (modeChip && modeAtEnd) {
      segs.push(modeChip.text);
    }

    return segs.join(cfg.sepWide ? sepWide : sepCompact);
  }

  // Fixed width-independent progressive upgrade chain (prefix commit -> monotonic widening)
  let cfg = {
    sepWide: false,
    showLane: false,
    laneCap: 0,
    showMode: false,
    modeFull: false,
    showQuota: false,
    quotaExpanded: false,
    quotaReset: false,
    showQueued: false,
    queuedFull: false,
    showCtxForge: false,
    showModel: false,
    modelFull: false,
    showActivity: false,
    activityFull: false,
    showQuotaNa: false,
    showBranch: false,
    showRawCtx: false,
  };

  const quotaCompactPlain = quota ? stripAnsi(formatQuotaChip(quota, false, false, pal)) : '';
  const quotaExpandedPlain = quota ? stripAnsi(formatQuotaChip(quota, true, false, pal)) : '';

  const upgrades = [
    // Tier 1: Critical safety, constrained quota, queued input, and compact lane
    () => (modeCompact && modeCompact.isSafetyProminent ? { showMode: true } : null),
    () => (quota && quota.anyLow ? { showQuota: true } : null),
    () => (queuedInput > 0 ? { showQueued: true } : null),
    () => (lane ? { showLane: true, laneCap: 5 } : null),
    () => (lane && laneStdCells > laneMinCells ? { laneCap: 8 } : null),
    // Tier 2: Standard separator spacing once critical core fits
    () => ({ sepWide: true }),
    // Tier 3: Non-critical core signals (compact)
    () => (quota && !cfg.showQuota ? { showQuota: true } : null),
    () => (layout === 'forge' && ctxPct !== null ? { showCtxForge: true } : null),
    () => (modeCompact && !modeCompact.isSafetyProminent ? { showMode: true } : null),
    () => (modelCompact.text ? { showModel: true } : null),
    // Tier 4: Progressive detail expansions
    () => (queuedInput > 0 ? { queuedFull: true } : null),
    () => (quota && quotaExpandedPlain !== quotaCompactPlain ? { quotaExpanded: true } : null),
    () => (actCompact ? { showActivity: true } : null),
    () => (modelFull.text && modelFull.text !== modelCompact.text ? { modelFull: true } : null),
    () => (modeFull && modeCompact && modeFull.plain !== modeCompact.plain ? { modeFull: true } : null),
    () => (quota && quota.anchor ? { quotaExpanded: true, quotaReset: true } : null),
    () => (actFull && actFull !== actCompact ? { activityFull: true } : null),
    () => (lane && laneFullCells > laneStdCells ? { laneCap: 18 } : null),
    () => (!quota && st.kind === 'init' ? { showQuotaNa: true } : null),
    // Tier 5: Wide-terminal-only enrichments (monotone width gate at >= 110)
    () => (rawWidth >= 110 && vcsBranch && vcsBranch !== lane ? { showBranch: true } : null),
    () => (rawWidth >= 110 && layout === 'hybrid' && resident > 0 && cwSize > 0 ? { showRawCtx: true } : null),
  ];

  for (const step of upgrades) {
    const patch = step();
    if (!patch) continue;
    const candidate = { ...cfg, ...patch };
    const rendered = materialize(candidate);
    if (cellWidth(rendered) <= budget) {
      cfg = candidate;
    } else {
      break;
    }
  }

  const out = materialize(cfg);
  if (cellWidth(out) > budget) {
    return truncateCells(stripAnsi(out), budget, ascii);
  }
  return out;
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const layoutArg = args.find((a) => a.startsWith('--layout='));
    const layout = layoutArg ? layoutArg.split('=')[1] : 'hybrid';
    const raw = process.stdin.isTTY ? '{}' : fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    process.stdout.write(renderStatusLine(payload, { layout }) + '\n');
    process.exit(0);
  } catch {
    process.stdout.write('[ERR] agy-hud\n');
    process.exit(0);
  }
}

module.exports = { renderStatusLine, cellWidth, stripAnsi };
