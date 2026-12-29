import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// 2.11.15 fix 5: the opt-in hud-x statusline kept one insight cache file for
// every session and called getInsight with no session id, so one session's
// insight showed in another's statusline for up to a minute.

const require = createRequire(import.meta.url);
const INSIGHTS_PATH = require.resolve('../../companion-insights.cjs');
const ENGINE_PATH = require.resolve('../engine.cjs');

let tmpDir;
let calls;
let savedInsights;
let savedNoInsight;

function loadEngineWithInsights(textFor) {
  calls = [];
  require.cache[INSIGHTS_PATH] = {
    id: INSIGHTS_PATH,
    filename: INSIGHTS_PATH,
    loaded: true,
    exports: {
      getInsight(state, opts) {
        calls.push(opts);
        return textFor(opts && opts.sessionId);
      },
    },
  };
  delete require.cache[ENGINE_PATH];
  return require(ENGINE_PATH);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hudx-insight-'));
  savedInsights = require.cache[INSIGHTS_PATH];
  savedNoInsight = process.env.HUDX_NO_INSIGHT;
  delete process.env.HUDX_NO_INSIGHT;
});

afterEach(() => {
  if (savedInsights) require.cache[INSIGHTS_PATH] = savedInsights;
  else delete require.cache[INSIGHTS_PATH];
  delete require.cache[ENGINE_PATH];
  if (savedNoInsight === undefined) delete process.env.HUDX_NO_INSIGHT;
  else process.env.HUDX_NO_INSIGHT = savedNoInsight;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
});

describe('hud-x insight cache per session', () => {
  it("does not show session A's cached insight to session B inside the refresh window", () => {
    const engine = loadEngineWithInsights(sid => `insight for ${sid || 'none'}`);
    const now = Date.now();
    expect(engine.readInsightCached(tmpDir, {}, now, 'sess-A')).toBe('insight for sess-A');
    expect(engine.readInsightCached(tmpDir, {}, now + 1000, 'sess-B')).toBe('insight for sess-B');
  });

  it('passes the session id to getInsight so rotation is per session', () => {
    const engine = loadEngineWithInsights(() => 'x');
    engine.readInsightCached(tmpDir, {}, Date.now(), 'sess-A');
    expect(calls).toEqual([{ sessionId: 'sess-A' }]);
  });

  it('still caches per session inside the refresh window', () => {
    const engine = loadEngineWithInsights(sid => `insight for ${sid}`);
    const now = Date.now();
    engine.readInsightCached(tmpDir, {}, now, 'sess-A');
    engine.readInsightCached(tmpDir, {}, now + 1000, 'sess-A');
    expect(calls).toHaveLength(1);
  });

  it('keeps the shared cache and no-id call when there is no session id', () => {
    const engine = loadEngineWithInsights(() => 'shared');
    const now = Date.now();
    expect(engine.readInsightCached(tmpDir, {}, now)).toBe('shared');
    expect(calls).toEqual([undefined]);
    expect(fs.existsSync(path.join(tmpDir, 'hud-x', 'insight-cache.json'))).toBe(true);
  });

  // The render path: buildViewModel must hand stdin.session_id to the insight
  // cache, or every session falls back to the shared file with no test failing.
  it('buildViewModel uses the stdin session id for the insight cache', () => {
    const engine = loadEngineWithInsights(sid => `insight for ${sid || 'none'}`);
    const vm = engine.buildViewModel({ cwd: tmpDir, stateDir: tmpDir, stdin: { session_id: 'sess_A' }, now: Date.now() });
    expect(vm.companion.insight).toBe('insight for sess_A');
    expect(fs.existsSync(path.join(tmpDir, 'hud-x', 'insight-cache-sessA.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'hud-x', 'insight-cache.json'))).toBe(false);
  });

  it('prunes stale per-session cache files when a new one is created, and keeps the shared and live ones', () => {
    const engine = loadEngineWithInsights(() => 'x');
    const hx = path.join(tmpDir, 'hud-x');
    fs.mkdirSync(hx, { recursive: true });
    const stale = path.join(hx, 'insight-cache-old.json');
    const live = path.join(hx, 'insight-cache-live.json');
    const shared = path.join(hx, 'insight-cache.json');
    for (const p of [stale, live, shared]) fs.writeFileSync(p, '{}');
    const past = (Date.now() - engine.UPTIME_ANCHOR_MAX_AGE_MS - 60 * 1000) / 1000;
    fs.utimesSync(stale, past, past);
    fs.utimesSync(shared, past, past);
    engine.readInsightCached(tmpDir, {}, Date.now(), 'sess-new');
    expect(fs.existsSync(path.join(hx, 'insight-cache-sess-new.json'))).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(shared)).toBe(true);
  });
});
