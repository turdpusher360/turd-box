import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cache = require('../../lib/hud-statusline-cache.cjs');

const ENGINE = path.resolve(__dirname, '..', 'hud-engine.cjs');

function sample(overrides = {}) {
  return Object.assign({
    session_id: 'sess-a',
    transcript_path: null,
    cwd: '/tmp/x',
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    context_window: { used_percentage: 12, total_input_tokens: 1000 },
    cost: { total_cost_usd: 1.5, total_duration_ms: 1000, total_api_duration_ms: 500 },
  }, overrides);
}

describe('hud-statusline-cache', () => {
  const ENV_KEYS = ['FORGE_HUD_CACHE_TTL_MS', 'FORGE_HUD_MIN_RENDER_MS', 'FORGE_HUD_CACHE_JITTER_MS', 'FORGE_HUD_JITTER_MS'];
  let savedEnv;
  let dir;
  let transcript;
  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-sl-cache-test-'));
    transcript = path.join(dir, 't.jsonl');
    fs.writeFileSync(transcript, '{"a":1}\n');
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('cache hit returns the identical output', () => {
    const s = sample({ transcript_path: transcript });
    const out = '\x1b[38;5;75mrow1\x1b[0m\nrow2\n\n\n\n';
    expect(cache.store(s, out, { dir, now: 1000 })).toBe(true);
    expect(cache.lookup(s, { dir, now: 2000 })).toBe(out);
  });

  it('ignores the per-poll duration counters', () => {
    const s = sample({ transcript_path: transcript });
    cache.store(s, 'frame', { dir, now: 1000 });
    const later = sample({ transcript_path: transcript, cost: { total_cost_usd: 1.5, total_duration_ms: 3000, total_api_duration_ms: 900 } });
    expect(cache.lookup(later, { dir, now: 3000 })).toBe('frame');
  });

  it('a fingerprint change re-renders (model, context, cwd, transcript, extra)', () => {
    const s = sample({ transcript_path: transcript });
    cache.store(s, 'frame', { dir, now: 1000, extra: { argv: ['--mode=statusline'] } });
    // minRenderMs 0: the fingerprint alone decides (the hold has its own test below).
    const opts = { dir, now: 2000, extra: { argv: ['--mode=statusline'] }, minRenderMs: 0 };
    expect(cache.lookup(s, opts)).toBe('frame');
    expect(cache.lookup(sample({ transcript_path: transcript, model: { id: 'claude-sonnet-5-5' } }), opts)).toBeNull();
    expect(cache.lookup(sample({ transcript_path: transcript, context_window: { used_percentage: 13 } }), opts)).toBeNull();
    expect(cache.lookup(sample({ transcript_path: transcript, cwd: '/tmp/y' }), opts)).toBeNull();
    expect(cache.lookup(s, Object.assign({}, opts, { extra: { argv: ['--mode=statusline', '--max-rows=4'] } }))).toBeNull();
    fs.appendFileSync(transcript, '{"b":2}\n');
    expect(cache.lookup(s, opts)).toBeNull();
  });

  it('TTL expiry re-renders', () => {
    const s = sample({ transcript_path: transcript });
    cache.store(s, 'frame', { dir, now: 1000 });
    // Exact unjittered CACHE_TTL_MS boundary when jitterMs is explicitly 0.
    expect(cache.lookup(s, { dir, now: 1000 + cache.CACHE_TTL_MS - 1, jitterMs: 0 })).toBe('frame');
    expect(cache.lookup(s, { dir, now: 1000 + cache.CACHE_TTL_MS, jitterMs: 0 })).toBeNull();
    // Default jittered boundary uses effectiveTtlMs(session_id).
    const effTtl = cache.effectiveTtlMs(s.session_id);
    expect(effTtl).toBeGreaterThanOrEqual(cache.CACHE_TTL_MS);
    expect(effTtl).toBeLessThan(cache.CACHE_TTL_MS + cache.CACHE_JITTER_MAX_MS);
    expect(cache.lookup(s, { dir, now: 1000 + effTtl - 1 })).toBe('frame');
    expect(cache.lookup(s, { dir, now: 1000 + effTtl })).toBeNull();
    expect(cache.lookup(s, { dir, now: 999 })).toBeNull(); // clock went backwards
  });

  it('a corrupt or missing cache file is a miss, never a throw', () => {
    const s = sample({ transcript_path: transcript });
    expect(cache.lookup(s, { dir, now: 1 })).toBeNull();
    fs.writeFileSync(cache.cacheFileFor(s.session_id, dir), '{not json');
    expect(cache.lookup(s, { dir, now: 1 })).toBeNull();
    fs.writeFileSync(cache.cacheFileFor(s.session_id, dir), JSON.stringify({ v: 1, sid: 'sess-a', at: 1, fp: 'x', out: '' }));
    expect(cache.lookup(s, { dir, now: 2 })).toBeNull();
  });

  it('two session_ids do not share a cache', () => {
    const a = sample({ transcript_path: transcript });
    const b = sample({ transcript_path: transcript, session_id: 'sess-b' });
    cache.store(a, 'frame-a', { dir, now: 1000 });
    expect(cache.lookup(b, { dir, now: 1001 })).toBeNull();
    cache.store(b, 'frame-b', { dir, now: 1000 });
    expect(cache.lookup(a, { dir, now: 1001 })).toBe('frame-a');
    expect(cache.lookup(b, { dir, now: 1001 })).toBe('frame-b');
    expect(cache.cacheFileFor('sess-a', dir)).not.toBe(cache.cacheFileFor('sess-b', dir));
  });

  it('no session_id means no cache', () => {
    const s = sample({ session_id: undefined });
    expect(cache.store(s, 'frame', { dir })).toBe(false);
    expect(cache.lookup(s, { dir })).toBeNull();
  });

  it('path-unsafe session ids stay inside the cache dir', () => {
    const f = cache.cacheFileFor('../../etc/passwd', dir);
    expect(path.dirname(f)).toBe(dir);
  });

  it('store leaves no temp files behind', () => {
    cache.store(sample({ transcript_path: transcript }), 'frame', { dir, now: 1 });
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('holds a frame younger than MIN_RENDER_MS through stdin and transcript changes, not argv or env', () => {
    const extra = { argv: ['--mode=statusline'], vars: { COLUMNS: '120' } };
    const s = sample({ transcript_path: transcript });
    cache.store(s, 'frame', { dir, now: 1000, extra });
    const busy = sample({ transcript_path: transcript, context_window: { used_percentage: 40 } });
    fs.appendFileSync(transcript, '{"b":2}\n');
    expect(cache.lookup(busy, { dir, now: 1000 + cache.MIN_RENDER_MS - 1, extra })).toBe('frame');
    expect(cache.lookup(busy, { dir, now: 1000 + cache.MIN_RENDER_MS, extra })).toBeNull();
    const wider = { argv: extra.argv, vars: { COLUMNS: '160' } };
    expect(cache.lookup(busy, { dir, now: 1001, extra: wider })).toBeNull();
    expect(cache.lookup(busy, { dir, now: 1001, extra: { argv: ['--mode=statusline', '--max-rows=4'], vars: extra.vars } })).toBeNull();
  });

  it('lookupStale serves the last frame whatever the inputs, within its age cap and argv/env', () => {
    const extra = { argv: ['--mode=statusline'] };
    cache.store(sample({ transcript_path: transcript }), 'frame', { dir, now: 1000, extra });
    const changed = sample({ transcript_path: transcript, model: { id: 'claude-sonnet-5-5' } });
    expect(cache.lookupStale(changed, { dir, now: 1000 + cache.STALE_FRAME_MAX_MS - 1, extra })).toBe('frame');
    expect(cache.lookupStale(changed, { dir, now: 1000 + cache.STALE_FRAME_MAX_MS, extra })).toBeNull();
    expect(cache.lookupStale(changed, { dir, now: 2000, extra: { argv: ['--mode=statusline', '--max-rows=4'] } })).toBeNull();
    expect(cache.lookupStale(sample({ session_id: 'sess-b' }), { dir, now: 2000, extra })).toBeNull();
  });

  describe('defaults, env overrides, and stampede jitter', () => {
    it('exports raised default intervals for 12-session throttling', () => {
      expect(cache.CACHE_TTL_MS).toBe(60000);
      expect(cache.MIN_RENDER_MS).toBe(15000);
      expect(cache.CACHE_JITTER_MAX_MS).toBe(10000);
      expect(cache.STALE_FRAME_MAX_MS).toBe(120000);
    });

    it('resolves valid env overrides and clamps finite integers to [0, 3600000]', () => {
      const env = {
        FORGE_HUD_CACHE_TTL_MS: '45000',
        FORGE_HUD_MIN_RENDER_MS: '20000',
        FORGE_HUD_CACHE_JITTER_MS: '5000',
      };
      expect(cache.resolveTtlMs({ env })).toBe(45000);
      expect(cache.resolveMinRenderMs({ env })).toBe(20000);
      expect(cache.resolveJitterMaxMs({ env })).toBe(5000);

      expect(cache.resolveTtlMs({ env: { FORGE_HUD_CACHE_TTL_MS: ' 0 ' } })).toBe(0);
      expect(cache.resolveMinRenderMs({ env: { FORGE_HUD_MIN_RENDER_MS: '0' } })).toBe(0);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: '0' } })).toBe(0);

      expect(cache.resolveTtlMs({ env: { FORGE_HUD_CACHE_TTL_MS: '3600000' } })).toBe(3600000);
      expect(cache.resolveTtlMs({ env: { FORGE_HUD_CACHE_TTL_MS: '9999999' } })).toBe(3600000);
      expect(cache.resolveMinRenderMs({ env: { FORGE_HUD_MIN_RENDER_MS: '5000000' } })).toBe(3600000);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: '4000000' } })).toBe(3600000);

      // Reads process.env when opts.env is omitted.
      process.env.FORGE_HUD_CACHE_TTL_MS = '25000';
      process.env.FORGE_HUD_MIN_RENDER_MS = '8000';
      process.env.FORGE_HUD_CACHE_JITTER_MS = '2500';
      expect(cache.resolveTtlMs()).toBe(25000);
      expect(cache.resolveMinRenderMs()).toBe(8000);
      expect(cache.resolveJitterMaxMs()).toBe(2500);
    });

    it('accepts FORGE_HUD_JITTER_MS as fallback alias for FORGE_HUD_CACHE_JITTER_MS', () => {
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_JITTER_MS: '4000' } })).toBe(4000);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_JITTER_MS: '0' } })).toBe(0);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_JITTER_MS: '9999999' } })).toBe(3600000);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_JITTER_MS: 'bad' } })).toBe(cache.CACHE_JITTER_MAX_MS);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_JITTER_MS: '-5' } })).toBe(cache.CACHE_JITTER_MAX_MS);

      // Primary FORGE_HUD_CACHE_JITTER_MS takes precedence (including explicit '0').
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: '3000', FORGE_HUD_JITTER_MS: '8000' } })).toBe(3000);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: '0', FORGE_HUD_JITTER_MS: '8000' } })).toBe(0);
      // Empty primary falls back to alias; malformed primary fails safe to default.
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: '', FORGE_HUD_JITTER_MS: '4000' } })).toBe(4000);
      expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: 'abc', FORGE_HUD_JITTER_MS: '4000' } })).toBe(cache.CACHE_JITTER_MAX_MS);
      // Explicit opts.jitterMs overrides both env vars.
      expect(cache.resolveJitterMaxMs({ jitterMs: 0, env: { FORGE_HUD_JITTER_MS: '8000' } })).toBe(0);

      // Works via process.env fallback and effectiveTtlMs.
      process.env.FORGE_HUD_JITTER_MS = '0';
      expect(cache.resolveJitterMaxMs()).toBe(0);
      expect(cache.effectiveTtlMs('sess-1')).toBe(cache.CACHE_TTL_MS);
    });

    it('caps TTL to <= 4000ms when cached output contains transient boot or alert banners', () => {
      expect(cache.TRANSIENT_BANNER_TTL_MS).toBe(4000);
      const bootOut = '\x1b[1m\x1b[38;5;75m⚡ OS BOOT\x1b[0m \x1b[38;5;240m(142ms)\x1b[0m  row1\n  ● ready\n\n\n\n';
      const anomalyOut = 'row1\n      \x1b[38;5;243manomaly \x1b[0m\x1b[38;5;167mcritical\x1b[0m \x1b[38;5;167mrate_spike\x1b[0m: high load\n';
      const reactiveOut = 'row1\n      \x1b[38;5;243mreactive \x1b[0m\x1b[38;5;75mtest_fail\x1b[0m\x1b[38;5;243m 3s ago\x1b[0m\n';
      const normalOut = '[█ ▆]   repo · opus 5.5\n⠀⢠⠒⡄    0m\n⠀⠘⠤⠃    $1.50 · 1k · fix: anomaly boot reactive check\n';

      expect(cache.hasTransientBanner(bootOut)).toBe(true);
      expect(cache.hasTransientBanner('OS BOOT\n')).toBe(true);
      expect(cache.hasTransientBanner(anomalyOut)).toBe(true);
      expect(cache.hasTransientBanner(reactiveOut)).toBe(true);
      expect(cache.hasTransientBanner(normalOut)).toBe(false);
      expect(cache.hasTransientBanner('')).toBe(false);
      expect(cache.hasTransientBanner(null)).toBe(false);

      expect(cache.effectiveTtlMs('sess-1', { output: bootOut })).toBe(4000);
      expect(cache.effectiveTtlMs('sess-1', { output: normalOut })).toBeGreaterThanOrEqual(60000);

      // Idle session with ⚡ OS BOOT expires at 4000ms (not 60-70s).
      const extra = { argv: ['--mode=statusline'] };
      const s = sample({ transcript_path: transcript });
      cache.store(s, bootOut, { dir, now: 1000, extra });
      expect(cache.lookup(s, { dir, now: 1000 + 3999, extra })).toBe(bootOut);
      expect(cache.lookup(s, { dir, now: 1000 + 4000, extra })).toBeNull();

      // Busy session with ⚡ OS BOOT also expires at 4000ms (not held for 15s MIN_RENDER_MS).
      const busy = sample({ transcript_path: transcript, context_window: { used_percentage: 66 } });
      expect(cache.lookup(busy, { dir, now: 1000 + 3999, extra })).toBe(bootOut);
      expect(cache.lookup(busy, { dir, now: 1000 + 4000, extra })).toBeNull();

      // Tighter caller TTL (< 4000ms) is preserved, never raised to 4000ms.
      expect(cache.lookup(s, { dir, now: 1000 + 1499, extra, ttlMs: 1500 })).toBe(bootOut);
      expect(cache.lookup(s, { dir, now: 1000 + 1500, extra, ttlMs: 1500 })).toBeNull();

      // Anomaly and reactive alert rows also cap at <= 4000ms.
      cache.store(s, anomalyOut, { dir, now: 1000, extra });
      expect(cache.lookup(s, { dir, now: 1000 + 3999, extra })).toBe(anomalyOut);
      expect(cache.lookup(s, { dir, now: 1000 + 4000, extra })).toBeNull();

      cache.store(s, reactiveOut, { dir, now: 1000, extra });
      expect(cache.lookup(s, { dir, now: 1000 + 3999, extra })).toBe(reactiveOut);
      expect(cache.lookup(s, { dir, now: 1000 + 4000, extra })).toBeNull();
    });

    it('falls back to defaults on invalid, NaN, negative, float, or empty env values', () => {
      const badValues = ['', '   ', '-1', '-5000', '-0', 'NaN', 'Infinity', 'abc', '1000ms', '12.5', '9'.repeat(400)];
      for (const bad of badValues) {
        expect(cache.resolveTtlMs({ env: { FORGE_HUD_CACHE_TTL_MS: bad } })).toBe(cache.CACHE_TTL_MS);
        expect(cache.resolveMinRenderMs({ env: { FORGE_HUD_MIN_RENDER_MS: bad } })).toBe(cache.MIN_RENDER_MS);
        expect(cache.resolveJitterMaxMs({ env: { FORGE_HUD_CACHE_JITTER_MS: bad } })).toBe(cache.CACHE_JITTER_MAX_MS);
      }
      // Invalid numeric opts also fall back safely.
      expect(cache.resolveTtlMs({ ttlMs: NaN, env: {} })).toBe(cache.CACHE_TTL_MS);
      expect(cache.resolveTtlMs({ ttlMs: -5, env: {} })).toBe(cache.CACHE_TTL_MS);
      expect(cache.resolveTtlMs({ ttlMs: Infinity, env: {} })).toBe(cache.CACHE_TTL_MS);
      expect(cache.resolveMinRenderMs({ minRenderMs: NaN, env: {} })).toBe(cache.MIN_RENDER_MS);
      expect(cache.resolveJitterMaxMs({ jitterMs: -1, env: {} })).toBe(cache.CACHE_JITTER_MAX_MS);
    });

    it('applies env overrides in lookup for TTL and hold window', () => {
      const extra = { argv: ['--mode=statusline'] };
      const s = sample({ transcript_path: transcript });
      cache.store(s, 'frame', { dir, now: 1000, extra });

      // Lowered TTL (below default MIN_RENDER_MS) still expires at env TTL.
      const shortTtlEnv = { FORGE_HUD_CACHE_TTL_MS: '5000', FORGE_HUD_CACHE_JITTER_MS: '0' };
      expect(cache.lookup(s, { dir, now: 1000 + 4999, extra, env: shortTtlEnv })).toBe('frame');
      expect(cache.lookup(s, { dir, now: 1000 + 5000, extra, env: shortTtlEnv })).toBeNull();

      // Env MIN_RENDER_MS governs busy-session hold window.
      const busy = sample({ transcript_path: transcript, context_window: { used_percentage: 77 } });
      const holdEnv = { FORGE_HUD_MIN_RENDER_MS: '20000' };
      expect(cache.lookup(busy, { dir, now: 1000 + 19999, extra, env: holdEnv })).toBe('frame');
      expect(cache.lookup(busy, { dir, now: 1000 + 20000, extra, env: holdEnv })).toBeNull();
    });

    it('computes deterministic positive per-session jitter and respects explicit ttlMs semantics', () => {
      const j1 = cache.sessionJitterMs('sess-1', 10000);
      expect(j1).toBe(cache.sessionJitterMs('sess-1', 10000));
      expect(j1).toBeGreaterThanOrEqual(0);
      expect(j1).toBeLessThan(10000);

      expect(cache.sessionJitterMs('sess-1', 0)).toBe(0);
      expect(cache.sessionJitterMs('sess-1', -10)).toBe(0);
      expect(cache.sessionJitterMs('sess-1', NaN)).toBe(0);
      expect(cache.sessionJitterMs('', 10000)).toBe(0);
      expect(cache.sessionJitterMs(null, 10000)).toBe(0);

      // Explicit opts.ttlMs without opts.jitterMs is exact (ignores env jitter).
      expect(cache.effectiveTtlMs('sess-1', { ttlMs: 5000, env: { FORGE_HUD_CACHE_JITTER_MS: '9000' } })).toBe(5000);
      // Explicit opts.ttlMs with opts.jitterMs adds bounded jitter.
      expect(cache.effectiveTtlMs('sess-1', { ttlMs: 5000, jitterMs: 2000 })).toBe(5000 + cache.sessionJitterMs('sess-1', 2000));
      // Explicit opts.jitterMs: 0 yields exact resolved TTL.
      expect(cache.effectiveTtlMs('sess-1', { jitterMs: 0, env: { FORGE_HUD_CACHE_TTL_MS: '42000', FORGE_HUD_CACHE_JITTER_MS: '9000' } })).toBe(42000);
    });

    it('spreads 12 sessions (sess-1..sess-12) across [60000, 70000) to avoid synchronized stampedes', () => {
      const sessions = [];
      const ttls = [];
      for (let i = 1; i <= 12; i++) {
        const s = sample({ session_id: `sess-${i}`, transcript_path: transcript });
        cache.store(s, `frame-${i}`, { dir, now: 1000 });
        const ttl = cache.effectiveTtlMs(s.session_id);
        expect(ttl).toBeGreaterThanOrEqual(60000);
        expect(ttl).toBeLessThan(70000);
        sessions.push({ s, i, ttl });
        ttls.push(ttl);
      }
      const uniqueTtls = new Set(ttls);
      expect(uniqueTtls.size).toBeGreaterThanOrEqual(8);

      const minTtl = Math.min(...ttls);
      const maxTtl = Math.max(...ttls);
      expect(maxTtl - minTtl).toBeGreaterThan(1000);

      // At earliest expiry: earliest session misses while latest session still hits (no synchronized stampede).
      const earliest = sessions.find((x) => x.ttl === minTtl);
      const latest = sessions.find((x) => x.ttl === maxTtl);
      expect(cache.lookup(earliest.s, { dir, now: 1000 + minTtl })).toBeNull();
      expect(cache.lookup(latest.s, { dir, now: 1000 + minTtl })).toBe(`frame-${latest.i}`);

      // At latest expiry: all 12 sessions have expired.
      for (const { s } of sessions) {
        expect(cache.lookup(s, { dir, now: 1000 + maxTtl })).toBeNull();
      }
    });
  });

  describe('single-flight render lock', () => {
    it('admits one render per session at a time and reopens on release', () => {
      const s = sample();
      const first = cache.acquireRender(s, { dir, now: 1000 });
      expect(first).not.toBeNull();
      expect(cache.acquireRender(s, { dir, now: 1500 })).toBeNull();
      expect(cache.acquireRender(sample({ session_id: 'sess-b' }), { dir, now: 1500 })).not.toBeNull();
      first.release();
      expect(fs.existsSync(cache.lockFileFor(s.session_id, dir))).toBe(false);
      expect(cache.acquireRender(s, { dir, now: 2000 })).not.toBeNull();
    });

    it('takes over a lock that is stale, unreadable or held by a dead process', () => {
      const s = sample();
      const file = cache.lockFileFor(s.session_id, dir);
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, token: 'old' }));
      expect(cache.acquireRender(s, { dir, now: 1000 + cache.LOCK_STALE_MS - 1 })).toBeNull();
      expect(cache.acquireRender(s, { dir, now: 1000 + cache.LOCK_STALE_MS })).not.toBeNull();

      fs.writeFileSync(file, '{not json');
      expect(cache.acquireRender(s, { dir, now: 1 })).not.toBeNull();

      fs.writeFileSync(file, JSON.stringify({ pid: 4242, at: 1000, token: 'dead' }));
      expect(cache.acquireRender(s, { dir, now: 1001, isAlive: () => false })).not.toBeNull();
    });

    it('release never removes a lock another process took over', () => {
      const s = sample();
      const file = cache.lockFileFor(s.session_id, dir);
      const mine = cache.acquireRender(s, { dir, now: 1000 });
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, token: 'theirs' }));
      mine.release();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).token).toBe('theirs');
    });

    it('an unusable cache dir yields a no-op lock, never a refusal', () => {
      const blocker = path.join(dir, 'not-a-dir');
      fs.writeFileSync(blocker, 'x');
      const lock = cache.acquireRender(sample(), { dir: path.join(blocker, 'c'), now: 1 });
      expect(lock).not.toBeNull();
      expect(() => lock.release()).not.toThrow();
    });
  });

  describe('engine CLI', () => {
    function run(stdin, cacheDir) {
      const childEnv = Object.assign({}, process.env, { FORGE_HUD_STATUSLINE_CACHE_DIR: cacheDir });
      delete childEnv.CLAUDE_PROJECT_DIR;
      const r = spawnSync(process.execPath, [ENGINE, '--mode=statusline', '--max-rows=8'], {
        input: JSON.stringify(stdin), env: childEnv, encoding: 'utf8', timeout: 30000,
      });
      return r;
    }

    it('serves the cached frame on a hit and renders in full on a corrupt cache', () => {
      const cacheDir = path.join(dir, 'c');
      const s = sample({ transcript_path: transcript, cwd: dir, workspace: { project_dir: dir } });
      const first = run(s, cacheDir);
      expect(first.status).toBe(0);
      expect(first.stdout.length).toBeGreaterThan(0);
      const file = cache.cacheFileFor(s.session_id, cacheDir);
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(entry.out).toBe(first.stdout);

      // Plant a sentinel frame: only the hit path can print it.
      entry.out = 'CACHED-SENTINEL\n';
      fs.writeFileSync(file, JSON.stringify(entry));
      const hit = run(s, cacheDir);
      expect(hit.status).toBe(0);
      expect(hit.stdout).toBe('CACHED-SENTINEL\n');

      fs.writeFileSync(file, 'garbage');
      const full = run(s, cacheDir);
      expect(full.status).toBe(0);
      expect(full.stdout).not.toBe('CACHED-SENTINEL\n');
      expect(full.stdout.length).toBeGreaterThan(0);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).out).toBe(full.stdout);
      expect(fs.existsSync(cache.lockFileFor(s.session_id, cacheDir))).toBe(false);
    }, 60000);

    it('serves the last frame while another render for the session holds the lock', () => {
      const cacheDir = path.join(dir, 'c');
      const s = sample({ transcript_path: transcript, cwd: dir, workspace: { project_dir: dir } });
      expect(run(s, cacheDir).status).toBe(0);
      const file = cache.cacheFileFor(s.session_id, cacheDir);
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Past the hold and with new inputs: only the in-flight path can print the sentinel.
      entry.out = 'IN-FLIGHT-SENTINEL\n';
      entry.at = Date.now() - cache.MIN_RENDER_MS - 1000;
      fs.writeFileSync(file, JSON.stringify(entry));
      const busy = Object.assign({}, s, { context_window: { used_percentage: 55 } });
      const held = cache.acquireRender(busy, { dir: cacheDir });
      expect(held).not.toBeNull();
      const served = run(busy, cacheDir);
      expect(served.status).toBe(0);
      expect(served.stdout).toBe('IN-FLIGHT-SENTINEL\n');

      held.release();
      const rendered = run(busy, cacheDir);
      expect(rendered.status).toBe(0);
      expect(rendered.stdout).not.toBe('IN-FLIGHT-SENTINEL\n');
      expect(rendered.stdout.length).toBeGreaterThan(0);
    }, 60000);

    it('requiring the engine loads no zone module an ordinary statusline tick skips', () => {
      const r = spawnSync(process.execPath, ['-e',
        `require(${JSON.stringify(ENGINE)}); process.stdout.write(Object.keys(require.cache).filter((k) => k.includes('hud-zone-')).map((k) => path.basename(k)).sort().join(','));`,
      ], { encoding: 'utf8', timeout: 30000, env: Object.assign({}, process.env, { NODE_PATH: '' }) });
      expect(r.status).toBe(0);
      expect(r.stdout.split(',')).toEqual(['hud-zone-board.cjs', 'hud-zone-health.cjs', 'hud-zone-rate-limit.cjs', 'hud-zone-rig.cjs']);
    }, 60000);
  });
});
