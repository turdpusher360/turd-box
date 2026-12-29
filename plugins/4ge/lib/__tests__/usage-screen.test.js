import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const _require = createRequire(import.meta.url);
const screen = _require('../usage-screen.cjs');

const H = 3600 * 1000;
const NOW = Date.parse('2026-01-08T12:00:00.000Z');
const ACCT_X = '11111111-2222-3333-4444-555555555555';
const ACCT_Y = '99999999-8888-7777-6666-555555555555';

// Synthetic pricing: never the shipped model-pricing.json numbers.
const PRICING = {
  models: {
    'claude-opus-5-5': { input: 1, output: 1, cache_write_5m: 1, cache_write_1h: 1, cache_read: 1 },
    'claude-fable-5-2': { input: 2, output: 2, cache_write_5m: 2, cache_write_1h: 2, cache_read: 2 },
  },
  rowErrors: [],
};

let seq = 0;
function entry(over = {}) {
  seq++;
  return {
    ts: NOW - H,
    model: 'claude-opus-5-5',
    messageId: `m${seq}`,
    requestId: `r${seq}`,
    sessionId: 's-lead',
    isSidechain: false,
    input: 1000000,
    output: 0,
    cacheCreate: 0,
    cacheRead: 0,
    cache5m: null,
    cache1h: null,
    ...over,
  };
}

function meta() {
  const m = Object.create(null);
  m['s-lead'] = { label: 'lead-S790', accounts: [ACCT_X], entrypoints: ['cli'] };
  m['s-og'] = { label: 'og-maize-runner', accounts: [ACCT_X], entrypoints: ['cli'] };
  m['s-lane'] = { label: 'lane-12', accounts: [ACCT_Y], entrypoints: ['cli'] };
  m['s-head'] = { label: null, accounts: [ACCT_Y], entrypoints: ['sdk-cli'] };
  m['s-anon'] = { label: null, accounts: [ACCT_Y], entrypoints: ['cli'] };
  return m;
}

function plan(over = {}) {
  return {
    available: true,
    plan: 'Max',
    account8: ACCT_X.slice(0, 8),
    fiveHour: { pct: 40, resetsAt: new Date(NOW + 2 * H).toISOString(), expired: false },
    sevenDay: { pct: 50, resetsAt: new Date(NOW + 48 * H).toISOString(), expired: false },
    updatedAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
    ageMs: 5 * 60 * 1000,
    stale: false,
    error: null,
    ...over,
  };
}

function sampleEntries() {
  return [
    entry({ ts: NOW - 72 * H, sessionId: 's-lead' }),
    entry({ ts: NOW - 50 * H, sessionId: 's-og', model: 'claude-fable-5-2' }),
    entry({ ts: NOW - 30 * H, sessionId: 's-lane' }),
    entry({ ts: NOW - 20 * H, sessionId: 's-lead', isSidechain: true }),
    entry({ ts: NOW - 10 * H, sessionId: 's-head' }),
    entry({ ts: NOW - 4 * H, sessionId: 's-anon' }),
    entry({ ts: NOW - 2 * H, sessionId: 's-lead' }),
    entry({ ts: NOW - 1 * H, sessionId: 's-lead', model: 'claude-fable-5-2' }),
  ];
}

function build(over = {}) {
  return screen.buildScreen({
    entries: sampleEntries(),
    sessionMeta: meta(),
    pricing: PRICING,
    plan: plan(),
    statePath: '/tmp/x/usage-state.json',
    stateSource: 'flag',
    now: NOW,
    tzOffsetMinutes: 0,
    ...over,
  });
}

describe('usage-screen roles', () => {
  it('maps session labels to roles', () => {
    expect(screen.roleFromLabel('lead-S790')).toBe('lead');
    expect(screen.roleFromLabel('og-personal-S790')).toBe('og');
    expect(screen.roleFromLabel('og-maize-runner')).toBe('og');
    expect(screen.roleFromLabel('lane-12-ds-checkout')).toBe('lane-12');
    expect(screen.roleFromLabel('a4-d4-security-review')).toBe('other');
    expect(screen.roleFromLabel('leader')).toBe('other');
  });

  it('keeps helpers, headless and unlabelled as their own rows', () => {
    const m = meta();
    expect(screen.entryRole(entry({ sessionId: 's-lead', isSidechain: true }), m)).toBe('helpers');
    expect(screen.entryRole(entry({ sessionId: 's-head' }), m)).toBe('headless');
    expect(screen.entryRole(entry({ sessionId: 's-anon' }), m)).toBe('unlabelled');
    expect(screen.entryRole(entry({ sessionId: 'never-seen' }), m)).toBe('unlabelled');
  });
});

describe('usage-screen buildScreen', () => {
  it('who-by-role sums to the window total within 1%', () => {
    const s = build();
    const sum = s.who.roles.reduce((acc, r) => acc + r.costUSD, 0);
    expect(s.total.costUSD).toBeGreaterThan(0);
    expect(Math.abs(sum - s.total.costUSD) / s.total.costUSD).toBeLessThan(0.01);
    const roles = s.who.roles.map((r) => r.role);
    for (const r of ['lead', 'og', 'lane-12', 'helpers', 'headless', 'unlabelled']) expect(roles).toContain(r);
  });

  it('accounts split is shown when every session carries one marker and sums to the total', () => {
    const s = build();
    expect(s.who.accounts.available).toBe(true);
    const sum = s.who.accounts.rows.reduce((acc, r) => acc + r.costUSD, 0);
    expect(Math.abs(sum - s.total.costUSD) / s.total.costUSD).toBeLessThan(0.01);
    expect(s.who.accounts.rows.every((r) => /^acct [0-9a-f]{8}$/.test(r.label))).toBe(true);
  });

  it('accounts split refuses when markers are missing', () => {
    const m = meta();
    m['s-lead'].accounts = [];
    const s = build({ sessionMeta: m });
    expect(s.who.accounts.available).toBe(false);
    expect(s.who.accounts.reason).toMatch(/account marker/);
  });

  it('applies operator account labels when supplied', () => {
    const labels = Object.create(null);
    labels[ACCT_X.slice(0, 8)] = 'desk';
    const s = build({ accountLabels: labels });
    expect(s.who.accounts.rows.map((r) => r.label)).toContain('desk');
  });

  it('scarce share counts only fable and mythos, cost and token basis', () => {
    const s = build();
    const fable = s.models.find((m) => m.model === 'claude-fable-5-2');
    expect(s.scarce.costSharePct).toBeCloseTo(fable.costSharePct, 1);
    expect(s.scarce.costSharePct).toBeGreaterThan(s.scarce.tokenSharePct); // priced at 2x in the fixture
    // At or over the cap renders AT CAP; no scarce use renders no cap tag.
    const allScarce = build({ entries: sampleEntries().map((e) => ({ ...e, model: 'claude-fable-5-2' })) });
    expect(allScarce.scarce.costSharePct).toBeGreaterThanOrEqual(allScarce.scarce.capPct);
    expect(screen.renderScreen(allScarce, {}).join('\n')).toContain('AT CAP');
    const noScarce = build({ entries: sampleEntries().map((e) => ({ ...e, model: 'claude-opus-5-5' })) });
    expect(noScarce.scarce.costSharePct).toBe(0);
    expect(screen.renderScreen(noScarce, {}).join('\n')).not.toMatch(/AT CAP|NEAR CAP/);
  });

  it('week window follows the plan reset', () => {
    const s = build();
    expect(Date.parse(s.window.end) - Date.parse(s.window.start)).toBe(7 * 24 * H);
    expect(s.window.basis).toBe('plan');
    const rolled = screen.computeWeekWindow(plan({ sevenDay: { pct: null, resetsAt: new Date(NOW - H).toISOString(), expired: true } }), NOW);
    expect(rolled.basis).toBe('plan-rolled-over');
    expect(rolled.startMs).toBeLessThan(NOW);
    const none = screen.computeWeekWindow({ available: false }, NOW);
    expect(none.basis).toBe('rolling-7d');
    // A rolled-over week that has itself ended never spans more than 7 days.
    const ended = screen.computeWeekWindow(plan({ sevenDay: { pct: null, resetsAt: new Date(NOW - 8 * 24 * H).toISOString(), expired: true } }), NOW);
    expect(ended.basis).toBe('rolling-7d');
    expect(ended.endMs).toBe(NOW);
    expect(ended.endMs - ended.startMs).toBe(7 * 24 * H);
  });

  it('days cover the window and sum to the total', () => {
    const s = build();
    const sum = s.days.reduce((acc, d) => acc + d.costUSD, 0);
    expect(Math.abs(sum - s.total.costUSD) / s.total.costUSD).toBeLessThan(0.01);
    expect(s.days[0].date <= s.days[s.days.length - 1].date).toBe(true);
  });

  it('plan gaps carry a reason instead of n/a', () => {
    const s = build({ plan: plan({ fiveHour: null }) });
    expect(s.plan.fiveHour.status).toBe('unavailable');
    expect(s.plan.fiveHour.reason).toMatch(/5-hour/);
    expect(s.plan.perModel.status).toBe('unavailable');
    const missing = build({ plan: { available: false, error: 'missing state file', fiveHour: null, sevenDay: null } });
    expect(missing.plan.week.reason).toMatch(/missing state file/);
  });

  it('runway is computed from the active block and projects past or before the reset', () => {
    const s = build();
    expect(s.runway.rateSource.kind).toBe('active-5h-block');
    // The fixture's cached plan login ACCT_X burns at NOW-2h and NOW-1h.
    expect(s.runway.fiveHour.status).toBe('ok');
    expect(s.runway.week.status).toBe('ok');
    const w = s.runway.week;
    // projected use at reset is never below what the plan already shows
    expect(w.projectedPctAtReset).toBeGreaterThanOrEqual(w.planPct);
    expect(w.beforeReset).toBe(w.projectedPctAtReset >= 100);
  });

  it('uses the cached login without guessing, but marks tiny plan percentages low-confidence', () => {
    const tagged = build();
    expect(tagged.plan.account).toMatchObject({ id: ACCT_X.slice(0, 8), inferred: false });
    expect(tagged.runway.week.confidence).toBe('normal');
    const m = meta();
    for (const k of Object.keys(m)) m[k].accounts = [ACCT_X];
    const single = build({ sessionMeta: m });
    expect(single.runway.week.confidence).toBe('normal');
    const tiny = build({ sessionMeta: m, plan: plan({ sevenDay: { pct: screen.RUNWAY_MIN_PLAN_PCT - 1, resetsAt: new Date(NOW + 48 * H).toISOString(), expired: false } }) });
    expect(tiny.runway.week.confidence).toBe('low');
    const text = screen.renderScreen(tiny, {}).join('\n');
    expect(text).toContain('LOW CONFIDENCE');
  });

  it('does not assign untagged plan state to even a single locally marked login', () => {
    const s = build({ entries: [entry()], plan: plan({ account8: undefined }) });
    expect(s.plan.account).toBeNull();
    expect(s.runway.week.status).toBe('unavailable');
    expect(s.runway.week.reason).toMatch(/login.*unknown/i);
    const text = screen.renderScreen(s, {}).join('\n');
    expect(text).toMatch(/login unknown/i);
    expect(text).not.toMatch(/inferred|AT CAP|NEAR CAP/);
  });

  it('does not calibrate a switched login from the previous login when it has no local use', () => {
    const s = build({
      entries: [entry({ model: 'claude-fable-5-2' })],
      plan: plan({ account8: ACCT_Y.slice(0, 8), sevenDay: { pct: 0, resetsAt: new Date(NOW + 48 * H).toISOString(), expired: false } }),
    });
    expect(s.plan.account.id).toBe(ACCT_Y.slice(0, 8));
    expect(s.scarce.byAccount[0]).toMatchObject({ account: ACCT_X.slice(0, 8), costSharePct: 100 });
    expect(s.runway.week.status).toBe('unavailable');
    expect(s.runway.week.reason).toMatch(/matching account marker/);
    const text = screen.renderScreen(s, {}).join('\n');
    expect(text).toMatch(/acct 11111111.*local only/);
    expect(text).not.toMatch(/AT CAP|NEAR CAP|another login/);
  });

  it('refuses ambiguous account prefixes instead of merging logins for calibration', () => {
    const m = meta();
    m['s-lane'].accounts = ['11111111-aaaa-bbbb-cccc-dddddddddddd'];
    const s = build({ sessionMeta: m });
    expect(s.plan.account.id).toBe(ACCT_X.slice(0, 8));
    expect(s.runway.week.status).toBe('unavailable');
    expect(s.runway.week.reason).toMatch(/matching account marker/);
    expect(screen.renderScreen(s, {}).join('\n')).not.toMatch(/AT CAP|NEAR CAP/);
  });

  it('scarce view names the account closest to the cap', () => {
    const s = build();
    expect(s.scarce.byAccount.length).toBeGreaterThan(1);
    const top = Math.max(...s.scarce.byAccount.map((a) => a.costSharePct));
    expect(s.scarce.highest.costSharePct).toBe(Math.max(top, s.scarce.costSharePct));
    const text = screen.renderScreen(s, {}).join('\n');
    for (const a of s.scarce.byAccount) expect(text).toContain(a.label);
  });

  it('runway refuses on 0% with local spend, and on stale state', () => {
    const zero = build({ plan: plan({ sevenDay: { pct: 0, resetsAt: new Date(NOW + 48 * H).toISOString(), expired: false } }) });
    expect(zero.runway.week.status).toBe('disagree');
    const stale = build({ plan: plan({ stale: true }) });
    expect(stale.runway.week.status).toBe('unavailable');
    expect(stale.runway.week.reason).toMatch(/stale/);
  });

  // Reviewer worked example (PR 613 F1): the plan % is as of the probe's read,
  // so calibration stops at the read and the spend since it is added on top.
  function readOlderThanEntries(over = {}) {
    const m = meta();
    for (const k of Object.keys(m)) m[k].accounts = [ACCT_X]; // one login: not inferred
    const M = 60 * 1000;
    return build({
      sessionMeta: m,
      // $180 between the block start and the read (10 minutes ago), $25 after it.
      // Block cost $205 over 82 minutes = $150/hr.
      entries: [
        entry({ ts: NOW - 82 * M, input: 100000000 }),
        entry({ ts: NOW - 40 * M, input: 80000000 }),
        entry({ ts: NOW - 5 * M, input: 25000000 }),
      ],
      plan: plan({
        fiveHour: { pct: 60, resetsAt: new Date(NOW + 50 * M).toISOString(), expired: false },
        updatedAt: new Date(NOW - 10 * M).toISOString(),
        ageMs: 10 * M,
      }),
      ...over,
    });
  }

  it('runway calibrates only up to the plan read and adds the spend since it', () => {
    const s = readOlderThanEntries();
    const r = s.runway.fiveHour;
    expect(r.status).toBe('ok');
    expect(r.ratePerHourUSD).toBeCloseTo(150, 6);
    expect(r.calibrationCostUSD).toBeCloseTo(180, 6);
    expect(r.costSinceReadUSD).toBeCloseTo(25, 6);
    expect(r.usdPerPlanPct).toBeCloseTo(3.0, 6);
    expect(r.planPct).toBe(60);
    expect(r.estPctNow).toBeCloseTo(68.3, 1);
    // $95 left at $150/hr: runs out ~38 minutes from now, before the 50-minute reset.
    expect((Date.parse(r.runsOutAt) - NOW) / 60000).toBeCloseTo(38, 0);
    expect(r.beforeReset).toBe(true);
    expect(r.projectedPctAtReset).toBeCloseTo(110, 1);
    const text = screen.renderScreen(s, {}).join('\n');
    expect(text).toMatch(/5h\s+runs out/);
  });

  it('a 0% read with spend only after it is unavailable, not a login disagreement', () => {
    const M = 60 * 1000;
    const s = readOlderThanEntries({
      entries: [entry({ ts: NOW - 5 * M, input: 25000000 })],
      plan: plan({
        fiveHour: { pct: 0, resetsAt: new Date(NOW + 4 * H).toISOString(), expired: false },
        updatedAt: new Date(NOW - 10 * M).toISOString(),
      }),
    });
    expect(s.runway.fiveHour.status).toBe('unavailable');
    expect(s.runway.fiveHour.reason).toMatch(/after that read/);
    expect(s.runway.fiveHour.reason).not.toMatch(/another login/);
  });

  it('runway reports idle when no block is active', () => {
    const s = build({ entries: sampleEntries().filter((e) => e.ts < NOW - 6 * H) });
    expect(s.localBlock).toBeNull();
    expect(s.runway.week.status).toBe('idle');
  });
});

describe('usage-screen render', () => {
  it('plain mode has no escape bytes; colour mode does', () => {
    const s = build();
    const plain = screen.renderScreen(s, { color: false }).join('\n');
    expect(plain).not.toMatch(/\x1b/);
    for (const h of ['PLAN', 'SCARCE', 'RUNWAY', 'WHO', 'DAYS', 'MODELS']) expect(plain).toContain(h);
    const colored = screen.renderScreen(s, { color: true }).join('\n');
    expect(colored).toMatch(/\x1b\[38;2;/);
  });

  it('renders plan gaps as not available with the reason', () => {
    const s = build({ plan: plan({ fiveHour: null }) });
    const text = screen.renderScreen(s, {}).join('\n');
    expect(text).toMatch(/5h\s+not available: .*5-hour/);
    expect(text).not.toMatch(/\bn\/a\b(?! ·)/);
  });

  it('strips control bytes from labels', () => {
    const m = meta();
    const s = build({ sessionMeta: m });
    s.who.roles[0].role = 'evil\u001b[31m';
    const text = screen.renderScreen(s, {}).join('\n');
    expect(text).not.toMatch(/\x1b/);
  });

  it('strips bidi, zero-width and BOM characters from the free-form state path', () => {
    const missing = { available: false, error: 'missing state file', fiveHour: null, sevenDay: null };
    const s = build({ plan: missing, statePath: '/tmp/a\u202Egnp.\u200B\u2066\uFEFF\u061C/usage-state.json' });
    const text = screen.renderScreen(s, {}).join('\n');
    expect(text).toContain('/tmp/agnp./usage-state.json');
    expect(text).not.toMatch(/[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/);
  });

  it('stacked-bar allocation always fills the width', () => {
    for (const shares of [[50, 30, 20], [99.9, 0.05, 0.05], [1, 1, 1], [0, 0, 5]]) {
      expect(screen.allocate(shares, 40).reduce((a, b) => a + b, 0)).toBe(40);
    }
    expect(screen.sparkline([0, 1, 2, 4])).toHaveLength(4);
    expect(screen.blockBar(50, 10)).toBe('▰▰▰▰▰▱▱▱▱▱');
  });
});

describe('usage-screen plan state location', () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-screen-'));
  });
  afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function makeRepoWithWorktree() {
    const main = path.join(tmp, 'main');
    const wt = path.join(main, '.worktrees', 'wt1');
    const gitdir = path.join(main, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(gitdir, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
    fs.writeFileSync(path.join(gitdir, 'commondir'), '../..\n');
    return { main, wt };
  }

  it('finds the main checkout of a linked worktree; a main checkout has none', () => {
    const { main, wt } = makeRepoWithWorktree();
    expect(screen.mainCheckoutRoot(wt)).toBe(main);
    expect(screen.mainCheckoutRoot(main)).toBeNull();
  });

  it('falls back to the main checkout copy only when the project copy is missing', () => {
    const { main, wt } = makeRepoWithWorktree();
    const env = { HOME: path.join(tmp, 'home') };
    expect(screen.resolveScreenStatePath({ env, cwd: wt }).source).toBe('project');
    fs.mkdirSync(path.join(main, '_runs', 'os'), { recursive: true });
    fs.writeFileSync(path.join(main, '_runs', 'os', 'usage-state.json'), '{}');
    const r = screen.resolveScreenStatePath({ env, cwd: wt });
    expect(r.source).toBe('main-checkout');
    expect(r.path).toBe(path.join(main, '_runs', 'os', 'usage-state.json'));
    fs.mkdirSync(path.join(wt, '_runs', 'os'), { recursive: true });
    fs.writeFileSync(path.join(wt, '_runs', 'os', 'usage-state.json'), '{}');
    expect(screen.resolveScreenStatePath({ env, cwd: wt }).source).toBe('project');
  });

  it('explicit and env overrides win; a null cwd never throws', () => {
    expect(screen.resolveScreenStatePath({ statePath: '/x', env: {} }).source).toBe('flag');
    expect(screen.resolveScreenStatePath({ env: { FORGE_USAGE_STATE: '/y' } }).source).toBe('env');
    expect(screen.resolveScreenStatePath({ env: {}, cwd: null }).path).toBeNull();
  });

  it('loads an account label file and reports a bad one', () => {
    const good = path.join(tmp, 'labels.json');
    fs.writeFileSync(good, JSON.stringify({ [ACCT_X.slice(0, 8)]: 'desk\u001b[31m', 'not-hex!': 'x' }));
    const r = screen.loadAccountLabels({ FORGE_USAGE_ACCOUNT_LABELS: good });
    expect(r.error).toBeNull();
    expect(r.labels[ACCT_X.slice(0, 8)]).toBe('desk31m');
    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, 'nope');
    expect(screen.loadAccountLabels({ FORGE_USAGE_ACCOUNT_LABELS: bad }).error).toMatch(/JSON/);
    expect(screen.loadAccountLabels({}).error).toBeNull();
  });

  it('accepts only 8-hex or full-uuid label keys and never splits a surrogate pair', () => {
    const f = path.join(tmp, 'labels2.json');
    const astral = '\u{1D400}'; // one code point, two UTF-16 units
    fs.writeFileSync(f, JSON.stringify({
      '--------': 'dash only',
      '1111111-': 'seven hex',
      [ACCT_Y]: 'full uuid',
      [ACCT_X.slice(0, 8)]: astral.repeat(30),
    }));
    const r = screen.loadAccountLabels({ FORGE_USAGE_ACCOUNT_LABELS: f });
    expect(Object.keys(r.labels).sort()).toEqual([ACCT_X.slice(0, 8), ACCT_Y].sort());
    const capped = r.labels[ACCT_X.slice(0, 8)];
    expect(Array.from(capped)).toHaveLength(24);
    expect(capped).toBe(astral.repeat(24));
  });
});
