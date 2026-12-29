// plugins/4ge/lib/__tests__/smart-order-windows-hide.test.js
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// Codex Desktop runs the 4ge PostToolUse hook on Windows, which starts the detached
// `smart-order.cjs --refresh` child. That child has no console, so every git.exe it ran
// without windowsHide opened a new console window; on 2026-10-18 they piled up into
// hundreds of dead consoles (_runs/2026-10-18/og-debug/conhost-leak/INVESTIGATION.md F0).
// smart-order destructures execFileSync at load, so the spy goes on before a fresh require.
// The detached spawn itself is pinned in smart-order-git-state.test.js.

const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const MODULE = require.resolve('../smart-order.cjs');

const tmpRoots = [];

function loadWithSpy() {
  const execFileSync = vi.spyOn(cp, 'execFileSync').mockReturnValue('');
  delete require.cache[MODULE];
  return { execFileSync, mod: require(MODULE) };
}

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-order-windows-hide-'));
  tmpRoots.push(root);
  return root;
}

function expectAllHidden(execFileSync) {
  expect(execFileSync.mock.calls.length).toBeGreaterThan(0);
  for (const [command, , options] of execFileSync.mock.calls) {
    expect(command).toBe('git');
    expect(options).toMatchObject({ windowsHide: true });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  delete require.cache[MODULE];
  while (tmpRoots.length) fs.rmSync(tmpRoots.pop(), { recursive: true, force: true });
});

describe('smart-order git calls', () => {
  it('readGitStatus passes windowsHide on every git execFileSync', () => {
    const { execFileSync, mod } = loadWithSpy();
    const root = makeRoot();

    mod.readGitStatus({ cwd: root });

    expectAllHidden(execFileSync);
  });

  it('readRecentEdits passes windowsHide on its git execFileSync', () => {
    const { execFileSync, mod } = loadWithSpy();

    mod.readRecentEdits();

    expectAllHidden(execFileSync);
  });

  it('readRecentCommits passes windowsHide on its git execFileSync', () => {
    const { execFileSync, mod } = loadWithSpy();
    const root = makeRoot();

    mod.readRecentCommits(3, { cwd: root });

    expectAllHidden(execFileSync);
  });

  it('buildFreshGitState (the --refresh child path) passes windowsHide on every git execFileSync', () => {
    const { execFileSync, mod } = loadWithSpy();
    const root = makeRoot();

    mod.buildFreshGitState({ cwd: root });

    expectAllHidden(execFileSync);
  });
});
