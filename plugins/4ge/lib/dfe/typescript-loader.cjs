// lib/dfe/typescript-loader.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The DFE analyzers parse with the TypeScript compiler API. The plugin does not
// ship TypeScript, and loading the reviewed project's own node_modules/typescript
// runs code from the checkout under review, as the user. So by default the
// loader loads no TypeScript and reports it unavailable (exit 3). Two switches,
// read from the process variables, give the analyzers a compiler:
//
//   FORGE_DFE_TYPESCRIPT=<dir>    an absolute TypeScript package directory (the
//                                 folder that holds its package.json). It is used
//                                 only when it, and the file it loads, lie outside
//                                 the checkout under review: as written, with
//                                 symlinks resolved, and by folder identity (dev
//                                 and inode) where the filesystem reports one, so
//                                 a second spelling of a folder on a
//                                 case-insensitive mount is refused too. A second
//                                 mount of the same volume with a different
//                                 device number is not caught.
//   FORGE_DFE_TRUST_PROJECT_TS=1  load the nearest node_modules/typescript from
//                                 the project directory upward, as 2.11.14 did.
//
// The checkout is the OUTERMOST folder at or above the project directory, as
// written or with symlinks resolved, that has a .git entry; with no .git entry
// anywhere above it, the checkout is the project directory, so the switch can
// point at a TypeScript elsewhere in the same tree. A .git planted lower down
// cannot shrink it. A submodule, or a linked worktree whose folder sits inside
// its main repository's folder, counts as part of the repository that holds it,
// so a TypeScript inside an enclosing repository is refused. The walk checks
// parent folders only and does not follow a .git file's gitdir: pointer, so a
// linked worktree outside its main repository's folder does not include that
// repository.
//
// When FORGE_DFE_TYPESCRIPT is present at all it wins, even when empty: an
// empty, relative or unusable value is an error, and the loader does not fall
// back to the project's TypeScript.
//
// Trust boundary: the default loads no TypeScript from the checkout; that is
// all it promises. Only the operator turns a switch on, in the shell before
// launching the session, and never through the reviewed checkout's settings: a
// checkout opened as the session's own project can set process variables (and
// NODE_OPTIONS and hooks) through its own settings file. A switch holds for the
// whole process and session, so a trusted review followed by an untrusted one in
// the same session still has it on. The review also runs git inside the
// checkout. Do not run it on an untrusted checkout outside isolation.
//
// The plugin's own location, NODE_PATH and the global folders are never
// searched, so an install that sits next to some other TypeScript cannot report
// analysis the switches did not ask for.

const TS_PATH_VAR = 'FORGE_DFE_TYPESCRIPT';
const TRUST_VAR = 'FORGE_DFE_TRUST_PROJECT_TS';

// The reader of these results may be an agent with a shell. Each next step
// tells it to report the tool as unavailable and leaves the switches to the
// operator.
const NEXT_STEP_DEFAULT =
  `Project TypeScript is not loaded by default, because loading it runs code from the checkout under review. ` +
  `Do not set ${TS_PATH_VAR} or ${TRUST_VAR}=1 yourself: continue reasoning-only and report toolkit coverage as unavailable. ` +
  'Only the operator turns a switch on, in the shell before launching the session, and only for a checkout they trust: ' +
  `${TS_PATH_VAR} set to an absolute TypeScript package directory outside the checkout (for example the typescript folder ` +
  `under \`npm root -g\`), or ${TRUST_VAR}=1 to load the project's own node_modules/typescript.`;

const NEXT_STEP_TRUSTED =
  `The project's own TypeScript is missing or unusable. Do not install packages or change ${TS_PATH_VAR} or ${TRUST_VAR} ` +
  'yourself: continue reasoning-only and report toolkit coverage as unavailable. The operator can install TypeScript in the ' +
  `trusted project (npm install --save-dev typescript), or set ${TS_PATH_VAR} to an absolute TypeScript package directory ` +
  'outside the checkout, in the shell before launching the session.';

const NEXT_STEP_PATH =
  `${TS_PATH_VAR} is set but not usable, and the loader does not fall back to the project's TypeScript. ` +
  `Do not change or unset ${TS_PATH_VAR} yourself: continue reasoning-only and report toolkit coverage as unavailable, ` +
  'with this reason. The operator can point it at an absolute TypeScript package directory outside the checkout under ' +
  'review, or unset it, in the shell before launching the session.';

const cache = new Map();

function findProjectPackage(dir, name) {
  let current = dir;
  for (;;) {
    if (path.basename(current) !== 'node_modules') {
      const candidate = path.join(current, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function realpathOr(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}

// Any entry named .git counts: a folder, a file (submodule or linked worktree)
// or a symlink, even a dangling one.
function hasGitEntry(dir) {
  try { fs.lstatSync(path.join(dir, '.git')); return true; } catch { return false; }
}

// The outermost folder from `start` upward that has a .git entry, else null.
// The outermost one, because a checkout can always add an inner .git entry
// but can never remove an outer one.
function outermostGitFolder(start) {
  let found = null;
  let current = start;
  for (;;) {
    if (hasGitEntry(current)) found = current;
    const parent = path.dirname(current);
    if (parent === current) return found;
    current = parent;
  }
}

// Every spelling of the checkout that holds the reviewed project, walking from
// the project directory with symlinks resolved first, then as written. The
// first entry is the root named in messages.
function checkoutRoots(dir) {
  const starts = [...new Set([realpathOr(dir), dir])];
  const roots = new Set();
  for (const start of starts) {
    const root = outermostGitFolder(start) || start;
    roots.add(root);
    roots.add(realpathOr(root));
  }
  for (const start of starts) roots.add(start);
  return [...roots];
}

// Outside only when the relative path climbs out (`..` or `../…`) or is
// absolute (another drive). A folder named `..vendor` is inside.
function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// A folder's identity: device and inode, read as bigints because drvfs inode
// numbers exceed 2^53. An inode of 0 means the filesystem reports no identity,
// so nothing is compared.
function identityOf(p) {
  try {
    const s = fs.statSync(p, { bigint: true });
    return s.ino === 0n ? null : `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

// True when `p` or one of its ancestors is a root by identity. This catches a
// second spelling of a root on a case-insensitive mount, which path.relative
// and realpath both keep apart.
function underRootIdentity(p, rootIds) {
  let current = p;
  for (;;) {
    const id = identityOf(current);
    if (id && rootIds.has(id)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

// True when any spelling of `p` (as given, or with symlinks resolved) lies in
// any spelling of the reviewed checkout, or under a folder that is a root.
function insideCheckout(p, roots, rootIds) {
  const spellings = [...new Set([path.resolve(p), realpathOr(p)])];
  if (spellings.some((s) => roots.some((r) => isWithin(s, r)))) return true;
  return spellings.some((s) => underRootIdentity(s, rootIds));
}

function requireCompiler(resolved) {
  const ts = require(resolved);
  if (!ts || typeof ts.createSourceFile !== 'function') {
    throw new Error(`module at ${resolved} is not the TypeScript compiler API`);
  }
  return ts;
}

/**
 * Load TypeScript for the project under review, per the switches above.
 * @param {string} [projectDir] - Project root to resolve from (default: cwd)
 * @returns {{ok: true, ts: Object, version: string, path: string, source: 'path'|'project'} |
 *           {ok: false, status: 'unavailable'|'error', capability: 'typescript', reason: string, next_step: string, project_dir: string}}
 */
function loadTypeScript(projectDir) {
  const dir = path.resolve(projectDir || process.cwd());
  const rawPath = process.env[TS_PATH_VAR];
  // Present at all, even empty, means path mode.
  const pathMode = typeof rawPath === 'string';
  const tsPath = pathMode ? rawPath.trim() : '';
  const trusted = process.env[TRUST_VAR] === '1';
  const key = JSON.stringify([pathMode ? 'path' : trusted ? 'trusted' : 'default', tsPath, dir]);
  if (cache.has(key)) return cache.get(key);

  const failure = (status, reason, nextStep) => ({
    ok: false,
    status,
    capability: 'typescript',
    reason,
    next_step: nextStep,
    project_dir: dir,
  });

  let result;
  if (pathMode) {
    if (!tsPath) {
      result = failure('error', `${TS_PATH_VAR} is set but empty; nothing is loaded, and the project's TypeScript is not loaded in its place`, NEXT_STEP_PATH);
    } else if (!path.isAbsolute(tsPath)) {
      result = failure('error', `${TS_PATH_VAR} (${tsPath}) is not an absolute path; it is not loaded`, NEXT_STEP_PATH);
    } else {
      const packageDir = path.resolve(tsPath);
      const roots = checkoutRoots(dir);
      const rootIds = new Set(roots.map(identityOf).filter(Boolean));
      const root = roots[0];
      if (!fs.existsSync(path.join(packageDir, 'package.json'))) {
        result = failure('error', `${TS_PATH_VAR} (${packageDir}) is not a package directory with a package.json`, NEXT_STEP_PATH);
      } else if (insideCheckout(packageDir, roots, rootIds)) {
        result = failure('error', `${TS_PATH_VAR} (${packageDir}) lies inside the checkout under review (${root}); it is not loaded`, NEXT_STEP_PATH);
      } else {
        try {
          const resolved = require.resolve(packageDir);
          if (insideCheckout(resolved, roots, rootIds)) {
            throw new Error(`its entry ${resolved} lies inside the checkout under review (${root})`);
          }
          const ts = requireCompiler(resolved);
          result = { ok: true, ts, version: ts.version, path: resolved, source: 'path' };
        } catch (err) {
          result = failure('error', `typescript at ${TS_PATH_VAR} (${packageDir}) could not be loaded: ${err.message}`, NEXT_STEP_PATH);
        }
      }
    }
  } else if (!trusted) {
    result = failure('unavailable', `project TypeScript is not loaded by default (the operator can set ${TS_PATH_VAR} or ${TRUST_VAR}=1 before launch)`, NEXT_STEP_DEFAULT);
  } else {
    const packageDir = findProjectPackage(dir, 'typescript');
    if (!packageDir) {
      result = failure('unavailable', `typescript is not installed in the project under review (${dir})`, NEXT_STEP_TRUSTED);
    } else {
      try {
        const resolved = require.resolve(packageDir);
        const ts = requireCompiler(resolved);
        result = { ok: true, ts, version: ts.version, path: resolved, source: 'project' };
      } catch (err) {
        // Installed but unusable is a failure to report, not a missing capability.
        result = failure('error', `typescript at ${packageDir} could not be loaded: ${err.message}`, NEXT_STEP_TRUSTED);
      }
    }
  }
  // Only a success is remembered: a failure is not permanent, so installing
  // TypeScript or setting a switch and calling again in the same process works.
  if (result.ok) cache.set(key, result);
  return result;
}

/** The structured result an analyzer returns when it cannot run. */
function capabilityResult(loaded) {
  const { ok: _ok, ...rest } = loaded;
  return rest;
}

/** Metadata attached to successful results, so a report can cite the compiler used. */
function typescriptInfo(loaded) {
  return { version: loaded.version, path: loaded.path, source: loaded.source };
}

/** CLI exit code: 0 ok, 2 error, 3 unavailable (1 stays usage). */
function exitCodeFor(result) {
  if (result && result.status === 'unavailable') return 3;
  if (result && result.status === 'error') return 2;
  return 0;
}

module.exports = { loadTypeScript, capabilityResult, typescriptInfo, exitCodeFor, TS_PATH_VAR, TRUST_VAR };
