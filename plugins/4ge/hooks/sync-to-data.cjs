#!/usr/bin/env node
/**
 * SessionStart hook: sync plugin code from CLAUDE_PLUGIN_ROOT to CLAUDE_PLUGIN_DATA.
 *
 * Called from the source-root session-start.cjs dispatcher before its consumers.
 * The dispatcher and this synchronizer are the two sanctioned source-root
 * references; consumers execute from the stable data directory. Existing data
 * copies survive a version change, but a later SessionStart still needs its
 * source-root dispatcher to remain launchable.
 *
 * Each changed file is staged beside its destination and atomically renamed.
 * A nonzero copy result prevents consumers from using an incomplete data tree.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
const pluginData = process.env.CLAUDE_PLUGIN_DATA;

if (!pluginRoot || !pluginData) {
  process.stderr.write('[sync-to-data] CLAUDE_PLUGIN_ROOT or CLAUDE_PLUGIN_DATA unset\n');
  process.exit(1);
}

// Directories to sync: hooks (executed), lib (required by hooks), bin (required by hud-reactive)
const SYNC_DIRS = ['hooks', 'lib', 'bin'];
const STAGE_PREFIX = '.4ge-sync-stage-';
const STAGE_MAX_AGE_MS = 10 * 60 * 1000;
const STAGE_SUFFIX = /-\d+-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stageCreatedAt(name) {
  if (!name.startsWith(STAGE_PREFIX)) return null;
  const match = name.match(STAGE_SUFFIX);
  if (!match) return null;
  const createdAt = Number(match[1]);
  return Number.isSafeInteger(createdAt) && createdAt > 0 ? createdAt : null;
}

function sweepStaleStages(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    process.stderr.write(`[sync-to-data] Warning: stale stage cleanup failed (${error.code || error.message}); continuing.\n`);
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const createdAt = stageCreatedAt(entry.name);
    if (createdAt === null || Date.now() - createdAt <= STAGE_MAX_AGE_MS) continue;
    const candidate = path.join(directory, entry.name);
    try {
      fs.unlinkSync(candidate);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        process.stderr.write(`[sync-to-data] Warning: stale stage cleanup failed for ${entry.name} (${error.code || error.message}); continuing.\n`);
      }
    }
  }
}

function sourceChanged(before, after) {
  return before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs;
}

function copyFileAtomic(src, dst) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const sourceBefore = fs.statSync(src);
    const tmp = path.join(path.dirname(dst), `${STAGE_PREFIX}${path.basename(dst)}-${process.pid}-${Date.now()}-${randomUUID()}`);
    try {
      fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
      const sourceAfter = fs.statSync(src);
      if (sourceChanged(sourceBefore, sourceAfter)) {
        fs.unlinkSync(tmp);
        if (attempt === 0) continue;
        throw new Error('source changed during both staged copy attempts');
      }
      fs.utimesSync(tmp, sourceAfter.atime, sourceAfter.mtime);
      fs.renameSync(tmp, dst);
      return;
    } catch (error) {
      try {
        if (fs.lstatSync(tmp).isFile()) fs.unlinkSync(tmp);
      } catch { /* Preserve the original copy error. */ }
      throw error;
    }
  }
}

function needsCopy(src, dst) {
  if (!fs.existsSync(dst)) return true;
  const sourceStat = fs.statSync(src);
  const destinationStat = fs.statSync(dst);
  return sourceStat.size !== destinationStat.size
    || Math.abs(sourceStat.mtimeMs - destinationStat.mtimeMs) >= 2
    || sourceStat.ctimeMs >= destinationStat.ctimeMs;
}

function syncDir(subdir) {
  const srcDir = path.join(pluginRoot, subdir);
  const dstDir = path.join(pluginData, subdir);

  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  sweepStaleStages(dstDir);

  const files = fs.readdirSync(srcDir).filter(f => f.endsWith('.cjs') || f.endsWith('.json'));
  let copied = 0;

  for (const file of files) {
    const src = path.join(srcDir, file);
    const dst = path.join(dstDir, file);

    // Skip directories (only sync flat files per subdir)
    if (fs.statSync(src).isDirectory()) continue;

    if (needsCopy(src, dst)) {
      copyFileAtomic(src, dst);
      copied++;
    }
  }

  return copied;
}

/**
 * Recursive sync for the vendored Agentic OS tree (plugins/4ge/vendor/).
 * [D3] The vendor tree is nested (vendor/lib/os/kernel/...), so the
 * flat-file syncDir above cannot carry it. Size/mtime/ctime-gated like syncDir.
 */
function syncVendorTree(relDir) {
  const srcDir = path.join(pluginRoot, relDir);
  const dstDir = path.join(pluginData, relDir);
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  sweepStaleStages(dstDir);

  let copied = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copied += syncVendorTree(path.join(relDir, entry.name));
    } else if (entry.isFile()) {
      if (needsCopy(src, dst)) {
        copyFileAtomic(src, dst);
        copied++;
      }
    }
  }
  return copied;
}

try {
  let totalCopied = 0;
  for (const dir of SYNC_DIRS) {
    totalCopied += syncDir(dir);
  }
  totalCopied += syncVendorTree('vendor');

  if (totalCopied > 0) {
    process.stderr.write(`[sync-to-data] Synced ${totalCopied} file(s) across ${SYNC_DIRS.join('/')}/vendor to plugin data dir\n`);
  }
} catch (err) {
  process.stderr.write(`[sync-to-data] Error: ${err.message}\n`);
  process.exit(1);
}

process.exit(0);
