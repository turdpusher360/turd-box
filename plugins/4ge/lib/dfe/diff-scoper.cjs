// lib/dfe/diff-scoper.cjs
'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const SAFE_REF = /^[a-zA-Z0-9_.~^/-]+$/;

// The checkout under review is where git runs, and its own git config, hooks
// and submodules can make git run programs. The scoper's git calls carry these
// options against that:
// - `-c diff.external=`, `--no-ext-diff` and `--no-textconv` turn off an
//   external diff and a textconv driver, and `-c core.fsmonitor=` turns off an
//   fsmonitor hook.
// - `-c core.hooksPath=/dev/null` turns off the checkout's git hooks. A diff
//   against the work tree can rewrite the index to refresh file stat data, and
//   every index write runs the post-index-change hook.
// - `--submodule=short` shows a changed submodule as its old and new commit,
//   in place of the inline diff that `diff.submodule=diff` asks for. That
//   inline diff comes from a second git run inside the submodule, which would
//   not get these flags (a review of git's source says so; no test covers a
//   submodule). `--ignore-submodules=dirty` skips the check of each
//   submodule's own work tree, which would also run git there.
// - The git child gets GIT_ALLOW_PROTOCOL=none, so it may use no transport at
//   all: a partial clone's lazy fetch of a missing object cannot reach a
//   remote, or run the program that would connect to one. In an honest partial
//   clone a diff that needs a missing object then fails, and the result says
//   `complete: false`. GIT_NO_LAZY_FETCH=1 asks newer git to skip the lazy
//   fetch as well; git 2.43 does not know it.
// - `--end-of-options` before the diff target and `--` after it keep the
//   target a revision even when a file has the same name. `--end-of-options`
//   needs git 2.24 or newer.
// That is all they cover. Git filters (a clean filter, for one) and other git
// settings of the reviewed checkout can still run programs, so do not review an
// untrusted checkout outside isolation. Filters are left alone on purpose:
// overriding them would show every filtered file (git-lfs and similar) as
// changed in an honest repository.
const GIT_CONFIG_OVERRIDES = [
  '-c', 'core.fsmonitor=',
  '-c', 'diff.external=',
  '-c', 'core.hooksPath=/dev/null',
];
const DIFF_SAFETY_FLAGS = ['--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty'];
const GIT_CHILD_VARS = { GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1' };

// The modes diff the index against HEAD (staged) or the work tree against the
// index (unstaged); they take no ref.
const MODES = { staged: ['--cached'], unstaged: [] };

// A ref that starts with `-` would reach git as an option (for example
// --ext-diff, which turns the external diff back on), so it is refused.
function validateRef(ref) {
  if (!ref || !SAFE_REF.test(ref) || ref.startsWith('-')) {
    throw new Error(`Invalid git ref: ${ref}`);
  }
  return ref;
}

function resolveTarget(opts) {
  if (opts.mode !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(MODES, opts.mode)) {
      throw new Error(`Invalid diff mode: ${opts.mode}`);
    }
    if (opts.ref || opts.base) throw new Error('A diff mode takes no ref or base');
    return { label: `--${opts.mode}`, modeArgs: MODES[opts.mode], rev: null };
  }
  const ref = opts.ref || 'HEAD~1';
  validateRef(ref);
  if (opts.base) validateRef(opts.base);
  const rev = opts.base ? `${opts.base}...HEAD` : ref;
  return { label: rev, modeArgs: [], rev };
}

function gitDiffArgs(format, target) {
  const revArgs = target.rev ? ['--end-of-options', target.rev] : [];
  return [...GIT_CONFIG_OVERRIDES, 'diff', ...DIFF_SAFETY_FLAGS, ...target.modeArgs, format, ...revArgs, '--'];
}

function gitOptions(timeout) {
  return {
    encoding: 'utf8',
    timeout,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, ...GIT_CHILD_VARS },
  };
}

/**
 * Parse `git diff --name-status` output into structured file entries.
 * @param {string} raw - Raw git output
 * @returns {Array<{path: string, status: string, oldPath?: string}>}
 */
function parseNameStatus(raw) {
  if (!raw || !raw.trim()) return [];
  const lines = raw.trim().split('\n');
  const results = [];
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const statusCode = parts[0].charAt(0);
    if (statusCode === 'R') {
      results.push({ path: parts[2], status: 'renamed', oldPath: parts[1] });
    } else if (statusCode === 'A') {
      results.push({ path: parts[1], status: 'added' });
    } else if (statusCode === 'D') {
      results.push({ path: parts[1], status: 'deleted' });
    } else if (statusCode === 'M') {
      results.push({ path: parts[1], status: 'modified' });
    } else if (statusCode === 'C') {
      results.push({ path: parts[2], status: 'copied', oldPath: parts[1] });
    } else {
      results.push({ path: parts[1], status: 'unknown' });
    }
  }
  return results;
}

/**
 * Parse unified diff output into per-file hunk information.
 * @param {string} raw - Raw unified diff output
 * @returns {Object<string, {hunks: Array<{start: number, count: number, lines: string[]}>}>}
 */
function parseUnifiedDiff(raw) {
  if (!raw || !raw.trim()) return {};
  const result = {};
  let currentFile = null;
  let currentHunk = null;

  const lines = raw.split('\n');
  for (const line of lines) {
    const fileMatch = line.match(/^\+\+\+ b\/(.+)$/);
    if (fileMatch) {
      currentFile = fileMatch[1];
      if (!result[currentFile]) {
        result[currentFile] = { hunks: [] };
      }
      continue;
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (hunkMatch && currentFile) {
      currentHunk = {
        start: parseInt(hunkMatch[1], 10),
        count: parseInt(hunkMatch[2] || '1', 10),
        lines: [],
      };
      result[currentFile].hunks.push(currentHunk);
      continue;
    }

    if (currentHunk && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
      currentHunk.lines.push(line);
    }
  }

  return result;
}

/**
 * Extract newly added dependencies from a unified diff that includes package.json.
 * @param {string} raw - Raw unified diff output
 * @returns {string[]} Array of new dependency package names
 */
function extractNewDeps(raw) {
  if (!raw || !raw.includes('package.json')) return [];
  const deps = [];
  const lines = raw.split('\n');
  let inPackageJson = false;

  for (const line of lines) {
    if (line.startsWith('+++ b/') && path.basename(line.slice(6)) === 'package.json') {
      inPackageJson = true;
      continue;
    }
    if (line.startsWith('+++ b/') && path.basename(line.slice(6)) !== 'package.json') {
      inPackageJson = false;
      continue;
    }
    if (inPackageJson && line.startsWith('+') && !line.startsWith('+++')) {
      const depMatch = line.match(/^\+\s*"([^"]+)":\s*"/);
      if (depMatch) {
        const name = depMatch[1];
        // Skip non-package fields
        if (!['version', 'description', 'main', 'scripts', 'type', 'license', 'name'].includes(name)) {
          deps.push(name);
        }
      }
    }
  }
  return deps;
}

/**
 * Run diff-scoper against a git ref, a base branch, or the index (a mode).
 * @param {Object} opts
 * @param {string} [opts.ref] - Git ref to diff against (e.g., 'HEAD~1')
 * @param {string} [opts.base] - Base branch to compare (e.g., 'main')
 * @param {string} [opts.mode] - 'staged' (index against HEAD) or 'unstaged' (work tree against index); takes no ref or base
 * @param {Function} [opts.execFile] - execFileSync stand-in for tests: (file, args, options) => stdout
 * @returns {Object} Structured diff scope result
 */
function scope(opts = {}) {
  const execFile = opts.execFile || execFileSync;
  const target = resolveTarget(opts);

  let nameStatusRaw = '';
  let unifiedRaw = '';
  const errors = [];

  try {
    nameStatusRaw = execFile('git', gitDiffArgs('--name-status', target), gitOptions(10000));
  } catch (err) {
    process.stderr.write(`[diff-scoper] name-status failed: ${err.message}\n`);
    errors.push({ phase: 'name-status', message: err.message });
  }

  try {
    unifiedRaw = execFile('git', gitDiffArgs('--unified=3', target), gitOptions(30000));
  } catch (err) {
    process.stderr.write(`[diff-scoper] unified diff failed: ${err.message}\n`);
    errors.push({ phase: 'unified', message: err.message });
  }

  const fileEntries = parseNameStatus(nameStatusRaw);
  const hunkMap = parseUnifiedDiff(unifiedRaw);
  const newDeps = extractNewDeps(unifiedRaw);

  // Merge hunk data into file entries
  const files = fileEntries.map((entry) => {
    const hunkData = hunkMap[entry.path];
    const hunks = hunkData ? hunkData.hunks : [];
    const totalChangedLines = hunks.reduce((sum, h) => {
      return sum + h.lines.filter((l) => l.startsWith('+') || l.startsWith('-')).length;
    }, 0);
    return { ...entry, hunks, total_changed_lines: totalChangedLines };
  });

  const summary = {
    added: files.filter((f) => f.status === 'added').length,
    modified: files.filter((f) => f.status === 'modified').length,
    deleted: files.filter((f) => f.status === 'deleted').length,
    total_lines: files.reduce((sum, f) => sum + f.total_changed_lines, 0),
  };

  return {
    ref: target.label,
    complete: errors.length === 0,
    errors,
    files,
    new_deps: newDeps,
    summary,
  };
}

// CLI entry point
if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--ref' && args[i + 1]) { opts.ref = args[++i]; }
    if (args[i] === '--base' && args[i + 1]) { opts.base = args[++i]; }
    if (args[i] === '--staged') { opts.mode = 'staged'; }
    if (args[i] === '--unstaged') { opts.mode = 'unstaged'; }
  }
  const result = scope(opts);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.complete) process.exitCode = 1;
}

module.exports = { parseNameStatus, parseUnifiedDiff, extractNewDeps, scope };
