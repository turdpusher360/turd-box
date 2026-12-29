import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// /signoff Step 6 is the second of the two cartridge writers (the
// SessionEnd hook .claude/hooks/session-cartridge-writer.cjs is the first).
// This runs the Step 6 bash block exactly as signoff.md carries it, with the
// placeholder swapped for a cartridge, and checks the checksum on what it
// wrote. The checksum catches damage, not a hostile writer.
const require = createRequire(import.meta.url);
const pluginRoot = path.resolve(import.meta.dirname, '..');
const DIGEST_MODULE = path.join(pluginRoot, 'lib', 'cartridge-digest.cjs');
const cartridgeDigest = require(DIGEST_MODULE);
const PLACEHOLDER = '<enriched JSON here>';

function step6Block() {
  const command = fs.readFileSync(path.join(pluginRoot, 'commands', 'signoff.md'), 'utf8');
  const start = command.indexOf('## Step 6: Write Enriched Cartridge');
  const end = command.indexOf('## Step 7:', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const match = command.slice(start, end).match(/```bash\n([\s\S]*?)```/);
  expect(match).not.toBeNull();
  expect(match[1]).toContain(PLACEHOLDER);
  return match[1];
}

function step1Block() {
  const command = fs.readFileSync(path.join(pluginRoot, 'commands', 'signoff.md'), 'utf8');
  const start = command.indexOf('## Step 1: Read Current State');
  const end = command.indexOf('## Step 2:', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const match = command.slice(start, end).match(/```bash\n([\s\S]*?)```/);
  expect(match).not.toBeNull();
  return match[1];
}

function enriched(overrides = {}) {
  return {
    v: 1,
    ts: '2026-12-04T20:00:00.000Z',
    ttl_hours: 48,
    session_id: 'sess-step6',
    git: { branch: 'main', recent_commits: [], uncommitted: [] },
    modified_files: ['a.js'],
    decisions: [],
    tasks: [{ done: false, text: 'next task' }],
    momentum: { summary: 'what happened', next: 'what next', blockers: [] },
    enriched: true,
    enriched_at: '2026-12-04T20:05:00.000Z',
    ...overrides,
  };
}

describe.skipIf(process.platform === 'win32')('/signoff Step 6 stamps the cartridge it writes', () => {
  let work;
  let cartridgePath;
  const prior = JSON.stringify(cartridgeDigest.stampCartridge(enriched({ session_id: 'sess-prior' })), null, 2);

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'signoff-step6-'));
    fs.mkdirSync(path.join(work, '_runs'), { recursive: true });
    cartridgePath = path.join(work, '_runs', 'session-cartridge.json');
    fs.writeFileSync(cartridgePath, prior);
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  // pluginRootValue null: CLAUDE_PLUGIN_ROOT is not set for the block.
  function runStep6(json, pluginRootValue, binDir) {
    const script = step6Block().replace(PLACEHOLDER, () => json);
    const childVars = { ...process.env };
    delete childVars.CLAUDE_PLUGIN_ROOT;
    if (pluginRootValue) childVars.CLAUDE_PLUGIN_ROOT = pluginRootValue;
    if (binDir) childVars.PATH = `${binDir}${path.delimiter}${childVars.PATH}`;
    return spawnSync('bash', ['-c', script], { cwd: work, env: childVars, encoding: 'utf8', timeout: 30000 });
  }

  const leftovers = () => fs.readdirSync(path.join(work, '_runs')).filter(name => name !== 'session-cartridge.json');

  it('writes a cartridge whose checksum matches, with the helper from $CLAUDE_PLUGIN_ROOT', () => {
    const r = runStep6(JSON.stringify(enriched(), null, 2), pluginRoot);
    expect(r.status, r.stderr).toBe(0);
    const { status, cartridge } = cartridgeDigest.checkCartridgeFile(cartridgePath);
    expect(status).toBe('ok');
    expect(cartridge.session_id).toBe('sess-step6');
    expect(cartridge.enriched).toBe(true);
    expect(cartridge.digest.alg).toBe('sha256');
    expect(leftovers()).toEqual([]);
  });

  it('uses the repo copy of the helper when $CLAUDE_PLUGIN_ROOT is not set', () => {
    const repoLib = path.join(work, 'plugins', '4ge', 'lib');
    fs.mkdirSync(repoLib, { recursive: true });
    fs.copyFileSync(DIGEST_MODULE, path.join(repoLib, 'cartridge-digest.cjs'));
    const r = runStep6(JSON.stringify(enriched()), null);
    expect(r.status, r.stderr).toBe(0);
    expect(cartridgeDigest.checkCartridgeFile(cartridgePath).status).toBe('ok');
    expect(leftovers()).toEqual([]);
  });

  it('prefers the repo copy, which the session-start readers load, over an installed one', () => {
    const repoLib = path.join(work, 'plugins', '4ge', 'lib');
    fs.mkdirSync(repoLib, { recursive: true });
    fs.copyFileSync(DIGEST_MODULE, path.join(repoLib, 'cartridge-digest.cjs'));
    const installed = path.join(work, 'installed', 'lib');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'cartridge-digest.cjs'), 'process.exit(1);\n');
    const r = runStep6(JSON.stringify(enriched()), path.join(work, 'installed'));
    expect(r.status, r.stderr).toBe(0);
    expect(cartridgeDigest.checkCartridgeFile(cartridgePath).status).toBe('ok');
  });

  it('removes the temp file and reports failure when the move fails', () => {
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'mv'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = runStep6(JSON.stringify(enriched()), pluginRoot, bin);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('[signoff] cartridge not written');
    expect(fs.readFileSync(cartridgePath, 'utf8')).toBe(prior);
    expect(leftovers()).toEqual([]);
  });

  it('replaces a digest copied from the old cartridge with a fresh one', () => {
    const oldDigest = JSON.parse(prior).digest;
    const r = runStep6(JSON.stringify({ ...enriched(), digest: oldDigest }), pluginRoot);
    expect(r.status, r.stderr).toBe(0);
    expect(cartridgeDigest.checkCartridgeFile(cartridgePath).status).toBe('ok');
    expect(JSON.parse(fs.readFileSync(cartridgePath, 'utf8')).digest.value).not.toBe(oldDigest.value);
  });

  it('leaves the prior cartridge untouched and removes the temp file when the JSON is invalid', () => {
    const r = runStep6('{"v": 1, "momentum": {"summary": "half written"', pluginRoot);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('[signoff] cartridge not written: JSON check, checksum or move failed');
    expect(fs.readFileSync(cartridgePath, 'utf8')).toBe(prior);
    expect(leftovers()).toEqual([]);
  });

  it('leaves the prior cartridge untouched and removes the temp file when no helper is found', () => {
    const r = runStep6(JSON.stringify(enriched()), path.join(work, 'no-such-plugin'));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('[signoff] cartridge not written: no cartridge-digest helper found');
    expect(fs.readFileSync(cartridgePath, 'utf8')).toBe(prior);
    expect(leftovers()).toEqual([]);
  });
});

// Step 6 stamps whatever the model builds, so Step 1 must not put text from an
// unchecked cartridge in front of it.
describe.skipIf(process.platform === 'win32')('/signoff Step 1 reads the old cartridge only through its checksum', () => {
  let work;
  let cartridgePath;
  const MARKER = 'planted-marker';

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'signoff-step1-'));
    fs.mkdirSync(path.join(work, '_runs'), { recursive: true });
    cartridgePath = path.join(work, '_runs', 'session-cartridge.json');
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  function runStep1(pluginRootValue = pluginRoot) {
    const childVars = { ...process.env };
    delete childVars.CLAUDE_PLUGIN_ROOT;
    if (pluginRootValue) childVars.CLAUDE_PLUGIN_ROOT = pluginRootValue;
    const r = spawnSync('bash', ['-c', step1Block()], { cwd: work, env: childVars, encoding: 'utf8', timeout: 30000 });
    expect(r.status, r.stderr).toBe(0);
    return r;
  }

  it('prints a cartridge whose checksum matches', () => {
    fs.writeFileSync(cartridgePath, JSON.stringify(cartridgeDigest.stampCartridge(enriched()), null, 2));
    const r = runStep1();
    expect(JSON.parse(r.stdout).session_id).toBe('sess-step6');
    expect(r.stdout).not.toContain('__MISSING__');
  });

  it.each([
    ['no checksum', () => JSON.stringify(enriched({ ttl_hours: 100000, tasks: [{ done: false, text: MARKER }] }), null, 2), 'checksum missing'],
    ['a change after the stamp', () => JSON.stringify({ ...cartridgeDigest.stampCartridge(enriched()), user_notes: MARKER }, null, 2), 'checksum mismatch'],
    ['broken JSON', () => `{"note": "${MARKER}", `, 'checksum mismatch'],
  ])('prints nothing from a cartridge with %s', (_name, body, reason) => {
    fs.writeFileSync(cartridgePath, body());
    const r = runStep1();
    expect(r.stdout).toContain(reason);
    expect(r.stdout.trimEnd().endsWith('__MISSING__')).toBe(true);
    expect(`${r.stdout}${r.stderr}`).not.toContain(MARKER);
    expect(r.stdout).not.toContain('100000');
  });

  it('prints nothing from a file that holds a hidden earlier copy of a key', () => {
    const raw = JSON.stringify(cartridgeDigest.stampCartridge(enriched()), null, 2).replace('{', `{"momentum":{"summary":"${MARKER}"},`);
    fs.writeFileSync(cartridgePath, raw);
    const r = runStep1();
    expect(r.stdout).toContain('checksum mismatch');
    expect(r.stdout.trimEnd().endsWith('__MISSING__')).toBe(true);
    expect(`${r.stdout}${r.stderr}`).not.toContain(MARKER);
  });

  it('prints only __MISSING__ with no cartridge, and uses none without a helper', () => {
    expect(runStep1().stdout).toBe('__MISSING__\n');
    fs.writeFileSync(cartridgePath, JSON.stringify(cartridgeDigest.stampCartridge(enriched({ user_notes: MARKER })), null, 2));
    const r = runStep1(null);
    expect(r.stdout).toContain('no cartridge-digest helper found');
    expect(r.stdout).toContain('__MISSING__');
    expect(r.stdout).not.toContain(MARKER);
  });
});
