'use strict';
/**
 * usage-screen.cjs — the one-screen usage view behind `usage.cjs screen`.
 *
 * Builds a plain data model from usage-meter entries plus the usage-probe
 * plan state, then renders it as monospace lines. Five parts:
 *   PLAN    plan bars (5h, week, per model) from the probe's cached state,
 *           with an honest "not available: <reason>" for every gap
 *   SCARCE  Fable + Mythos share of the week against the 50% weekly cap
 *   RUNWAY  when the 5h window and the week run out at the current burn
 *   WHO     where the week went: by role, by account, by model
 *   DAYS    per-day sparkline for the week and one stacked bar by model
 *
 * Every local number is an ESTIMATE at list prices (model-pricing.json).
 * Plan percentages come only from the probe state; nothing here calls the
 * usage API or reads credentials.
 *
 * Colour is opt-in (`color: true`): plain output carries no escape bytes.
 * No console output: callers write the returned lines.
 */

const fs = require('node:fs');
const path = require('node:path');
const meter = require('./usage-meter.cjs');

const HOUR_MS = meter.HOUR_MS;
const DAY_MS = meter.DAY_MS;
const WEEK_MS = 7 * DAY_MS;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const BLOCK_LOOKBACK_MS = 30 * HOUR_MS; // same lookback the gate uses for the active block
// AGENTS.md › Model Routing: the scarce tier (Fable 5.2, Mythos 5.2) is capped
// at 50% of weekly usage. The bar turns amber from 80% of the cap.
const SCARCE_CAP_PCT = 50;
const SCARCE_WARN_PCT = 40;
const SCARCE_MODEL_RE = /^claude-(fable|mythos)(-|$)/;
// The account split is shown only when nearly all of the week's estimated
// cost sits in sessions that carry exactly one account marker.
const ACCOUNT_COVERAGE_MIN = 0.99;
const ACCOUNT_LABELS_MAX_BYTES = 16 * 1024;
const ACCOUNT_LABEL_KEY_RE = /^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
// The probe reports plan use as a percentage (whole numbers in practice). Below
// this, one point of rounding moves a runway projection by 20% or more, so the
// projection is marked low-confidence instead of shown as a verdict.
const RUNWAY_MIN_PLAN_PCT = 5;
const GIT_FILE_MAX_BYTES = 4096;
const MAX_WALK_UP = 8;

// Palette: docs/hud/status-board.md (RGB).
const RGB = {
  ok: [126, 198, 130],
  warn: [229, 192, 123],
  bad: [230, 110, 120],
  info: [97, 175, 239],
  dim: [150, 160, 175],
  frame: [95, 102, 115],
  text: [215, 220, 228],
};
const SERIES_RGB = [
  [97, 175, 239], [180, 140, 230], [126, 198, 130], [229, 192, 123],
  [110, 200, 210], [230, 110, 120], [200, 160, 110], [150, 160, 175],
];
// Plain-mode stacked bars tell segments apart by glyph instead of colour.
const SERIES_GLYPH = ['█', '▓', '▒', '░', '▞', '▚', '▤', '▥'];
const SPARK = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function usd(n) {
  return n == null || !Number.isFinite(n) ? null : Math.round(n * 1e6) / 1e6;
}

function pct1(n) {
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function hhmm(ms) {
  return `${new Date(ms).toISOString().slice(11, 16)}Z`;
}

function mmddhhmm(ms) {
  const s = new Date(ms).toISOString();
  return `${s.slice(5, 10)} ${s.slice(11, 16)}Z`;
}

/** Same-day reset shows HH:MMZ; a later day adds MM-DD. */
function stamp(ms, now) {
  return new Date(ms).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)
    ? hhmm(ms) : mmddhhmm(ms);
}

function rel(ms) {
  const v = Math.max(0, ms);
  if (v < HOUR_MS) return `${Math.ceil(v / 60000)}m`;
  if (v < DAY_MS) {
    const h = Math.floor(v / HOUR_MS);
    const m = Math.floor((v % HOUR_MS) / 60000);
    return `${h}h${String(m).padStart(2, '0')}m`;
  }
  return `${Number((v / DAY_MS).toFixed(1))}d`;
}

function safeCwd() {
  try {
    return process.cwd();
  } catch {
    return null; // deleted cwd: no project fallback, never a throw
  }
}

function readSmallFile(p, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    while (n < buf.length) {
      const c = fs.readSync(fd, buf, n, buf.length - n, null);
      if (c === 0) break;
      n += c;
    }
    return n > maxBytes ? null : buf.toString('utf8', 0, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best-effort */ }
    }
  }
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Plan state location (worktree aware)
// ---------------------------------------------------------------------------

/**
 * Main-checkout root for a linked git worktree, or null. Reads the `.git`
 * FILE's `gitdir:` line and that gitdir's `commondir` with plain fs (no git
 * spawn). A directory `.git` means a main checkout: no fallback.
 */
function mainCheckoutRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < MAX_WALK_UP && dir; i++) {
    const dotGit = path.join(dir, '.git');
    let st;
    try { st = fs.lstatSync(dotGit); } catch { st = null; }
    if (st && st.isDirectory()) return null;
    if (st && st.isFile()) {
      const text = readSmallFile(dotGit, GIT_FILE_MAX_BYTES);
      const m = text && /^gitdir:\s*(.+?)\s*$/m.exec(text);
      if (!m) return null;
      const gitdir = path.resolve(dir, m[1]);
      const common = readSmallFile(path.join(gitdir, 'commondir'), GIT_FILE_MAX_BYTES);
      if (!common || !common.trim()) return null;
      const commonDir = path.resolve(gitdir, common.trim());
      return path.basename(commonDir) === '.git' ? path.dirname(commonDir) : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Where the screen reads plan state. Order: --state, FORGE_USAGE_STATE,
 * <CLAUDE_PROJECT_DIR or cwd>/_runs/os/usage-state.json, then (only when that
 * file is absent and the project is a linked worktree) the main checkout's
 * copy, because the usage-probe Stop hook writes into the checkout it runs in.
 */
function resolveScreenStatePath(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  if (o.statePath != null) return { path: o.statePath, source: 'flag' };
  if (env.FORGE_USAGE_STATE) return { path: env.FORGE_USAGE_STATE, source: 'env' };
  const projectDir = env.CLAUDE_PROJECT_DIR || (o.cwd !== undefined ? o.cwd : safeCwd());
  if (!projectDir) return { path: null, source: 'none' };
  const primary = path.join(projectDir, '_runs', 'os', 'usage-state.json');
  if (isRegularFile(primary)) return { path: primary, source: 'project' };
  const main = mainCheckoutRoot(projectDir);
  if (main && path.resolve(main) !== path.resolve(projectDir)) {
    const fallback = path.join(main, '_runs', 'os', 'usage-state.json');
    if (isRegularFile(fallback)) return { path: fallback, source: 'main-checkout' };
  }
  return { path: primary, source: 'project' };
}

function readScreenPlan(opts) {
  const o = opts || {};
  const where = resolveScreenStatePath(o);
  const plan = where.path
    ? meter.readPlanUsage({ statePath: where.path, env: o.env || process.env, now: o.now })
    : { available: false, plan: null, fiveHour: null, sevenDay: null, updatedAt: null, ageMs: null, stale: false, error: 'no project directory' };
  return { plan, statePath: where.path, stateSource: where.source };
}

// ---------------------------------------------------------------------------
// Account labels (optional, untracked, operator-supplied)
// ---------------------------------------------------------------------------

/**
 * Optional alias map: FORGE_USAGE_ACCOUNT_LABELS names a local JSON file of
 * { "<account uuid or its first 8 chars>": "<label>" }. Tracked code carries
 * no account names; without the file accounts show as their uuid prefix.
 */
function loadAccountLabels(env) {
  const e = env || process.env;
  const p = e.FORGE_USAGE_ACCOUNT_LABELS;
  const labels = Object.create(null);
  if (!p) return { labels, error: null };
  const text = readSmallFile(p, ACCOUNT_LABELS_MAX_BYTES);
  if (text == null) return { labels, error: 'account label file unreadable' };
  let doc;
  try { doc = JSON.parse(text); } catch { return { labels, error: 'account label file is not JSON' }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { labels, error: 'account label file is not an object' };
  for (const [k, v] of Object.entries(doc)) {
    // Only the two forms accountName() looks up: an 8-hex prefix or a full uuid.
    if (!ACCOUNT_LABEL_KEY_RE.test(k) || typeof v !== 'string') continue;
    // Cap by code point so an astral character is never split into a lone surrogate.
    const clean = Array.from(v.replace(/[^\p{L}\p{N} ._@+-]/gu, '').trim()).slice(0, 24).join('').trim();
    if (clean) labels[k.toLowerCase()] = clean;
  }
  return { labels, error: null };
}

function accountName(uuid, labels) {
  if (uuid === 'unknown') return 'no marker';
  const l = labels && (labels[uuid] || labels[uuid.slice(0, 8)]);
  return l || `acct ${uuid.slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/**
 * The week window. With a live plan week: [reset - 7d, reset). With a week
 * that already rolled over: [old reset, old reset + 7d), only while that new
 * week is still running. Without plan data, or once the rolled-over week has
 * itself ended: the rolling last 7 days (never more than 7 days of data under
 * a header whose end date is in the past).
 */
function computeWeekWindow(plan, now) {
  const sd = plan && plan.available ? plan.sevenDay : null;
  const resetMs = sd ? Date.parse(sd.resetsAt) : NaN;
  if (sd && Number.isFinite(resetMs) && !sd.expired) {
    return { startMs: resetMs - WEEK_MS, endMs: resetMs, basis: 'plan' };
  }
  if (sd && Number.isFinite(resetMs) && sd.expired && now < resetMs + WEEK_MS) {
    return { startMs: resetMs, endMs: resetMs + WEEK_MS, basis: 'plan-rolled-over' };
  }
  return { startMs: now - WEEK_MS, endMs: now, basis: 'rolling-7d' };
}

/** mtime prefilter for the loader: the week plus the active block's lookback. */
function screenScanSince(window, now) {
  return Math.min(window.startMs, now - BLOCK_LOOKBACK_MS);
}

/** lead / og / lane-N / other from a session label (`<role>-S<N>`, og pun names). */
function roleFromLabel(label) {
  const l = String(label).toLowerCase();
  if (/^lead\b/.test(l)) return 'lead';
  if (/^og\b/.test(l)) return 'og';
  const lane = /^lane-(\d{1,3})\b/.exec(l);
  if (lane) return `lane-${Number(lane[1])}`;
  return 'other';
}

/**
 * Role of one entry. Subagent / teammate entries (isSidechain) are
 * "helpers" whatever their parent; a session with no label is "headless"
 * when it only ran through the SDK entrypoint (`claude -p`), else
 * "unlabelled". Nothing is hidden.
 */
function entryRole(e, sessionMeta) {
  if (e.isSidechain) return 'helpers';
  const m = sessionMeta && e.sessionId ? sessionMeta[e.sessionId] : null;
  if (m && m.label) return roleFromLabel(m.label);
  if (m && m.entrypoints && m.entrypoints.length && m.entrypoints.every((x) => x === 'sdk-cli')) return 'headless';
  return 'unlabelled';
}

function parentRole(e, sessionMeta) {
  const m = sessionMeta && e.sessionId ? sessionMeta[e.sessionId] : null;
  return m && m.label ? roleFromLabel(m.label) : 'unlabelled';
}

function entryAccount(e, sessionMeta) {
  const m = sessionMeta && e.sessionId ? sessionMeta[e.sessionId] : null;
  return m && m.accounts && m.accounts.length === 1 ? m.accounts[0] : 'unknown';
}

function roleOrder(role) {
  if (role === 'lead') return [0, 0];
  if (role === 'og') return [1, 0];
  if (role.startsWith('lane-')) return [2, Number(role.slice(5))];
  if (role === 'other') return [3, 0];
  if (role === 'helpers') return [4, 0];
  if (role === 'headless') return [5, 0];
  return [6, 0];
}

function costOf(entries, pricing) {
  let c = 0;
  for (const e of entries) c += meter.entryCostUSD(e, pricing).costUSD;
  return c;
}

function groupRows(entries, keyFn, pricing, total) {
  const groups = new Map();
  for (const e of entries) {
    const k = keyFn(e);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const rows = [];
  for (const [key, list] of groups) {
    const r = meter.rollup(list, pricing);
    const sessions = new Set(list.map((e) => e.sessionId || '(unknown)'));
    rows.push({
      key,
      costUSD: r.costUSD,
      tokens: r.tokens,
      entryCount: r.entryCount,
      sessions: sessions.size,
      sharePct: total.costUSD > 0 ? (r.costUSD / total.costUSD) * 100 : (total.tokens.total > 0 ? (r.tokens.total / total.tokens.total) * 100 : 0),
    });
  }
  return rows;
}

function dayKeys(startMs, now, tz) {
  const keys = [];
  const seen = new Set();
  for (let t = startMs; t <= now; t += 3 * HOUR_MS) {
    const k = meter.dayKey(t, tz);
    if (!seen.has(k)) { seen.add(k); keys.push(k); }
  }
  const last = meter.dayKey(now, tz);
  if (!seen.has(last)) keys.push(last);
  return keys;
}

function planWindowView(window, label, plan, now, statePath) {
  if (!plan.available) {
    return { status: 'unavailable', reason: `plan state ${plan.error || 'unavailable'}${statePath ? ` (${statePath})` : ''}` };
  }
  if (!window) {
    const read = plan.updatedAt ? ` (read ${hhmm(Date.parse(plan.updatedAt))})` : '';
    return { status: 'unavailable', reason: `the usage probe's last read${read} carries no ${label} window` };
  }
  const resetMs = Date.parse(window.resetsAt);
  if (window.expired) {
    return { status: 'rolled-over', resetsAt: iso(resetMs), reason: `rolled over at ${stamp(resetMs, now)}; the probe has not read the new window yet` };
  }
  return { status: 'ok', pct: window.pct, resetsAt: iso(resetMs), untilMs: Math.max(0, resetMs - now) };
}

/**
 * Runway for one plan window: calibrate dollars per plan-percent from the
 * same account's local cost between the window opening and the probe's read
 * (the plan % is as of that read), add the spend since the read to get the
 * current %, then divide what is left by the current burn. Refuses
 * (status != ok) whenever the plan number cannot honestly anchor the estimate.
 */
function runwayFor(view, startMs, ctx) {
  const { plan, now, active, entries, pricing, sessionMeta, planAccount } = ctx;
  if (view.status !== 'ok') return { status: 'unavailable', reason: view.reason };
  if (plan.stale) return { status: 'unavailable', reason: 'plan state is stale (old read or the login changed since)' };
  if (!active) return { status: 'idle', reason: 'no active 5h block: nothing is burning now' };
  if (!planAccount) return { status: 'unavailable', reason: ctx.planAccount8
    ? 'no uniquely matching account marker for the cached plan login (or local attribution is incomplete)'
    : 'plan login unknown: the cache has no account tag; local use cannot calibrate it' };
  const forAcct = (e) => entryAccount(e, sessionMeta) === planAccount;
  const parsedReadMs = plan.updatedAt ? Date.parse(plan.updatedAt) : NaN;
  const readMs = Number.isFinite(parsedReadMs) ? Math.min(now, parsedReadMs) : now;
  const atRead = entries.filter((e) => e.ts >= startMs && e.ts <= readMs && forAcct(e));
  const sinceRead = entries.filter((e) => e.ts > readMs && e.ts <= now && forAcct(e));
  const cost = costOf(atRead, pricing);
  const costSinceRead = costOf(sinceRead, pricing);
  const blockAcct = active.entries.filter(forAcct);
  const ratePerHour = costOf(blockAcct, pricing) / (active.burnWindowMs / HOUR_MS);
  const who = planAccount ? ` for ${ctx.accountLabel(planAccount)}` : '';
  if (!(view.pct > 0)) {
    if (cost > 0) {
      return { status: 'disagree', reason: `plan says ${view.pct}% used at its ${hhmm(readMs)} read, but local logs show ${money(cost)} est${who} from ${mmddhhmm(startMs)} to that read: the plan state may be for another login`, localCostUSD: usd(cost) };
    }
    return costSinceRead > 0
      ? { status: 'unavailable', reason: `plan read 0% at ${hhmm(readMs)} and the local use${who} came after that read: nothing to calibrate against yet` }
      : { status: 'unavailable', reason: 'plan at 0% and no local use to calibrate against' };
  }
  if (!(cost > 0)) return { status: 'unavailable', reason: `no local use${who} between the window opening and the plan read to calibrate against` };
  if (!(ratePerHour > 0)) return { status: 'idle', reason: `nothing burning${who} in the active block` };
  const dollarsPerPct = cost / view.pct;
  const pctNow = view.pct + costSinceRead / dollarsPerPct;
  const leftUSD = Math.max(0, 100 - pctNow) * dollarsPerPct;
  const outMs = now + (leftUSD / ratePerHour) * HOUR_MS;
  const resetMs = Date.parse(view.resetsAt);
  const pctAtReset = pctNow + ((ratePerHour * Math.max(0, resetMs - now)) / HOUR_MS) / dollarsPerPct;
  const doubts = [];
  if (view.pct < RUNWAY_MIN_PLAN_PCT) doubts.push(`plan shows under ${RUNWAY_MIN_PLAN_PCT}%, too small a base to project from`);
  return {
    status: 'ok',
    confidence: doubts.length ? 'low' : 'normal',
    doubts,
    runsOutAt: iso(outMs),
    beforeReset: outMs < resetMs,
    projectedPctAtReset: pct1(pctAtReset),
    planPct: view.pct,
    estPctNow: pct1(pctNow),
    calibrationStart: iso(startMs),
    calibrationEnd: iso(readMs),
    calibrationCostUSD: usd(cost),
    costSinceReadUSD: usd(costSinceRead),
    usdPerPlanPct: usd(dollarsPerPct),
    ratePerHourUSD: usd(ratePerHour),
    account: planAccount ? planAccount.slice(0, 8) : null,
  };
}

/**
 * Build the screen model.
 * @param {object} input
 *   entries        deduped usage entries (loader output, ascending)
 *   sessionMeta    loader sessionMeta (sessionId -> label/accounts/entrypoints)
 *   pricing        loadPricing() result
 *   plan           readPlanUsage() result
 *   statePath, stateSource   where the plan state came from
 *   now            clock (ms)
 *   tzOffsetMinutes day buckets (minutes east of UTC; default rig-local)
 *   accountLabels  optional alias map (loadAccountLabels().labels)
 */
function buildScreen(input) {
  const {
    entries, sessionMeta, pricing, plan, now, tzOffsetMinutes,
  } = input;
  const labels = input.accountLabels || Object.create(null);
  const accountLabel = (u) => accountName(u, labels);
  const window = computeWeekWindow(plan, now);
  const week = entries.filter((e) => e.ts >= window.startMs && e.ts <= now);
  const total = meter.rollup(week, pricing);

  // WHO: roles
  const roleRows = groupRows(week, (e) => entryRole(e, sessionMeta), pricing, total)
    .sort((a, b) => {
      const x = roleOrder(a.key);
      const y = roleOrder(b.key);
      return x[0] - y[0] || x[1] - y[1];
    });
  const helperParents = groupRows(week.filter((e) => e.isSidechain), (e) => parentRole(e, sessionMeta), pricing, total)
    .sort((a, b) => b.costUSD - a.costUSD);

  // WHO: accounts
  const acctRows = groupRows(week, (e) => entryAccount(e, sessionMeta), pricing, total)
    .sort((a, b) => b.costUSD - a.costUSD);
  const multi = new Set();
  for (const e of week) {
    const m = sessionMeta && e.sessionId ? sessionMeta[e.sessionId] : null;
    if (m && m.accounts && m.accounts.length > 1) multi.add(e.sessionId);
  }
  const markedCost = acctRows.filter((r) => r.key !== 'unknown').reduce((s, r) => s + r.costUSD, 0);
  const coverage = total.costUSD > 0 ? markedCost / total.costUSD : (week.length ? 0 : 1);
  let accountsView;
  if (!sessionMeta) {
    accountsView = { available: false, reason: 'session metadata was not collected' };
  } else if (!week.length) {
    accountsView = { available: false, reason: 'no usage in the window' };
  } else if (coverage < ACCOUNT_COVERAGE_MIN) {
    accountsView = { available: false, reason: `only ${pct1(coverage * 100)}% of the week's est. cost sits in sessions with one account marker (need ${ACCOUNT_COVERAGE_MIN * 100}%)` };
  } else {
    accountsView = { available: true, coveragePct: pct1(coverage * 100), multiAccountSessions: multi.size };
  }

  // Only the cached plan read can identify its login. Local activity is not
  // login evidence: an old session can keep writing after an account switch.
  const planAccount8 = plan.available && typeof plan.account8 === 'string'
    && plan.account8.length === 8 && /^[0-9a-f]{8}$/i.test(plan.account8)
    ? plan.account8.toLowerCase() : null;
  const matches = acctRows.filter((r) => r.key !== 'unknown' && r.key.slice(0, 8) === planAccount8);
  const planAccount = accountsView.available && matches.length === 1 ? matches[0].key : null;
  const capReason = !planAccount8 ? 'plan login unknown: the cache has no account tag'
    : !planAccount ? 'no uniquely matching account marker for the cached plan login (or local attribution is incomplete)'
      : plan.stale ? 'cached plan state is stale'
        : window.basis !== 'plan' ? 'the current plan week is unknown' : null;

  // Scarce share (cost basis on screen; tokens in JSON)
  const isScarce = (e) => SCARCE_MODEL_RE.test(e.model);
  const scarce = meter.rollup(week.filter(isScarce), pricing);
  const scarceView0 = {
    models: Object.keys(scarce.models).sort(),
    costUSD: usd(scarce.costUSD),
    costSharePct: total.costUSD > 0 ? pct1((scarce.costUSD / total.costUSD) * 100) : 0,
    tokenSharePct: total.tokens.total > 0 ? pct1((scarce.tokens.total / total.tokens.total) * 100) : 0,
    capPct: SCARCE_CAP_PCT,
    warnPct: SCARCE_WARN_PCT,
    basis: 'estimated cost at list prices, local transcripts',
    capReason,
    byAccount: accountsView.available
      ? acctRows.filter((r) => r.key !== 'unknown').map((r) => {
        const acctWeek = week.filter((e) => entryAccount(e, sessionMeta) === r.key);
        const s = costOf(acctWeek.filter(isScarce), pricing);
        return { account: r.key.slice(0, 8), label: accountLabel(r.key), costSharePct: r.costUSD > 0 ? pct1((s / r.costUSD) * 100) : 0,
          capComparable: !capReason && r.key === planAccount };
      })
      : [],
  };
  const maxAcct = scarceView0.byAccount.reduce((m, a) => (a.costSharePct > (m ? m.costSharePct : -1) ? a : m), null);
  const scarceView = {
    ...scarceView0,
    highest: maxAcct && maxAcct.costSharePct > scarceView0.costSharePct
      ? { label: maxAcct.label, costSharePct: maxAcct.costSharePct }
      : { label: 'all accounts', costSharePct: scarceView0.costSharePct },
  };

  // Models
  const modelRows = Object.entries(total.models)
    .map(([model, v]) => ({
      model,
      costUSD: v.costUSD,
      tokens: v.tokens,
      costSharePct: total.costUSD > 0 ? (v.costUSD / total.costUSD) * 100 : 0,
      tokenSharePct: total.tokens.total > 0 ? (v.tokens.total / total.tokens.total) * 100 : 0,
    }))
    .sort((a, b) => b.costUSD - a.costUSD || b.tokens.total - a.tokens.total);

  // Days
  const daily = meter.aggregateDaily(week, { pricing, tzOffsetMinutes });
  const byDay = new Map(daily.map((b) => [b.key, b]));
  const days = dayKeys(window.startMs, now, tzOffsetMinutes).map((k) => {
    const b = byDay.get(k);
    return { date: k, costUSD: usd(b ? b.costUSD : 0), tokens: b ? b.tokens.total : 0 };
  });

  // Active block + burn
  const blocks = meter.identifyBlocks(entries.filter((e) => e.ts <= now), { now });
  const activeBlock = blocks.find((b) => b.isActive) || null;
  const active = activeBlock ? { ...meter.blockStats(activeBlock, { now, pricing }), entries: activeBlock.entries } : null;

  const fiveHour = planWindowView(plan.fiveHour, '5-hour', plan, now, input.statePath);
  const sevenDay = planWindowView(plan.sevenDay, 'week', plan, now, input.statePath);
  const ctx = { plan, now, active, entries, pricing, sessionMeta, planAccount, planAccount8, accountLabel };
  const fiveStart = fiveHour.status === 'ok' ? Date.parse(fiveHour.resetsAt) - FIVE_HOUR_MS : null;
  const runway = {
    rateSource: active
      ? { kind: 'active-5h-block', since: iso(active.firstTs), ratePerHourUSD: usd(active.costPerHour) }
      : null,
    fiveHour: fiveStart != null ? runwayFor(fiveHour, fiveStart, ctx) : runwayFor(fiveHour, 0, ctx),
    week: runwayFor(sevenDay, window.startMs, ctx),
  };

  return {
    generatedAt: iso(now),
    estimate: true,
    window: { start: iso(window.startMs), end: iso(window.endMs), basis: window.basis },
    plan: {
      available: plan.available,
      name: plan.plan,
      error: plan.error,
      stale: plan.stale,
      updatedAt: plan.updatedAt,
      ageMs: plan.ageMs,
      statePath: input.statePath || null,
      stateSource: input.stateSource || null,
      fiveHour,
      week: sevenDay,
      perModel: { status: 'unavailable', reason: "this screen does not read the usage probe's per-model windows yet" },
      account: planAccount8 ? { id: planAccount8, label: accountLabel(planAccount || planAccount8), inferred: false } : null,
    },
    localBlock: active ? {
      start: iso(active.startMs),
      end: iso(active.endMs),
      elapsedMs: active.elapsedMs,
      remainingMs: active.remainingMs,
      costUSD: usd(active.costUSD),
      costPerHourUSD: usd(active.costPerHour),
      projectedCostUSD: usd(active.projectedCostUSD),
    } : null,
    scarce: scarceView,
    runway,
    total: { costUSD: usd(total.costUSD), tokens: total.tokens, entryCount: total.entryCount, unpricedModels: total.unpricedModels },
    who: {
      roles: roleRows.map((r) => ({ role: r.key, costUSD: usd(r.costUSD), sharePct: pct1(r.sharePct), tokens: r.tokens.total, sessions: r.sessions, entryCount: r.entryCount })),
      helpersByParent: helperParents.map((r) => ({ parent: r.key, costUSD: usd(r.costUSD), sharePct: pct1(r.sharePct) })),
      accounts: accountsView.available
        ? { ...accountsView, rows: acctRows.map((r) => ({ account: r.key === 'unknown' ? 'unknown' : r.key.slice(0, 8), label: accountLabel(r.key), costUSD: usd(r.costUSD), sharePct: pct1(r.sharePct), sessions: r.sessions })) }
        : accountsView,
    },
    models: modelRows.map((m) => ({ model: m.model, costUSD: usd(m.costUSD), costSharePct: pct1(m.costSharePct), tokenSharePct: pct1(m.tokenSharePct), tokens: m.tokens.total })),
    days,
  };
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function painter(color) {
  const paint = (rgb, s) => (color ? `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${s}\x1b[0m` : s);
  const bold = (s) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  return { paint, bold };
}

// Same character class as usage-meter.cjs cleanSessionLabel: C0, DEL, C1,
// Arabic letter mark, zero-width and bidi marks, line/paragraph separators,
// bidi embeddings/overrides and isolates, BOM.
function clean(s) {
  return String(s).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '');
}

function padEnd(s, w) {
  s = String(s);
  return s.length >= w ? s : s + ' '.repeat(w - s.length);
}

function padStart(s, w) {
  s = String(s);
  return s.length >= w ? s : ' '.repeat(w - s.length) + s;
}

/** USD estimate with thousands separators ($1,871; $79.26). */
function money(n) {
  if (!Number.isFinite(n)) return '$0.00';
  if (Math.abs(n) >= 100) return `$${Math.round(n).toLocaleString('en-US')}`;
  return meter.formatUSD(n);
}

function fmtPct(n) {
  if (!Number.isFinite(n)) return '?';
  return n >= 10 || n === 0 ? `${Math.round(n)}%` : `${n.toFixed(1)}%`;
}

/** ▰▱ bar, `width` cells, value in percent (clamped 0..100). */
function blockBar(pctValue, width) {
  const v = Math.max(0, Math.min(100, Number(pctValue) || 0));
  const n = Math.round((v / 100) * width);
  return '▰'.repeat(n) + '▱'.repeat(width - n);
}

function levelRgb(pctValue, warnAt, badAt) {
  if (pctValue >= badAt) return RGB.bad;
  if (pctValue >= warnAt) return RGB.warn;
  return RGB.ok;
}

/** Largest-remainder cell allocation so segment widths sum to `width`. */
function allocate(shares, width) {
  const sum = shares.reduce((s, v) => s + Math.max(0, v), 0);
  if (sum <= 0) return shares.map(() => 0);
  const raw = shares.map((v) => (Math.max(0, v) / sum) * width);
  const cells = raw.map(Math.floor);
  let left = width - cells.reduce((s, v) => s + v, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (left <= 0) break;
    cells[i]++;
    left--;
  }
  return cells;
}

function stackedBar(segments, width, p, color) {
  const cells = allocate(segments.map((s) => s.share), width);
  let bar = '';
  segments.forEach((s, i) => {
    if (!cells[i]) return;
    bar += color
      ? p.paint(SERIES_RGB[i % SERIES_RGB.length], '█'.repeat(cells[i]))
      : SERIES_GLYPH[i % SERIES_GLYPH.length].repeat(cells[i]);
  });
  return bar;
}

function legend(segments, p, color) {
  return segments.map((s, i) => {
    const key = color ? p.paint(SERIES_RGB[i % SERIES_RGB.length], '█') : SERIES_GLYPH[i % SERIES_GLYPH.length];
    return `${key} ${clean(s.name)} ${fmtPct(s.share)}`;
  }).join('  ');
}

function sparkline(values) {
  const max = Math.max(0, ...values);
  return values.map((v) => {
    if (!(v > 0) || max <= 0) return '·';
    return SPARK[Math.min(SPARK.length - 1, Math.max(0, Math.ceil((v / max) * SPARK.length) - 1))];
  }).join('');
}

/** Collapse a long tail into "other" so a stacked bar stays readable. */
function topSegments(rows, nameFn, shareFn, max) {
  const segs = rows.map((r) => ({ name: nameFn(r), share: shareFn(r) })).filter((s) => s.share > 0);
  if (segs.length <= max) return segs;
  const head = segs.slice(0, max - 1);
  const rest = segs.slice(max - 1).reduce((s, x) => s + x.share, 0);
  return [...head, { name: 'rest', share: rest }];
}

/**
 * Render the model to lines. `opts.color` turns on 24-bit ANSI colour;
 * without it the output is plain text (no escape bytes).
 */
function renderScreen(model, opts) {
  const color = !!(opts && opts.color);
  const p = painter(color);
  const now = Date.parse(model.generatedAt);
  const L = [];
  const head = (name) => p.bold(p.paint(RGB.info, padEnd(name, 8)));
  const dim = (s) => p.paint(RGB.dim, s);
  const pad = ' '.repeat(8);
  const ws = Date.parse(model.window.start);
  const we = Date.parse(model.window.end);
  const basis = model.window.basis === 'plan' ? 'plan week'
    : model.window.basis === 'plan-rolled-over' ? 'new plan week (rolled over)' : 'rolling 7 days (plan week unknown)';

  L.push(`${p.bold('USAGE')}   ${hhmm(now)} ${new Date(now).toISOString().slice(0, 10)} · ${basis} ${mmddhhmm(ws)} → ${mmddhhmm(we)}`);
  L.push(dim(`${pad}local numbers cover all accounts in this window and are estimates at list prices; plan numbers come from the usage probe`));

  // PLAN
  const planBar = (label, v) => {
    if (v.status === 'ok') {
      const rgb = levelRgb(v.pct, 70, 90);
      return `${padEnd(label, 6)}${p.paint(rgb, blockBar(v.pct, 10))} ${padStart(fmtPct(v.pct), 4)}   resets ${stamp(Date.parse(v.resetsAt), now)} (${rel(v.untilMs)})`;
    }
    return `${padEnd(label, 6)}${p.paint(RGB.warn, 'not available:')} ${clean(v.reason)}`;
  };
  L.push(`${head('PLAN')}${planBar('5h', model.plan.fiveHour)}`);
  if (model.localBlock) {
    const b = model.localBlock;
    const elapsedPct = (b.elapsedMs / FIVE_HOUR_MS) * 100;
    L.push(`${pad}${padEnd('', 6)}${dim('local block (all accounts)')} ${p.paint(RGB.info, blockBar(elapsedPct, 10))} ${rel(b.elapsedMs)} of 5h · ${money(b.costUSD)} est · ${money(b.costPerHourUSD)}/hr · ends ${hhmm(Date.parse(b.end))}`);
  }
  L.push(`${pad}${planBar('week', model.plan.week)}`);
  L.push(`${pad}${padEnd('model', 6)}${p.paint(RGB.warn, 'not available:')} ${model.plan.perModel.reason}; local split under MODELS`);
  if (model.plan.available) {
    const src = model.plan.stateSource === 'main-checkout' ? ' (main checkout copy)' : '';
    const acct = model.plan.account
      ? ` · cached login ${clean(model.plan.account.label)}; plan bars belong to that login`
      : ' · login unknown (cache has no account tag); plan bars are not linked to local accounts';
    L.push(dim(`${pad}plan ${clean(model.plan.name || 'n/a')} · read ${rel(model.plan.ageMs || 0)} ago${src}${model.plan.stale ? ' · STALE' : ''}${acct}`));
  }

  // SCARCE
  const s = model.scarce;
  const capTag = (v) => (v >= s.capPct ? ' AT CAP' : v >= s.warnPct ? ' NEAR CAP' : '');
  const scarceBar = (v) => p.paint(levelRgb(v, s.warnPct, s.capPct), blockBar((v / s.capPct) * 100, 10));
  const localShare = (v) => p.paint(RGB.info, blockBar(v, 10));
  L.push(`${head('SCARCE')}Fable + Mythos, share of local est. cost in this window (cap ${s.capPct}% for the matching plan login only)`);
  L.push(dim(`${pad}plan login: full bar = cap; local-only/all accounts: full bar = 100%, not their plan weeks`));
  if (s.byAccount.length) {
    for (const a of s.byAccount) {
      L.push(`${pad}${padEnd(clean(a.label), 15)} ${a.capComparable ? scarceBar(a.costSharePct) : localShare(a.costSharePct)} ${padStart(fmtPct(a.costSharePct), 5)}${a.capComparable ? p.paint(RGB.warn, capTag(a.costSharePct)) + ' · plan login' : ' · local only'}`);
    }
  }
  L.push(dim(`${pad}${padEnd('all accounts', 15)} ${blockBar(s.costSharePct, 10)} ${padStart(fmtPct(s.costSharePct), 5)} · ${fmtPct(s.tokenSharePct)} of tokens · local only`));
  if (s.capReason) L.push(dim(`${pad}cap comparison unavailable: ${clean(s.capReason)}`));

  // RUNWAY
  const r = model.runway;
  if (r.rateSource) {
    L.push(`${head('RUNWAY')}burn ${money(r.rateSource.ratePerHourUSD)}/hr est, all accounts, rate from the active 5h block (since ${hhmm(Date.parse(r.rateSource.since))})`);
  } else {
    L.push(`${head('RUNWAY')}no active 5h block: nothing is burning now`);
  }
  const runLine = (label, v) => {
    if (v.status === 'ok') {
      const out = Date.parse(v.runsOutAt);
      const who = v.account ? ` for ${clean(model.plan.account ? model.plan.account.label : `acct ${v.account}`)}` : '';
      const basisNote = dim(`(at ${money(v.ratePerHourUSD)}/hr${who}; plan ${fmtPct(v.planPct)} at the ${hhmm(Date.parse(v.calibrationEnd))} read ≙ ${money(v.calibrationCostUSD)} est local since ${stamp(Date.parse(v.calibrationStart), now)}${v.costSinceReadUSD > 0 ? `; ~${fmtPct(v.estPctNow)} now` : ''})`);
      const low = v.confidence === 'low';
      const verdict = v.beforeReset
        ? `${p.paint(RGB.bad, `runs out ~${stamp(out, now)}`)} (in ${rel(out - now)}), before the reset`
        : `${p.paint(low ? RGB.warn : RGB.ok, 'lasts to the reset')}: ~${fmtPct(v.projectedPctAtReset)} used by then`;
      const lines = [`${padEnd(label, 6)}${low ? p.paint(RGB.warn, 'LOW CONFIDENCE ') : ''}${verdict} ${basisNote}`];
      if (low) lines.push(`${padEnd('', 6)}${p.paint(RGB.warn, `caveats: ${v.doubts.map(clean).join('; ')}`)}`);
      return lines;
    }
    if (v.status === 'unavailable' && v.reason === model.plan[label === '5h' ? 'fiveHour' : 'week'].reason) {
      return `${padEnd(label, 6)}${p.paint(RGB.warn, 'not available:')} no ${label} plan percentage (see PLAN)`;
    }
    const tag = v.status === 'disagree' ? p.paint(RGB.bad, 'not computable:') : p.paint(RGB.warn, 'not available:');
    return `${padEnd(label, 6)}${tag} ${clean(v.reason)}`;
  };
  if (r.rateSource) {
    for (const [label, v] of [['5h', r.fiveHour], ['week', r.week]]) {
      const got = runLine(label, v);
      for (const l of Array.isArray(got) ? got : [got]) L.push(`${pad}${l}`);
    }
  }

  // WHO
  const roles = model.who.roles;
  const topRoles = [];
  const lanes = roles.filter((x) => x.role.startsWith('lane-'));
  for (const x of roles) {
    if (x.role.startsWith('lane-')) continue;
    topRoles.push({ name: x.role, share: x.sharePct });
  }
  if (lanes.length) {
    const laneShare = lanes.reduce((acc, x) => acc + x.sharePct, 0);
    const idx = topRoles.findIndex((x) => !['lead', 'og'].includes(x.name));
    topRoles.splice(idx < 0 ? topRoles.length : idx, 0, { name: `lanes(${lanes.length})`, share: laneShare });
  }
  L.push(`${head('WHO')}${stackedBar(topRoles, 40, p, color)}  ${money(model.total.costUSD)} est this window`);
  L.push(`${pad}${legend(topRoles, p, color)}`);
  const maxShare = Math.max(1, ...roles.map((x) => x.sharePct));
  for (const x of roles) {
    const bar = p.paint(RGB.info, '█'.repeat(Math.max(x.sharePct > 0 ? 1 : 0, Math.round((x.sharePct / maxShare) * 20))));
    L.push(`${pad}  ${padEnd(clean(x.role), 11)} ${padStart(money(x.costUSD), 8)} ${padStart(fmtPct(x.sharePct), 5)}  ${padEnd(`${x.sessions} sess`, 9)} ${bar}`);
  }
  if (model.who.helpersByParent.length) {
    L.push(dim(`${pad}  helpers by parent: ${model.who.helpersByParent.filter((h) => h.sharePct >= 0.1).map((h) => `${clean(h.parent)} ${fmtPct(h.sharePct)}`).join(' · ')}`));
  }
  const acc = model.who.accounts;
  if (acc.available) {
    const segs = acc.rows.map((a) => ({ name: a.label, share: a.sharePct }));
    L.push(`${pad}${padEnd('by account', 11)} ${stackedBar(segs, 20, p, color)}  ${legend(segs, p, color)}`);
  } else {
    L.push(`${pad}${padEnd('by account', 11)} ${p.paint(RGB.warn, 'split not available:')} ${clean(acc.reason)}`);
  }

  // DAYS
  const days = model.days;
  if (days.length) {
    const vals = days.map((d) => d.costUSD || 0);
    let peak = days[0];
    for (const d of days) if ((d.costUSD || 0) > (peak.costUSD || 0)) peak = d;
    L.push(`${head('DAYS')}${p.paint(RGB.info, sparkline(vals))}  ${days[0].date.slice(5)} .. ${days[days.length - 1].date.slice(5)}  peak ${peak.date.slice(5)} ${money(peak.costUSD)} est (local days)`);
  }

  // MODELS
  const mSegs = topSegments(model.models, (m) => meter.shortModel(m.model), (m) => m.costSharePct, 6);
  if (mSegs.length) {
    L.push(`${head('MODELS')}${stackedBar(mSegs, 40, p, color)}`);
    L.push(`${pad}${legend(mSegs, p, color)}  (share of est. cost)`);
  } else {
    L.push(`${head('MODELS')}no usage in the window`);
  }
  return L;
}

module.exports = {
  RUNWAY_MIN_PLAN_PCT,
  SCARCE_CAP_PCT,
  SCARCE_WARN_PCT,
  SCARCE_MODEL_RE,
  mainCheckoutRoot,
  resolveScreenStatePath,
  readScreenPlan,
  loadAccountLabels,
  computeWeekWindow,
  screenScanSince,
  roleFromLabel,
  entryRole,
  buildScreen,
  renderScreen,
  allocate,
  sparkline,
  blockBar,
};
