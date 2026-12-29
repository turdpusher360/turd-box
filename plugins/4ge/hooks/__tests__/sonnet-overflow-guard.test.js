import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { check } = require('../sonnet-overflow-guard.cjs');

const hookPath = path.resolve(__dirname, '..', 'sonnet-overflow-guard.cjs');
const heavy = 'Comb dev-memory and WebFetch ~10 sources; research all the npm docs.';
const disciplined = heavy + ' Write detail to _runs/x.md, return only distilled findings.';

// The deny rested on a 200K Sonnet window; Sonnet 5.5 has a 1M window, so the shipped
// copy warns only, the same as the project copy it steps aside for.
function runHook(cwd, payload) {
  const childEnv = { ...process.env };
  delete childEnv.ALLOW_SONNET_HEAVY;
  return spawnSync('node', [hookPath], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15000,
    cwd,
    env: childEnv,
  });
}

describe('plugin sonnet-overflow-guard: warn only', () => {
  // The in-process checks assume no ambient escape flag; restore whatever the runner had.
  let savedHeavy;
  beforeEach(() => { savedHeavy = process.env.ALLOW_SONNET_HEAVY; delete process.env.ALLOW_SONNET_HEAVY; });
  afterEach(() => {
    if (savedHeavy === undefined) delete process.env.ALLOW_SONNET_HEAVY;
    else process.env.ALLOW_SONNET_HEAVY = savedHeavy;
  });

  it('ADVISES, never denies, Agent: sonnet + heavy + no discipline', () => {
    const v = check({ tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: heavy } });
    expect(v.deny).toBe(false);
    expect(v.warn).toBe(true);
    expect(v.advisory).toBe(true);
    expect(v.stderrWarn).toContain('ADVISORY (allowed)');
    expect(v.stderrWarn).toContain('_runs/');
    expect(v.exitCode).toBeUndefined();
  });

  it('WARN-allows Agent: sonnet + heavy + disciplined', () => {
    const v = check({ tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: disciplined } });
    expect(v.deny).toBe(false);
    expect(v.warn).toBe(true);
    expect(v.advisory).toBeUndefined();
  });

  it('ALLOWS Agent: opus + heavy, and sonnet + non-heavy, with no note', () => {
    expect(check({ tool_name: 'Agent', tool_input: { model: 'opus', prompt: heavy } }).deny).toBe(false);
    const v = check({ tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: 'Fix a typo in README.' } });
    expect(v.deny).toBe(false);
    expect(v.warn).toBeUndefined();
  });

  it('ADVISES, never denies, Workflow: script model sonnet + WebFetch + no discipline', () => {
    const script = "agent('research all docs, WebFetch sources', { model: 'sonnet' })";
    const v = check({ tool_name: 'Workflow', tool_input: { script } });
    expect(v.deny).toBe(false);
    expect(v.advisory).toBe(true);
  });

  it('escape flag swaps the advisory for the bypass note', () => {
    process.env.ALLOW_SONNET_HEAVY = '1';
    try {
      const v = check({ tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: heavy } });
      expect(v.deny).toBe(false);
      expect(v.stderrWarn).toContain('ALLOW_SONNET_HEAVY=1');
    } finally {
      delete process.env.ALLOW_SONNET_HEAVY;
    }
  });

  it('returns deny false for every shape it judges, and fails open on empty input', () => {
    const shapes = [
      null,
      {},
      { tool_name: 'Bash', tool_input: { command: 'WebFetch sonnet research all' } },
      { tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: heavy } },
      { tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: disciplined } },
      { tool_name: 'Agent', tool_input: null },
      { tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: { toString: () => heavy } } },
      { tool_name: 'Workflow', tool_input: { script: "agent('WebFetch all', { model: \"sonnet\" })" } },
    ];
    for (const s of shapes) expect(check(s).deny).toBe(false);
  });

  it('standalone entry exits 0 on the old deny combo in a project without its own copy, and audits advise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-sog-'));
    try {
      const r = runHook(dir, { cwd: dir, tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: heavy } });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain('ADVISORY (allowed)');
      expect(r.stderr).not.toContain('BLOCKED');
      const lines = fs.readFileSync(path.join(dir, '_runs', 'sonnet-overflow-guard.jsonl'), 'utf8').trim().split('\n');
      expect(JSON.parse(lines[lines.length - 1]).decision).toBe('advise');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('standalone entry fails open on unparseable stdin: exit 0, nothing printed, no audit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-sog-badjson-'));
    try {
      const r = runHook(dir, '{not json');
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(fs.existsSync(path.join(dir, '_runs', 'sonnet-overflow-guard.jsonl'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still steps aside, silent, when the project wires its own copy', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-sog-managed-'));
    try {
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Agent|Workflow', hooks: [{ type: 'command', command: 'node .claude/hooks/sonnet-overflow-guard.cjs' }] }] },
      }));
      const r = runHook(dir, { cwd: dir, tool_name: 'Agent', tool_input: { model: 'sonnet', prompt: heavy } });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(fs.existsSync(path.join(dir, '_runs', 'sonnet-overflow-guard.jsonl'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
