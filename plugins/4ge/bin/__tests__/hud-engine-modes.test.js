import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _require = createRequire(import.meta.url);
const MOCK_HEALTHY = path.resolve(__dirname, '../mocks/healthy.json');
const MOCK_DEGRADED = path.resolve(__dirname, '../mocks/degraded.json');

function requireFresh() {
  for (const key of Object.keys(_require.cache)) {
    if (key.includes('hud-engine') || key.includes('hud-palette') || key.includes('hud-state') ||
        key.includes('hud-canvas') || key.includes('hud-zone') || key.includes('hud-expressions') ||
        key.includes('companion-state') || key.includes('hud-data-loader')) {
      delete _require.cache[key];
    }
  }
  return _require(path.resolve(__dirname, '../hud-engine.cjs'));
}

const { stripAnsi } = _require(path.resolve(__dirname, '../hud-palette.cjs'));

// Isolate the companion state for every test in this file (BL-963). companion-state.cjs
// reads COMPANION_STATE_PATH once at module load, and .claude/settings.json points it at
// primary's live _runs/os/.companion-state.json, which running sessions and other test
// files rewrite. Two back-to-back renders could then read different states and disagree.
// requireFresh() reloads companion-state inside each test, after these hooks set the path;
// beforeEach clears the file so no test inherits state persisted by an earlier one.
let companionStateDir;
let companionStatePath;
let previousCompanionStatePath;
beforeAll(() => {
  companionStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-modes-state-'));
  companionStatePath = path.join(companionStateDir, '.companion-state.json');
  previousCompanionStatePath = process.env.COMPANION_STATE_PATH;
  process.env.COMPANION_STATE_PATH = companionStatePath;
});
beforeEach(() => {
  fs.rmSync(companionStatePath, { force: true });
});
afterAll(() => {
  if (previousCompanionStatePath === undefined) delete process.env.COMPANION_STATE_PATH;
  else process.env.COMPANION_STATE_PATH = previousCompanionStatePath;
  fs.rmSync(companionStateDir, { recursive: true, force: true });
});

describe('renderByMode routing', () => {
  it('routes "strip" to renderStrip', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderByMode(state, 'strip');
    expect(typeof output).toBe('string');
    expect(output).not.toContain('\n');
  });

  it('routes "full" to renderFull', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderByMode(state, 'full');
    expect(typeof output).toBe('string');
    expect(output).toContain('\n');
  });

  it('routes "compact" to renderCompact', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderByMode(state, 'compact');
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(0);
  });

  it('routes "zone" to renderZone', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderByMode(state, 'zone');
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(0);
  });

  it('routes unknown mode to renderFull', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    // renderFull embeds the time-animated "breathing" orb (renderColoredOrb), seeded by
    // Date.now() at millisecond resolution when the session is active. Two back-to-back
    // renders land on different ms → different orb frame, so a naive byte-equality is
    // nondeterministic (green only when the session is idle / clock frozen). Freeze the
    // clock so both renders share one frame; the assertion then genuinely proves that an
    // unknown mode routes to renderFull rather than accidentally passing on a stable frame.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const output = mod.renderByMode(state, 'invalid-mode');
      const fullOutput = mod.renderFull(state);
      expect(output).toBe(fullOutput);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('routes "scene" to renderScene', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderByMode(state, 'scene', 10);
    expect(typeof output).toBe('string');
    expect(output).toContain('\n');
    const lineCount = output.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(10);
    expect(lineCount).toBeGreaterThan(0);
  });
});

describe('renderCompact output structure', () => {
  it('renders legacy focused compact state instead of falling back to neutral', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.forge = { active: true, phase: 'execute' };
    const output = mod.renderCompact(state);
    const plain = stripAnsi(output);
    expect(plain).toContain('[━ ━]');
    expect(plain).not.toContain('[▅ ▅]');
  });

  it('renders legacy winking compact state instead of falling back to neutral', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: 'export', zone: null };
    const output = mod.renderCompact(state);
    const plain = stripAnsi(output);
    expect(plain).toContain('[▅ ─]');
    expect(plain).not.toContain('[▅ ▅]');
  });

  it('returns 1 line when no event', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderCompact(state);
    const lines = output.split('\n').filter(l => l.trim().length > 0);
    expect(lines.length).toBe(1);
  });

  it('returns 2 lines when event is present', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: 'commit', zone: null };
    const output = mod.renderCompact(state);
    const lines = output.split('\n').filter(l => l.trim().length > 0);
    expect(lines.length).toBe(2);
  });

  it('includes health score in output', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const output = mod.renderCompact(state);
    const plain = stripAnsi(output);
    expect(plain).toContain('Health');
  });
});

describe('renderFull with degraded state', () => {
  it('produces valid output', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_DEGRADED, 'utf8'));
    const output = mod.renderFull(state);
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(0);
  });

  it('contains health info', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_DEGRADED, 'utf8'));
    const output = mod.renderFull(state);
    expect(output).toContain('Health');
  });
});

describe('renderZone with specific zones', () => {
  it('exports a single zone catalog with unique keys and aliases', () => {
    const mod = requireFresh();
    expect(Array.isArray(mod.ZONE_CATALOG)).toBe(true);
    expect(mod.ZONE_CATALOG.length).toBeGreaterThan(10);

    const keys = mod.ZONE_CATALOG.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);

    const names = new Set();
    for (const entry of mod.ZONE_CATALOG) {
      expect(entry.meta).toBeTruthy();
      expect(typeof entry.render).toBe('function');
      for (const name of [entry.key, ...(entry.aliases || [])]) {
        expect(names.has(name)).toBe(false);
        names.add(name);
      }
    }
  });

  it('distinguishes composite zones from on-demand-only zones', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const entries = mod.getCompositeZoneEntries(state);
    const keys = entries.map((entry) => entry.key);

    expect(keys).toContain('face');
    expect(keys).toContain('health');
    expect(keys).not.toContain('caps');
    expect(keys).not.toContain('forgeProgress');
  });

  it('renders health zone', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: null, zone: 'health' };
    const output = mod.renderZone(state);
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(0);
  });

  it('renders caps zone', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: null, zone: 'caps' };
    const output = mod.renderZone(state);
    expect(typeof output).toBe('string');
  });

  it('routes zone aliases through the catalog', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    const canonical = { ...state, context: { trigger: 'command', event: null, zone: 'gitStatus' } };
    const alias = { ...state, context: { trigger: 'command', event: null, zone: 'git-status' } };

    expect(stripAnsi(mod.renderZone(alias))).toBe(stripAnsi(mod.renderZone(canonical)));
    expect(mod.getZoneEntry('git').key).toBe('gitStatus');
  });

  it('exposes the rig-context zone without crowding healthy composite HUD renders', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.rigContext = { status: 'ok', issueCount: 0, isStale: false, issues: [] };

    const healthyKeys = mod.getCompositeZoneEntries(state).map((entry) => entry.key);
    expect(mod.getZoneEntry('rig-context').key).toBe('rig');
    expect(healthyKeys).not.toContain('rig');

    state.rigContext = {
      status: 'warn',
      issueCount: 1,
      headline: '1 rig check needs attention',
      ageMinutes: 3,
      isStale: false,
      issues: [{ name: 'lockfile', status: 'warn', summary: 'package-lock.json older than package.json' }],
    };

    const warningKeys = mod.getCompositeZoneEntries(state).map((entry) => entry.key);
    expect(warningKeys).toContain('rig');
  });

  it('renders rig warnings through zone mode', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: null, zone: 'rig' };
    state.rigContext = {
      status: 'warn',
      issueCount: 1,
      headline: '1 rig check needs attention',
      ageMinutes: 3,
      isStale: false,
      issues: [{ name: 'lockfile', status: 'warn', summary: 'package-lock.json older than package.json' }],
    };

    const output = stripAnsi(mod.renderZone(state));

    expect(output).toContain('rig warn');
    expect(output).toContain('lockfile');
  });

  it('exposes the weasley zone through zone mode', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: null, zone: 'weasley' };
    const output = mod.renderZone(state);
    expect(typeof output).toBe('string');
    expect(mod.getZoneEntry('weasley').key).toBe('weasley');
  });

  it('renders forge zone', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: null, zone: 'forge' };
    const output = mod.renderZone(state);
    expect(typeof output).toBe('string');
  });

  it('falls back to face for unknown zone', () => {
    const mod = requireFresh();
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.context = { trigger: 'command', event: null, zone: 'nonexistent' };
    const output = mod.renderZone(state);
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(0);
  });
});
