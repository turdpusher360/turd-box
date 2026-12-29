import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

// 2.11.15 fix 2: the burst-of-errors alert (rapid-error-cascade) could not fire.
// A failed tool call reaches PostToolUseFailure, never PostToolUse, and
// hud-reactive was wired to PostToolUse only, so no ring entry ever carried
// isError. These tests pin the wiring, the ring marker and the alert itself.

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const HOOK_PATH = path.join(PLUGIN_ROOT, 'hooks', 'hud-reactive.cjs');
const { normalizeEntry, appendTool, readRing } = require('../../lib/tool-ring.cjs');
const { detectAnomalies } = require('../../lib/anomaly-flagger.cjs');

function failure(extra = {}) {
  return {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'sess-fail',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_use_id: 'toolu_x',
    error: 'Exit code 1',
    ...extra,
  };
}

function hudReactiveEntries(hooks, event) {
  return (hooks[event] || []).filter(group =>
    (group.hooks || []).some(h => typeof h.command === 'string' && h.command.includes('hud-reactive.cjs')));
}

describe('fix 2: hooks.json wires hud-reactive to failed tool calls', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;

  it('registers hud-reactive under PostToolUseFailure', () => {
    expect(hudReactiveEntries(hooks, 'PostToolUseFailure')).toHaveLength(1);
  });

  it('uses the same tool matcher as the PostToolUse registration', () => {
    const post = hudReactiveEntries(hooks, 'PostToolUse');
    const failed = hudReactiveEntries(hooks, 'PostToolUseFailure');
    expect(post).toHaveLength(1);
    expect(failed[0] && failed[0].matcher).toBe(post[0].matcher);
  });
});

describe('fix 2: the tool ring marks failed calls', () => {
  it('sets isError for a PostToolUseFailure input', () => {
    expect(normalizeEntry(failure()).isError).toBe(true);
  });

  it('does not count a user interrupt as an error', () => {
    expect(normalizeEntry(failure({ is_interrupt: true })).isError).toBeUndefined();
  });

  it('leaves a successful PostToolUse call unmarked', () => {
    const ok = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a' } };
    expect(normalizeEntry(ok).isError).toBeUndefined();
  });
});

// A probe answers yes or no through its exit code. Claude Code reports every
// non-zero Bash exit as a failed call, so a grep with no match or a false test
// must not count toward the burst-of-errors alert. A failing test run also
// exits 1 and must still count.
describe('fix 2: a probe exit 1 is not a failed call', () => {
  const probe = (command, extra = {}) => failure({ tool_input: { command }, ...extra });

  it.each([
    'grep -n foo f',
    'rg -n "foo|bar" lib',
    'test -f y',
    '[ -d z ]',
    'diff a b',
    'cmp a b',
    'git diff --quiet',
    'git -C repo diff --cached --exit-code HEAD',
    'git grep -n foo',
    'cd x && grep -n foo f',
    "cat f | grep -E 'a|b'",
    'npm test; grep -q FAIL out.txt',
    'grep -q a f && grep -q b f',
    'grep -q a f || grep -q b f',
  ])('does not mark %s with exit 1 as an error', (command) => {
    expect(normalizeEntry(probe(command)).isError).toBeUndefined();
  });

  it.each([
    ['a failing test run', 'npm test'],
    ['a failing vitest run', 'npx vitest run lib'],
    ['a test run after a probe', 'grep -q x f && npm test'],
    ['a probe after a test run in an && chain', 'npm test && grep -q PASS out.txt'],
    ['a probe word inside quotes', 'echo "x && grep y"'],
    ['a test run piped into nothing but its own output', 'npm test | tee out.txt'],
  ])('still marks %s with exit 1 as an error', (_label, command) => {
    expect(normalizeEntry(probe(command)).isError).toBe(true);
  });

  it('still marks a probe with an exit code other than 1 as an error', () => {
    expect(normalizeEntry(probe('grep foo missing.txt', { error: 'Exit code 2\ngrep: missing.txt: No such file or directory' })).isError).toBe(true);
    expect(normalizeEntry(probe('grep foo f', { error: 'Exit code 127' })).isError).toBe(true);
  });

  it('still marks a failed cd in front of a probe as an error', () => {
    const err = 'Exit code 1\n/bin/bash: line 1: cd: x: No such file or directory';
    expect(normalizeEntry(probe('cd x && grep -n foo f', { error: err })).isError).toBe(true);
  });

  it('still marks a failed call whose error does not start with an exit code', () => {
    expect(normalizeEntry(probe('grep foo f', { error: 'Command timed out' })).isError).toBe(true);
    expect(normalizeEntry(probe('grep foo f', { error: undefined })).isError).toBe(true);
  });

  it('applies to Bash only', () => {
    const read = failure({ tool_name: 'Read', tool_input: { file_path: '/x/grep' }, error: 'Exit code 1' });
    expect(normalizeEntry(read).isError).toBe(true);
  });

  it('does not mark an interrupted probe or an interrupted test run as an error', () => {
    expect(normalizeEntry(probe('grep -n foo f', { is_interrupt: true })).isError).toBeUndefined();
    expect(normalizeEntry(probe('npm test', { is_interrupt: true })).isError).toBeUndefined();
  });
});

describe('fix 2: three failures raise rapid-error-cascade', () => {
  let stateDir;
  beforeEach(() => { stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ring-fail-')); });
  afterEach(() => { try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* ok */ } });

  function cascadeTypes() {
    const recentTools = readRing(stateDir, undefined, { sessionId: 'sess-fail' });
    return detectAnomalies({ recentTools, state: {} }).anomalies.map(a => a.type);
  }

  it('detects the cascade from the session ring', () => {
    for (let i = 0; i < 3; i++) appendTool(failure(), { stateDir });
    expect(cascadeTypes()).toContain('rapid-error-cascade');
  });

  it('does not raise the cascade for three probe misses', () => {
    for (const command of ['grep -n foo f', 'test -f y', 'git diff --quiet']) {
      appendTool(failure({ tool_input: { command } }), { stateDir });
    }
    expect(cascadeTypes()).not.toContain('rapid-error-cascade');
  });
});

describe('fix 2: the hook run on PostToolUseFailure input', () => {
  let tmpDir;
  let statePath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-reactive-fail-'));
    statePath = path.join(tmpDir, 'companion-state.json');
  });
  afterEach(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ } });

  function runHook(payload) {
    const childEnv = { ...process.env, CLAUDE_PROJECT_DIR: tmpDir, COMPANION_STATE_PATH: statePath };
    delete childEnv.CLAUDE_PLUGIN_DATA;
    delete childEnv.CLAUDE_PLUGIN_ROOT;
    const res = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: tmpDir,
      input: JSON.stringify(payload),
      env: childEnv,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(res.status).toBe(0);
    return res;
  }

  // Bash is a git-refresh tool: the hook starts a detached child that writes
  // _runs/os/git-state.json into tmpDir, after afterEach removed it unless the
  // test waits. The alert cases use a failed Read, which starts no refresh.
  function readFailure() {
    return failure({ cwd: tmpDir, tool_name: 'Read', tool_input: { file_path: path.join(tmpDir, 'missing.txt') }, error: 'File does not exist.' });
  }

  function waitForGitRefresh() {
    const osDir = path.join(tmpDir, '_runs', 'os');
    const done = () => fs.existsSync(path.join(osDir, 'git-state.json'))
      && !fs.existsSync(path.join(osDir, 'git-state.refresh.lock'));
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 15000;
    while (!done() && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 50);
    return done();
  }

  it('posts the burst-of-errors alert to the failing session after three failures', () => {
    for (let i = 0; i < 3; i++) runHook(readFailure());
    const ring = readRing(path.join(tmpDir, '_runs', 'os'), undefined, { sessionId: 'sess-fail' });
    expect(ring.filter(e => e.isError === true)).toHaveLength(3);
    expect(fs.readFileSync(statePath, 'utf8')).toContain('3 error events in last 2 minutes');
  });

  // A failed call takes the no-event path, which posted an anomaly bubble but
  // never recorded its throttle key: the alert posted again on every failure.
  it('does not post the alert again for a further failure inside the 5-minute window', () => {
    for (let i = 0; i < 3; i++) runHook(readFailure());
    expect(fs.readFileSync(statePath, 'utf8')).toContain('3 error events in last 2 minutes');
    const throttlePath = path.join(tmpDir, '_runs', 'os', 'hud-last-reactive.json');
    expect(JSON.parse(fs.readFileSync(throttlePath, 'utf8')).events)
      .toHaveProperty('anomaly:rapid-error-cascade:sess-fail');

    fs.rmSync(statePath, { force: true });
    runHook(readFailure());
    const after = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
    expect(after).not.toContain('error events in last 2 minutes');
  });

  it('does not read a failed git commit as a commit event', () => {
    runHook(failure({ cwd: tmpDir, tool_input: { command: 'git commit -m x' } }));
    const throttlePath = path.join(tmpDir, '_runs', 'os', 'hud-last-reactive.json');
    const events = fs.existsSync(throttlePath) ? JSON.parse(fs.readFileSync(throttlePath, 'utf8')).events || {} : {};
    expect(events.commit).toBeUndefined();
    // A failed Bash call starts the detached git refresh; wait for it so the
    // child does not write into tmpDir after afterEach has removed it.
    expect(waitForGitRefresh()).toBe(true);
  }, 30000);
});
