import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOKS_DIR = path.resolve(TEST_DIR, '..');
const PLUGIN_ROOT = path.resolve(HOOKS_DIR, '..');
const HOOK_PATH = path.join(HOOKS_DIR, 'enforce-approved-agents.cjs');
const HOOKS_JSON = path.join(HOOKS_DIR, 'hooks.json');

let sandbox;
let enabledProject;
let enabledHome;
let enabledEnv;
let disabledProject;
let disabledHome;
let disabledEnv;
let falseProject;
let falseEnv;
let malformedProject;
let malformedEnv;
let crowdedProject;
let crowdedEnv;

function writeFile(file, contents = '---\ndescription: test agent\n---\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

beforeAll(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-agent-gate-'));
  enabledProject = path.join(sandbox, 'enabled-project');
  enabledHome = path.join(sandbox, 'enabled-home');
  disabledProject = path.join(sandbox, 'disabled-project');
  disabledHome = path.join(sandbox, 'disabled-home');
  falseProject = path.join(sandbox, 'false-project');
  malformedProject = path.join(sandbox, 'malformed-project');
  crowdedProject = path.join(sandbox, 'crowded-project');

  writeFile(
    path.join(enabledProject, '.4ge', 'config.json'),
    JSON.stringify({ enforceApprovedAgents: true }),
  );
  writeFile(path.join(enabledProject, '.claude', 'agents', 'project-reviewer.md'));
  writeFile(path.join(enabledProject, '.claude', 'agents', 'other-plugin:foo.md'));
  writeFile(path.join(enabledHome, '.claude', 'agents', 'personal-reviewer.md'));
  writeFile(path.join(enabledProject, '.claude', 'agents', 'README.md'), '# not an agent\n');
  fs.mkdirSync(path.join(enabledProject, '.claude', 'agents', 'x.md'), { recursive: true });
  const linkedAgentTarget = path.join(sandbox, 'dotfiles', 'linked-reviewer.md');
  writeFile(linkedAgentTarget);
  fs.symlinkSync(
    linkedAgentTarget,
    path.join(enabledHome, '.claude', 'agents', 'linked-reviewer.md'),
  );
  fs.symlinkSync(
    path.join(enabledProject, 'missing-agent-target'),
    path.join(enabledProject, '.claude', 'agents', 'broken.md'),
  );
  fs.mkdirSync(disabledProject, { recursive: true });
  fs.mkdirSync(disabledHome, { recursive: true });
  writeFile(
    path.join(falseProject, '.4ge', 'config.json'),
    JSON.stringify({ enforceApprovedAgents: false }),
  );
  writeFile(path.join(malformedProject, '.4ge', 'config.json'), '{not-json');
  writeFile(
    path.join(crowdedProject, '.4ge', 'config.json'),
    JSON.stringify({ enforceApprovedAgents: true }),
  );
  writeFile(path.join(crowdedProject, '.claude', 'agents', `000-\u009b-injected.md`));
  for (let index = 0; index < 60; index++) {
    writeFile(
      path.join(crowdedProject, '.claude', 'agents', `project-agent-${String(index).padStart(2, '0')}.md`),
    );
  }

  enabledEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: enabledProject,
    HOME: enabledHome,
    USERPROFILE: enabledHome,
  };
  disabledEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: disabledProject,
    HOME: disabledHome,
    USERPROFILE: disabledHome,
  };
  falseEnv = { ...disabledEnv, CLAUDE_PROJECT_DIR: falseProject };
  malformedEnv = { ...disabledEnv, CLAUDE_PROJECT_DIR: malformedProject };
  crowdedEnv = { ...disabledEnv, CLAUDE_PROJECT_DIR: crowdedProject };
});

afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function runRaw(input, { env = disabledEnv } = {}) {
  return spawnSync(process.execPath, [HOOK_PATH], {
    cwd: PLUGIN_ROOT,
    env,
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
}

function runHook(subagentType, {
  env = disabledEnv,
  projectDir = env.CLAUDE_PROJECT_DIR,
  toolName = 'Agent',
  includeType = true,
} = {}) {
  const toolInput = includeType ? { subagent_type: subagentType } : {};
  return runRaw(JSON.stringify({
    tool_name: toolName,
    tool_input: toolInput,
    cwd: projectDir,
  }), { env });
}

function runPartial(input, { env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], { cwd: PLUGIN_ROOT, env });
    let stdout = '';
    let stderr = '';
    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('hook did not enforce its internal stdin deadline'));
    }, 5000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      clearTimeout(killTimer);
      resolve({ status, signal, stdout, stderr });
    });
    child.stdin.write(input);
  });
}

function expectSilentAllow(result) {
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('');
}

describe('public approved-agent enforcement', () => {
  it.each([
    'Explore',
    '4ge:sonnet-execute',
    'quarantine-reader',
    'unknown-agent',
  ])('allows %s silently when the switch is absent', (name) => {
    expectSilentAllow(runHook(name));
  });

  it('allows malformed input silently when the switch is absent', () => {
    expectSilentAllow(runRaw('{not-json'));
  });

  it.each([
    ['false', () => falseEnv],
    ['malformed', () => malformedEnv],
  ])('allows unknown agents silently when the project switch is %s', (_name, getEnv) => {
    expectSilentAllow(runHook('unknown-agent', { env: getEnv() }));
  });

  it('prefers an absolute CLAUDE_PROJECT_DIR over a different payload cwd', () => {
    const result = runHook('unknown-agent', {
      env: enabledEnv,
      projectDir: disabledProject,
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('"unknown-agent" is not allowed');
  });

  it('ignores an enabled config found only under payload cwd', () => {
    expectSilentAllow(runHook('unknown-agent', {
      env: disabledEnv,
      projectDir: enabledProject,
    }));
  });

  it.each([
    'general-purpose',
    'Explore',
    'Plan',
    'claude-code-guide',
    'statusline-setup',
  ])('allows the built-in %s when enforcement is enabled', (name) => {
    expectSilentAllow(runHook(name, { env: enabledEnv }));
  });

  it.each([
    'sonnet-execute',
    '4ge:sonnet-execute',
  ])('allows the shipped plugin agent %s when enforcement is enabled', (name) => {
    expectSilentAllow(runHook(name, { env: enabledEnv }));
  });

  it.each([
    'project-reviewer',
    'personal-reviewer',
    'linked-reviewer',
  ])('allows the user agent %s when enforcement is enabled', (name) => {
    expectSilentAllow(runHook(name, { env: enabledEnv }));
  });

  it.each([
    'other-plugin:foo',
    'unknown-agent',
  ])('denies %s when enforcement is enabled', (name) => {
    const result = runHook(name, { env: enabledEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`${JSON.stringify(name)} is not allowed`);
    expect(result.stderr).toContain('Explore');
    expect(result.stderr).toContain('4ge:sonnet-execute');
    expect(result.stderr).toContain('project-reviewer');
    expect(result.stderr).toContain('personal-reviewer');
  });

  it.each([
    'README',
    'x',
    'broken',
  ])('does not treat the non-agent entry %s.md as an approved agent', (name) => {
    const result = runHook(name, { env: enabledEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`${JSON.stringify(name)} is not allowed`);
  });

  it('allows an absent subagent_type when enforcement is enabled', () => {
    expectSilentAllow(runHook(undefined, { env: enabledEnv, includeType: false }));
  });

  it.each([
    ['empty string', ''],
    ['whitespace', '   '],
    ['number', 0],
    ['boolean', false],
    ['object', { name: 'Explore' }],
  ])('denies a present %s subagent_type when enforcement is enabled', (_name, value) => {
    const result = runHook(value, { env: enabledEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('subagent_type must be a non-empty string');
  });

  it('enforces the same allow and deny rules for Task', () => {
    expectSilentAllow(runHook('4ge:sonnet-execute', { env: enabledEnv, toolName: 'Task' }));
    const denied = runHook('unknown-agent', { env: enabledEnv, toolName: 'Task' });
    expect(denied.status).toBe(2);
    expect(denied.stderr).toContain('tool: Task');
  });

  it('allows unrelated tool names when enforcement is enabled', () => {
    expectSilentAllow(runHook('unknown-agent', { env: enabledEnv, toolName: 'Read' }));
  });

  it('fails closed on malformed input when enforcement is enabled', () => {
    const result = runRaw('{not-json', { env: enabledEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('input is not valid JSON');
    expect(result.stderr).not.toContain('not-json');
  });

  it('fails closed when enabled input exceeds the 16 MiB cap', () => {
    const result = runRaw(JSON.stringify({
      tool_name: 'Agent',
      tool_input: { subagent_type: 'unknown-agent' },
      cwd: enabledProject,
      padding: 'x'.repeat(17 * 1024 * 1024),
    }), { env: enabledEnv });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('input exceeded the size cap');
    expect(result.stderr).not.toContain('unknown-agent');
  });

  it('fails closed with an accurate message when enabled stdin times out', async () => {
    const result = await runPartial('{"tool_name":"Agent"', { env: enabledEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('input timed out');
    expect(result.stderr).not.toContain('invalid hook input');
  });

  it.each([
    ['ESC', '\u001b', '\\u001b'],
    ['C1 control', '\u009b', '\\u009b'],
    ['line separator', '\u2028', '\\u2028'],
    ['paragraph separator', '\u2029', '\\u2029'],
  ])('escapes %s characters in a denied type before reporting it', (_name, character, escaped) => {
    const result = runHook(`${character}Unknown`, { env: enabledEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain(character);
    expect(result.stderr).toContain(escaped);
  });

  it('caps and JSON-escapes the allowed-agent list in denial output', () => {
    const result = runHook('unknown-agent', { env: crowdedEnv });
    expect(result.status).toBe(2);

    const lines = result.stderr.split('\n');
    const listStart = lines.indexOf('Allowed agent types:');
    const summaryIndex = lines.findIndex(line => /^  \.\.\. and \d+ more$/.test(line));
    const listed = lines.slice(listStart + 1, summaryIndex);

    expect(listStart).toBeGreaterThan(-1);
    expect(summaryIndex).toBeGreaterThan(listStart);
    expect(listed).toHaveLength(50);
    for (const line of listed) {
      expect(line.startsWith('  "')).toBe(true);
      expect(() => JSON.parse(line.slice(2))).not.toThrow();
    }
    expect(result.stderr).not.toContain('\u009b');
    expect(result.stderr).toContain('\\u009b');
  });

  it('resolves all runtime requires inside the plugin', () => {
    const source = fs.readFileSync(HOOK_PATH, 'utf8');
    const relativeRequires = [...source.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)]
      .map(match => match[1]);

    for (const dependency of relativeRequires) {
      const resolved = path.resolve(HOOKS_DIR, dependency);
      expect(path.relative(PLUGIN_ROOT, resolved)).not.toMatch(/^\.\.(?:[\\/]|$)/);
    }
  });

  it('is wired separately on Agent and Task with a five-second timeout', () => {
    const manifest = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
    const group = manifest.hooks.PreToolUse.find(entry => entry.matcher === 'Agent|Task');
    const hook = group?.hooks.find(
      entry => entry.command === 'node "${CLAUDE_PLUGIN_ROOT}/hooks/enforce-approved-agents.cjs"',
    );

    expect(hook).toMatchObject({ type: 'command', timeout: 5 });
    const agentOnly = manifest.hooks.PreToolUse.find(entry => entry.matcher === 'Agent');
    expect(agentOnly.hooks.map(entry => entry.command)).not.toContain(hook.command);
  });
});
