import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('telemetry-session intervals', () => {
  const plugin = path.resolve(import.meta.dirname, '../..');
  const hook = path.join(plugin, 'hooks', 'telemetry-session.cjs');
  let cwd, session_id, marker, ledger, spawns, log;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
    session_id = randomUUID();
    marker = path.join(cwd, '4ge-telemetry-' + session_id + '.json');
    ledger = path.join(cwd, '_runs', 'os', 'resource-ledger.jsonl');
    spawns = path.join(cwd, '_runs', 'subagent-spawns.jsonl');
    log = path.join(cwd, '_runs', 'telemetry-sessions.jsonl');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
  });

  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  function run(hook_event_name, input = { hook_event_name, session_id, cwd }) {
    const result = spawnSync(process.execPath, [hook], {
      cwd, input: JSON.stringify(input), encoding: 'utf8',
      env: { ...process.env, CLAUDE_PLUGIN_DATA: plugin, TMPDIR: cwd, TMP: cwd, TEMP: cwd },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
  }

  function append(file, row) {
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  }

  function rows() {
    return fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  }

  it('pairs each Stop duration with only that interval’s tools and agents', () => {
    run('SessionStart');
    const start = JSON.parse(fs.readFileSync(marker, 'utf8'));
    start.started_at = new Date(Date.now() - 60000).toISOString();
    fs.writeFileSync(marker, JSON.stringify(start));
    const tool = { sid: session_id, event: 'tool', tool: 'Read' };
    append(ledger, { ...tool, ts: new Date(Date.now() - 90000).toISOString() });
    append(ledger, { ...tool, ts: start.started_at });
    append(ledger, { ...tool, ts: new Date().toISOString(), sid: 'other' });
    append(ledger, { ...tool, ts: new Date().toISOString(), event: 'leak' });
    append(ledger, { ...tool, ts: new Date(Date.now() + 60000).toISOString() });
    append(spawns, { session: session_id, ts: start.started_at, agent: 'first' });
    run('Stop');
    const first = rows()[0];
    expect(first.duration_seconds).toBeGreaterThanOrEqual(60);
    expect(first).toMatchObject({ total_tool_calls: 1, tools_used: { Read: 1 }, agents_spawned: ['first'] });

    append(ledger, { ...tool, ts: new Date().toISOString(), tool: 'Edit' });
    run('Stop');
    run('Stop');
    const entries = rows();
    expect(entries).toHaveLength(3);
    expect(entries[1]).toMatchObject({
      started_at: first.ended_at, tools_used: { Edit: 1 }, total_tool_calls: 1, agents_spawned: [],
    });
    expect(entries[2]).toMatchObject({ started_at: entries[1].ended_at, total_tool_calls: 0 });
    expect(entries[1].duration_seconds).toBeLessThan(first.duration_seconds);
  });

  it('resets the interval on a resumed SessionStart rather than treating it as Stop', () => {
    run('SessionStart');
    append(ledger, { ts: new Date().toISOString(), sid: session_id, event: 'tool', tool: 'Read' });
    run('SessionStart');
    expect(fs.existsSync(log)).toBe(false);
    run('Stop');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].total_tool_calls).toBe(0);
  });

  it('does not invent a session from an orphan Stop', () => {
    run('Stop');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(log)).toBe(false);
  });

  it('stays silent on malformed input or a damaged marker', () => {
    run('Stop', null);
    fs.writeFileSync(marker, 'broken');
    run('Stop');
    expect(fs.existsSync(log)).toBe(false);
  });
});
