import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

describe('eject/adopt lifecycle', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eject-test-'));
    // Create _runs/ dir for ejected manifest
    fs.mkdirSync(path.join(tmpDir, '_runs'), { recursive: true });
    // Mock CLAUDE_PLUGIN_ROOT to the real plugin dir
    process.env.CLAUDE_PLUGIN_ROOT = path.resolve(__dirname, '..');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  it('ejects a hook to the project directory', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    // Create target dir structure
    fs.mkdirSync(path.join(tmpDir, '.claude', 'hooks'), { recursive: true });

    const result = ejectComponent('forge-heartbeat', 'hook', tmpDir);
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'hooks', 'forge-heartbeat.cjs'))).toBe(true);
  });

  it('blocks ejection of protected hooks', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    const result = ejectComponent('guard-git-scope', 'hook', tmpDir);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/protected/i);
  });

  it('rejects unknown component types', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    const result = ejectComponent('foo', 'banana', tmpDir);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/unknown/i);
  });

  it('prevents double ejection', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    fs.mkdirSync(path.join(tmpDir, '.claude', 'hooks'), { recursive: true });
    ejectComponent('forge-heartbeat', 'hook', tmpDir);
    const result = ejectComponent('forge-heartbeat', 'hook', tmpDir);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/already ejected/i);
  });

  it('adopt reverses an ejection', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    const { adoptComponent } = require('../lib/adopt.cjs');
    fs.mkdirSync(path.join(tmpDir, '.claude', 'hooks'), { recursive: true });

    ejectComponent('forge-heartbeat', 'hook', tmpDir);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'hooks', 'forge-heartbeat.cjs'))).toBe(true);

    const result = adoptComponent('forge-heartbeat', 'hook', tmpDir);
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'hooks', 'forge-heartbeat.cjs'))).toBe(false);
  });

  it('adopt fails for non-ejected component', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    const result = adoptComponent('nonexistent', 'hook', tmpDir);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/not ejected/i);
  });

  it('returns source-not-found for missing hook', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    const result = ejectComponent('totally-fake-hook', 'hook', tmpDir);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/source not found/i);
  });

  it('blocks path traversal in name (CWE-22)', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    const cases = ['../../.env', '../secret', 'foo/bar', 'name with spaces', ''];
    for (const name of cases) {
      const result = ejectComponent(name, 'hook', tmpDir);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/invalid component name/i);
    }
  });

  it('adopt rejects tampered manifest dest outside project root', () => {
    const { loadEjected, saveEjected } = require('../lib/eject.cjs');
    const { adoptComponent } = require('../lib/adopt.cjs');
    // Plant a poisoned manifest entry
    const ejData = { ejected: ['hook:evil'], 'hook:evil': { dest: '/tmp/should-not-delete/evil.cjs' } };
    const fp = path.join(tmpDir, '_runs', 'ejected-components.json');
    fs.writeFileSync(fp, JSON.stringify(ejData));
    const result = adoptComponent('evil', 'hook', tmpDir);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/escapes project root/i);
  });

  it('handles structurally invalid manifest gracefully', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    // Write invalid manifest (missing ejected array)
    const fp = path.join(tmpDir, '_runs', 'ejected-components.json');
    fs.writeFileSync(fp, '{"foo": "bar"}');
    fs.mkdirSync(path.join(tmpDir, '.claude', 'hooks'), { recursive: true });
    // Should not crash — loadEjected normalizes the missing array
    const result = ejectComponent('forge-heartbeat', 'hook', tmpDir);
    expect(result.ok).toBe(true);
  });

  it('ejects a skill directory with cpSync', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    fs.mkdirSync(path.join(tmpDir, '.claude', 'skills'), { recursive: true });
    const result = ejectComponent('forge', 'skill', tmpDir);
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'forge', 'SKILL.md'))).toBe(true);
  });
});

// L-001: adopt removes dirname(dest) for a skill, so containment must check
// that removal target, not dest itself.
describe('adopt skill delete containment (L-001)', () => {
  let tmpDir;
  let outside;
  const manifestPath = () => path.join(tmpDir, '_runs', 'ejected-components.json');

  function plantRecord(type, name, dest) {
    const key = `${type}:${name}`;
    fs.writeFileSync(manifestPath(), JSON.stringify({ ejected: [key], [key]: { dest } }));
    return key;
  }
  function readManifest() {
    return JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-contain-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-contain-outside-'));
    fs.mkdirSync(path.join(tmpDir, '_runs'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.claude', 'skills', 'keeper'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'project-file.txt'), 'keep me\n');
    fs.writeFileSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'), '# keeper\n');
    process.env.CLAUDE_PLUGIN_ROOT = path.resolve(__dirname, '..');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  it('refuses a skill dest of <root>/SKILL.md and deletes nothing', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    const key = plantRecord('skill', 'evil', path.join(tmpDir, 'SKILL.md'));

    const result = adoptComponent('evil', 'skill', tmpDir);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/escapes project root/i);
    expect(fs.readFileSync(path.join(tmpDir, 'project-file.txt'), 'utf8')).toBe('keep me\n');
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'))).toBe(true);
    // The record is kept, not cleared.
    expect(readManifest().ejected).toContain(key);
  });

  it('refuses a skill dest whose parent is .claude/skills itself', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    const key = plantRecord('skill', 'evil', path.join(tmpDir, '.claude', 'skills', 'SKILL.md'));

    const result = adoptComponent('evil', 'skill', tmpDir);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/refusing to remove/i);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'))).toBe(true);
    expect(readManifest().ejected).toContain(key);
  });

  it('refuses a dest that points at .claude itself', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    plantRecord('skill', 'evil', path.join(tmpDir, '.claude', 'SKILL.md'));
    const skillResult = adoptComponent('evil', 'skill', tmpDir);
    expect(skillResult.ok).toBe(false);

    plantRecord('hook', 'evil', path.join(tmpDir, '.claude'));
    const hookResult = adoptComponent('evil', 'hook', tmpDir);
    expect(hookResult.ok).toBe(false);
    expect(hookResult.message).toMatch(/refusing to remove/i);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'))).toBe(true);
  });

  it('still removes a normally ejected skill and clears its record', () => {
    const { ejectComponent } = require('../lib/eject.cjs');
    const { adoptComponent } = require('../lib/adopt.cjs');
    const ejected = ejectComponent('forge', 'skill', tmpDir);
    expect(ejected.ok).toBe(true);
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'forge');
    expect(fs.existsSync(path.join(skillDir, 'SKILL.md'))).toBe(true);

    const result = adoptComponent('forge', 'skill', tmpDir);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(skillDir)).toBe(false);
    const manifest = readManifest();
    expect(manifest.ejected).not.toContain('skill:forge');
    expect(manifest['skill:forge']).toBeUndefined();
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'))).toBe(true);
  });

  it('unlinks a symlinked skill folder and leaves its target alone', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    fs.writeFileSync(path.join(outside, 'SKILL.md'), '# outside\n');
    const link = path.join(tmpDir, '.claude', 'skills', 'linked');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    plantRecord('skill', 'linked', path.join(link, 'SKILL.md'));

    const result = adoptComponent('linked', 'skill', tmpDir);

    expect(result.ok).toBe(true);
    expect(() => fs.lstatSync(link)).toThrow();
    expect(fs.readFileSync(path.join(outside, 'SKILL.md'), 'utf8')).toBe('# outside\n');
  });

  // F-1: a skill dest outside .claude/skills reaches the own-folder check.
  it('refuses a skill dest of <root>/subdir/SKILL.md and deletes nothing', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    fs.mkdirSync(path.join(tmpDir, 'subdir'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'subdir', 'data.txt'), 'subdir data\n');
    const key = plantRecord('skill', 'evil', path.join(tmpDir, 'subdir', 'SKILL.md'));

    const result = adoptComponent('evil', 'skill', tmpDir);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/may remove only its own folder/i);
    expect(fs.readFileSync(path.join(tmpDir, 'subdir', 'data.txt'), 'utf8')).toBe('subdir data\n');
    expect(readManifest().ejected).toContain(key);
  });

  // F-2 (a): a record may not remove another skill's folder.
  it('refuses a skill record whose dest points at another skill folder', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    const key = plantRecord('skill', 'evil', path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'));

    const result = adoptComponent('evil', 'skill', tmpDir);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/may remove only its own folder/i);
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper'))).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'), 'utf8')).toBe('# keeper\n');
    expect(readManifest().ejected).toContain(key);
  });

  // F-2 (b): a record may not remove a folder nested under its own.
  it('refuses a skill dest nested below the skill folder and removes nothing', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    const nested = path.join(tmpDir, '.claude', 'skills', 'foo', 'bar');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'SKILL.md'), '# foo bar\n');
    const key = plantRecord('skill', 'foo', path.join(nested, 'SKILL.md'));

    const result = adoptComponent('foo', 'skill', tmpDir);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/may remove only its own folder/i);
    expect(fs.existsSync(nested)).toBe(true);
    expect(fs.readFileSync(path.join(nested, 'SKILL.md'), 'utf8')).toBe('# foo bar\n');
    expect(readManifest().ejected).toContain(key);
  });

  // F-4: a dest that is not a non-empty string is refused without a throw.
  it('refuses a dest that is a number, an array or an empty string and keeps the record', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    for (const dest of [42, ['x', 'SKILL.md'], '']) {
      const key = plantRecord('skill', 'keeper', dest);
      let result;
      expect(() => { result = adoptComponent('keeper', 'skill', tmpDir); }).not.toThrow();
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/no valid dest path/i);
      expect(readManifest().ejected).toContain(key);
      expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'))).toBe(true);
    }
  });

  // F-6: a relative dest resolves against the project root, not the process folder.
  it('resolves a relative skill dest against the project root', () => {
    const { adoptComponent } = require('../lib/adopt.cjs');
    const name = 'rel-adopt-test';
    const skillDir = path.join(tmpDir, '.claude', 'skills', name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# rel\n');
    plantRecord('skill', name, `.claude/skills/${name}/SKILL.md`);

    const result = adoptComponent(name, 'skill', tmpDir);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(skillDir)).toBe(false);
    const manifest = readManifest();
    expect(manifest.ejected).not.toContain(`skill:${name}`);
    expect(manifest[`skill:${name}`]).toBeUndefined();
    expect(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'keeper', 'SKILL.md'))).toBe(true);
  });
});
