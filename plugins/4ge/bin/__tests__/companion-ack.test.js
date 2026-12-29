import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

let tmpDir;
let ackPath;
let prevAckEnv;

function requireFresh() {
  const modPath = path.resolve(__dirname, '../companion-ack.cjs');
  delete require.cache[modPath];
  return require(modPath);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ack-'));
  ackPath = path.join(tmpDir, '.companion-ack.json');
  prevAckEnv = process.env.COMPANION_ACK_PATH;
  process.env.COMPANION_ACK_PATH = ackPath;
});

afterEach(() => {
  if (prevAckEnv === undefined) delete process.env.COMPANION_ACK_PATH;
  else process.env.COMPANION_ACK_PATH = prevAckEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('companion-ack', () => {
  it('reports version drift when no ack file exists', () => {
    const ack = requireFresh();
    expect(ack.hasVersionDrift()).toBe(true);
    expect(ack.driftNotice()).toBe(ack.UPDATE_NOTICE);
  });

  it('ackVersion stamps the current plugin version and silences drift', () => {
    const ack = requireFresh();
    const v = ack.ackVersion();
    expect(typeof v).toBe('string');
    ack.clearCache();
    expect(ack.hasVersionDrift()).toBe(false);
    expect(ack.driftNotice()).toBeNull();
  });

  it('re-fires drift when the acked version differs from the current version', () => {
    const ack = requireFresh();
    // Stamp an OLD version directly, then assert drift re-appears.
    fs.writeFileSync(ackPath, JSON.stringify({ ackedVersion: '0.0.1' }));
    ack.clearCache();
    expect(ack.hasVersionDrift()).toBe(true);
  });

  it('the update notice is short enough to render under the elevated maxLen (<=110 chars)', () => {
    const ack = requireFresh();
    // The notice is posted with maxLen:110 by the engine; verify it fits so no
    // command is lost mid-word (the default 60-cap would truncate it).
    expect([...ack.UPDATE_NOTICE].length).toBeLessThanOrEqual(110);
    // And it actually contains the control hints (the part the 60-cap would eat).
    expect(ack.UPDATE_NOTICE).toContain('/hud face lively');
    expect(ack.UPDATE_NOTICE).toContain('/hud zen');
    expect(ack.UPDATE_NOTICE).toContain('/hud face ok');
  });

  it('fail-silent: a corrupt ack file does not throw and reads as drift', () => {
    fs.writeFileSync(ackPath, 'INVALID{{{');
    const ack = requireFresh();
    expect(() => ack.hasVersionDrift()).not.toThrow();
    expect(ack.hasVersionDrift()).toBe(true);
  });

  describe('postDriftNoticeIfNeeded (one-shot surfacing)', () => {
    function makeStub() {
      const calls = [];
      return { signalMessage: (text, opts) => calls.push({ text, opts }), _calls: calls };
    }

    it('posts the notice via the injected companion-state when drift exists', () => {
      const ack = requireFresh(); // no ack file → drift
      const stub = makeStub();
      const posted = ack.postDriftNoticeIfNeeded(stub);
      expect(posted).toBe(true);
      expect(stub._calls.length).toBe(1);
      expect(stub._calls[0].text).toBe(ack.UPDATE_NOTICE);
      expect(stub._calls[0].opts.tier).toBe('critical');
      // elevated maxLen so the control hint is not truncated mid-word
      expect(stub._calls[0].opts.maxLen).toBeGreaterThan(60);
    });

    it('does NOT post when there is no drift (acked)', () => {
      const ack = requireFresh();
      ack.ackVersion();
      ack.clearCache();
      const stub = makeStub();
      const posted = ack.postDriftNoticeIfNeeded(stub);
      expect(posted).toBe(false);
      expect(stub._calls.length).toBe(0);
    });

    it('fail-silent when the companion-state stub lacks signalMessage', () => {
      const ack = requireFresh();
      expect(() => ack.postDriftNoticeIfNeeded({})).not.toThrow();
      expect(ack.postDriftNoticeIfNeeded({})).toBe(false);
    });

    it("posts into the booting session's own slot when given its session id (S768)", () => {
      const ack = requireFresh();
      const stub = makeStub();
      expect(ack.postDriftNoticeIfNeeded(stub, { sessionId: 'sess-A' })).toBe(true);
      expect(stub._calls[0].opts).toMatchObject({ tier: 'critical', sessionId: 'sess-A' });

      const unscoped = makeStub();
      ack.postDriftNoticeIfNeeded(unscoped);
      expect(unscoped._calls[0].opts).not.toHaveProperty('sessionId');
    });
  });

  // 2.11.15 fix 6: the ack path was resolved from this file's location. For an
  // installed plugin that is one file in the plugin cache, so acking in one
  // project silenced the notice in every project. The ack is now per project.
  describe('one ack per project', () => {
    let projA;
    let projB;

    beforeEach(() => {
      delete process.env.COMPANION_ACK_PATH;
      projA = path.join(tmpDir, 'project-a');
      projB = path.join(tmpDir, 'project-b');
      fs.mkdirSync(projA);
      fs.mkdirSync(projB);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    const fileIn = (root) => path.join(root, '_runs', 'os', '.companion-ack.json');

    it("an ack in project A writes A's file and leaves project B with the notice", () => {
      const ack = requireFresh();
      expect(ack.ackVersion({ projectRoot: projA })).toEqual(expect.any(String));
      expect(fs.existsSync(fileIn(projA))).toBe(true);
      expect(fs.existsSync(fileIn(projB))).toBe(false);
      ack.clearCache();
      expect(ack.hasVersionDrift({ projectRoot: projA })).toBe(false);
      expect(ack.hasVersionDrift({ projectRoot: projB })).toBe(true);
    });

    it('posts the boot notice only in a project that has not acked', () => {
      const ack = requireFresh();
      ack.ackVersion({ projectRoot: projA });
      const calls = [];
      const stub = { signalMessage: (text, opts) => calls.push(opts) };
      expect(ack.postDriftNoticeIfNeeded(stub, { projectRoot: projA, sessionId: 'sess-A' })).toBe(false);
      expect(ack.postDriftNoticeIfNeeded(stub, { projectRoot: projB, sessionId: 'sess-B' })).toBe(true);
      expect(calls).toEqual([expect.objectContaining({ sessionId: 'sess-B', tier: 'critical' })]);
    });

    it('with no projectRoot, uses CLAUDE_PROJECT_DIR, else the cwd', () => {
      vi.stubEnv('CLAUDE_PROJECT_DIR', projA);
      const ack = requireFresh();
      ack.ackVersion();
      expect(fs.existsSync(fileIn(projA))).toBe(true);

      vi.stubEnv('CLAUDE_PROJECT_DIR', '');
      vi.spyOn(process, 'cwd').mockReturnValue(projB);
      ack.ackVersion();
      expect(fs.existsSync(fileIn(projB))).toBe(true);
    });

    it('COMPANION_ACK_PATH still overrides the project root', () => {
      process.env.COMPANION_ACK_PATH = ackPath;
      const ack = requireFresh();
      ack.ackVersion({ projectRoot: projA });
      expect(fs.existsSync(ackPath)).toBe(true);
      expect(fs.existsSync(fileIn(projA))).toBe(false);
    });

    it('os-boot passes the project root with the boot notice', () => {
      const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'hooks', 'os-boot.cjs'), 'utf8');
      expect(src).toMatch(/projectRoot:\s*process\.env\.CLAUDE_PROJECT_DIR\s*\|\|\s*cwd/);
      expect(src).toMatch(/postDriftNoticeIfNeeded\(companionState, ackOpts\)/);
    });

    it('every /hud ack call passes the project root', () => {
      const md = fs.readFileSync(path.resolve(__dirname, '..', '..', 'commands', 'hud.md'), 'utf8');
      const calls = md.match(/ackVersion\((?:[^()]|\([^()]*\))*\)/g) || [];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).toBe('ackVersion({projectRoot:process.env.CLAUDE_PROJECT_DIR||process.cwd()})');
    });
  });

  // 2.11.15 fix J: os-boot loads this module from the plugin data folder, which
  // sync-to-data fills with hooks/, lib/ and bin/ only. With no .claude-plugin
  // beside the module the version read null and the notice never posted.
  describe('installed layout (module in the plugin data folder)', () => {
    const VERSION = '9.8.7';
    let dataDir;
    let rootDir;
    let proj;

    function placeModule(base) {
      fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(base, 'lib'), { recursive: true });
      fs.copyFileSync(path.resolve(__dirname, '../companion-ack.cjs'), path.join(base, 'bin', 'companion-ack.cjs'));
      fs.copyFileSync(path.resolve(__dirname, '../../lib/atomic-write.cjs'), path.join(base, 'lib', 'atomic-write.cjs'));
      return path.join(base, 'bin', 'companion-ack.cjs');
    }

    function load(modPath) {
      delete require.cache[modPath];
      return require(modPath);
    }

    beforeEach(() => {
      delete process.env.COMPANION_ACK_PATH;
      dataDir = path.join(tmpDir, 'plugin-data');
      rootDir = path.join(tmpDir, 'plugin-root');
      proj = path.join(tmpDir, 'project');
      fs.mkdirSync(proj);
      fs.mkdirSync(path.join(rootDir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(rootDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: '4ge', version: VERSION }));
      vi.stubEnv('CLAUDE_PLUGIN_ROOT', rootDir);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const ackFile = () => path.join(proj, '_runs', 'os', '.companion-ack.json');

    it('posts the notice once, then the data copy\'s own ack silences it', () => {
      const modPath = placeModule(dataDir);
      expect(fs.existsSync(path.join(dataDir, '.claude-plugin'))).toBe(false);
      const ack = load(modPath);
      const calls = [];
      const stub = { signalMessage: (text, opts) => calls.push({ text, opts }) };
      expect(ack.postDriftNoticeIfNeeded(stub, { projectRoot: proj })).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].text).toBe(ack.UPDATE_NOTICE);

      expect(ack.ackVersion({ projectRoot: proj })).toBe(VERSION);
      expect(JSON.parse(fs.readFileSync(ackFile(), 'utf8')).ackedVersion).toBe(VERSION);
      ack.clearCache();
      expect(ack.postDriftNoticeIfNeeded(stub, { projectRoot: proj })).toBe(false);
      expect(calls).toHaveLength(1);
    });

    it('the /hud copy (plugin root) stamps the version the data copy compares against', () => {
      const reader = load(placeModule(dataDir));
      const writer = load(placeModule(rootDir));
      const stub = { signalMessage: () => {} };
      expect(reader.postDriftNoticeIfNeeded(stub, { projectRoot: proj })).toBe(true);
      expect(writer.ackVersion({ projectRoot: proj })).toBe(VERSION);
      reader.clearCache();
      expect(reader.hasVersionDrift({ projectRoot: proj })).toBe(false);
    });

    it('caches the plugin-root version like the module-relative one', () => {
      const ack = load(placeModule(dataDir));
      expect(ack._pluginVersion()).toBe(VERSION);
      fs.writeFileSync(path.join(rootDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '9.8.8' }));
      expect(ack._pluginVersion()).toBe(VERSION);
      ack.clearCache();
      expect(ack._pluginVersion()).toBe('9.8.8');
    });

    it('stays silent when CLAUDE_PLUGIN_ROOT is unset and no plugin.json is reachable', () => {
      vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
      const ack = load(placeModule(dataDir));
      expect(ack.hasVersionDrift({ projectRoot: proj })).toBe(false);
      expect(ack.ackVersion({ projectRoot: proj })).toBeNull();
    });
  });
});
