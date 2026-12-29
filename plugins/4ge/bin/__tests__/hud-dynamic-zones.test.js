import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.resolve(__dirname, '..', 'hud-engine.cjs');
const _require = createRequire(import.meta.url);
const { rateVisible } = _require('../hud-zone-rate-limit.cjs');

// --mode=full runs expensive probes (refreshAll capability scan + live git status)
// against the resolved project root (hud-data-loader.cjs:800-814,938). Isolate to
// an empty temp root (matching hud-engine-cli.test.js) so dynamic-zone CLI tests
// exercise stdinOverride -> renderFull without probing the live repo checkout or
// touching live _runs/os state.
let runRoot;
let runEnv;

function runEngine(stdinJson) {
  return spawnSync('node', [ENGINE, '--mode=full'], {
    input: JSON.stringify(stdinJson),
    encoding: 'utf8',
    timeout: 15000,
    cwd: runRoot,
    env: runEnv,
  });
}

describe('dynamic zone visibility', () => {
  beforeAll(() => {
    runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-dyn-zones-root-'));
    const home = path.join(runRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    runEnv = { ...process.env };
    for (const key of ['COLUMNS', 'LINES', 'FORGE_OS_STATE_DIR']) delete runEnv[key];
    runEnv.CLAUDE_PROJECT_DIR = runRoot;
    runEnv.HOME = home;
    runEnv.COMPANION_STATE_PATH = path.join(runRoot, '_runs', 'os', '.companion-state.json');
  });

  afterAll(() => {
    fs.rmSync(runRoot, { recursive: true, force: true });
  });
  it('rate-limit zone hidden when rateLimits below threshold', { timeout: 15000 }, () => {
    // Full mode uses stdinOverride (canonical state format), not mergeHarnessStdin
    const result = runEngine({ session: { rateLimits: { fiveHour: 30, sevenDay: 10 } } });
    expect(result.status).toBe(0);
    const plain = result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).not.toContain('rate limit');
  });

  it('rate-limit zone visible when rateLimits above 80%', { timeout: 15000 }, () => {
    const result = runEngine({ session: { rateLimits: { fiveHour: 90, sevenDay: 20 } } });
    expect(result.status).toBe(0);
    const plain = result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).toContain('rate limit');
  });

  it('existing zones render when rate-limit is hidden', { timeout: 15000 }, () => {
    const result = runEngine({});
    expect(result.status).toBe(0);
    const plain = result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    // Face zone should always be present
    expect(plain).toContain('Agentic OS');
  });

  it('rateVisible returns false for N/A sentinel', () => {
    expect(rateVisible({ session: { rateLimits: 'N/A' } })).toBe(false);
  });

  it('rateVisible returns true for numeric threshold breach', () => {
    expect(rateVisible({ session: { rateLimits: { fiveHour: 95, sevenDay: 10 } } })).toBe(true);
  });
});
