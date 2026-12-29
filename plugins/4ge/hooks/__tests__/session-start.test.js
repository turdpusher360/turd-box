import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const hooksDir = path.resolve(import.meta.dirname, '..');
const consumers = ['os-boot.cjs', 'file-integrity-guard.cjs', 'whats-new.cjs', 'telemetry-session.cjs', 'license-refresh.cjs'];
let fixture, root, data, env;

function run(file, args = [], input = '{"session_id":"cold-start","source":"startup"}') {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [file, ...args], { env, cwd: fixture, timeout: 10000, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ status: error ? error.code : 0, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function runWithOpenStdin(file, extraEnv = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [file], { env: { ...env, ...extraEnv }, cwd: fixture, timeout: 20000, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ status: error ? error.code : 0, stdout, stderr });
    });
  });
}

async function runManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(hooksDir, 'hooks.json'), 'utf8'));
  // Claude launches every matching handler concurrently. Exercise the real
  // manifest topology, not an assumed serial array traversal.
  return Promise.all(manifest.hooks.SessionStart.flatMap(group => group.hooks).map(hook => {
    const command = hook.command.replace('${CLAUDE_PLUGIN_ROOT}', root).replace('${CLAUDE_PLUGIN_DATA}', data);
    const match = command.match(/^node "([^"]+)"(?: (\S+))?$/);
    expect(match).not.toBeNull();
    return run(match[1], match[2] ? [match[2]] : []);
  }));
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-startup-'));
  root = path.join(fixture, 'source with spaces');
  data = path.join(fixture, 'data with spaces');
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  for (const name of fs.readdirSync(hooksDir)) {
    if (/\.(cjs|json)$/.test(name)) fs.copyFileSync(path.join(hooksDir, name), path.join(root, 'hooks', name));
  }
  env = { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data, FORGE_NO_LICENSE_REFRESH: '1' };
  // Delay synchronization to make the original race deterministic. The actual
  // production synchronizer still copies the files; no mock marks it ready.
  fs.copyFileSync(path.join(hooksDir, 'sync-to-data.cjs'), path.join(root, 'hooks', 'actual-sync.cjs'));
  fs.writeFileSync(path.join(root, 'hooks', 'sync-to-data.cjs'), 'setTimeout(() => require("./actual-sync.cjs"), 180);');
  for (const name of consumers) {
    const output = name === 'os-boot.cjs'
      ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'boot-context' } })
      : name === 'whats-new.cjs' ? 'release-context\n' : '';
    fs.writeFileSync(path.join(root, 'hooks', name), `
      const fs = require('node:fs'); const path = require('node:path');
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      for (const name of ${JSON.stringify(consumers)}) fs.accessSync(path.join(process.env.CLAUDE_PLUGIN_DATA, 'hooks', name));
      fs.writeFileSync(path.join(${JSON.stringify(fixture)}, ${JSON.stringify(name + '.called')}), JSON.stringify({ input, args: process.argv.slice(2) }));
      process.stdout.write(${JSON.stringify(output)});
    `);
  }
});

afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

describe('SessionStart synchronization boundary', () => {
  it('runs every original consumer successfully on empty plugin data before a warm restart', async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const results = await runManifest();
      expect(results.filter(result => result.status !== 0)).toEqual([]);
      for (const name of consumers) {
        const called = JSON.parse(fs.readFileSync(path.join(fixture, name + '.called'), 'utf8'));
        expect(called.input).toEqual({ session_id: 'cold-start', source: 'startup' });
        expect(called.args).toEqual(name === 'file-integrity-guard.cjs' ? ['boot'] : []);
      }
    }
  });

  it('fails loudly without launching data consumers when the source root is removed', async () => {
    await runManifest();
    for (const name of consumers) fs.unlinkSync(path.join(fixture, name + '.called'));
    fs.rmSync(root, { recursive: true, force: true });
    const [result] = await runManifest();
    expect(result.status).not.toBe(0);
    for (const name of consumers) expect(fs.existsSync(path.join(fixture, name + '.called'))).toBe(false);
  });

  it('reports a failed copy with a nonzero status', async () => {
    fs.writeFileSync(data, 'not a directory');
    const result = await run(path.join(root, 'hooks', 'actual-sync.cjs'));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('[sync-to-data]');
  });

  it('preserves structured boot context and plain release context in one valid hook response', async () => {
    const [result] = await runManifest();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: 'SessionStart', additionalContext: 'boot-context\n\nrelease-context',
    } });
  });

  it('does not run even existing data consumers after synchronization fails', async () => {
    await runManifest();
    for (const name of consumers) fs.unlinkSync(path.join(fixture, name + '.called'));
    fs.writeFileSync(path.join(root, 'hooks', 'sync-to-data.cjs'), 'process.exit(7);');
    const [result] = await runManifest();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('startup consumers were not launched');
    const output = JSON.parse(result.stdout);
    for (const guard of ['sonnet-overflow-guard', 'forge-scope-check', 'secret-redact']) expect(output.systemMessage).toContain(guard);
    for (const name of consumers) expect(fs.existsSync(path.join(fixture, name + '.called'))).toBe(false);
  });

  it('keeps successful context and reports a failed consumer instead of claiming clean startup', async () => {
    fs.writeFileSync(path.join(root, 'hooks', 'os-boot.cjs'), 'process.stdout.write("discard failed output"); process.exit(9);');
    const [result] = await runManifest();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.hookSpecificOutput.additionalContext).toBe('release-context');
    expect(output.systemMessage).toContain('os-boot.cjs failed');
    expect(result.stderr).toContain('os-boot.cjs failed (9)');
    expect(fs.existsSync(path.join(fixture, 'license-refresh.cjs.called'))).toBe(true);
  });

  it('kills a stalled consumer within its own budget while retaining successful context', async () => {
    const registryPath = path.join(root, 'hooks', 'session-start.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    registry.hooks.find(hook => hook.file === 'telemetry-session.cjs').timeout = 0.3;
    fs.writeFileSync(registryPath, JSON.stringify(registry));
    fs.writeFileSync(path.join(root, 'hooks', 'telemetry-session.cjs'), 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);');
    const [result] = await runManifest();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.systemMessage).toContain('telemetry-session.cjs failed');
    expect(output.hookSpecificOutput.additionalContext).toContain('boot-context');
    expect(result.stderr).toContain('SIGKILL');
  });

  it('does not start consumers when synchronization times out', async () => {
    const registryPath = path.join(root, 'hooks', 'session-start.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    registry.sync.timeout = 0.05;
    fs.writeFileSync(registryPath, JSON.stringify(registry));
    const [result] = await runManifest();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('startup consumers were not launched');
    for (const name of consumers) expect(fs.existsSync(path.join(fixture, name + '.called'))).toBe(false);
  });

  it('reports missing runtime paths without falling back to the opened project', async () => {
    delete env.CLAUDE_PLUGIN_DATA;
    const result = await run(path.join(root, 'hooks', 'session-start.cjs'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('absolute CLAUDE_PLUGIN_ROOT and CLAUDE_PLUGIN_DATA are required');
    for (const name of consumers) expect(fs.existsSync(path.join(fixture, name + '.called'))).toBe(false);
  });

  it('still synchronizes plugin data when startup input exceeds the one MiB cap', async () => {
    const valid = Buffer.from('{"session_id":"cold-start","source":"startup"}');
    const input = Buffer.concat([valid, Buffer.alloc(1024 * 1024 + 1 - valid.length, 0x20)]);
    const result = await run(path.join(root, 'hooks', 'session-start.cjs'), [], input);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Startup input exceeded 1048576 bytes; continuing with truncated input');
    expect(fs.existsSync(path.join(data, 'hooks', 'os-boot.cjs'))).toBe(true);
  });

  it('still synchronizes plugin data when startup input never closes', async () => {
    const result = await runWithOpenStdin(path.join(root, 'hooks', 'session-start.cjs'));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Startup input timed out after 5000 ms; continuing with bytes received');
    expect(fs.existsSync(path.join(data, 'hooks', 'os-boot.cjs'))).toBe(true);
  }, 20000);

  it('still synchronizes plugin data when startup input emits an error', async () => {
    const preload = path.join(fixture, 'stdin-error.cjs');
    fs.writeFileSync(preload, `
      const path = require('node:path');
      if (path.basename(process.argv[1] || '') === 'session-start.cjs') {
        process.nextTick(() => process.stdin.emit('error', Object.assign(new Error('injected stdin failure'), { code: 'EIO' })));
      }
    `);
    const result = await runWithOpenStdin(path.join(root, 'hooks', 'session-start.cjs'), { NODE_OPTIONS: `--require=${preload}` });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Startup input failed (EIO); continuing with bytes received');
    expect(fs.existsSync(path.join(data, 'hooks', 'os-boot.cjs'))).toBe(true);
  });

  it('bounds oversized child output and reports that consumer without losing other results', async () => {
    fs.writeFileSync(path.join(root, 'hooks', 'whats-new.cjs'), `process.stdout.write('x'.repeat(${1024 * 1024 + 1}));`);
    const [result] = await runManifest();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.systemMessage).toContain('whats-new.cjs failed');
    expect(output.hookSpecificOutput.additionalContext).toContain('boot-context');
    expect(fs.existsSync(path.join(fixture, 'license-refresh.cjs.called'))).toBe(true);
  });
});
