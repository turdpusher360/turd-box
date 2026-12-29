'use strict';

/**
 * agy-ux-core.cjs
 *
 * Shared pure-Node normalization core for `agy-statusline-forge.cjs` and
 * `agy-title-forge.cjs`. Guarantees a single interpretation of agent state,
 * model/provider pool classification, quota bottlenecks and reset anchors,
 * lane/branch identity, PII scrubbing, and Unicode terminal-cell measurement.
 *
 * Strict runtime invariants:
 *   - Zero external dependencies (Node built-ins `crypto`, `fs`, and `path` only).
 *   - Zero filesystem writes, zero child-process spawns, zero network calls.
 *   - Direct `.git/HEAD` resolution (~0.2 ms) when `vcs.branch` is absent.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PII_KEY_RE = /^(?:user_?|account_?)?email$|^plan(?:[\s_-]?tier)?$|^subscription(?:[\s_-]?tier)?$|email|plan[\s_-]?tier|subscription[\s_-]?tier/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const THIRD_PARTY_RE = /(?:^|[\s._/(-])(?:claude|opus|sonnet|haiku|fable|mythos|gpt|o1|o3|o4)(?:$|[\s._/)-])/i;
const COMBINING_PROP_RE = /^(?:\p{Mn}|\p{Me}|\p{Cf})$/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

function isCombiningOrZero(ch) {
  if (!ch) return false;
  if (COMBINING_PROP_RE.test(ch)) return true;
  const cp = ch.codePointAt(0);
  return (
    (cp >= 0x1160 && cp <= 0x11FF) ||
    (cp >= 0x200B && cp <= 0x200F) ||
    (cp >= 0xFE00 && cp <= 0xFE0F)
  );
}

const graphemeSegmenter = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
  ? new Intl.Segmenter('en', { granularity: 'grapheme' })
  : null;

function cleanStr(v) {
  return typeof v === 'string' ? v.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim() : '';
}

function stripAnsi(str) {
  return String(str || '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

function isEastAsianWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115F) ||
    cp === 0x2329 || cp === 0x232A ||
    (cp >= 0x2E80 && cp <= 0x303E) ||
    (cp >= 0x3040 && cp <= 0xA4CF) ||
    (cp >= 0xAC00 && cp <= 0xD7A3) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0xFE10 && cp <= 0xFE19) ||
    (cp >= 0xFE30 && cp <= 0xFE6F) ||
    (cp >= 0xFF00 && cp <= 0xFF60) ||
    (cp >= 0xFFE0 && cp <= 0xFFE6) ||
    (cp >= 0x20000 && cp <= 0x3FFFD)
  );
}

function graphemeWidth(seg) {
  if (!seg) return 0;
  const firstCp = seg.codePointAt(0);
  if (firstCp <= 0x1F || (firstCp >= 0x7F && firstCp <= 0x9F)) return 0;
  if (seg.length === 1 && isCombiningOrZero(seg)) return 0;
  if (seg.includes('\uFE0F') || seg.includes('\u200D')) return 2;
  if (firstCp >= 0x1F000 && EXTENDED_PICTOGRAPHIC_RE.test(seg)) return 2;
  if (isEastAsianWide(firstCp)) return 2;
  let hasSpacing = false;
  for (const ch of seg) {
    if (!isCombiningOrZero(ch)) {
      hasSpacing = true;
      break;
    }
  }
  return hasSpacing ? 1 : 0;
}

function splitGraphemes(str) {
  if (!str) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(str), (s) => s.segment);
  }
  return Array.from(str);
}

function cellWidth(str) {
  const plain = stripAnsi(str);
  let total = 0;
  for (const g of splitGraphemes(plain)) {
    total += graphemeWidth(g);
  }
  return total;
}

function truncateCells(str, maxCells, ascii = false) {
  const plain = stripAnsi(str);
  if (cellWidth(plain) <= maxCells) return plain;
  const ell = ascii ? '..' : '…';
  const ellWidth = cellWidth(ell);
  if (maxCells <= ellWidth) {
    let out = '';
    let w = 0;
    for (const g of splitGraphemes(plain)) {
      const gw = graphemeWidth(g);
      if (w + gw > maxCells) break;
      out += g;
      w += gw;
    }
    return out;
  }
  const budget = maxCells - ellWidth;
  let out = '';
  let w = 0;
  for (const g of splitGraphemes(plain)) {
    const gw = graphemeWidth(g);
    if (w + gw > budget) break;
    out += g;
    w += gw;
  }
  out = out.replace(/[-_/\s]+$/, '');
  return out + ell;
}

function scrubPayload(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((v) => scrubPayload(v, seen)).filter((v) => v !== undefined);
    }
    const out = {};
    for (const k of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(k) || PII_KEY_RE.test(k.trim())) continue;
      const v = scrubPayload(value[k], seen);
      if (v !== undefined) out[k] = v;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function resolveWorkspaceDir(clean) {
  return (
    (clean.workspace && typeof clean.workspace === 'object' && (cleanStr(clean.workspace.current_dir) || cleanStr(clean.workspace.project_dir))) ||
    (typeof clean.workspace === 'string' ? cleanStr(clean.workspace) : '') ||
    cleanStr(clean.cwd) ||
    ''
  );
}

function readGitBranchFast(dir) {
  if (!dir || typeof dir !== 'string') return '';
  try {
    let cur = dir;
    for (let depth = 0; depth < 6; depth++) {
      const dotGit = path.join(cur, '.git');
      if (fs.existsSync(dotGit)) {
        const st = fs.statSync(dotGit);
        let headPath = '';
        if (st.isDirectory()) {
          headPath = path.join(dotGit, 'HEAD');
        } else if (st.isFile()) {
          const line = fs.readFileSync(dotGit, 'utf8').trim();
          const m = /^gitdir:\s*(.+)$/i.exec(line);
          if (m) {
            const gitDir = path.isAbsolute(m[1]) ? m[1] : path.resolve(cur, m[1]);
            headPath = path.join(gitDir, 'HEAD');
          }
        }
        if (headPath && fs.existsSync(headPath)) {
          const head = fs.readFileSync(headPath, 'utf8').trim();
          const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
          if (ref) return cleanStr(ref[1]);
          if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
        }
        return '';
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    return '';
  }
  return '';
}

function takePrefixCells(str, maxCells) {
  const plain = stripAnsi(str);
  if (maxCells <= 0) return '';
  let out = '';
  let w = 0;
  for (const g of splitGraphemes(plain)) {
    const gw = graphemeWidth(g);
    if (w + gw > maxCells) break;
    out += g;
    w += gw;
  }
  return out.replace(/[-_/\s]+$/, '');
}

function compactWorkspacePrefix(wsBase) {
  const cleanBase = cleanStr(wsBase);
  if (!cleanBase) return 'ws';
  if (cellWidth(cleanBase) <= 6) return cleanBase;
  const tokens = cleanBase.split(/[-_\s]+/).filter(Boolean);
  if (tokens.length >= 2 && tokens.every((t) => /^[A-Za-z0-9]/.test(t))) {
    return tokens.slice(0, 4).map((t) => t[0].toUpperCase()).join('');
  }
  return takePrefixCells(cleanBase, 4) || 'ws';
}

/**
 * Shared lane/session identity resolver used by both title and statusLine.
 *   1. Explicit seat env (`GO_AGY_ROLE` / `FORGE_LANE_ID`) -> as-is.
 *   2. Unambiguous worktree lane (`agy-785`, `lane-745`, etc.) -> as-is.
 *   3. Ordinary shared workspace with `conversation_id` (or `session_id` fallback)
 *      -> compact prefix + deterministic 4-hex SHA-256 tag (never exposes full ID).
 *   4. Ordinary workspace with no ID yet -> neutral workspace name (never invents a lane number).
 */
function extractLaneIdentity(wsDir, clean = {}, env = process.env) {
  const dir = cleanStr(wsDir);
  const explicitSeat = cleanStr(env.GO_AGY_ROLE || env.FORGE_LANE_ID);
  if (explicitSeat) {
    return { label: explicitSeat, prefix: explicitSeat, tag: '', isExplicit: true };
  }
  const base = dir ? path.basename(dir) : '';
  const wtMatch =
    /(?:^|[/\\])\.worktrees[/\\]((?:agy|lane|cx|lead|og)-[A-Za-z0-9]+)/i.exec(dir) ||
    /^((?:agy|lane|cx|lead|og)-\d+)/i.exec(base);
  if (wtMatch) {
    return { label: wtMatch[1], prefix: wtMatch[1], tag: '', isExplicit: true };
  }

  const rawId = clean && typeof clean === 'object'
    ? (cleanStr(clean.conversation_id) || cleanStr(clean.session_id))
    : '';
  if (!rawId) {
    const fallback = base || 'agy';
    return { label: fallback, prefix: fallback, tag: '', isExplicit: false };
  }

  const tag = crypto.createHash('sha256').update(rawId).digest('hex').slice(0, 4);
  const prefix = compactWorkspacePrefix(base || 'ws');
  return { label: `${prefix}-${tag}`, prefix, tag, isExplicit: false };
}

function formatLaneIdentity(info, maxCells, ascii = false) {
  if (!info || !info.label) return '';
  if (!info.tag) return truncateCells(info.label, maxCells, ascii);
  if (cellWidth(info.label) <= maxCells) return info.label;
  const suffix = `-${info.tag}`;
  const suffixWidth = cellWidth(suffix);
  if (maxCells <= suffixWidth + 1) {
    return truncateCells(info.tag, maxCells, ascii);
  }
  const shortPrefix = takePrefixCells(info.prefix, maxCells - suffixWidth);
  return shortPrefix ? `${shortPrefix}${suffix}` : truncateCells(info.tag, maxCells, ascii);
}

function extractLane(wsDir, env = process.env, clean = {}) {
  return extractLaneIdentity(wsDir, clean, env).label;
}

/**
 * Single truthful state taxonomy shared by title and statusLine.
 *   - `error`                             -> ERR  (highest)
 *   - `tool_confirmation_pending === true`-> WAIT (actual approval required)
 *   - `reviewing` (no confirm)            -> REV  (review state, NOT approval)
 *   - `working|tool_use|running|thinking` -> RUN
 *   - `authenticating|initializing`       -> INIT (model/quota unsettled)
 *   - `idle`                              -> IDLE (neutral; NEVER a success checkmark)
 *   - absent/unknown                      -> UNK  (honest unknown)
 */
function resolveAgentState(clean, ascii = false) {
  const raw = cleanStr(clean.agent_state).toLowerCase();
  const pendingApproval = clean.tool_confirmation_pending === true;
  if (raw === 'error') {
    return { kind: 'err', role: 'err', text: ascii ? '[ERR]' : '✖ ERR', titleTag: '[ERR]' };
  }
  if (pendingApproval) {
    return { kind: 'wait', role: 'wait', text: ascii ? '[WAIT]' : '▲ WAIT', titleTag: '[WAIT]' };
  }
  if (raw === 'reviewing') {
    return { kind: 'rev', role: 'branch', text: ascii ? '[REV]' : '◈ REV', titleTag: '[REV]' };
  }
  if (raw === 'working' || raw === 'tool_use' || raw === 'running' || raw === 'thinking') {
    return { kind: 'run', role: 'run', text: ascii ? '[RUN]' : '● RUN', titleTag: '[RUN]' };
  }
  if (raw === 'authenticating' || raw === 'initializing') {
    return { kind: 'init', role: 'init', text: ascii ? '[INIT]' : '◌ INIT', titleTag: '[INIT]' };
  }
  if (raw === 'idle') {
    return { kind: 'idle', role: 'ok', text: ascii ? '[IDLE]' : '○ IDLE', titleTag: '[IDLE]' };
  }
  return { kind: 'unk', role: 'init', text: ascii ? '[?]' : '? UNK', titleTag: '[?]' };
}

function normalizeModel(modelObj, isStartupAuth, compact = false, ascii = false) {
  if (!modelObj) return { text: '', is3p: false };
  const rawDisplay = typeof modelObj === 'string' ? cleanStr(modelObj) : cleanStr(modelObj.display_name);
  const rawId = typeof modelObj === 'object' ? cleanStr(modelObj.id) : rawDisplay;
  const combined = `${rawId} ${rawDisplay}`.trim();
  if (!combined) return { text: '', is3p: false };

  // Classify provider across BOTH id and display_name so title/footer never diverge
  const is3p = THIRD_PARTY_RE.test(rawId) || THIRD_PARTY_RE.test(rawDisplay);

  const effRaw = typeof modelObj === 'object' ? cleanStr(modelObj.effort).toLowerCase() : '';
  const effMap = { low: 'l', medium: 'm', high: 'h', xhigh: 'xh', max: 'max', ultra: 'u' };
  let eff = effMap[effRaw] || '';
  if (!eff) {
    const mEff = /\((low|medium|high|xhigh|max|ultra)\)/i.exec(rawDisplay || rawId)
      || /-(low|medium|high|xhigh|max|ultra)$/i.exec(rawId);
    if (mEff) eff = effMap[mEff[1].toLowerCase()] || '';
  }

  const label = (rawDisplay || rawId).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  let shortName;
  if (/orchestrator.*neon/i.test(combined)) shortName = compact ? 'O-N' : 'Orch-N';
  else if (/orchestrator.*argon/i.test(combined)) shortName = compact ? 'O-A' : 'Orch-A';
  else if (/orchestrator/i.test(combined)) shortName = compact ? 'O-C' : 'Orch-C';
  else if (/neon/i.test(combined)) shortName = compact ? 'N' : 'Neon';
  else if (/carbon/i.test(combined)) shortName = compact ? 'C' : 'Carbon';
  else if (/hydrogen/i.test(combined)) shortName = compact ? 'H' : 'Hydro';
  else if (/argon/i.test(combined)) shortName = compact ? 'A' : 'Argon';
  else if (/opus/i.test(combined)) shortName = compact ? 'Op' : 'Opus';
  else if (/sonnet/i.test(combined)) shortName = compact ? 'S' : 'Sonnet';
  else if (/haiku/i.test(combined)) shortName = compact ? 'Hk' : 'Haiku';
  else if (/gpt/i.test(combined)) shortName = compact ? 'GPT' : truncateCells(label.replace(/^gpt-/i, 'GPT-'), 9, ascii);
  else shortName = truncateCells(label, compact ? 4 : 10, ascii);

  const joiner = ascii ? '-' : '·';
  // R12 honesty: `?` during startup auth (may still be default before --model); `*` = selected only
  const r12 = isStartupAuth ? '?' : '*';
  const text = eff ? `${shortName}${joiner}${eff}${r12}` : `${shortName}${r12}`;
  return { text, is3p };
}

function formatResetAnchor(isoStr, tzOverride, includeDate = false) {
  if (!isoStr || typeof isoStr !== 'string') return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  try {
    if (includeDate) {
      const fmt = new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: tzOverride || process.env.TZ || undefined,
      });
      return `@${fmt.format(d).replace(/\s+/g, '')}`;
    }
    const fmt = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: tzOverride || process.env.TZ || undefined,
    });
    return `@${fmt.format(d)}`;
  } catch {
    return includeDate ? `@${isoStr.slice(5, 10)}` : `@${isoStr.slice(11, 16)}Z`;
  }
}

function readBucket(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (b.disabled === true) return null;
  if (typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)) {
    return {
      kind: 'pct',
      rem: Math.max(0, Math.min(100, Math.round(b.remaining_fraction * 100))),
      resetTime: cleanStr(b.reset_time),
    };
  }
  if (typeof b.remaining_amount === 'number' && Number.isFinite(b.remaining_amount)) {
    return {
      kind: 'count',
      rem: Math.max(0, Math.round(b.remaining_amount)),
      resetTime: cleanStr(b.reset_time),
    };
  }
  return null;
}

/**
 * Extract pool-scoped quota and limiting-window reset anchor.
 *
 * Invariants:
 *   - Never compares raw numbers across unlike units (`count` vs `pct`).
 *   - Known constrained percentages (`low5`/`low7`) take precedence over non-zero counts.
 *   - Exact zero (`0%` or `0rem`) is treated as critical/exhausted.
 *   - Reset anchor strictly agrees with the limiting window; when the limiting
 *     window lacks `reset_time`, the anchor is omitted rather than borrowing
 *     the non-limiting window's reset.
 */
function extractQuota(clean, is3p, tzOverride) {
  const q = (clean.quota && typeof clean.quota === 'object' && !Array.isArray(clean.quota)) ? clean.quota : null;
  if (!q) return null;
  const pool = is3p ? '3P' : 'G';
  const b5 = readBucket(q[is3p ? '3p-5h' : 'gemini-5h']);
  const b7 = readBucket(q[is3p ? '3p-weekly' : 'gemini-weekly']);
  if (!b5 && !b7) return null;

  const low5 = Boolean(b5 && ((b5.kind === 'pct' && b5.rem <= 20) || (b5.kind === 'count' && b5.rem === 0)));
  const crit5 = Boolean(b5 && ((b5.kind === 'pct' && b5.rem <= 10) || (b5.kind === 'count' && b5.rem === 0)));
  const low7 = Boolean(b7 && ((b7.kind === 'pct' && b7.rem <= 15) || (b7.kind === 'count' && b7.rem === 0)));
  const crit7 = Boolean(b7 && ((b7.kind === 'pct' && b7.rem <= 10) || (b7.kind === 'count' && b7.rem === 0)));
  const anyLow = low5 || low7;
  const anyCrit = crit5 || crit7;

  let bottleneck = '5h';
  if (!b5 && b7) {
    bottleneck = '7d';
  } else if (b5 && !b7) {
    bottleneck = '5h';
  } else if (b5 && b7) {
    const zero5 = b5.rem === 0;
    const zero7 = b7.rem === 0;
    if (zero5 && zero7) {
      bottleneck = 'both';
    } else if (zero7) {
      bottleneck = '7d';
    } else if (zero5) {
      bottleneck = '5h';
    } else if (b5.kind === 'pct' && b7.kind === 'pct') {
      if (low7 && low5) {
        if (b7.rem < b5.rem) bottleneck = '7d';
        else if (b5.rem < b7.rem) bottleneck = '5h';
        else bottleneck = 'both';
      } else if (low7) {
        bottleneck = '7d';
      } else if (low5) {
        bottleneck = '5h';
      } else {
        bottleneck = '5h';
      }
    } else if (b5.kind !== b7.kind) {
      if (b7.kind === 'pct' && low7) bottleneck = '7d';
      else if (b5.kind === 'pct' && low5) bottleneck = '5h';
      else bottleneck = '5h';
    } else {
      bottleneck = '5h';
    }
  }

  const reset5 = formatResetAnchor(b5 && b5.resetTime, tzOverride, false);
  const reset7 = formatResetAnchor(b7 && b7.resetTime, tzOverride, true);

  let anchor;
  if (bottleneck === 'both') {
    const parts = [];
    if (reset5) parts.push(`5h${reset5}`);
    if (reset7) parts.push(`w${reset7}`);
    anchor = parts.join('/');
  } else if (bottleneck === '7d') {
    anchor = reset7 ? `w${reset7}` : '';
  } else {
    const needsExplicit5hLabel = Boolean(
      b5 && b7 && (low7 || b5.kind !== b7.kind || (b5.kind === 'count' && b5.rem === 0))
    );
    anchor = reset5 ? (needsExplicit5hLabel ? `5h${reset5}` : reset5) : '';
  }

  return { pool, b5, b7, low5, crit5, low7, crit7, anyLow, anyCrit, bottleneck, anchor };
}

function formatTokensShort(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
  if (n >= 900000) return `${(n / 1048576).toFixed(n >= 1000000 && n % 1048576 < 50000 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return `${Math.round(n)}`;
}

module.exports = {
  cleanStr,
  stripAnsi,
  cellWidth,
  truncateCells,
  scrubPayload,
  resolveWorkspaceDir,
  readGitBranchFast,
  extractLane,
  extractLaneIdentity,
  formatLaneIdentity,
  resolveAgentState,
  normalizeModel,
  extractQuota,
  formatTokensShort,
};
