import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const { appendTool, readRing, clearRing, normalizeEntry, RING_FILENAME } = require('../tool-ring.cjs');

let stateDir;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-ring-'));
});

afterEach(() => {
  try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('normalizeEntry', () => {
  it('returns null for empty input', () => {
    expect(normalizeEntry(null)).toBeNull();
    expect(normalizeEntry({})).toBeNull();
  });

  it('extracts tool_name from hook input shape', () => {
    const e = normalizeEntry({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(e.tool).toBe('Bash');
    expect(e.command).toBe('ls');
    expect(typeof e.ts).toBe('number');
  });

  it('extracts file_path and replace_all', () => {
    const e = normalizeEntry({
      tool_name: 'Edit',
      tool_input: { file_path: '/tmp/x.js', replace_all: true },
    });
    expect(e.filePath).toBe('/tmp/x.js');
    expect(e.replaceAll).toBe(true);
  });

  it('truncates long bash commands', () => {
    const longCmd = 'a'.repeat(500);
    const e = normalizeEntry({ tool_name: 'Bash', tool_input: { command: longCmd } });
    expect(e.command.length).toBeLessThanOrEqual(200);
  });

  it('preserves isError flag from hook input (DFE P0 / sonnet-execute P0)', () => {
    const e = normalizeEntry({
      tool_name: 'Bash',
      tool_input: { command: 'tsc' },
      isError: true,
    });
    expect(e.isError).toBe(true);
  });

  it('keeps the hook session_id as sessionId, and omits it when absent', () => {
    expect(normalizeEntry({ tool_name: 'Read', session_id: 'sess-A' }).sessionId).toBe('sess-A');
    expect(normalizeEntry({ tool_name: 'Read' }).sessionId).toBeUndefined();
    expect(normalizeEntry({ tool_name: 'Read', session_id: '' }).sessionId).toBeUndefined();
  });

  it('does not set isError when input.isError is false or missing', () => {
    const e1 = normalizeEntry({ tool_name: 'Read', tool_input: { file_path: 'a' } });
    expect(e1.isError).toBeUndefined();
    const e2 = normalizeEntry({ tool_name: 'Read', tool_input: { file_path: 'a' }, isError: false });
    expect(e2.isError).toBeUndefined();
  });

  it('captures tool_response preview (string)', () => {
    const e = normalizeEntry({
      tool_name: 'Bash',
      tool_input: { command: 'vitest' },
      tool_response: 'FAIL src/foo.test.js\n  Expected true but got false',
    });
    expect(e.output).toContain('FAIL');
  });

  it('extracts text from object tool_response (stdout/stderr, not JSON)', () => {
    const e = normalizeEntry({
      tool_name: 'Bash',
      tool_input: { command: 'x' },
      tool_response: { stdout: 'ok', stderr: '' },
    });
    // coerceToolOutput extracts the non-empty stdout/stderr text — 'ok' — rather
    // than JSON-stringifying the whole object (cleaner for substring matching).
    expect(e.output).toBe('ok');
  });

  it.each([42, true])('omits a non-text primitive tool response while keeping the ring entry (%j)', (tool_response) => {
    appendTool({ tool_name: 'Bash', tool_response }, { stateDir });
    expect(readRing(stateDir)).toMatchObject([{ tool: 'Bash' }]);
    expect(readRing(stateDir)[0]).not.toHaveProperty('output');
  });

  it('caps tool_response preview at 400 chars', () => {
    const e = normalizeEntry({
      tool_name: 'Bash',
      tool_input: { command: 'x' },
      tool_response: 'a'.repeat(5000),
    });
    expect(e.output.length).toBeLessThanOrEqual(400);
  });
});

describe('appendTool + readRing', () => {
  it('reads empty array when ring does not exist', () => {
    expect(readRing(stateDir)).toEqual([]);
  });


  it('uses the string tool alias without recording the non-string primary tool name', () => {
    const marker = 'wrong-primary-tool-marker';
    appendTool({ tool_name: { label: marker }, tool: 'Read' }, { stateDir });
    expect(readRing(stateDir)).toMatchObject([{ tool: 'Read' }]);
    expect(fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8')).not.toContain(marker);
  });

  it('ignores a non-string tool alias when no tool name is available', () => {
    const marker = 'wrong-alias-tool-marker';
    appendTool({ tool_name: '', tool: [marker] }, { stateDir });
    appendTool({ tool_name: 'Read' }, { stateDir });
    expect(readRing(stateDir)).toMatchObject([{ tool: 'Read' }]);
    expect(fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8')).not.toContain(marker);
  });

  it('records a file call without a non-string path or its raw contents', () => {
    const marker = 'wrong-file-path-marker';
    appendTool({ tool_name: 'Read', tool_input: { file_path: [marker] } }, { stateDir });
    appendTool({ tool_name: 'Read', tool_input: { file_path: { toString: 1 } } }, { stateDir });
    expect(readRing(stateDir)).toMatchObject([{ tool: 'Read' }, { tool: 'Read' }]);
    const raw = fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8');
    expect(raw).not.toContain(marker);
    expect(raw).not.toContain('filePath');
  });

  it('records a Bash call with a non-string command', () => {
    appendTool({ tool_name: 'Bash', tool_input: { command: { toString: 1 } }, isError: true }, { stateDir });
    expect(readRing(stateDir)).toMatchObject([{ tool: 'Bash', isError: true }]);
    expect(readRing(stateDir)[0]).not.toHaveProperty('command');
  });
  it('appends entries in order', () => {
    appendTool({ tool_name: 'Read', tool_input: { file_path: 'a' } }, { stateDir });
    appendTool({ tool_name: 'Edit', tool_input: { file_path: 'a' } }, { stateDir });
    const ring = readRing(stateDir);
    expect(ring).toHaveLength(2);
    expect(ring[0].tool).toBe('Read');
    expect(ring[1].tool).toBe('Edit');
  });

  it('rotates when over capacity', () => {
    for (let i = 0; i < 10; i++) {
      appendTool({ tool_name: 'Read', tool_input: { file_path: `f${i}` } }, { stateDir, capacity: 5 });
    }
    const ring = readRing(stateDir);
    expect(ring).toHaveLength(5);
    expect(ring[0].filePath).toBe('f5'); // oldest kept
    expect(ring[4].filePath).toBe('f9'); // newest
  });

  it('is fail-safe on bad state dir', () => {
    expect(() => appendTool({ tool_name: 'Read' }, { stateDir: '/dev/null/nope' })).not.toThrow();
  });

  it('silently ignores null tool input', () => {
    appendTool(null, { stateDir });
    appendTool({}, { stateDir });
    expect(readRing(stateDir)).toEqual([]);
  });
});

// Every session in a project appends to the same ring file. A reader with a
// session id sees only its own entries (operator report 2026-10-29: one session's
// bubble counted the whole fleet's tool calls).
describe('readRing per session', () => {
  it('returns only the named session entries, in order; id-less entries are excluded', () => {
    appendTool({ tool_name: 'Read', session_id: 'sess-A', tool_input: { file_path: 'a1' } }, { stateDir });
    appendTool({ tool_name: 'Read', session_id: 'sess-B', tool_input: { file_path: 'b1' } }, { stateDir });
    appendTool({ tool_name: 'Read', tool_input: { file_path: 'none' } }, { stateDir });
    appendTool({ tool_name: 'Edit', session_id: 'sess-A', tool_input: { file_path: 'a2' } }, { stateDir });

    expect(readRing(stateDir, undefined, { sessionId: 'sess-A' }).map(e => e.filePath)).toEqual(['a1', 'a2']);
    expect(readRing(stateDir, undefined, { sessionId: 'sess-C' })).toEqual([]);
    // No id: the whole ring, as before.
    expect(readRing(stateDir)).toHaveLength(4);
  });

  it("keeps each session's last 30 entries when four sessions share the ring", () => {
    for (let i = 0; i < 120; i++) {
      appendTool({ tool_name: 'Read', session_id: `sess-${i % 4}`, tool_input: { file_path: `f${i}` } }, { stateDir });
    }
    const own = readRing(stateDir, undefined, { sessionId: 'sess-0' });
    expect(own).toHaveLength(30);
    expect(own[own.length - 1].filePath).toBe('f116');
    // The id-less read window stays 30.
    expect(readRing(stateDir)).toHaveLength(30);
  });
});

describe('clearRing', () => {
  it('removes the ring file', () => {
    appendTool({ tool_name: 'Read', tool_input: { file_path: 'a' } }, { stateDir });
    expect(readRing(stateDir).length).toBeGreaterThan(0);
    clearRing(stateDir);
    expect(readRing(stateDir)).toEqual([]);
  });

  it('no-op when file does not exist', () => {
    expect(() => clearRing(stateDir)).not.toThrow();
  });

  // 2.11.15 fix 3: a boot used to delete the one shared file, wiping every
  // session's history. A clear now removes one session's entries only.
  function seedTwoSessions() {
    appendTool({ tool_name: 'Read', session_id: 'sess-A', tool_input: { file_path: 'a1' } }, { stateDir });
    appendTool({ tool_name: 'Read', session_id: 'sess-B', tool_input: { file_path: 'b1' } }, { stateDir });
    appendTool({ tool_name: 'Read', tool_input: { file_path: 'none' } }, { stateDir });
    appendTool({ tool_name: 'Edit', session_id: 'sess-A', tool_input: { file_path: 'a2' } }, { stateDir });
  }

  it('a no-id clear removes only the id-less entries and leaves both sessions', () => {
    seedTwoSessions();
    clearRing(stateDir);
    expect(readRing(stateDir).map(e => e.filePath)).toEqual(['a1', 'b1', 'a2']);
  });

  it('a clear for session A leaves session B and the id-less entry', () => {
    seedTwoSessions();
    clearRing(stateDir, { sessionId: 'sess-A' });
    expect(readRing(stateDir).map(e => e.filePath)).toEqual(['b1', 'none']);
    expect(readRing(stateDir, undefined, { sessionId: 'sess-A' })).toEqual([]);
  });

  it('an explicit empty id behaves like no id', () => {
    seedTwoSessions();
    clearRing(stateDir, { sessionId: '' });
    expect(readRing(stateDir).map(e => e.filePath)).toEqual(['a1', 'b1', 'a2']);
  });
});

// ── New tests for JSONL format ─────────────────────────────────────────────

describe('JSONL storage format', () => {
  it('writes newline-delimited JSON on disk', () => {
    appendTool({ tool_name: 'Read', tool_input: { file_path: 'a.js' } }, { stateDir });
    appendTool({ tool_name: 'Edit', tool_input: { file_path: 'b.js' } }, { stateDir });

    const raw = fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8');
    const lines = raw.split('\n').filter(l => l.trim());

    // Every non-empty line must be valid JSON with a `tool` field
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const obj = JSON.parse(line);
      expect(obj).toHaveProperty('tool');
      expect(obj).toHaveProperty('ts');
    }
  });

  it('tolerates a malformed line in the file without dropping valid entries', () => {
    const p = path.join(stateDir, RING_FILENAME);
    // Pre-seed the file with one valid line, one corrupt line, one valid line
    fs.writeFileSync(
      p,
      '{"tool":"Read","ts":1}\nNOT_JSON_AT_ALL\n{"tool":"Edit","ts":2}\n',
      'utf8',
    );

    const ring = readRing(stateDir);
    expect(ring).toHaveLength(2);
    expect(ring[0].tool).toBe('Read');
    expect(ring[1].tool).toBe('Edit');
  });

  it('trim-on-overflow rewrites file to capacity when appends exceed capacity', () => {
    const capacity = 5;
    const total = capacity + 3; // 8 entries — enough to trigger trim

    for (let i = 0; i < total; i++) {
      appendTool(
        { tool_name: 'Read', tool_input: { file_path: `f${i}` } },
        { stateDir, capacity },
      );
    }

    // File must now contain exactly `capacity` non-empty lines
    const raw = fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8');
    const lineCount = raw.split('\n').filter(l => l.trim()).length;
    expect(lineCount).toBe(capacity);

    // readRing returns the correct last `capacity` entries
    const ring = readRing(stateDir, capacity);
    expect(ring).toHaveLength(capacity);
    expect(ring[ring.length - 1].filePath).toBe(`f${total - 1}`); // newest
  });

  it('readRing returns correct shape after JSONL conversion', () => {
    appendTool(
      { tool_name: 'Bash', tool_input: { command: 'echo hello' } },
      { stateDir },
    );
    appendTool(
      { tool_name: 'Edit', tool_input: { file_path: '/x.ts', replace_all: true } },
      { stateDir },
    );

    const ring = readRing(stateDir);
    expect(ring).toHaveLength(2);

    const [bash, edit] = ring;
    expect(bash.tool).toBe('Bash');
    expect(bash.command).toBe('echo hello');
    expect(typeof bash.ts).toBe('number');

    expect(edit.tool).toBe('Edit');
    expect(edit.filePath).toBe('/x.ts');
    expect(edit.replaceAll).toBe(true);
    expect(typeof edit.ts).toBe('number');
  });
});

// The ring is written to _runs/os/tool-ring.json on every tool
// call, so the stored command and output preview are redacted before they are
// cut (redact-text.cjs). Fake secrets are built from fragments at runtime.
describe('secret redaction', () => {
  const GHP = 'ghp_' + 'ring01' + 'Q'.repeat(36);
  const STRIPE = 'sk' + '_live_' + 'R'.repeat(30);
  const STRIPE_HEAD = 'sk' + '_live_';
  const ASSIGN_VALUE = 'ring01assign' + 'V'.repeat(8);

  it('redacts a secret in a Bash command', () => {
    const e = normalizeEntry({
      tool_name: 'Bash',
      tool_input: { command: `git push https://x:${GHP}@github.example.invalid/r main` },
    });
    expect(e.command).not.toContain(GHP);
    expect(e.command).toContain('[REDACTED]');
    expect(e.command).toBe('git push https[REDACTED]github.example.invalid/r main');
  });

  it('redacts an assignment value in a Bash command', () => {
    const e = normalizeEntry({ tool_name: 'Bash', tool_input: { command: 'API' + '_KEY=' + ASSIGN_VALUE + ' npm publish' } });
    expect(e.command).not.toContain(ASSIGN_VALUE);
  });

  it('leaves no fragment of a token that crosses the 200-char command cut', () => {
    const command = 'echo ' + 'x'.repeat(184) + ' ' + STRIPE;
    expect(command.indexOf(STRIPE)).toBe(190);
    const e = normalizeEntry({ tool_name: 'Bash', tool_input: { command } });
    expect(e.command.length).toBeLessThanOrEqual(200);
    expect(e.command).not.toContain(STRIPE_HEAD);
  });

  it('redacts a secret in the output preview and keeps failure text readable', () => {
    const e = normalizeEntry({
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
      tool_response: { stdout: `FAIL src/foo.test.js\nAuthorization: Bearer ${GHP}\n` },
    });
    expect(e.output).not.toContain(GHP);
    expect(e.output).toContain('FAIL src/foo.test.js');
  });

  it('leaves no fragment of a token that crosses the 400-char output cut', () => {
    const output = 'y'.repeat(390) + ' ' + STRIPE + ' tail';
    const e = normalizeEntry({ tool_name: 'Read', tool_response: output });
    expect(e.output.length).toBeLessThanOrEqual(400);
    expect(e.output).not.toContain(STRIPE_HEAD);
  });

  it('writes no secret into the ring file on disk', () => {
    appendTool({
      tool_name: 'Bash',
      tool_input: { command: `curl -H "Authorization: Bearer ${GHP}" https://api.example.invalid` },
      tool_response: `token=${GHP}`,
    }, { stateDir });
    const raw = fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8');
    expect(raw).not.toContain(GHP);
    expect(raw).toContain('[REDACTED]');
  });

  // og ruling condition 2: when the redactor cannot load, the ring stores a
  // fixed marker, never the raw text, and the call still succeeds.
  it('stores a fixed marker, never raw text, when redact-text.cjs cannot load', () => {
    const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-ring-lone-'));
    try {
      const libDir = path.resolve(__dirname, '..');
      for (const f of ['tool-ring.cjs', 'atomic-write.cjs']) {
        fs.copyFileSync(path.join(libDir, f), path.join(lone, f));
      }
      expect(fs.existsSync(path.join(lone, 'redact-text.cjs'))).toBe(false);
      const loneRing = require(path.join(lone, 'tool-ring.cjs'));
      const e = loneRing.normalizeEntry({
        tool_name: 'Bash',
        tool_input: { command: `echo ${GHP}` },
        tool_response: `out ${GHP}`,
      });
      expect(e.command).toBe('[redactor-unavailable]');
      expect(e.output).toBe('[redactor-unavailable]');
      expect(() => loneRing.appendTool({ tool_name: 'Bash', tool_input: { command: `echo ${GHP}` } }, { stateDir }))
        .not.toThrow();
      expect(fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8')).not.toContain(GHP);
    } finally {
      fs.rmSync(lone, { recursive: true, force: true });
    }
  });

  it.each([
    ['has no redactBounded export', 'module.exports = {};\n'],
    ['throws from redactBounded', "module.exports = { redactBounded() { throw new Error('stub'); } };\n"],
  ])('stores a fixed marker, never raw text, when redact-text.cjs %s', (_name, stub) => {
    const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-ring-stub-'));
    try {
      const libDir = path.resolve(__dirname, '..');
      for (const f of ['tool-ring.cjs', 'atomic-write.cjs']) {
        fs.copyFileSync(path.join(libDir, f), path.join(lone, f));
      }
      fs.writeFileSync(path.join(lone, 'redact-text.cjs'), stub);
      const loneRing = require(path.join(lone, 'tool-ring.cjs'));
      const e = loneRing.normalizeEntry({
        tool_name: 'Bash',
        tool_input: { command: `echo ${GHP}` },
        tool_response: `out ${GHP}`,
      });
      expect(e.command).toBe('[redactor-unavailable]');
      expect(e.output).toBe('[redactor-unavailable]');
      expect(() => loneRing.appendTool({ tool_name: 'Bash', tool_input: { command: `echo ${GHP}` } }, { stateDir }))
        .not.toThrow();
      expect(fs.readFileSync(path.join(stateDir, RING_FILENAME), 'utf8')).not.toContain(GHP);
    } finally {
      fs.rmSync(lone, { recursive: true, force: true });
    }
  });
});
