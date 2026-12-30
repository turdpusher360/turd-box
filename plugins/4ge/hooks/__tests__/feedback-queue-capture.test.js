import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// CJS require for the hook module (CommonJS)
const require = createRequire(import.meta.url);
const {
  extractCommandToken,
  normalizeError,
  categorize,
  buildPatternKey,
} = require('../feedback-queue-capture.cjs');

// ─── Unit tests ────────────────────────────────────────────────────────────

describe('extractCommandToken', () => {
  it('returns basename of absolute path command', () => {
    expect(extractCommandToken('/usr/bin/node foo.js')).toBe('node');
  });

  it('strips leading VAR=value assignments', () => {
    expect(extractCommandToken('FOO=bar BAZ=qux git status')).toBe('git');
  });

  it('handles plain command token', () => {
    expect(extractCommandToken('npx vitest run')).toBe('npx');
  });

  it('skips a quoted directory change without splitting inside the path', () => {
    expect(extractCommandToken('cd "a && b" && FOO=bar /usr/bin/node task.cjs')).toBe('node');
    expect(extractCommandToken('cd missing')).toBe('cd');
  });

  it('returns "unknown" for empty string', () => {
    expect(extractCommandToken('')).toBe('unknown');
  });

  it('caps at 40 chars', () => {
    const long = 'a'.repeat(50) + ' arg';
    expect(extractCommandToken(long).length).toBeLessThanOrEqual(40);
  });
});

describe('normalizeError', () => {
  it('strips Unix absolute paths to basename', () => {
    const result = normalizeError('Error at /home/user/project/src/index.cjs');
    expect(result).not.toContain('/home/user/project/src/');
    expect(result).toContain('index.cjs');
  });

  it('strips epoch numbers', () => {
    const result = normalizeError('pid 1234567890 exited');
    expect(result).toContain('<epoch>');
    expect(result).not.toContain('1234567890');
  });

  it('strips hex hashes', () => {
    const result = normalizeError('commit abc1234 failed');
    expect(result).toContain('<hash>');
  });

  it('collapses digits to N', () => {
    const result = normalizeError('exit code 127 on line 42');
    expect(result).not.toMatch(/\b(?:127|42)\b/);
  });

  it('handles empty/null', () => {
    expect(normalizeError('')).toBe('');
    expect(normalizeError(null)).toBe('');
    expect(normalizeError(undefined)).toBe('');
  });

  it('produces stable output for same logical error across different runs', () => {
    const err1 = 'Cannot find module /home/alice/project/lib/utils.cjs at pid 1234567890';
    const err2 = 'Cannot find module /home/bob/other/lib/utils.cjs at pid 9876543210';
    expect(normalizeError(err1)).toBe(normalizeError(err2));
  });
});

describe('categorize', () => {
  it('returns "shell-escape" for permission denied', () => {
    expect(categorize('rm', normalizeError('EACCES: permission denied'))).toBe('shell-escape');
  });

  it('returns "hook-crash" for hook-related errors', () => {
    expect(categorize('node .claude/hooks/myhook.cjs', 'MODULE_NOT_FOUND')).toBe('hook-crash');
  });

  it('does not infer a hook crash from a script, a stack frame or the word require', () => {
    expect(categorize('node task.cjs', 'MODULE_NOT_FOUND at task.cjs:N:N')).toBe('unknown');
    expect(categorize('node task.cjs', 'require failed at task.cjs:N:N')).toBe('unknown');
    expect(categorize('node task.cjs', 'unknown flag')).toBe('tool-misuse');
  });

  it('returns "tool-misuse" for bad option', () => {
    expect(categorize('git', normalizeError('unknown flag --bad-option'))).toBe('tool-misuse');
  });

  it('returns "unknown" for unrecognized errors', () => {
    expect(categorize('some-cmd', 'something went sideways')).toBe('unknown');
  });
});

describe('buildPatternKey', () => {
  it('combines token and first line of normalized error', () => {
    const key = buildPatternKey('node', 'MODULE_NOT_FOUND cannot find lib');
    expect(key).toBe('node:MODULE_NOT_FOUND cannot find lib');
  });

  it('truncates first line to 80 chars', () => {
    const longLine = 'x'.repeat(100);
    const key = buildPatternKey('cmd', longLine);
    const errorPart = key.split(':').slice(1).join(':');
    expect(errorPart.length).toBeLessThanOrEqual(80);
  });

  it('uses only first line of multiline error', () => {
    // buildPatternKey receives already-normalized input from the hook;
    // pass a pre-normalized string to test the line-splitting behavior directly.
    const key = buildPatternKey('npm', 'error line N\nerror line N\nerror line N');
    expect(key).toBe('npm:error line N');
  });
});

// ─── Integration smoke test ────────────────────────────────────────────────

describe('feedback-queue-capture hook smoke test', () => {
  let tempDir;
  let tempQueue;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r09-test-'));
    tempQueue = path.join(tempDir, 'feedback-queue.jsonl');
  });

  afterEach(() => {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ok */ }
  });

  it('appends a queue entry when tool_name is Bash', () => {
    const payload = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'git push origin main' },
      error: 'EACCES: permission denied on /home/user/.ssh/known_hosts',
      exit_code: 1,
      is_interrupt: false,
    });

    const hookPath = path.join(process.cwd(), 'plugins', '4ge', 'hooks', 'feedback-queue-capture.cjs');
    const result = spawnSync(process.execPath, [hookPath], {
      input: payload,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        FEEDBACK_QUEUE_FILE: tempQueue,
      },
    });

    expect(result.status, `hook exited non-zero: stderr=${result.stderr}`).toBe(0);
    expect(fs.existsSync(tempQueue), 'queue file should have been created').toBe(true);

    const lines = fs.readFileSync(tempQueue, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBe(1);

    const entry = JSON.parse(lines[0]);
    expect(entry.tool).toBe('Bash');
    expect(entry.pattern_key).toBeTruthy();
    expect(entry.pattern_key).toContain('git:');
    expect(entry.category).toBe('shell-escape');
    expect(typeof entry.ts).toBe('string');
    expect(entry.command).toContain('git push');
  });

  it('does NOT append when tool_name is not Bash', () => {
    const payload = JSON.stringify({
      tool_name: 'Read',
      error: 'File not found',
      exit_code: null,
      is_interrupt: false,
    });

    const hookPath = path.join(process.cwd(), 'plugins', '4ge', 'hooks', 'feedback-queue-capture.cjs');
    const result = spawnSync(process.execPath, [hookPath], {
      input: payload,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        FEEDBACK_QUEUE_FILE: tempQueue,
      },
    });

    expect(result.status).toBe(0);
    expect(fs.existsSync(tempQueue)).toBe(false);
  });

  it('accumulates multiple entries — dedup via pattern_key at read time', () => {
    const hookPath = path.join(process.cwd(), 'plugins', '4ge', 'hooks', 'feedback-queue-capture.cjs');
    const payload = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'npm install' },
      error: 'ENOENT: no such file or directory package.json',
      exit_code: 1,
    });

    // Fire 3 times to simulate repeated failures
    for (let i = 0; i < 3; i++) {
      const result = spawnSync(process.execPath, [hookPath], {
        input: payload,
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...process.env,
          FEEDBACK_QUEUE_FILE: tempQueue,
        },
      });
      expect(result.status).toBe(0);
    }

    const lines = fs.readFileSync(tempQueue, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBe(3);

    const entries = lines.map(l => JSON.parse(l));
    const keys = entries.map(e => e.pattern_key);
    // All 3 entries should have the same pattern_key (stable normalization)
    expect(new Set(keys).size).toBe(1);
  });
});

// The queue line keeps the failed command and its error on disk,
// so both are redacted before they are cut, and the pattern key is built from
// the redacted text. Fake secrets are built from fragments at runtime.
describe('feedback-queue-capture secret redaction', () => {
  const GHP = 'ghp_' + 'fq01' + 'Q'.repeat(36);
  const STRIPE = 'sk' + '_live_' + 'R'.repeat(30);
  const STRIPE_HEAD = 'sk' + '_live_';
  const HOOK = path.resolve(__dirname, '..', 'feedback-queue-capture.cjs');
  let tempDir;
  let tempQueue;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-redact-'));
    tempQueue = path.join(tempDir, 'feedback-queue.jsonl');
  });

  afterEach(() => {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ok */ }
  });

  function runHook(hookPath, payload) {
    return spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, FEEDBACK_QUEUE_FILE: tempQueue },
    });
  }

  it('reads the Bash exit header, not a later line of output or a normalized digit', () => {
    for (const error of ['Exit code 127\nnot found', 'Exit code 2\r\nfailed', 'Exit code 1', 'output\nExit code 7']) {
      const r = runHook(HOOK, { tool_name: 'Bash', error });
      expect(r.status).toBe(0);
    }
    const entries = fs.readFileSync(tempQueue, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(entries.map(entry => entry.exit_code)).toEqual([127, 2, 1, null]);
  });

  it('keeps distinct commands after cd in different groups, independent of the directory', () => {
    for (const command of ['cd a && node task.cjs', "cd 'other directory' && node job.cjs", 'cd a && git status']) {
      const r = runHook(HOOK, { tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1' });
      expect(r.status).toBe(0);
    }
    const entries = fs.readFileSync(tempQueue, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(entries.map(entry => entry.pattern_key)).toEqual(['node:Exit code N', 'node:Exit code N', 'git:Exit code N']);
    expect(entries.map(entry => entry.category)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it.each([
    ['primary', { tool_input: { command: { toString: 1 } }, tool_use_input: { command: 'git status' } }, 'git status'],
    ['fallback', { tool_use_input: { command: { toString: 1 } } }, ''],
  ])('queues the failure with a non-string %s command', (_source, fields, command) => {
    const r = runHook(HOOK, { tool_name: 'Bash', error: 'failed', ...fields });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(tempQueue, 'utf8'))).toMatchObject({ tool: 'Bash', command, error: 'failed' });
  });

  it('queues the failure with a non-string error', () => {
    const r = runHook(HOOK, { tool_name: 'Bash', tool_input: { command: 'git status' }, error: { toString: 1 } });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(tempQueue, 'utf8'))).toMatchObject({ tool: 'Bash', command: 'git status', error: '' });
  });

  it('ignores a null JSON envelope without creating a queue', () => {
    const r = runHook(HOOK, null);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(tempQueue)).toBe(false);
  });
  it('stores no secret from the command or the error', () => {
    const r = runHook(HOOK, {
      tool_name: 'Bash',
      tool_input: { command: `git push https://x:${GHP}@github.example.invalid/r main` },
      error: `fatal: Authentication failed for token ${GHP}`,
      exit_code: 128,
    });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    const raw = fs.readFileSync(tempQueue, 'utf8');
    expect(raw).not.toContain(GHP);
    const entry = JSON.parse(raw.trim());
    expect(entry.command).toContain('[REDACTED]');
    expect(entry.error).toContain('[REDACTED]');
    expect(entry.pattern_key).not.toContain(GHP.slice(0, 12));
  });

  it('leaves no fragment of a token across the 200 command cut or the 300 error cut', () => {
    const r = runHook(HOOK, {
      tool_name: 'Bash',
      tool_input: { command: 'echo ' + 'x'.repeat(184) + ' ' + STRIPE },
      error: 'e'.repeat(290) + ' ' + STRIPE,
      exit_code: 1,
    });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    const entry = JSON.parse(fs.readFileSync(tempQueue, 'utf8').trim());
    expect(entry.command.length).toBeLessThanOrEqual(200);
    expect(entry.error.length).toBeLessThanOrEqual(300);
    expect(entry.command).not.toContain(STRIPE_HEAD);
    expect(entry.error).not.toContain(STRIPE_HEAD);
  });

  it('keeps the same pattern key for an error with no secret in it', () => {
    const error = 'EACCES: permission denied on /home/user/.config/app.json';
    const r = runHook(HOOK, {
      tool_name: 'Bash',
      tool_input: { command: 'git push origin main' },
      error,
      exit_code: 1,
    });
    expect(r.status).toBe(0);
    const entry = JSON.parse(fs.readFileSync(tempQueue, 'utf8').trim());
    expect(entry.pattern_key).toBe(buildPatternKey('git', normalizeError(error)));
  });

  // og ruling condition 2: a hook run from the plugin data folder without
  // lib/redact-text.cjs stores a fixed marker, never raw text, and exits 0.
  it('stores a fixed marker and exits 0 when redact-text.cjs cannot load', () => {
    const lone = path.join(tempDir, 'data', 'hooks');
    fs.mkdirSync(lone, { recursive: true });
    for (const f of ['feedback-queue-capture.cjs', 'hook-utils.cjs']) {
      fs.copyFileSync(path.resolve(__dirname, '..', f), path.join(lone, f));
    }
    expect(fs.existsSync(path.join(tempDir, 'data', 'lib', 'redact-text.cjs'))).toBe(false);
    const r = runHook(path.join(lone, 'feedback-queue-capture.cjs'), {
      tool_name: 'Bash',
      tool_input: { command: `echo ${GHP}` },
      error: `bad ${GHP}`,
      exit_code: 1,
    });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    const raw = fs.readFileSync(tempQueue, 'utf8');
    expect(raw).not.toContain(GHP);
    const entry = JSON.parse(raw.trim());
    expect(entry.command).toBe('[redactor-unavailable]');
    expect(entry.error).toBe('[redactor-unavailable]');
  });

  // A data folder holding the hook, with the given stub as lib/redact-text.cjs
  // (null: no module at all).
  function stubbedHook(stubSource) {
    const data = path.join(tempDir, 'stub-data');
    fs.mkdirSync(path.join(data, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(data, 'lib'), { recursive: true });
    for (const f of ['feedback-queue-capture.cjs', 'hook-utils.cjs']) {
      fs.copyFileSync(path.resolve(__dirname, '..', f), path.join(data, 'hooks', f));
    }
    if (stubSource !== null) fs.writeFileSync(path.join(data, 'lib', 'redact-text.cjs'), stubSource);
    return path.join(data, 'hooks', 'feedback-queue-capture.cjs');
  }

  // Without a working redactor the stored text is the marker, so a key built
  // from it would merge every failure into one false recurring pattern. The
  // line is keyed on its fixed category label instead.
  it.each([
    ['cannot load', null],
    ['has no redactBounded export', 'module.exports = {};\n'],
    ['throws from redactBounded', "module.exports = { redactBounded() { throw new Error('stub'); } };\n"],
  ])('stores the marker, keys on the category label and exits 0 when redact-text.cjs %s', (_name, stub) => {
    const hook = stubbedHook(stub);
    const calls = [
      { command: `echo ${GHP}`, error: `bad ${GHP}` },
      { command: `npm publish ${GHP}`, error: `EACCES: permission denied ${GHP}` },
    ];
    for (const c of calls) {
      const r = runHook(hook, { tool_name: 'Bash', tool_input: { command: c.command }, error: c.error, exit_code: 1 });
      expect(r.status, `stderr=${r.stderr}`).toBe(0);
    }
    const raw = fs.readFileSync(tempQueue, 'utf8');
    expect(raw).not.toContain(GHP);
    const entries = raw.trim().split('\n').map((line) => JSON.parse(line));
    expect(entries.map((e) => e.command)).toEqual(['[redactor-unavailable]', '[redactor-unavailable]']);
    expect(entries.map((e) => e.error)).toEqual(['[redactor-unavailable]', '[redactor-unavailable]']);
    expect(entries.map((e) => e.category)).toEqual(['unknown', 'shell-escape']);
    expect(entries.map((e) => e.pattern_key)).toEqual(['unknown', 'shell-escape']);
  });
});
