import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';

const hook = path.resolve(import.meta.dirname, '..', 'sync-to-data.cjs');
const STAGE_PREFIX = '.4ge-sync-stage-';
let fixture, root, data;

function stageName(base, createdAt = Date.now(), id = '00000000-0000-4000-8000-000000000000') {
  return `${STAGE_PREFIX}${base}-${process.pid}-${createdAt}-${id}`;
}

function write(relative, text) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
}

function writeData(relative, text) {
  const target = path.join(data, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
}

function runSync(extraEnv = {}) {
  return spawnSync(process.execPath, [hook], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data, ...extraEnv },
    encoding: 'utf8',
  });
}

function runSyncAsync() {
  return new Promise(resolve => {
    execFile(process.execPath, [hook], {
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data },
      encoding: 'utf8',
    }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }));
  });
}

function retouchCtimeAfter(laterPath, earlierPath) {
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 20; attempt++) {
    Atomics.wait(waiter, 0, 0, 5);
    const current = fs.statSync(laterPath);
    fs.utimesSync(laterPath, current.atime, current.mtime);
    const laterCtimeMs = fs.statSync(laterPath).ctimeMs;
    const earlierCtimeMs = fs.statSync(earlierPath).ctimeMs;
    if (laterCtimeMs > earlierCtimeMs) return { laterCtimeMs, earlierCtimeMs };
  }
  throw new Error(`Could not make ${laterPath} ctime strictly later than ${earlierPath}`);
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-sync-'));
  root = path.join(fixture, 'root');
  data = path.join(fixture, 'data');
});

afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

describe('plugin data synchronization', () => {
  it('replaces different-size destination bytes even when source and destination mtimes match', () => {
    const src = write('hooks/consumer.cjs', 'fresh source');
    const dst = writeData('hooks/consumer.cjs', 'old');
    const when = new Date('2026-10-20T00:00:00.000Z');
    fs.utimesSync(src, when, when);
    fs.utimesSync(dst, when, when);
    const result = runSync();
    expect(result.status).toBe(0);
    expect(fs.readFileSync(dst, 'utf8')).toBe('fresh source');
    expect(fs.statSync(dst).mtimeMs).toBe(fs.statSync(src).mtimeMs);
  });

  it('restores source bytes when the destination mtime is newer', () => {
    const expected = 'source-of-truth';
    const src = write('vendor/lib/os/kernel/consumer.cjs', expected);
    const dst = writeData('vendor/lib/os/kernel/consumer.cjs', 'stale'.padEnd(expected.length, '!'));
    fs.utimesSync(src, new Date('2026-10-20T00:00:00.000Z'), new Date('2026-10-20T00:00:00.000Z'));
    fs.utimesSync(dst, new Date('2026-10-20T00:01:00.000Z'), new Date('2026-10-20T00:01:00.000Z'));
    const ctimes = retouchCtimeAfter(dst, src);
    expect(ctimes.laterCtimeMs).toBeGreaterThan(ctimes.earlierCtimeMs);
    const result = runSync();
    expect(result.status).toBe(0);
    expect(fs.readFileSync(dst, 'utf8')).toBe(expected);
    expect(fs.statSync(dst).mtimeMs).toBe(fs.statSync(src).mtimeMs);
  });

  it('refreshes same-size stale bytes when the destination mtime differs by 500 ms either way', () => {
    const when = Date.parse('2026-10-20T00:00:00.000Z');
    for (const [name, offset] of [['older', -500], ['newer', 500]]) {
      const expected = `fresh-${name}`;
      const src = write(`hooks/${name}.cjs`, expected);
      const dst = writeData(`hooks/${name}.cjs`, 'x'.repeat(expected.length));
      fs.utimesSync(src, when / 1000, when / 1000);
      fs.utimesSync(dst, (when + offset) / 1000, (when + offset) / 1000);
      const ctimes = retouchCtimeAfter(dst, src);
      expect(ctimes.laterCtimeMs).toBeGreaterThan(ctimes.earlierCtimeMs);
    }
    const result = runSync();
    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(data, 'hooks/older.cjs'), 'utf8')).toBe('fresh-older');
    expect(fs.readFileSync(path.join(data, 'hooks/newer.cjs'), 'utf8')).toBe('fresh-newer');
  });

  it('refreshes a same-size source edit whose mtime was restored', () => {
    const src = write('hooks/consumer.cjs', 'first');
    expect(runSync().status).toBe(0);
    const originalMtime = fs.statSync(src).mtime;
    fs.writeFileSync(src, 'later');
    fs.utimesSync(src, originalMtime, originalMtime);
    const ctimes = retouchCtimeAfter(src, path.join(data, 'hooks/consumer.cjs'));
    expect(ctimes.laterCtimeMs).toBeGreaterThan(ctimes.earlierCtimeMs);
    const result = runSync();
    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(data, 'hooks/consumer.cjs'), 'utf8')).toBe('later');
  });

  it('does not recopy unchanged sources whose mtimes have fractional milliseconds', () => {
    const mtimes = [1760918400.1234567, 1760918400.5000004, 1760918400.9994993];
    mtimes.forEach((mtime, index) => {
      const src = write(`hooks/fractional-${index}.cjs`, `source-${index}`);
      fs.utimesSync(src, mtime, mtime);
    });
    expect(runSync().status).toBe(0);
    mtimes.forEach((_, index) => {
      const src = path.join(root, `hooks/fractional-${index}.cjs`);
      const dst = path.join(data, `hooks/fractional-${index}.cjs`);
      const ctimes = retouchCtimeAfter(dst, src);
      expect(ctimes.laterCtimeMs).toBeGreaterThan(ctimes.earlierCtimeMs);
    });
    const second = runSync();
    expect(second.status).toBe(0);
    expect(second.stderr).not.toContain('[sync-to-data] Synced');
  });

  it('does not recopy unchanged bytes when destination mtime differs by less than 2 ms', () => {
    const src = write('hooks/consumer.cjs', 'source');
    expect(runSync().status).toBe(0);
    const dst = path.join(data, 'hooks/consumer.cjs');
    const sourceMtime = fs.statSync(src).mtimeMs;
    fs.utimesSync(dst, (sourceMtime + 1.5) / 1000, (sourceMtime + 1.5) / 1000);
    const second = runSync();
    expect(second.status).toBe(0);
    expect(second.stderr).not.toContain('[sync-to-data] Synced');
  });

  it('uses a private staging name rather than the legacy shared destination.tmp path', () => {
    const src = write('hooks/consumer.cjs', 'fresh source');
    const dst = writeData('hooks/consumer.cjs', 'known-good destination');
    fs.mkdirSync(`${dst}.tmp`, { recursive: true });
    const now = Date.now();
    fs.utimesSync(src, new Date(now + 1000), new Date(now + 1000));
    const result = runSync();
    expect(result.status).toBe(0);
    expect(fs.readFileSync(dst, 'utf8')).toBe('fresh source');
  });

  it('leaves the previous destination intact when the private staging rename fails', () => {
    const src = write('hooks/consumer.cjs', 'fresh source');
    const dst = writeData('hooks/consumer.cjs', 'known-good destination');
    const foreignStage = path.join(path.dirname(dst), stageName('consumer.cjs'));
    fs.writeFileSync(foreignStage, 'foreign writer');
    const preload = path.join(fixture, 'fail-stage-rename.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const renameSync = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from.includes('.4ge-sync-stage-')) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
        return renameSync(from, to);
      };
    `);
    const result = runSync({ NODE_OPTIONS: `--require=${preload}` });
    expect(result.status).not.toBe(0);
    expect(fs.readFileSync(dst, 'utf8')).toBe('known-good destination');
    expect(fs.readFileSync(foreignStage, 'utf8')).toBe('foreign writer');
    expect(fs.readdirSync(path.dirname(dst)).filter(name => name.startsWith(STAGE_PREFIX))).toEqual([path.basename(foreignStage)]);
  });

  it('retries once when the source changes while a private stage is being copied', () => {
    const src = write('hooks/consumer.cjs', 'version-one');
    const preload = path.join(fixture, 'mutate-source-on-copy.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const copyFileSync = fs.copyFileSync;
      let injected = false;
      fs.copyFileSync = (from, to, flags) => {
        const result = copyFileSync(from, to, flags);
        if (!injected && from === process.env.TEST_MUTATE_SOURCE && to.includes('.4ge-sync-stage-')) {
          injected = true;
          fs.writeFileSync(from, 'version-two');
        }
        return result;
      };
    `);
    const result = runSync({ NODE_OPTIONS: `--require=${preload}`, TEST_MUTATE_SOURCE: src });
    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(data, 'hooks/consumer.cjs'), 'utf8')).toBe('version-two');
    expect(fs.readdirSync(path.join(data, 'hooks')).filter(name => name.startsWith(STAGE_PREFIX))).toEqual([]);
  });

  it('allows two concurrent syncs to finish with source-identical data and no staging files', async () => {
    const expected = Buffer.alloc(2 * 1024 * 1024, 0x61);
    for (let index = 0; index < 8; index++) write(`hooks/concurrent-${index}.cjs`, expected);
    const results = await Promise.all([runSyncAsync(), runSyncAsync()]);
    expect(results.map(result => result.status)).toEqual([0, 0]);
    for (let index = 0; index < 8; index++) {
      const destination = path.join(data, 'hooks', `concurrent-${index}.cjs`);
      expect(fs.readFileSync(destination).equals(expected)).toBe(true);
    }
    expect(fs.readdirSync(path.join(data, 'hooks')).filter(name => name.startsWith(STAGE_PREFIX))).toEqual([]);
  });

  it('sweeps only parseable, creation-time-stale private staging files', () => {
    const src = write('hooks/consumer.cjs', 'fresh source');
    expect(runSync().status).toBe(0);
    const hooksData = path.join(data, 'hooks');
    const now = Date.now();
    const stale = path.join(hooksData, stageName('consumer.cjs', now - 11 * 60 * 1000));
    const freshBackdated = path.join(hooksData, stageName('consumer.cjs', now));
    const malformed = path.join(hooksData, `${STAGE_PREFIX}consumer.cjs-unparseable`);
    const unrelated = path.join(hooksData, '.unrelated-stage');
    const realHook = path.join(hooksData, 'other-real-hook.cjs');
    const prefixedSymlink = path.join(hooksData, stageName('link', now - 11 * 60 * 1000, '11111111-1111-4111-8111-111111111111'));
    const prefixedDirectory = path.join(hooksData, stageName('dir', now - 11 * 60 * 1000, '22222222-2222-4222-8222-222222222222'));
    fs.writeFileSync(stale, 'stale');
    fs.writeFileSync(freshBackdated, 'fresh writer');
    fs.writeFileSync(malformed, 'unknown writer');
    fs.writeFileSync(unrelated, 'unrelated');
    fs.writeFileSync(realHook, 'real hook');
    fs.symlinkSync(path.basename(unrelated), prefixedSymlink);
    fs.mkdirSync(prefixedDirectory);
    const old = new Date(Date.now() - 11 * 60 * 1000);
    for (const target of [stale, freshBackdated, malformed, unrelated, realHook, prefixedDirectory]) fs.utimesSync(target, old, old);
    fs.lutimesSync(prefixedSymlink, old, old);
    expect(runSync().status).toBe(0);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(freshBackdated)).toBe(true);
    expect(fs.existsSync(malformed)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(fs.existsSync(realHook)).toBe(true);
    expect(fs.lstatSync(prefixedSymlink).isSymbolicLink()).toBe(true);
    expect(fs.statSync(prefixedDirectory).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(data, 'hooks', path.basename(src)), 'utf8')).toBe('fresh source');
  });

  it('continues after a stale-stage cleanup failure with one diagnostic', () => {
    write('hooks/consumer.cjs', 'fresh source');
    const hooksData = path.join(data, 'hooks');
    fs.mkdirSync(hooksData, { recursive: true });
    const stale = path.join(hooksData, stageName('consumer.cjs', Date.now() - 11 * 60 * 1000));
    fs.writeFileSync(stale, 'stale');
    const preload = path.join(fixture, 'fail-stage-sweep.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const unlinkSync = fs.unlinkSync;
      fs.unlinkSync = target => {
        if (target === process.env.TEST_STALE_STAGE) throw Object.assign(new Error('injected cleanup failure'), { code: 'EACCES' });
        return unlinkSync(target);
      };
    `);
    const result = runSync({ NODE_OPTIONS: `--require=${preload}`, TEST_STALE_STAGE: stale });
    expect(result.status).toBe(0);
    expect(fs.existsSync(stale)).toBe(true);
    expect(result.stderr.match(/stale stage cleanup failed/g)).toHaveLength(1);
    expect(fs.readFileSync(path.join(data, 'hooks/consumer.cjs'), 'utf8')).toBe('fresh source');
  });
});
