'use strict';

/**
 * os-accounting.test.js — e2e tests for the plugin os-accounting hook.
 *
 * Spawns the hook as a child process against a stub fixture root (the hook
 * cannot be require()'d in-process: its module-scope gate arms a 500ms
 * process.exit timer). The fixture provides minimal lib/os stubs under a
 * CLAUDE_PLUGIN_DATA vendor tree, the plugin-owned layer os-guard resolves
 * (BL-404: a project's own lib/os is never loaded).
 *
 * Red-proven claims:
 *   - the adaptive health refresh actually RUNS (was dead: setImmediate
 *     scheduled, then process.exit(0) killed the process before the
 *     immediate queue drained, while last_refresh_ms kept re-arming it)
 *   - session-meta.json carries the next_handoff_number schema with the
 *     session_number legacy alias (schema parity with the .claude copy)
 */

import { describe, it, expect, afterEach } from 'vitest';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const HOOK_PATH = path.resolve(__dirname, '..', 'os-accounting.cjs');

// Vendored OS stubs live under <root>/plugin-data, passed as CLAUDE_PLUGIN_DATA.
const OS = 'plugin-data/vendor/lib/os/';

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'os-accounting-'));
  tempDirs.push(root);

  // Minimal vendored OS tree so os-guard resolveOsRoot() picks the fixture's
  // plugin data dir (no .claude/settings.json => not project-managed => plugin
  // path active).
  write(root, OS + 'index.cjs', 'module.exports = {};\n');
  write(root, OS + 'kernel/feature-gates.cjs',
    'module.exports = { createFeatureGates: () => ({ isEnabled: () => true }) };\n');
  write(root, OS + 'config/gates.json', '{}\n');
  write(root, OS + 'jsonl-rotate.cjs',
    "const fs = require('fs');\n" +
    'module.exports = { appendJsonl: (p, obj) => fs.appendFileSync(p, JSON.stringify(obj) + \'\\n\') };\n');
  // Marker stub: proves refreshCheap() was actually invoked.
  write(root, OS + 'health-refresh.cjs',
    "const fs = require('fs'); const path = require('path');\n" +
    'module.exports = { refreshCheap: (capDir, stateDir) => {\n' +
    "  fs.writeFileSync(path.join(stateDir, 'refresh-ran.marker'), String(Date.now()));\n" +
    '  return { stub: { ok: true } };\n' +
    '} };\n');

  // Seeded runtime state: last_refresh_ms=0 => cooldown expired => refresh due.
  write(root, '_runs/os/session-meta.json', JSON.stringify({
    session_number: 1,
    last_refresh_ms: 0,
    consecutive_healthy: 0,
  }, null, 2));
  write(root, '_runs/os/health.json', JSON.stringify({ stub: { ok: true } }));
  // Handoff marker: deriveNextHandoffNumber should yield 13.
  write(root, '_runs/HANDOFF-S12.md', '# handoff\n');
  return root;
}

function runHook(root, input, hookPath = HOOK_PATH) {
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: path.join(root, 'plugin-data') };
  delete env.CLAUDE_PLUGIN_ROOT;
  return spawnSync(process.execPath, [hookPath], {
    cwd: root,
    env,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 15000,
  });
}

function readJson(root, rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

const MAIN_INPUT = {
  tool_name: 'Read',
  tool_input: { file_path: '/some/file.txt' },
  tool_response: 'x'.repeat(400),
  session_id: 'test-sid',
};

describe('os-accounting.cjs (plugin copy, fixture root)', () => {
  it('runs the due health refresh before exit (dead setImmediate red-proof)', () => {
    const root = makeFixture();
    const r = runHook(root, MAIN_INPUT);

    expect(r.status).toBe(0);
    // The refresh marker proves refreshCheap() executed. Before the fix the
    // callback sat in the immediate queue when process.exit(0) fired.
    expect(fs.existsSync(path.join(root, '_runs/os/refresh-ran.marker'))).toBe(true);

    const meta = readJson(root, '_runs/os/session-meta.json');
    expect(meta.last_refresh_ms).toBeGreaterThan(0);
    expect(meta.consecutive_healthy).toBe(1); // stub health all-ok => streak +1
  });

  it('writes the next_handoff_number schema with session_number legacy alias', () => {
    const root = makeFixture();
    const r = runHook(root, MAIN_INPUT);

    expect(r.status).toBe(0);
    const meta = readJson(root, '_runs/os/session-meta.json');
    expect(meta.next_handoff_number).toBe(13);
    expect(meta.session_number).toBe(13); // legacy alias for HUD/readers
    expect(typeof meta.session_number_note).toBe('string');
  });

  it('accounts the call: ledger event, running counters, heartbeat', () => {
    const root = makeFixture();
    const r = runHook(root, MAIN_INPUT);

    expect(r.status).toBe(0);
    const ledger = fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ event: 'tool', tool: 'Read', caller: 'main', est_tokens: 100 });

    const meta = readJson(root, '_runs/os/session-meta.json');
    expect(meta.tool_count_running).toBe(1);
    expect(meta.est_tokens_running_total).toBe(100);

    const hb = readJson(root, '_runs/os/heartbeats/main.json');
    expect(hb.tool_count).toBe(1);
  });

  // est_context_pct uses a model-derived window when session-meta carries no
  // context_window (S705: Fable and Sonnet 5.x are 1M models, not 200K). The seeded
  // total is large enough that both windows give a non-zero percentage.
  function contextPctFor(model) {
    const root = makeFixture();
    write(root, '_runs/os/session-meta.json', JSON.stringify({
      session_number: 1,
      last_refresh_ms: 0,
      consecutive_healthy: 0,
      model,
      est_tokens_running_total: 100000,
    }, null, 2));
    const r = runHook(root, MAIN_INPUT);
    expect(r.status).toBe(0);
    return readJson(root, '_runs/os/session-meta.json').est_context_pct;
  }

  it('est_context_pct falls back to a 1M window for Sonnet 5.x, Fable and Opus but 200K for Sonnet 4.x', () => {
    const sonnet55 = contextPctFor('claude-sonnet-5-5');
    expect(sonnet55).toBeGreaterThan(0);
    expect(sonnet55).toBeLessThan(contextPctFor('claude-sonnet-4-6'));
    for (const model of ['claude-sonnet-5', 'claude-fable-5-1', 'claude-opus-5-5']) {
      expect(contextPctFor(model), model).toBe(sonnet55);
    }
  });

  it('never writes hud-context.json for non-main callers even mid-workflow', () => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase: 'execute' }));
    const r = runHook(root, {
      ...MAIN_INPUT,
      agent_id: 'sub1',
      agent_type: 'research',
    });

    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(root, '_runs/os/hud-context.json'))).toBe(false);
    const hb = readJson(root, '_runs/os/heartbeats/sub1.json');
    expect(hb.tool_count).toBe(1);
  });
});

describe('os-accounting.cjs payload type guards', () => {
  function readLedger(root) {
    const ledgerPath = path.join(root, '_runs/os/resource-ledger.jsonl');
    expect(fs.existsSync(ledgerPath)).toBe(true);
    return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  it('sanitizes a non-string id as unknown', () => {
    const r = spawnSync(process.execPath, ['-e', `
      const { sanitizeAgentId } = require(process.argv[1]);
      process.stdout.write(sanitizeAgentId(5));
    `, HOOK_PATH], {
      cwd: makeFixture(),
      env: { ...process.env, CLAUDE_PLUGIN_DATA: '', CLAUDE_PLUGIN_ROOT: '' },
      input: '',
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(r.stdout).toBe('unknown');
  });

  it('uses the caller id for a completed Agent response with a non-string agentId', () => {
    const root = makeFixture();
    const calls = [['caller-number', 5], ['caller-object', {}]];
    for (const [callerId, agentId] of calls) {
      const r = runHook(root, {
        tool_name: 'Agent',
        agent_id: callerId,
        tool_response: { status: 'completed', agentId },
        session_id: callerId,
      });
      expect(r.status, `stderr=${r.stderr}`).toBe(0);
    }

    expect(readLedger(root)).toMatchObject(calls.flatMap(([callerId]) => [
      { event: 'tool', tool: 'Agent', sid: callerId, aid: callerId },
      { event: 'agent_summary', sid: callerId, aid: callerId },
    ]));
    for (const [callerId] of calls) {
      expect(readJson(root, `_runs/os/agent-summary-${callerId}.json`)).toMatchObject({
        event: 'agent_summary', sid: callerId, aid: callerId,
      });
      expect(readJson(root, `_runs/os/heartbeats/${callerId}.json`).tool_count).toBe(1);
    }
  });

  it.each([
    ['number', 0], ['object', {}], ['boolean', false], ['array', []],
  ])('does not write accounting files for a %s agent_id', (_kind, agent_id) => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase: 'execute' }));
    const dir = path.join(root, '_runs/os');
    const names = fs.readdirSync(dir).sort();
    const before = names.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
    const result = runHook(root, { ...MAIN_INPUT, agent_id });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(fs.readdirSync(dir).sort()).toEqual(names);
    expect(names.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))).toEqual(before);
  });

  it.each([
    ['absent', {}], ['null', { agent_id: null }], ['empty', { agent_id: '' }],
  ])('accounts an %s agent_id as main', (_kind, fields) => {
    const root = makeFixture();
    const r = runHook(root, { ...MAIN_INPUT, ...fields });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readLedger(root)).toMatchObject([{ event: 'tool', tool: 'Read', aid: 'main', caller: 'main' }]);
    expect(readJson(root, '_runs/os/heartbeats/main.json')).toMatchObject({ caller: 'main', tool_count: 1 });
  });

  it('accounts a non-string agent_type as an unknown subagent name', () => {
    const root = makeFixture();
    const r = runHook(root, { ...MAIN_INPUT, agent_id: 'sub1', agent_type: {} });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readLedger(root)).toMatchObject([{ event: 'tool', aid: 'sub1', caller: 'subagent', name: 'unknown' }]);
    expect(readJson(root, '_runs/os/heartbeats/sub1.json').name).toBe('unknown');
  });

  it('records an empty tool name for non-string tool_name even on repeated failures', () => {
    const root = makeFixture();
    const input = { ...MAIN_INPUT, tool_name: { toString: 1 }, isError: true };
    for (let i = 0; i < 3; i++) expect(runHook(root, input).status).toBe(0);
    expect(readLedger(root).filter((e) => e.event === 'tool').map((e) => e.tool)).toEqual(['', '', '']);
  });

  it('records an empty session id for non-string session_id', () => {
    const root = makeFixture();
    const r = runHook(root, { ...MAIN_INPUT, session_id: 5 });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readLedger(root)).toMatchObject([{ event: 'tool', tool: 'Read', sid: '' }]);
  });

  it('uses the process directory for HUD context if cwd is not a string', () => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase: 'execute' }));
    const r = runHook(root, { ...MAIN_INPUT, cwd: {} });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readJson(root, '_runs/os/hud-context.json')).toMatchObject({ workflow: 'forge', phase: 'execute' });
  });

  it('records no service tier when a completed Agent response tier is not a string', () => {
    const root = makeFixture();
    const r = runHook(root, {
      tool_name: 'Agent',
      tool_response: { status: 'completed', usage: { service_tier: {} } },
    });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readJson(root, '_runs/os/agent-summary-main.json').usage.service_tier).toBeNull();
  });
});


describe('os-accounting.cjs malformed envelopes and saved state', () => {
  function expectAccounting(root, tool) {
    const ledger = fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    expect(ledger).toMatchObject([{ event: 'tool', tool, caller: 'main' }]);
    expect(readJson(root, '_runs/os/heartbeats/main.json')).toMatchObject({ tool_count: 1 });
    expect(readJson(root, '_runs/os/agent-state-main.json')).toMatchObject({ failed_count: 0 });
  }

  it('accounts a null JSON envelope like empty stdin', () => {
    const root = makeFixture();
    expect(runHook(root, null).status).toBe(0);
    expectAccounting(root, '');
  });

  it.each([null, 5, 'invalid state', [], {}, { reads: [] }, { reads: { '/some/file.txt': { toString: 1 } } }].map((value) => [value]))(
    'recovers the agent Read state from %j', (state) => {
      const root = makeFixture();
      write(root, '_runs/os/agent-state-main.json', JSON.stringify(state));
      expect(runHook(root, MAIN_INPUT).status).toBe(0);
      expectAccounting(root, 'Read');
      expect(readJson(root, '_runs/os/agent-state-main.json').reads).toEqual({ '/some/file.txt': 1 });
    },
  );

  it.each([{ wrong: true }, [null], [{ ts: { toString: 1 } }]].map((value) => [value]))(
    'recovers recent searches from %j', (recent_searches) => {
      const root = makeFixture();
      write(root, '_runs/os/agent-state-main.json', JSON.stringify({ reads: {}, failed_count: 0, recent_searches }));
      expect(runHook(root, { tool_name: 'Grep', tool_input: { pattern: 'x' } }).status).toBe(0);
      expectAccounting(root, 'Grep');
      expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches)
        .toMatchObject([{ tool: 'Grep', dir: '.', pattern: 'x' }]);
    },
  );

  it('recovers the failed count before accounting a failed call', () => {
    const root = makeFixture();
    write(root, '_runs/os/agent-state-main.json', JSON.stringify({ failed_count: { toString: 1 } }));
    expect(runHook(root, { ...MAIN_INPUT, isError: true }).status).toBe(0);
    expect(fs.existsSync(path.join(root, '_runs/os/resource-ledger.jsonl'))).toBe(true);
    expect(readJson(root, '_runs/os/agent-state-main.json').failed_count).toBe(1);
    expect(readJson(root, '_runs/os/heartbeats/main.json').tool_count).toBe(1);
  });

  it.each([null, 5, 'invalid heartbeat', [], { tool_count: { toString: 1 }, leak_count: { toString: 1 } }].map((value) => [value]))(
    'recovers the heartbeat and continues after reading %j', (heartbeat) => {
      const root = makeFixture();
      write(root, '_runs/os/heartbeats/main.json', JSON.stringify(heartbeat));
      expect(runHook(root, MAIN_INPUT).status).toBe(0);
      expectAccounting(root, 'Read');
      expect(readJson(root, '_runs/os/heartbeats/main.json')).toMatchObject({ caller: 'main', name: 'lead', leak_count: 0 });
      expect(readJson(root, '_runs/os/session-meta.json').tool_count_running).toBe(1);
    },
  );
});
describe('accounting disk field boundaries', () => {
  const marker = ['round', 'eight', 'typed', 'fixture'].join('-');
  const wrongText = { k: marker };
  const agent = { tool_name: 'Agent', tool_response: { status: 'completed', agentId: 'worker' } };

  function expectNoMarker(dir, needle = marker) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) expectNoMarker(file, needle);
      else if (entry.isFile()) expect(fs.readFileSync(file, 'utf8'), file).not.toContain(needle);
    }
  }

  function readLedger(root) {
    return fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
  }

  function expectToolRecord(root, fields) {
    expect(readLedger(root)[0]).toMatchObject({ event: 'tool', ...fields });
  }

  function expectAgentSummaries(root) {
    const line = readLedger(root).find((entry) => entry.event === 'agent_summary');
    const summary = readJson(root, '_runs/os/agent-summary-worker.json');
    expect(line).toEqual(summary);
    return summary;
  }

  it.each([
    ['tool_name', { ...MAIN_INPUT, tool_name: wrongText }, { tool: '' }],
    ['session_id', { ...MAIN_INPUT, session_id: [marker] }, { sid: '' }],
    ['agent_type', { ...MAIN_INPUT, agent_id: 'worker', agent_type: [marker] }, { name: 'unknown' }],
    ['file_path', { ...MAIN_INPUT, tool_input: { file_path: [marker] } }, { tool: 'Read' }],
    ['path', { tool_name: 'Grep', tool_input: { path: wrongText } }, { tool: 'Grep' }],
    ['directory', { tool_name: 'Grep', tool_input: { directory: [marker] } }, { tool: 'Grep' }],
    ['pattern', { tool_name: 'Grep', tool_input: { pattern: wrongText } }, { tool: 'Grep' }],
    ['command', { tool_name: 'Bash', tool_input: { command: [marker] } }, { tool: 'Bash', est_tokens: 0 }],
  ])('does not persist a marker in non-string %s', (_field, input, expected) => {
    const root = makeFixture();
    expect(runHook(root, input).status).toBe(0);
    expectToolRecord(root, expected);
    expectNoMarker(root);
  });

  it('does not persist a marker in non-string cwd and still writes the HUD context', () => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase: 'execute' }));
    expect(runHook(root, { ...MAIN_INPUT, cwd: [marker] }).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/hud-context.json').phase).toBe('execute');
    expectNoMarker(root);
  });

  it('does not persist a marker in non-string Agent model in either summary sink', () => {
    const root = makeFixture();
    expect(runHook(root, { ...agent, tool_input: { model: wrongText } }).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent' });
    expect(expectAgentSummaries(root).model).toBe('unknown');
    expectNoMarker(root);
  });

  it('does not persist a marker in non-string Agent service tier', () => {
    const root = makeFixture();
    const usage = { service_tier: [marker] };
    expect(runHook(root, { ...agent, tool_response: { ...agent.tool_response, usage } }).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent' });
    expect(expectAgentSummaries(root).usage.service_tier).toBeNull();
    expectNoMarker(root);
  });

  it('does not persist a marker in a non-string response agentId', () => {
    const root = makeFixture();
    expect(runHook(root, { ...agent, agent_id: 'worker', tool_response: { ...agent.tool_response, agentId: wrongText } }).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent', aid: 'worker' });
    expect(expectAgentSummaries(root).aid).toBe('worker');
    expect(readJson(root, '_runs/os/heartbeats/worker.json').tool_count).toBe(1);
    expectNoMarker(root);
  });

  it.each([
    ['text envelope', marker, null],
    ['array envelope', [marker, 7], null],
    ['counter value', { web_search_requests: 2, other: wrongText }, { web_search_requests: 2 }],
    ['counter name', { web_search_requests: 2, [marker]: 5 }, { web_search_requests: 2 }],
    ['empty counter record', {}, {}],
  ])('cleans server-tool usage %s in the ledger and summary', (_shape, server_tool_use, expected) => {
    const root = makeFixture();
    expect(runHook(root, { ...agent, tool_response: { ...agent.tool_response, usage: { server_tool_use } } }).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent' });
    expect(expectAgentSummaries(root).usage.server_tool_use).toEqual(expected);
    expectNoMarker(root);
  });


  it.each([
    ['GitHub', ['gh', 'p_', 'Q'.repeat(36)].join('')],
    ['AWS', ['AK', 'IA', 'A'.repeat(16)].join('')],
    ['Stripe live', ['sk', '_li', 've_', 'R'.repeat(24)].join('')],
    ['session', ['sess', 'ion_', 'a1b2c3d4'.repeat(4)].join('')],
  ])('keeps the Agent record but drops a credential-shaped %s counter name', (_label, name) => {
    const root = makeFixture();
    const server_tool_use = { web_search_requests: 0, [name]: 1 };
    expect(runHook(root, { ...agent, tool_response: { ...agent.tool_response, usage: { server_tool_use } } }).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent' });
    expect(expectAgentSummaries(root).usage.server_tool_use).toEqual({ web_search_requests: 0 });
    expectNoMarker(root, name);
  });

  it.each([
    ['missing', null],
    ['throwing', "module.exports = { redactBounded() { throw new Error('fixture failure'); } };"],
  ])('keeps the Agent record but no names when the counter redactor is %s', (_label, redactor) => {
    const root = makeFixture();
    const hookPath = path.join(root, 'installed-copy', 'hooks', 'os-accounting.cjs');
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    for (const file of ['os-accounting.cjs', 'hook-utils.cjs', 'os-guard.cjs']) {
      fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(path.dirname(hookPath), file));
    }
    if (redactor !== null) write(root, 'installed-copy/lib/redact-text.cjs', redactor);

    const name = ['fixture', 'counter'].join('_');
    const server_tool_use = { [name]: 1 };
    expect(runHook(root, { ...agent, tool_response: { ...agent.tool_response, usage: { server_tool_use } } }, hookPath).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent' });
    expect(expectAgentSummaries(root).usage.server_tool_use).toEqual({});
    expectNoMarker(root, name);
  });

  it('keeps a null-valued server-tool counter in both sinks', () => {
    const root = makeFixture();
    const server_tool_use = { web_search_requests: 0, web_fetch_requests: null };
    expect(runHook(root, { ...agent, tool_response: { ...agent.tool_response, usage: { server_tool_use } } }).status).toBe(0);
    expectToolRecord(root, { tool: 'Agent' });
    expect(expectAgentSummaries(root).usage.server_tool_use).toEqual(server_tool_use);
  });

  it('keeps well-formed server-tool usage bytes in both summary sinks', () => {
    const root = makeFixture();
    const server_tool_use = { web_search_requests: 0, web_fetch_requests: 0 };
    const expected = JSON.stringify(server_tool_use);
    expect(runHook(root, { ...agent, tool_response: { ...agent.tool_response, usage: { server_tool_use } } }).status).toBe(0);
    for (const file of ['resource-ledger.jsonl', 'agent-summary-worker.json']) {
      expect(fs.readFileSync(path.join(root, '_runs/os', file), 'utf8')).toContain('"server_tool_use":' + expected);
    }
    expect(expectAgentSummaries(root).usage.server_tool_use).toEqual(server_tool_use);
  });

  it('does not rewrite a non-record session-meta array', () => {
    const root = makeFixture();
    write(root, '_runs/os/session-meta.json', '[ 1 ]');
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(fs.readFileSync(path.join(root, '_runs/os/session-meta.json'), 'utf8')).toBe('[ 1 ]');
  });

  it.each([
    ['est_tokens_running_total', '3', 100],
    ['tool_count_running', '3', 1],
    ['total_tool_ms', '3', 7],
  ])('zeros the wrong-type session-meta %s before incrementing', (field, value, expected) => {
    const root = makeFixture();
    write(root, '_runs/os/session-meta.json', JSON.stringify({ [field]: value, last_refresh_ms: 0 }));
    expect(runHook(root, { ...MAIN_INPUT, duration_ms: 7 }).status).toBe(0);
    expect(readJson(root, '_runs/os/session-meta.json')[field]).toBe(expected);
  });

  it.each([
    ['context_window', wrongText],
    ['model', [marker]],
  ])('does not carry wrong-type session-meta %s into its next write', (field, value) => {
    const root = makeFixture();
    write(root, '_runs/os/session-meta.json', JSON.stringify({ [field]: value, last_refresh_ms: 0 }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/session-meta.json')).not.toHaveProperty(field);
    expectNoMarker(root);
  });

  it.each([
    ['last_refresh_ms', (meta) => expect(typeof meta.last_refresh_ms).toBe('number')],
    ['consecutive_healthy', (meta) => expect(meta.consecutive_healthy).toBe(0)],
  ])('drops a wrong-type saved cooldown %s', (field, check) => {
    const root = makeFixture();
    write(root, '_runs/os/session-meta.json', JSON.stringify({ last_refresh_ms: Date.now(), [field]: { toString: 1, k: marker } }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    check(readJson(root, '_runs/os/session-meta.json'));
    expectNoMarker(root);
  });

  it.each([['caller', 'main'], ['name', 'lead']])('defaults a wrong-type saved heartbeat %s', (field, expected) => {
    const root = makeFixture();
    write(root, '_runs/os/heartbeats/main.json', JSON.stringify({ [field]: wrongText, tool_count: 1, leak_count: 0 }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/heartbeats/main.json')).toMatchObject({ [field]: expected, tool_count: 2 });
    expectNoMarker(root);
  });

  it.each([
    ['agent-state-main.json', { reads: {}, recent_searches: [], failed_count: 0 }],
    ['heartbeats/main.json', { caller: 'main', name: 'lead', tool_count: 1, leak_count: 0 }],
  ])('does not forward unknown saved fields from %s', (file, base) => {
    const root = makeFixture();
    write(root, path.join('_runs/os', file), JSON.stringify({ ...base, extra: wrongText }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, path.join('_runs/os', file))).not.toHaveProperty('extra');
    expectNoMarker(root);
  });

  it('projects a saved search entry onto its recorded fields', () => {
    const root = makeFixture();
    const entry = { pattern: 'old', tool: 'Grep', ts: new Date().toISOString(), dir: '.' };
    write(root, '_runs/os/agent-state-main.json', JSON.stringify({
      reads: {}, failed_count: 0, recent_searches: [{ ...entry, extra: wrongText }],
    }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches).toEqual([entry]);
    expectNoMarker(root);
  });

  it('does not replace a non-record session-processes registry', () => {
    const root = makeFixture();
    write(root, '_runs/os/session-processes.json', '[ 1 ]');
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(fs.readFileSync(path.join(root, '_runs/os/session-processes.json'), 'utf8')).toBe('[ 1 ]');
  });

  it('defaults an invalid saved duration total even with no duration in the payload', () => {
    const root = makeFixture();
    write(root, '_runs/os/session-meta.json', JSON.stringify({ last_refresh_ms: Date.now(), total_tool_ms: wrongText }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/session-meta.json').total_tool_ms).toBe(0);
    expectNoMarker(root);
  });

  it.each(['tool', 'pattern', 'dir'])('drops a saved search entry with a wrong-type %s', (field) => {
    const root = makeFixture();
    const saved = { tool: 'Grep', pattern: 'old', dir: '.', ts: new Date().toISOString(), [field]: wrongText };
    write(root, '_runs/os/agent-state-main.json', JSON.stringify({ reads: {}, failed_count: 0, recent_searches: [saved] }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches).toEqual([]);
    expectNoMarker(root);
  });

  it('does not copy a wrong-type saved phase into the HUD file', () => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase: [marker] }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    const hud = readJson(root, '_runs/os/hud-context.json');
    expect(hud).toMatchObject({ workflow: 'forge', phase: '', label: 'forge:' });
    expect(JSON.stringify(hud)).not.toContain(marker);
  });


  it.each([3, 0])('writes a finite saved phase as text in the HUD label (%i)', (phase) => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expectToolRecord(root, { tool: 'Read' });
    expect(readJson(root, '_runs/os/hud-context.json')).toMatchObject({
      workflow: 'forge', phase: String(phase), label: 'forge:' + phase,
    });
  });

  it.each(['completed_tasks', 'current_phase_tasks', 'blocked_tasks'])('does not count a saved non-array %s', (field) => {
    const root = makeFixture();
    write(root, '.forge-session.json', JSON.stringify({ phase: 'execute', [field]: 'wrong shape' }));
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expect(readJson(root, '_runs/os/hud-context.json').progress).toBe('');
  });
});


// A failed tool's output snippet goes into the leak detail of
// resource-ledger.jsonl and a Grep/Glob pattern into the agent state file, so
// both are redacted before they are cut. Fake secrets are built from fragments.
describe('os-accounting.cjs secret redaction', () => {
  const GHP = ['gh', 'p_osa01', 'Q'.repeat(36)].join('');
  const STRIPE = 'sk' + '_live_' + 'R'.repeat(30);
  const STRIPE_HEAD = 'sk' + '_live_';
  const PATH_AT_LIMIT = '/' + 'x'.repeat(199);
  const THROWING_REDACTOR = "module.exports = { redactBounded() { throw new Error('stub'); } };\n";

  function makeIsolatedHook(root, redactorSource = null) {
    const hookDir = path.join(root, 'isolated-plugin', 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    for (const name of ['os-accounting.cjs', 'hook-utils.cjs', 'os-guard.cjs']) {
      fs.copyFileSync(path.join(__dirname, '..', name), path.join(hookDir, name));
    }
    if (redactorSource !== null) write(root, 'isolated-plugin/lib/redact-text.cjs', redactorSource);
    return path.join(hookDir, 'os-accounting.cjs');
  }

  function failedCall(response) {
    return { tool_name: 'Bash', tool_input: { command: 'deploy' }, tool_response: response, isError: true, session_id: 'test-sid' };
  }

  function leakDetails(root) {
    return readLedger(root).filter((row) => row.event === 'leak' && row.pattern === 'failed_tool')
      .map((row) => row.detail);
  }

  function readLedger(root) {
    return fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((row) => JSON.parse(row));
  }

  function agentStateText(root) {
    const dir = path.join(root, '_runs/os');
    return fs.readdirSync(dir).filter((f) => f.startsWith('agent-state-'))
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  }

  it('redacts a Read path in the state key and repeat-read detail', () => {
    const root = makeFixture();
    const filePath = `/private/${GHP}/notes.txt`;
    for (let i = 0; i < 2; i++) {
      expect(runHook(root, { ...MAIN_INPUT, tool_input: { file_path: filePath } }).status).toBe(0);
    }
    const ledger = readLedger(root);
    expect(agentStateText(root).includes(GHP), 'raw Read path in agent state').toBe(false);
    expect(JSON.stringify(ledger).includes(GHP), 'raw Read path in ledger').toBe(false);
    expect(readJson(root, '_runs/os/agent-state-main.json').reads).toEqual({ '/private/[REDACTED]/notes.txt': 2 });
    expect(ledger.find((row) => row.pattern === 'redundant_read')?.detail)
      .toBe('/private/[REDACTED]/notes.txt read 2x');
  });

  it('groups Grep and Glob searches by the redacted folder in state and ledger', () => {
    const root = makeFixture();
    const searchDir = `/private/${GHP}/src`;
    for (const [tool_name, field] of [['Grep', 'path'], ['Glob', 'directory'], ['Grep', 'path']]) {
      const tool_input = { pattern: 'needle', [field]: searchDir };
      expect(runHook(root, { tool_name, tool_input, tool_response: '' }).status).toBe(0);
    }
    const ledger = readLedger(root);
    expect(agentStateText(root).includes(GHP), 'raw search folder in agent state').toBe(false);
    expect(JSON.stringify(ledger).includes(GHP), 'raw search folder in ledger').toBe(false);
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches.map((row) => row.dir))
      .toEqual(Array(3).fill('/private/[REDACTED]/src'));
    expect(ledger.find((row) => row.pattern === 'scatter_search')?.detail)
      .toBe('3 searches in /private/[REDACTED]/src within 30s');
  });

  it('stores an ordinary Read path and search folder unchanged', () => {
    const root = makeFixture();
    const filePath = '/some/file.txt';
    expect(runHook(root, MAIN_INPUT).status).toBe(0);
    expect(runHook(root, { tool_name: 'Grep', tool_input: { path: filePath }, tool_response: '' }).status).toBe(0);
    const state = readJson(root, '_runs/os/agent-state-main.json');
    expect(state.reads).toEqual({ [filePath]: 1 });
    expect(state.recent_searches.map((row) => row.dir)).toEqual([filePath]);
  });

  it('does not merge distinct Read paths that share their first 200 characters', () => {
    const root = makeFixture();
    for (const suffix of ['one', 'two']) {
      const file_path = `${PATH_AT_LIMIT}/${suffix}`;
      expect(runHook(root, { ...MAIN_INPUT, tool_input: { file_path } }).status).toBe(0);
    }
    expect(readLedger(root).map((row) => row.pattern)).not.toContain('redundant_read');
    expect(readJson(root, '_runs/os/agent-state-main.json').reads).toEqual({});
  });

  it('does not merge distinct search folders that share their first 200 characters', () => {
    const root = makeFixture();
    const calls = [['Grep', 'path', 'one'], ['Glob', 'directory', 'two'], ['Grep', 'path', 'three']];
    for (const [tool_name, field, suffix] of calls) {
      const tool_input = { pattern: 'needle', [field]: `${PATH_AT_LIMIT}/${suffix}` };
      expect(runHook(root, { tool_name, tool_input, tool_response: '' }).status).toBe(0);
    }
    expect(readLedger(root).map((row) => row.pattern)).not.toContain('scatter_search');
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches).toEqual([]);
  });

  it('does not track distinct 8200-character Read paths without whitespace', () => {
    const root = makeFixture();
    for (const character of ['a', 'b']) {
      const file_path = '/' + character.repeat(8199);
      expect(runHook(root, { ...MAIN_INPUT, tool_input: { file_path } }).status).toBe(0);
    }
    expect(readLedger(root).map((row) => row.pattern)).not.toContain('redundant_read');
    expect(readJson(root, '_runs/os/agent-state-main.json').reads).toEqual({});
  });

  it('does not track distinct 8200-character search folders without whitespace', () => {
    const root = makeFixture();
    const calls = [['Grep', 'path', 'a'], ['Glob', 'directory', 'b'], ['Grep', 'path', 'c']];
    for (const [tool_name, field, character] of calls) {
      const tool_input = { pattern: 'needle', [field]: '/' + character.repeat(8199) };
      expect(runHook(root, { tool_name, tool_input, tool_response: '' }).status).toBe(0);
    }
    expect(readLedger(root).map((row) => row.pattern)).not.toContain('scatter_search');
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches).toEqual([]);
  });

  it('does not track the whitespace prefix of an over-window Read path', () => {
    const root = makeFixture();
    const file_path = '/my dir/' + 'a'.repeat(8199);
    for (let call = 0; call < 2; call++) {
      expect(runHook(root, { ...MAIN_INPUT, tool_input: { file_path } }).status).toBe(0);
    }
    expect(readLedger(root).map((row) => row.pattern)).not.toContain('redundant_read');
    expect(readJson(root, '_runs/os/agent-state-main.json').reads).toEqual({});
  });

  it('tracks 200-character search folders and skips 201-character results', () => {
    const root = makeFixture();
    for (let call = 0; call < 3; call++) {
      expect(runHook(root, { tool_name: 'Grep', tool_input: { path: PATH_AT_LIMIT } }).status).toBe(0);
    }
    const directory = PATH_AT_LIMIT + 'y';
    expect(runHook(root, { tool_name: 'Glob', tool_input: { directory } }).status).toBe(0);
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches.map((row) => row.dir))
      .toEqual([PATH_AT_LIMIT, PATH_AT_LIMIT, PATH_AT_LIMIT]);
    expect(readLedger(root).filter((row) => row.pattern === 'scatter_search').map((row) => row.detail))
      .toEqual([`3 searches in ${PATH_AT_LIMIT} within 30s`]);
  });

  it('expires a saved search row even if the current folder is overlong', () => {
    const root = makeFixture();
    const stale = { ts: '2000-01-01T00:00:00.000Z', tool: 'Grep', dir: '.', pattern: 'old' };
    write(root, '_runs/os/agent-state-main.json', JSON.stringify({ reads: {}, failed_count: 0, recent_searches: [stale] }));
    const tool_input = { path: '/' + 'a'.repeat(8199), pattern: 'needle' };
    expect(runHook(root, { tool_name: 'Grep', tool_input }).status).toBe(0);
    expect(readLedger(root)[0]).toMatchObject({ event: 'tool', tool: 'Grep' });
    const { recent_searches } = readJson(root, '_runs/os/agent-state-main.json');
    expect(recent_searches).not.toContainEqual(stale);
    expect(recent_searches).toEqual([]);
  });

  it('skips empty redacted paths and applies the raw limit even when redaction would shorten them', () => {
    const root = makeFixture();
    const hook = makeIsolatedHook(root, `
      module.exports = { redactBounded: (value) => value === '/empty' ? '' : '/bounded' };
    `);
    const atRawLimit = '/' + 'a'.repeat(4095);
    for (const file_path of ['/empty', atRawLimit, atRawLimit + 'b']) {
      expect(runHook(root, { ...MAIN_INPUT, tool_input: { file_path } }, hook).status).toBe(0);
      expect(runHook(root, { tool_name: 'Grep', tool_input: { path: file_path } }, hook).status).toBe(0);
    }
    const state = readJson(root, '_runs/os/agent-state-main.json');
    expect(state.reads).toEqual({ '/bounded': 1 });
    expect(state.recent_searches.map((row) => row.dir)).toEqual(['/bounded']);
  });

  it('tracks repeat reads at exactly 200 characters without cutting the key', () => {
    const root = makeFixture();
    for (let call = 0; call < 2; call++) {
      expect(runHook(root, { ...MAIN_INPUT, tool_input: { file_path: PATH_AT_LIMIT } }).status).toBe(0);
    }
    expect(readJson(root, '_runs/os/agent-state-main.json').reads).toEqual({ [PATH_AT_LIMIT]: 2 });
    expect(readLedger(root).find((row) => row.pattern === 'redundant_read')?.detail)
      .toBe(`${PATH_AT_LIMIT} read 2x`);
  });

  it.each([
    ['credential-shaped', GHP, '[REDACTED]'],
    ['overlong', 'a'.repeat(80), 'a'.repeat(64)],
  ])('redacts and bounds %s Agent model and service tier in both summary sinks', (kind, input, expected) => {
    const root = makeFixture();
    expect(runHook(root, {
      tool_name: 'Agent',
      tool_input: { model: input },
      tool_response: { status: 'completed', agentId: 'worker', usage: { service_tier: input } },
    }).status).toBe(0);
    const ledger = readLedger(root);
    const diskSummary = readJson(root, '_runs/os/agent-summary-worker.json');
    if (kind === 'credential-shaped') {
      expect(agentStateText(root).includes(GHP), 'raw Agent fields in agent state').toBe(false);
      expect(JSON.stringify(ledger).includes(GHP), 'raw Agent fields in ledger').toBe(false);
      expect(JSON.stringify(diskSummary).includes(GHP), 'raw Agent fields in summary file').toBe(false);
    }
    expect(diskSummary).toMatchObject({ model: expected, usage: { service_tier: expected } });
    expect(ledger.find((row) => row.event === 'agent_summary')).toEqual(diskSummary);
  });

  it('does not load the redactor until the hook stores text', () => {
    const root = makeFixture();
    const marker = 'redactor-loaded.marker';
    const hook = makeIsolatedHook(root, `
      require('fs').writeFileSync(${JSON.stringify(marker)}, '');
      module.exports = { redactBounded: (value) => value };
    `);
    expect(runHook(root, { tool_name: 'Write', tool_input: { content: 'hello' } }, hook).status).toBe(0);
    expect(readLedger(root)[0]).toMatchObject({ event: 'tool', tool: 'Write' });
    expect(fs.existsSync(path.join(root, marker))).toBe(false);
    expect(runHook(root, MAIN_INPUT, hook).status).toBe(0);
    expect(fs.existsSync(path.join(root, marker))).toBe(true);
  });

  it('redacts a secret in the failed_tool leak detail', () => {
    const root = makeFixture();
    for (let i = 0; i < 3; i++) expect(runHook(root, failedCall(`Error: auth failed for ${GHP}`)).status).toBe(0);
    const details = leakDetails(root);
    expect(details).toHaveLength(1);
    expect(details[0].startsWith('Bash: Error: auth failed for ')).toBe(true);
    expect(details[0]).toContain('[REDACTED]');
    const raw = fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8');
    expect(raw).not.toContain(GHP);
  });

  it('leaves no fragment of a token across the 100-char snippet cut', () => {
    const root = makeFixture();
    const response = 'Error: ' + 'e'.repeat(83) + ' ' + STRIPE;
    expect(response.indexOf(STRIPE)).toBe(91);
    for (let i = 0; i < 3; i++) expect(runHook(root, failedCall(response)).status).toBe(0);
    const details = leakDetails(root);
    expect(details).toHaveLength(1);
    expect(details[0]).not.toContain(STRIPE_HEAD);
  });

  it('stores no secret from a Grep pattern in the agent state file', () => {
    const root = makeFixture();
    const r = runHook(root, { tool_name: 'Grep', tool_input: { pattern: GHP, path: '.' }, tool_response: '', session_id: 'test-sid' });
    expect(r.status).toBe(0);
    const text = agentStateText(root);
    expect(text).toContain('recent_searches');
    expect(text).not.toContain(GHP);
    expect(text).toContain('[REDACTED]');
  });

  it('keeps failure markers but skips path tracking when the redactor cannot load', () => {
    const root = makeFixture();
    const hook = makeIsolatedHook(root);
    expect(fs.existsSync(path.join(root, 'isolated-plugin/lib/redact-text.cjs'))).toBe(false);
    for (let i = 0; i < 3; i++) expect(runHook(root, failedCall(`Error: ${GHP}`), hook).status).toBe(0);
    expect(leakDetails(root)).toEqual(['Bash: [redactor-unavailable]']);
    for (let i = 0; i < 2; i++) expect(runHook(root, MAIN_INPUT, hook).status).toBe(0);
    for (let i = 0; i < 3; i++) {
      expect(runHook(root, { tool_name: 'Grep', tool_input: { pattern: GHP, path: '.' }, tool_response: '' }, hook).status).toBe(0);
    }
    const ledger = readLedger(root);
    expect(ledger.filter((row) => row.event === 'tool').map((row) => row.tool))
      .toEqual(['Bash', 'Bash', 'Bash', 'Read', 'Read', 'Grep', 'Grep', 'Grep']);
    expect(ledger.filter((row) => row.event === 'leak').map((row) => row.pattern)).toEqual(['failed_tool']);
    expect(readJson(root, '_runs/os/agent-state-main.json')).toMatchObject({ reads: {}, recent_searches: [] });
    expect(agentStateText(root).includes(GHP)).toBe(false);
    expect(JSON.stringify(ledger).includes(GHP)).toBe(false);
  });

  it('stores an empty search pattern if pattern is not a string, and still writes agent state', () => {
    const root = makeFixture();
    const r = runHook(root, { tool_name: 'Grep', tool_input: { pattern: { toString: 1 }, path: '.' }, tool_response: '', session_id: 'test-sid' });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches)
      .toMatchObject([{ tool: 'Grep', dir: '.', pattern: '' }]);
  });

  // A search path that is not a string reads as absent ('.'), so its
  // conversion cannot throw and the call's ledger line and agent state are
  // still written.
  it('reads a search path that is not a string as absent, and still writes the ledger line and agent state', () => {
    const root = makeFixture();
    const r = runHook(root, { tool_name: 'Grep', tool_input: { pattern: 'x', path: { toString: 1 } }, tool_response: '', session_id: 'test-sid' });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    const dir = path.join(root, '_runs/os');
    const states = fs.readdirSync(dir).filter((f) => f.startsWith('agent-state-'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(states.flatMap((s) => s.recent_searches || [])).toEqual([expect.objectContaining({ tool: 'Grep', dir: '.' })]);
    const ledgerPath = path.join(root, '_runs/os/resource-ledger.jsonl');
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const ledger = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(ledger.filter((e) => e.event === 'tool' && e.tool === 'Grep')).toHaveLength(1);
  });

  it('writes the Read ledger line when file_path is not a string', () => {
    const root = makeFixture();
    const r = runHook(root, { ...MAIN_INPUT, tool_input: { file_path: { toString: 1 } } });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);

    const ledgerPath = path.join(root, '_runs/os/resource-ledger.jsonl');
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const ledger = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(ledger.filter((e) => e.event === 'tool' && e.tool === 'Read' && e.sid === 'test-sid')).toHaveLength(1);
  });

  it('writes the Bash ledger lines when command is not a string', () => {
    const root = makeFixture();
    for (const [sid, command] of [['bash-number', 5], ['bash-object', {}]]) {
      const r = runHook(root, { tool_name: 'Bash', tool_input: { command }, tool_response: '', session_id: sid });
      expect(r.status, `stderr=${r.stderr}`).toBe(0);
    }

    const ledgerPath = path.join(root, '_runs/os/resource-ledger.jsonl');
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const ledger = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(ledger.filter((e) => e.event === 'tool' && e.tool === 'Bash').map((e) => e.sid))
      .toEqual(['bash-number', 'bash-object']);
  });

  const nonStringWithLength = { length: { toString: 1 } };
  it.each([
    ['Edit', [['edit-estimate', { old_string: 5, new_string: nonStringWithLength }]]],
    ['Write', [['write-estimate', { content: nonStringWithLength }]]],
    ['Bash', [
      ['bash-estimate-number', { command: 5 }],
      ['bash-estimate-object', { command: nonStringWithLength }],
    ]],
  ])('writes a zero token estimate for %s with non-string input', (toolName, calls) => {
    const root = makeFixture();
    for (const [sid, toolInput] of calls) {
      const r = runHook(root, { tool_name: toolName, tool_input: toolInput, tool_response: '', session_id: sid });
      expect(r.status, `stderr=${r.stderr}`).toBe(0);
    }

    const ledgerPath = path.join(root, '_runs/os/resource-ledger.jsonl');
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const ledger = fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(ledger.filter((e) => e.event === 'tool' && e.tool === toolName).map((e) => [e.sid, e.est_tokens]))
      .toEqual(calls.map(([sid]) => [sid, 0]));
  });

  it('stores unknown in the agent summary when model is not a string', () => {
    const root = makeFixture();
    const r = runHook(root, {
      tool_name: 'Agent',
      tool_input: { model: { name: 'fixture-model' } },
      tool_response: { status: 'completed', agentId: 'fixture-agent' },
      session_id: 'agent-summary',
    });
    expect(r.status, `stderr=${r.stderr}`).toBe(0);
    expect(readJson(root, '_runs/os/agent-summary-fixture-agent.json').model).toBe('unknown');
    const ledger = fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    expect(ledger.find((entry) => entry.event === 'agent_summary').model).toBe('unknown');
  });

  it('expires saved search rows when the redactor is unavailable', () => {
    const stale = { ts: '2000-01-01T00:00:00.000Z', tool: 'Grep', dir: '.', pattern: 'old' };
    const root = makeFixture();
    const hook = makeIsolatedHook(root);
    write(root, '_runs/os/agent-state-main.json', JSON.stringify({ reads: {}, failed_count: 0, recent_searches: [stale] }));
    expect(runHook(root, { tool_name: 'Grep', tool_input: { path: '.', pattern: 'needle' } }, hook).status).toBe(0);
    expect(readLedger(root)[0]).toMatchObject({ event: 'tool', tool: 'Grep' });
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches).toEqual([]);
  });

  it.each([
    ['missing', null],
    ['throwing', THROWING_REDACTOR],
  ])('stores Agent model and service-tier markers in both sinks with a %s redactor', (_kind, stub) => {
    const root = makeFixture();
    const hook = makeIsolatedHook(root, stub);
    expect(runHook(root, {
      tool_name: 'Agent',
      tool_input: { model: GHP },
      tool_response: { status: 'completed', agentId: 'worker', usage: { service_tier: GHP } },
    }, hook).status).toBe(0);
    const ledger = readLedger(root);
    const diskSummary = readJson(root, '_runs/os/agent-summary-worker.json');
    expect(JSON.stringify(ledger).includes(GHP)).toBe(false);
    expect(JSON.stringify(diskSummary).includes(GHP)).toBe(false);
    expect(diskSummary).toMatchObject({
      model: '[redactor-unavailable]',
      usage: { service_tier: '[redactor-unavailable]' },
    });
    expect(ledger.find((row) => row.event === 'agent_summary')).toEqual(diskSummary);
  });

  it.each([
    ['has no redactBounded export', 'module.exports = {};\n'],
    ['throws from redactBounded', THROWING_REDACTOR],
  ])('keeps failure markers but skips search tracking when redact-text.cjs %s', (_name, stub) => {
    const root = makeFixture();
    const hook = makeIsolatedHook(root, stub);
    for (let i = 0; i < 3; i++) expect(runHook(root, failedCall(`Error: ${GHP}`), hook).status).toBe(0);
    expect(runHook(root, { tool_name: 'Grep', tool_input: { pattern: GHP, path: '.' }, tool_response: '', session_id: 'test-sid' }, hook).status).toBe(0);
    expect(leakDetails(root)).toEqual(['Bash: [redactor-unavailable]']);
    expect(fs.readFileSync(path.join(root, '_runs/os/resource-ledger.jsonl'), 'utf8')).not.toContain(GHP);
    expect(readJson(root, '_runs/os/agent-state-main.json').recent_searches).toEqual([]);
    expect(agentStateText(root).includes(GHP)).toBe(false);
  });
});
