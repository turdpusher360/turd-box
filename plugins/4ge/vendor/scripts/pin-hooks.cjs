#!/usr/bin/env node
/**
 * pin-hooks.cjs -- Regenerate hook integrity manifest
 *
 * Hashes all security-critical files (hooks, settings, MCP config,
 * CLAUDE.md) and writes the manifest OUTSIDE the repo to:
 *   ~/.claude/projects/<project-id>/hook-pins.json
 * and signs it with the HMAC secret in the AISLE state dir. Both come from the
 * project id that AISLE boot derives (lib/aisle/core/config.cjs
 * deriveProjectId(): the git common dir, slugified), so boot verifies the
 * signature with the same secret this script signs with.
 *
 * Run after making legitimate changes to any pinned file.
 * Usage: node scripts/pin-hooks.cjs           writes and signs the list
 *        node scripts/pin-hooks.cjs --check   compares, writes no list
 *        node scripts/pin-hooks.cjs --help
 * --check exits 0 when the files match the signed list, 1 when they differ and
 * 2 when it cannot tell (no list, no key, a bad signature). Any other argument
 * exits 2 before anything is written.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROJECT_ROOT = path.resolve(__dirname, '..');

// Paths are resolved on demand, never at require time: requiring this module
// builds no home path, and a test override (_setManifestPathForTesting) always
// wins. The config module is required lazily for the same reason.
function aisleConfig() {
  return require('../lib/aisle/core/config.cjs');
}

/** ~/.claude/projects/<derived project id>, the folder AISLE boot uses. */
function resolveProjectDir() {
  const config = aisleConfig();
  return path.dirname(config.resolveConfigPath(config.deriveProjectId()));
}

/** Where the manifest lives: <derived project folder>/hook-pins.json. */
function resolveManifestPath() {
  return path.join(resolveProjectDir(), 'hook-pins.json');
}

/**
 * The AISLE state dir that holds the HMAC secret: the same value AISLE boot is
 * given, config.resolveStateDir(<loaded project config>), so a custom stateDir
 * in the project config is honoured here too. A config that cannot be loaded
 * falls back to the default state dir, as resolveStateDir(null) does.
 */
function resolveAisleStateDir() {
  const config = aisleConfig();
  let loaded;
  try {
    const result = config.loadConfig(config.deriveProjectId());
    loaded = result ? result.config : null;
  } catch (_err) {
    loaded = null;
  }
  return config.resolveStateDir(loaded);
}

function hashFile(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function collectFiles() {
  const files = {};

  // ---------------------------------------------------------------------------
  // 1. All hook .cjs files
  // ---------------------------------------------------------------------------
  const hookDir = path.join(PROJECT_ROOT, '.claude', 'hooks');
  if (fs.existsSync(hookDir)) {
    for (const f of fs.readdirSync(hookDir)) {
      if (f.endsWith('.cjs') && !f.startsWith('__')) {
        files[`.claude/hooks/${f}`] = hashFile(path.join(hookDir, f));
      }
    }

    // Check modules
    const checksDir = path.join(hookDir, 'checks');
    if (fs.existsSync(checksDir)) {
      for (const f of fs.readdirSync(checksDir)) {
        if (f.endsWith('.cjs')) {
          files[`.claude/hooks/checks/${f}`] = hashFile(path.join(checksDir, f));
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Settings (hook wiring, permissions, env)
  // ---------------------------------------------------------------------------
  const settingsPath = path.join(PROJECT_ROOT, '.claude', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    files['.claude/settings.json'] = hashFile(settingsPath);
  }

  // ---------------------------------------------------------------------------
  // 3. MCP config (server definitions)
  // ---------------------------------------------------------------------------
  const mcpPath = path.join(PROJECT_ROOT, '.mcp.json');
  if (fs.existsSync(mcpPath)) {
    files['.mcp.json'] = hashFile(mcpPath);
  }

  // ---------------------------------------------------------------------------
  // 4. Instruction files (social engineering surface)
  // ---------------------------------------------------------------------------
  for (const md of ['CLAUDE.md', '.claude/CLAUDE.md']) {
    const p = path.join(PROJECT_ROOT, md);
    if (fs.existsSync(p)) {
      files[md] = hashFile(p);
    }
  }

  // ---------------------------------------------------------------------------
  // 5. AISLE security modules (T13 perimeter expansion)
  // ---------------------------------------------------------------------------
  const aisleDir = path.join(PROJECT_ROOT, 'lib', 'aisle');
  if (fs.existsSync(aisleDir)) {
    collectDirRecursive(aisleDir, 'lib/aisle', files, ['.cjs', '.json']);
  }

  // Canary fixtures (any file type)
  const canaryDir = path.join(PROJECT_ROOT, 'lib', 'aisle', 'canaries');
  if (fs.existsSync(canaryDir)) {
    collectDirRecursive(canaryDir, 'lib/aisle/canaries', files);
  }

  // ---------------------------------------------------------------------------
  // 6. Plugin hooks (upstream CROSS-P1-A: plugins/4ge/hooks were previously unpinned,
  //    leaving Scanner D blind to the 11 plugin hook files that wire via
  //    ${CLAUDE_PLUGIN_ROOT}/hooks/*.cjs. Pin them from the repo copy at
  //    plugins/4ge/hooks/ so tampering is detected at boot.)
  // ---------------------------------------------------------------------------
  const pluginHooksDir = path.join(PROJECT_ROOT, 'plugins', '4ge', 'hooks');
  if (fs.existsSync(pluginHooksDir)) {
    collectDirRecursive(pluginHooksDir, 'plugins/4ge/hooks', files, ['.cjs', '.json']);
  }

  // ---------------------------------------------------------------------------
  // 7. Self-hash (ATK-6: pin-hooks.cjs includes itself)
  // ---------------------------------------------------------------------------
  const selfPath = path.join(PROJECT_ROOT, 'scripts', 'pin-hooks.cjs');
  if (fs.existsSync(selfPath)) {
    files['scripts/pin-hooks.cjs'] = hashFile(selfPath);
  }

  return files;
}

/**
 * Recursively collect files from a directory with optional extension filter.
 * @param {string} dir - Absolute directory path
 * @param {string} relPrefix - Relative path prefix for keys
 * @param {Object} files - Output map (mutated)
 * @param {string[]} [exts] - Optional extension filter (e.g. ['.cjs', '.json'])
 */
function collectDirRecursive(dir, relPrefix, files, exts) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const relPath = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectDirRecursive(fullPath, relPath, files, exts);
    } else if (!exts || exts.some(ext => entry.name.endsWith(ext))) {
      files[relPath] = hashFile(fullPath);
    }
  }
}

// ---------------------------------------------------------------------------
// HMAC signing (P0-C: file-based secret)
// ---------------------------------------------------------------------------

/**
 * Read HMAC secret from AISLE state directory.
 * Reads <stateDir>/hmac-secret (generated by wizard via setupWizard()).
 *
 * P1-4 fix: removed weak fallback to hostname:username. That fallback was
 * enumerable by any local process, making HMAC trivially forgeable.
 * Callers must catch ENOENT and surface: "Run /aisle setup first."
 *
 * @param {string} [stateDir] - AISLE state directory (defaults to resolveAisleStateDir())
 * @returns {string} HMAC secret
 * @throws {Error} If hmac-secret file is missing (AISLE not initialized) or empty
 */
function getHmacSecret(stateDir) {
  const dir = stateDir || resolveAisleStateDir();
  const secretPath = path.join(dir, 'hmac-secret');
  // P1-4 fix: no fallback — throws ENOENT if AISLE not initialized.
  // Caller in verifyManifest returns false; caller in signManifest surfaces error.
  const secret = fs.readFileSync(secretPath, 'utf8').trim();
  // A secret of only whitespace or NUL bytes is no key: HMAC zero-pads short
  // keys, so it equals the empty key anyone can compute with. The AISLE server
  // treats such a secret as none, too.
  if (!/[^\s\0]/.test(secret)) throw new Error(`hmac-secret is empty: ${secretPath}`);
  return secret;
}

/**
 * Whether an HMAC secret file exists in the state dir. Presence only: the
 * secret is not read. AISLE boot uses this to reject an unsigned manifest once
 * a secret exists (a signer with that secret would have signed it).
 * @param {string} [stateDir] - AISLE state directory (defaults to resolveAisleStateDir())
 * @returns {boolean}
 */
function hasHmacSecret(stateDir) {
  try {
    return fs.existsSync(path.join(stateDir || resolveAisleStateDir(), 'hmac-secret'));
  } catch (_err) {
    return false;
  }
}

/**
 * HMAC-sign a manifest object.
 * @param {object} manifest - The manifest to sign
 * @param {string} [stateDir] - AISLE state directory
 * @returns {string} hex HMAC-SHA256 signature
 */
function signManifest(manifest, stateDir) {
  const secret = getHmacSecret(stateDir);
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(JSON.stringify(manifest));
  return hmac.digest('hex');
}

/**
 * Verify a manifest HMAC signature.
 * Uses timing-safe comparison with length guard (P1 fix: timingSafeEqual
 * throws ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH on length mismatch).
 *
 * P1-4 fallout: getHmacSecret() now throws if hmac-secret file is missing.
 * verifyManifest() handles this by returning false — AISLE not initialized
 * means we cannot verify, which is a security failure (not a crash).
 *
 * @param {object} manifest - The manifest to verify
 * @param {string} signature - Hex HMAC signature to check
 * @param {string} [stateDir] - AISLE state directory
 * @returns {boolean} true if signature is valid
 */
function verifyManifest(manifest, signature, stateDir) {
  // A non-string signature (a hand-edited manifest) is never valid.
  if (typeof signature !== 'string' || signature.length === 0) return false;
  let expected;
  try {
    expected = signManifest(manifest, stateDir);
  } catch (_err) {
    // P1-4 fallout: getHmacSecret threw (AISLE not initialized, or the secret is empty) — cannot verify
    return false;
  }
  const expectedBuf = Buffer.from(expected, 'hex');
  const sigBuf = Buffer.from(signature, 'hex');
  // Length guard: timingSafeEqual throws on length mismatch
  if (expectedBuf.length !== sigBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, sigBuf);
}

// ---------------------------------------------------------------------------
// --check: compare, never write
// ---------------------------------------------------------------------------

/**
 * Compare the files on disk with the signed list. Reads only. The signature is
 * checked before the list's contents are used, as AISLE boot does; a list that
 * cannot be trusted or read is `error`, never a match.
 * @returns {{error: string}|{count: number, generated: *, added: string[], removed: string[], changed: string[]}}
 */
function checkManifest(manifestPath) {
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    return { error: err.code === 'ENOENT' ? `no list at ${manifestPath}` : `the list cannot be read: ${err.message}` };
  }
  let list;
  try {
    list = JSON.parse(raw);
  } catch (err) {
    return { error: `the list cannot be read: ${err.message}` };
  }
  const isMap = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(list) || !isMap(list.files)) return { error: 'the list names no files' };
  const { signature, ...body } = list;
  if (!signature) return { error: 'the list is not signed' };
  if (!hasHmacSecret()) return { error: 'no key (hmac-secret) to check the signature with' };
  if (!verifyManifest(body, signature)) return { error: 'the signature is not valid' };

  const now = collectFiles();
  const names = Object.keys(now);
  const has = (map, name) => Object.prototype.hasOwnProperty.call(map, name);
  return {
    count: names.length,
    generated: list.generated,
    added: names.filter((f) => !has(list.files, f)).sort(),
    removed: Object.keys(list.files).filter((f) => !has(now, f)).sort(),
    changed: names.filter((f) => has(list.files, f) && list.files[f] !== now[f]).sort(),
  };
}

/** Print what checkManifest() found. @returns {number} exit code: 0 same, 1 differs, 2 cannot tell */
function runCheck() {
  let res;
  try {
    res = checkManifest(resolveManifestPath());
  } catch (err) {
    // Without this, a crash would exit 1 and read as "differs".
    res = { error: err && err.message ? err.message : String(err) };
  }
  if (res.error) {
    process.stderr.write(`[pin-hooks] cannot check: ${res.error}\n`);
    return 2;
  }
  const rows = ['added', 'removed', 'changed'].flatMap((kind) => res[kind].map((f) => `  ${`${kind}:`.padEnd(9)}${f}`));
  if (rows.length === 0) {
    console.log(`[pin-hooks] ${res.count} files match the signed list of ${res.generated}`);
    return 0;
  }
  console.log(`[pin-hooks] the files differ from the signed list of ${res.generated}:`);
  console.log(rows.join('\n'));
  return 1;
}

// ---------------------------------------------------------------------------
// Main (when run directly)
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/pin-hooks.cjs [--check | --help]
  (no argument)  hash the pinned files, sign the list and write it
  --check        compare the files with the signed list; writes no list
                 exit 0: same, 1: differs, 2: no list, no key or a bad signature
`;

function writeManifest() {
  const MANIFEST_PATH = resolveManifestPath();
  const files = collectFiles();
  const manifest = {
    generated: new Date().toISOString(),
    generator: 'scripts/pin-hooks.cjs',
    project: path.basename(path.dirname(MANIFEST_PATH)),
    fileCount: Object.keys(files).length,
    files,
  };

  // Sign manifest with HMAC (graceful degradation if AISLE not initialized)
  let signature = null;
  try {
    signature = signManifest(manifest);
  } catch (err) {
    // ENOENT: AISLE is not set up yet. Anything else (an empty secret, a
    // stateDir the config cannot resolve) is named as it is.
    const reason = err && err.code === 'ENOENT'
      ? 'HMAC secret not found — manifest unsigned (run AISLE wizard to enable)'
      : `manifest unsigned: ${err && err.message ? err.message : String(err)}`;
    process.stderr.write(`[pin-hooks] ${reason}\n`);
  }

  const output = { ...manifest, ...(signature ? { signature } : {}) };

  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(output, null, 2));

  console.log(`[pin-hooks] Pinned ${manifest.fileCount} files to:`);
  console.log(`  ${MANIFEST_PATH}`);

  // Summary by category
  const hooks = Object.keys(files).filter((f) => f.includes('/hooks/'));
  const aisle = Object.keys(files).filter((f) => f.startsWith('lib/aisle/'));
  const other = Object.keys(files).filter((f) => !f.includes('/hooks/') && !f.startsWith('lib/aisle/'));
  console.log(`  Hooks: ${hooks.length}`);
  console.log(`  AISLE modules: ${aisle.length}`);
  console.log(`  Config/instructions: ${other.length}`);
  console.log(`  HMAC signed: ${signature ? 'yes' : 'no (secret missing — run AISLE wizard to enable)'}`);
}

/** Only a run without any argument writes. */
function main(args) {
  if (args.length === 0) {
    writeManifest();
  } else if (args.length === 1 && args[0] === '--check') {
    process.exitCode = runCheck();
  } else if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(USAGE);
  } else {
    process.stderr.write(`[pin-hooks] unknown arguments: ${JSON.stringify(args)}; nothing was written\n${USAGE}`);
    process.exitCode = 2;
  }
}

if (require.main === module) main(process.argv.slice(2));

// ---------------------------------------------------------------------------
// Exports (for boot.cjs verification)
// ---------------------------------------------------------------------------

/**
 * MANIFEST_PATH is a getter: the test override when one is set, otherwise the
 * derived path (resolveManifestPath()), computed on each read.
 *
 * _setManifestPathForTesting — test-only escape hatch.
 * Redirects MANIFEST_PATH to a temp path so tests never touch the real
 * production manifest at ~/.claude/projects/<project-id>/hook-pins.json.
 * While it is set, reading MANIFEST_PATH derives nothing.
 *
 * Usage (in test beforeEach):
 *   pinHooks._setManifestPathForTesting(path.join(os.tmpdir(), 'test-hook-pins.json'));
 * Restore (in test afterEach):
 *   pinHooks._setManifestPathForTesting(null);  // reverts to the derived path
 */
let _manifestPathOverride = null;

const _exports = {
  hashFile,
  collectFiles,
  getHmacSecret,
  hasHmacSecret,
  signManifest,
  verifyManifest,
  resolveManifestPath,
  resolveAisleStateDir,
  get MANIFEST_PATH() {
    return _manifestPathOverride !== null ? _manifestPathOverride : resolveManifestPath();
  },
  _setManifestPathForTesting(overridePath) {
    _manifestPathOverride = overridePath !== null && overridePath !== undefined
      ? overridePath
      : null;
  },
};

module.exports = _exports;
