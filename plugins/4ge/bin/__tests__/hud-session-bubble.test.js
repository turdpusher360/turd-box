import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

// Statusline usage row + per-session companion bubble (S768, operator ruling "Both").
// (1) 7d stays visible while a speech bubble or insight is up. The statusline shows
//     no 5h at all; 7d sits last on row 2 and drops last (operator 2026-11-02).
// (2) A message raised by session X shows only on X's statusline. A message with no
//     session id (legacy writers, the .claude os-boot path) stays global, matching the
//     unstamped-meta rule in hud-data-loader applySessionIsolation.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _require = createRequire(import.meta.url);
const BIN = path.resolve(__dirname, '..');
const ENGINE_PATH = path.join(BIN, 'hud-engine.cjs');
const STATE_MOD = path.join(BIN, 'companion-state.cjs');
const INSIGHTS_PATH = path.join(BIN, 'companion-insights.cjs');
const MOCK_HEALTHY = path.join(BIN, 'mocks', 'healthy.json');
const REFRESH_HOOK = path.resolve(BIN, '..', 'hooks', 'hud-message-refresh.cjs');
const { stripAnsi, displayWidth } = _require(path.join(BIN, 'hud-palette.cjs'));

let tmpDir;
let statePath;
let saved;

function freshModules() {
  for (const key of Object.keys(_require.cache)) {
    if (key.includes('hud-engine') || key.includes('hud-palette') || key.includes('hud-state') || key.includes('hud-canvas') || key.includes('hud-zone') ||
        key.includes('companion-state') || key.includes('companion-insights') || key.includes('companion-config')) {
      delete _require.cache[key];
    }
  }
}

function freshState() {
  freshModules();
  return _require(STATE_MOD);
}

// The engine requires companion-insights lazily at render time; a cache entry
// placed after the fresh require is what it picks up (same seam as hud-engine.test.js).
function freshEngine(insight = null) {
  freshModules();
  const mod = _require(ENGINE_PATH);
  const calls = [];
  _require.cache[INSIGHTS_PATH] = {
    exports: { getInsight: (state, opts) => { calls.push(opts); return insight; } },
  };
  return { mod, insightCalls: calls };
}

function statuslineRows(mod, { sessionId, liveSessionId, rateLimits, cols = 120, session, git, maxRows = 8, repo } = {}) {
  const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
  // `repo` sets the row-1 repo label (the project root's basename).
  state.projectRoot = repo ? path.join(tmpDir, repo) : tmpDir;
  state.terminal = { cols, rows: 24 };
  if (session) Object.assign(state.session, session);
  if (git) state.git = git;
  if (sessionId === undefined) delete state.session.id;
  else state.session.id = sessionId;
  if (liveSessionId) state.sessionIsolation = { liveSessionId };
  // No stdin rate_limits: the loader leaves its 'N/A' sentinel (hud-data-loader
  // readDisk fallback), which renders no 5h/7d.
  if (rateLimits === null) state.session.rateLimits = 'N/A';
  else if (rateLimits) state.session.rateLimits = rateLimits;
  return stripAnsi(mod.renderStatusLine(state, maxRows)).split('\n');
}

const nowSec = () => Math.floor(Date.now() / 1000);
const USAGE = () => ({
  fiveHour: 42,
  sevenDay: 61,
  fiveHourResetsAt: nowSec() + 3 * 3600,
  sevenDayResetsAt: nowSec() + 4 * 86400,
});

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-session-bubble-'));
  fs.mkdirSync(path.join(tmpDir, '_runs', 'os'), { recursive: true });
  statePath = path.join(tmpDir, '_runs', 'os', '.companion-state.json');
  saved = { statePath: process.env.COMPANION_STATE_PATH, projectDir: process.env.CLAUDE_PROJECT_DIR };
  process.env.COMPANION_STATE_PATH = statePath;
  // No .4ge/config.json under tmpDir: companion config runs on its defaults
  // (messageCooldownS 45, min dwell 6s/10s/15s), the values that made one
  // session's bubble block every other session's.
  process.env.CLAUDE_PROJECT_DIR = tmpDir;
});

afterEach(() => {
  delete _require.cache[INSIGHTS_PATH];
  if (saved.statePath === undefined) delete process.env.COMPANION_STATE_PATH;
  else process.env.COMPANION_STATE_PATH = saved.statePath;
  if (saved.projectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = saved.projectDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('statusline data rows stay visible under a bubble', () => {
  it('keeps rows 1-2 as data while the own-session bubble is up: the voice takes row 3', () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE() });

    expect(rows[0]).toContain('◈');
    expect(rows.join('\n')).not.toContain('5h:');
    expect(rows[1]).toMatch(/7d:61% ↻\S+$/);
    expect((rows[0] + rows[1]).match(/↻/g) || []).toHaveLength(1);
    expect(rows[2]).toContain('own voice');
    expect(rows[0] + rows[1]).not.toContain('own voice');
  });

  it('keeps the data rows when an insight (not a message) is the voice', () => {
    const { mod } = freshEngine('Check the current handoff before edits.');
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE() });

    expect(rows[2]).toContain('Check the current handoff before edits.');
    expect(rows[0]).toContain('◈');
    expect(rows.join('\n')).not.toContain('5h:');
    expect(rows[1]).toMatch(/7d:61% ↻\S+$/);
  });

  it('shows no usage when there are no rate limits, and the voice still takes row 3', () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: null });

    expect(rows[0]).toContain('◈');
    expect(rows[2]).toContain('own voice');
    expect(rows.slice(0, 3).join('\n')).not.toMatch(/5h:|7d:/);
  });

  it('fits every row to a narrow terminal and keeps 7d on row 2', () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE(), cols: 32 });

    expect(rows[1]).toContain('7d:61%');
    expect(rows[2]).toContain('own voice');
    for (const row of rows.slice(0, 3)) expect(displayWidth(row)).toBeLessThanOrEqual(32);
  });

  it('shows no 5h in the no-bubble layout and puts 7d last on row 2', () => {
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE() });

    expect(rows.join('\n')).not.toContain('5h:');
    expect(rows[0]).not.toContain('7d:');
    expect(rows[1]).toMatch(/ {2}· {2}7d:61% ↻\S+$/);
  });

  // Claude Code drops a window it does not have (each of five_hour and seven_day may
  // be absent), and a plan with no 5h limit sends seven_day alone. The loader keeps
  // the absent tier null; the canonical state must not clamp it to a fake 0%.
  it.each([200, 71, 32])('renders a seven_day-only stdin with 7d last on row 2 and no 5h, at %i columns', (cols) => {
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, {
      sessionId: 'sess-A',
      rateLimits: { fiveHour: null, sevenDay: 6, fiveHourResetsAt: null, sevenDayResetsAt: nowSec() + 4 * 86400 },
      cols,
    });

    expect(rows.join('\n')).not.toContain('5h:');
    expect(rows[1]).toMatch(/7d:6%( ↻\S+)?$/);
    for (const row of rows.slice(0, 3)) expect(displayWidth(row)).toBeLessThanOrEqual(cols);
  });
});

// Operator report 2026-10-29 at a ~71-column terminal: a full row 2 cut 7d.
// Operator 2026-11-02: no 5h; 7d last on row 2, dropped last.
describe('statusline usage at the operator width', () => {
  const OPERATOR_COLS = 71;
  const busySession = (contextTokens) => ({
    toolCount: 136,
    uptime: 110 * 60000,
    cost: 11.21,
    contextTokens,
    contextWindowSize: 1000000,
  });
  const busyGit = {
    branch: 'main', dirty: true, uncommittedFiles: 15, ahead: 1, behind: 22,
    recentCommits: [{ subject: 'docs(session): S764 closeout — continuity (cartridge + TASKING + logs)' }],
  };

  it('keeps 7d on a full row 2', () => {
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: OPERATOR_COLS, session: busySession(285000), git: busyGit,
    });

    expect(rows[1]).toContain('main+15');
    expect(rows[1]).toMatch(/7d:61% ↻\S+$/);
    expect(displayWidth(rows[1])).toBeLessThanOrEqual(OPERATOR_COLS);
  });

  it('drops the other row-2 segments before 7d, then its countdown', () => {
    const { mod } = freshEngine();
    const wide = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: 200, session: busySession(285000), git: busyGit,
    });
    const at7d = wide[1].indexOf('7d:');
    // One cell short of the whole row: ⊥ (rightmost of the others) goes, 7d stays whole.
    const short = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: displayWidth(wide[1]) - 1, session: busySession(285000), git: busyGit,
    });
    expect(short[1]).not.toContain('⊥');
    expect(short[1]).toMatch(/main\+15 .*7d:61% ↻\S+$/);
    // Room for 7d with its countdown and nothing else: the branch goes too.
    const only = displayWidth(wide[1].slice(0, wide[1].indexOf('main+15'))) + displayWidth(wide[1].slice(at7d));
    const alone = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: only, session: busySession(285000), git: busyGit,
    });
    expect(alone[1]).toMatch(/7d:61% ↻\S+$/);
    expect(alone[1]).not.toContain('main');
    // Narrower than 7d with its countdown: the bare figure stays.
    const bare = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: only - 1, session: busySession(285000), git: busyGit,
    });
    expect(bare[1]).toMatch(/7d:61%$/);
    expect(bare[1]).not.toContain('↻');
    for (const [rows, cols] of [[short, displayWidth(wide[1]) - 1], [alone, only], [bare, only - 1]]) {
      expect(displayWidth(rows[1])).toBeLessThanOrEqual(cols);
    }
  });

  it('cuts a long branch before 7d, never after it', () => {
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: 40, session: busySession(285000),
      git: { ...busyGit, branch: 'lane-8/hud-statusline-r1-20261029-s770-long' },
    });

    expect(rows[1]).toMatch(/lane-8\/\S*…\S* {2}· {2}7d:61% ↻\S+$/);
    expect(displayWidth(rows[1])).toBeLessThanOrEqual(40);
  });

  it('keeps the context readout on row 1, with no 5h, when it is over the line', () => {
    const { mod } = freshEngine();
    const wide = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: 200, session: busySession(330000), git: busyGit,
    });
    // The width at which `◈ 330k/320k compact` no longer fits: the plain figure stays.
    const cols = displayWidth(wide[0].slice(0, wide[0].indexOf('compact') + 'compact'.length)) - 1;
    const rows = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols, session: busySession(330000), git: busyGit,
    });

    expect(rows[0]).toContain('◈ 330k/320k');
    expect(rows[0]).not.toContain('5h:');
    expect(displayWidth(rows[0])).toBeLessThanOrEqual(cols);
  });
});

// PR #566 review: a 1- or 2-row ceiling sliced the voice away. 7d stays beside
// the voice at narrow widths.
describe('statusline bubble at narrow widths and low row ceilings', () => {
  const busy = {
    session: { toolCount: 136, uptime: 110 * 60000, cost: 11.21, contextTokens: 285000, contextWindowSize: 1000000 },
    git: { branch: 'main', dirty: true, uncommittedFiles: 15, ahead: 1, behind: 22, recentCommits: [{ subject: 'docs: closeout' }] },
  };

  it.each([32, 71])('keeps 7d visible beside the voice at %i columns', (cols) => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE(), cols, ...busy });

    expect(rows.join('\n')).not.toContain('5h:');
    expect(rows[1]).toMatch(/7d:61%( ↻\S+)?$/);
    expect(rows[2]).toContain('own voice');
    for (const row of rows.slice(0, 3)) expect(displayWidth(row)).toBeLessThanOrEqual(cols);
  });

  it.each([[1, 0], [2, 1]])('puts the voice on the last row a --max-rows %i ceiling renders', (maxRows, voiceRow) => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE(), maxRows });
    const content = rows.filter((row) => row.trim() !== '');

    expect(content).toHaveLength(maxRows);
    expect(rows[voiceRow]).toContain('own voice');
    if (maxRows === 2) expect(rows[0]).toContain('◈');
    expect(rows.join('\n')).not.toContain('5h:');
  });

  // Operator pick 2026-10-29 ("Remove only the arrows"): row 2 carries no ↑ ahead
  // or ↓ behind. At the operator's 71 columns it ends with 7d (operator 2026-11-02),
  // and row 1 ends with the context readout: no 5h.
  it('drops the ahead/behind arrows from row 2 at 71 columns', () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, {
      sessionId: 'sess-A', rateLimits: USAGE(), cols: 71, repo: 'Sand_Box_Dev-lane-08',
      session: { ...busy.session, contextTokens: 285000 }, git: busy.git,
    });

    expect(rows[0]).toMatch(/◈ 285k\/320k$/);
    expect(rows[1]).not.toMatch(/[↑↓]/);
    expect(rows[1]).toMatch(/main\+15 {2}· {2}Σ ~\d+h {2}· {2}110m {2}· {2}⊥ 136 {2}· {2}7d:61% ↻\S+$/);
    expect(rows[2]).toContain('own voice');
    for (const row of rows.slice(0, 3)) expect(displayWidth(row)).toBeLessThanOrEqual(71);
  });

  it('leaves a 3-row ceiling with the voice on row 3', () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE(), maxRows: 3 });

    expect(rows[2]).toContain('own voice');
    expect(rows[1]).toContain('7d:61%');
  });
});

describe('statusline bubble is scoped to its session', () => {
  it('does not show a bubble raised by another session', () => {
    freshState().signalMessage('foreign voice', { tier: 'signal', sessionId: 'sess-B' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-A', rateLimits: USAGE() });

    expect(rows.join('\n')).not.toContain('foreign voice');
    // The data rows render instead: row 1 carries the context readout, row 2 ends with 7d.
    expect(rows[0]).toContain('◈');
    expect(rows[1]).toMatch(/7d:61% ↻\S+$/);
  });

  it("shows the session's own bubble", () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    expect(statuslineRows(mod, { sessionId: 'sess-A' })[2]).toContain('own voice');
    expect(statuslineRows(mod, { sessionId: 'sess-B' }).join('\n')).not.toContain('own voice');
  });

  it('keys on the live stdin session id over a disk-derived session.id', () => {
    freshState().signalMessage('own voice', { tier: 'signal', sessionId: 'sess-A' });
    const { mod } = freshEngine();
    const rows = statuslineRows(mod, { sessionId: 'sess-meta', liveSessionId: 'sess-A' });
    expect(rows[2]).toContain('own voice');
  });

  it('shows an unscoped (legacy) message on every session, under the own-session one', () => {
    const cs = freshState();
    cs.signalMessage('legacy voice', { tier: 'signal' });
    const { mod } = freshEngine();
    expect(statuslineRows(mod, { sessionId: 'sess-A' })[2]).toContain('legacy voice');
    expect(statuslineRows(mod, { sessionId: 'sess-B' })[2]).toContain('legacy voice');

    freshState().signalMessage('own voice', { tier: 'flash', sessionId: 'sess-A' });
    const again = freshEngine().mod;
    expect(statuslineRows(again, { sessionId: 'sess-A' })[2]).toContain('own voice');
    expect(statuslineRows(again, { sessionId: 'sess-B' })[2]).toContain('legacy voice');
  });

  it("passes the live session id to getInsight so insight rotation is the session's own", () => {
    const { mod, insightCalls } = freshEngine();
    statuslineRows(mod, { sessionId: 'sess-A' });
    expect(insightCalls.length).toBeGreaterThan(0);
    expect(insightCalls[0]).toEqual({ sessionId: 'sess-A' });
  });
});

describe('companion-state per-session message slots', () => {
  it('keeps each session in its own slot', () => {
    const cs = freshState();
    cs.signalMessage('from A', { tier: 'signal', sessionId: 'sess-A' });
    cs.signalMessage('from B', { tier: 'signal', sessionId: 'sess-B' });

    expect(cs.activeMessage('sess-A').text).toBe('from A');
    expect(cs.activeMessage('sess-B').text).toBe('from B');
    expect(cs.activeMessage('sess-C')).toBeNull();
    // A reader with no session id sees only the unscoped slot.
    expect(cs.activeMessage()).toBeNull();
  });

  it("applies tier, dwell and cooldown per slot: B's critical never blocks A's flash", () => {
    const cs = freshState();
    cs.signalMessage('B critical', { tier: 'critical', sessionId: 'sess-B' });
    cs.signalMessage('A flash', { tier: 'flash', sessionId: 'sess-A' });
    expect(cs.activeMessage('sess-A').text).toBe('A flash');

    // Within one slot the policy still holds: a lower tier cannot replace B's critical.
    cs.signalMessage('B flash', { tier: 'flash', sessionId: 'sess-B' });
    expect(cs.activeMessage('sess-B').text).toBe('B critical');
  });

  it("refreshes only the named session's message", () => {
    const cs = freshState();
    const at = Date.now() - 5000;
    fs.writeFileSync(statePath, JSON.stringify({
      stateKey: 'idle',
      sessionMessages: {
        'sess-A': { text: 'a', at, ttl: 30000, tier: 'signal' },
        'sess-B': { text: 'b', at, ttl: 30000, tier: 'signal' },
      },
      message: { text: 'legacy', at, ttl: 30000, tier: 'signal' },
    }));
    cs.refreshMessage('sess-A');
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(s.sessionMessages['sess-A'].at).toBeGreaterThan(at);
    expect(s.sessionMessages['sess-B'].at).toBe(at);
    expect(s.message.at).toBe(at);
  });

  it("startBoot clears only the booting session's slot; without an id only the unscoped slot", () => {
    const cs = freshState();
    cs.signalMessage('legacy', { tier: 'critical' });
    cs.signalMessage('from A', { tier: 'critical', sessionId: 'sess-A' });
    cs.signalMessage('from B', { tier: 'critical', sessionId: 'sess-B' });

    cs.startBoot(8, { sessionId: 'sess-A' });
    expect(cs.activeMessage('sess-A').text).toBe('legacy');
    expect(cs.activeMessage('sess-B').text).toBe('from B');

    cs.startBoot(8);
    expect(cs.activeMessage()).toBeNull();
    expect(cs.activeMessage('sess-B').text).toBe('from B');
  });

  it('prunes expired slots and keeps at most the newest 64', () => {
    const cs = freshState();
    const now = Date.now();
    const sessionMessages = { 'sess-old': { text: 'old', at: now - 999999, ttl: 15000, tier: 'flash' } };
    for (let i = 0; i < 70; i++) {
      sessionMessages[`sess-${i}`] = { text: `m${i}`, at: now - 70 + i, ttl: 120000, tier: 'critical' };
    }
    fs.writeFileSync(statePath, JSON.stringify({ stateKey: 'idle', sessionMessages }));
    cs.signalMessage('newest', { tier: 'critical', sessionId: 'sess-new' });

    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const keys = Object.keys(s.sessionMessages);
    expect(keys.length).toBe(64);
    expect(keys).toContain('sess-new');
    expect(keys).toContain('sess-69');
    expect(keys).not.toContain('sess-old');
    expect(keys).not.toContain('sess-0');
  });

  it('sanitizes the session id: no prototype write, no path characters', () => {
    const cs = freshState();
    cs.signalMessage('proto', { tier: 'signal', sessionId: '__proto__' });
    cs.signalMessage('slash', { tier: 'signal', sessionId: 'a/b' });
    expect(({}).text).toBeUndefined();
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(Object.keys(s.sessionMessages).sort()).toEqual(['ab', 'proto']);
    expect(cs.activeMessage('__proto__').text).toBe('proto');
  });

  it('keeps the unscoped API working for callers that pass no session id', () => {
    const cs = freshState();
    cs.signalMessage('plain');
    expect(cs.activeMessage().text).toBe('plain');
    expect(cs.activeMessage('sess-A').text).toBe('plain');
  });
});

describe('hud-message-refresh hook', () => {
  it("refreshes only the prompting session's message", () => {
    const at = Date.now() - 5000;
    fs.writeFileSync(statePath, JSON.stringify({
      stateKey: 'idle',
      sessionMessages: {
        'sess-A': { text: 'a', at, ttl: 30000, tier: 'signal' },
        'sess-B': { text: 'b', at, ttl: 30000, tier: 'signal' },
      },
    }));
    const childEnv = { ...process.env, COMPANION_STATE_PATH: statePath, CLAUDE_PROJECT_DIR: tmpDir };
    delete childEnv.CLAUDE_PLUGIN_DATA;
    delete childEnv.CLAUDE_PLUGIN_ROOT;
    const res = spawnSync(process.execPath, [REFRESH_HOOK], {
      input: JSON.stringify({ session_id: 'sess-A', cwd: tmpDir, prompt: 'hi' }),
      encoding: 'utf8',
      env: childEnv,
      timeout: 10000,
    });
    expect(res.status).toBe(0);
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(s.sessionMessages['sess-A'].at).toBeGreaterThan(at);
    expect(s.sessionMessages['sess-B'].at).toBe(at);
  });
});

describe('hud-x readCompanionMessage', () => {
  it("reads the session's own slot first, then the unscoped slot", () => {
    const hx = _require(path.join(BIN, 'hud-x', 'engine.cjs'));
    const dir = path.join(tmpDir, '_runs', 'os');
    const now = Date.now();
    fs.writeFileSync(path.join(dir, '.companion-state.json'), JSON.stringify({
      message: { text: 'legacy', at: now, ttl: 30000, tier: 'signal' },
      sessionMessages: { 'sess-A': { text: 'own', at: now, ttl: 30000, tier: 'flash' } },
    }));
    expect(hx.readCompanionMessage(dir, now, 'sess-A')).toEqual({ text: 'own', tier: 'flash' });
    expect(hx.readCompanionMessage(dir, now, 'sess-B')).toEqual({ text: 'legacy', tier: 'signal' });
    expect(hx.readCompanionMessage(dir, now)).toEqual({ text: 'legacy', tier: 'signal' });
  });
});
