// plugins/4ge/__tests__/rubber-duck-debugger.test.js
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { repoTest } from './repo-fixture.js';

const cjsRequire = createRequire(import.meta.url);
const fs = cjsRequire('fs');
const {
  normalizeError,
  detectConsecutiveFailures,
  generateSocraticPrompt,
  WINDOW_MS,
} = cjsRequire('../hooks/rubber-duck-debugger.cjs');

describe('rubber-duck-debugger', () => {
  it('normalizes error messages by removing line numbers and paths', () => {
    const msg1 = "Error at /home/user/project/src/file.ts:42:10: Cannot find module 'foo'";
    const msg2 = "Error at /home/user/project/src/other.ts:99:3: Cannot find module 'foo'";
    expect(normalizeError(msg1)).toBe(normalizeError(msg2));
  });

  it('normalizes error messages by removing timestamps', () => {
    const msg1 = '2026-04-01T12:00:00Z TypeError: x is not a function';
    const msg2 = '2026-04-02T08:30:00Z TypeError: x is not a function';
    expect(normalizeError(msg1)).toBe(normalizeError(msg2));
  });

  it('detects 3+ consecutive same-error within 5min window', () => {
    const now = Date.now();
    const failures = [
      { timestamp: new Date(now - 4 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
      { timestamp: new Date(now - 3 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
      { timestamp: new Date(now - 2 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
    ];
    const result = detectConsecutiveFailures(failures, now);
    expect(result.triggered).toBe(true);
    expect(result.count).toBe(3);
  });

  it('does not trigger for failures outside 5min window', () => {
    const now = Date.now();
    const failures = [
      { timestamp: new Date(now - 10 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
      { timestamp: new Date(now - 9 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
      { timestamp: new Date(now - 8 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
    ];
    const result = detectConsecutiveFailures(failures, now);
    expect(result.triggered).toBe(false);
  });

  it('does not trigger for different errors', () => {
    const now = Date.now();
    const failures = [
      { timestamp: new Date(now - 2 * 60000).toISOString(), error: 'TypeError: x is not a function', tool: 'Bash' },
      { timestamp: new Date(now - 1 * 60000).toISOString(), error: 'ReferenceError: y is not defined', tool: 'Bash' },
      { timestamp: new Date(now - 30000).toISOString(), error: 'TypeError: z.map is not a function', tool: 'Bash' },
    ];
    const result = detectConsecutiveFailures(failures, now);
    expect(result.triggered).toBe(false);
  });

  it('generates a Socratic prompt with context', () => {
    const prompt = generateSocraticPrompt('TypeError: x is not a function', 3);
    expect(prompt).toContain('same error 3 times');
    expect(prompt).toContain('assumptions');
  });
});

describe('failure log ownership', () => {
  const hook = path.resolve(import.meta.dirname, '../hooks/rubber-duck-debugger.cjs');
  const tracker = path.resolve(import.meta.dirname, '../../../.claude/hooks/post-tool-failure-tracker.cjs');
  const trackerTest = repoTest('.claude/hooks/post-tool-failure-tracker.cjs');
  const input = { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'Exit code 2' };
  let cwd, log;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-'));
    log = path.join(cwd, '_runs', 'tool-failures.jsonl');
    fs.mkdirSync(path.dirname(log));
  });

  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  function run(file = hook, error = input.error) {
    const result = spawnSync(process.execPath, [file], {
      cwd, input: JSON.stringify({ ...input, cwd, error }), encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    return result.stdout;
  }

  function wireTracker(matcher) {
    const hooks = [{ type: 'command', command: 'node .claude/hooks/post-tool-failure-tracker.cjs' }];
    const settings = { hooks: { PostToolUseFailure: [{ matcher, hooks }] } };
    // Keep the tracker's optional classifier offline, as in its own spawn test.
    fs.writeFileSync(path.join(cwd, 'ollama-circuit.json'), JSON.stringify({ failures: 3, lastFailure: Date.now() }));
    fs.mkdirSync(path.join(cwd, '.claude'));
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify(settings));
  }

  trackerTest('leaves the tracker as sole writer and counts its ts rows once', () => {
    wireTracker();
    run(tracker);
    const row = fs.readFileSync(log, 'utf8');
    expect(JSON.parse(row)).toMatchObject({ ts: expect.any(String), tool: 'Bash', error: input.error, exit_code: 2 });
    expect(run()).toBe('');
    expect(fs.readFileSync(log, 'utf8')).toBe(row);
    run(tracker);
    expect(run()).toBe('');
    run(tracker);
    expect(run()).toContain('same error 3 times');
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(3);
  });

  trackerTest('does not append when the tracker is still running', () => {
    wireTracker('Bash');
    expect(run()).toBe('');
    expect(fs.existsSync(log)).toBe(false);
    run(tracker);
    expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toMatchObject({ tool: 'Bash', exit_code: 2 });
  });

  it('writes exactly once per event without project hooks and prompts on the third', () => {
    expect(run()).toBe('');
    expect(run()).toBe('');
    expect(run()).toContain('same error 3 times');
    const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ timestamp: expect.any(String), error: input.error, tool: 'Bash' });
  });

  it('still writes if the project tracker only handles other tools', () => {
    wireTracker('Read|Edit');
    run();
    expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toMatchObject({ tool: 'Bash', error: input.error });
  });

  it('finds recent failures across a UTF-8 block boundary without changing old rows', () => {
    const timestamp = new Date().toISOString();
    const error = 'α'.repeat(34000);
    const old = JSON.stringify({ timestamp: new Date(Date.now() - 600000).toISOString(), error });
    const row = JSON.stringify({ timestamp, error });
    const history = [old, row, 'bad json', row].join('\n') + '\n';
    fs.writeFileSync(log, history);
    expect(run(hook, error)).toContain('same error 3 times');
    expect(fs.readFileSync(log, 'utf8').startsWith(history)).toBe(true);
  });
});
