'use strict';

/**
 * operator-signature.cjs — the operator factor for AISLE broker approvals (BL-147).
 *
 * A requester runs as the same OS user as the operator: it can write the broker
 * store and call mint() itself. So `consume` counts a record as approved only
 * when it carries an SSH signature (namespace `aisle-broker`) over the canonical
 * approval statement below, made by a key listed in the pinned signers file
 * beside this module. `aisle-broker show` gets that signature from the
 * operator's signer program; which key counts is decided by the pinned file
 * alone (key-agnostic: change the file, not this code).
 *
 * Verification decides, never the signer: a signature from any program or key
 * verifies only against the pinned file. The pinned file must equal its
 * committed copy at HEAD, so a working-tree edit of the key is refused. The
 * verifier tools run from fixed absolute paths with a minimal fixed
 * environment, because consume runs inside the requester's own process and
 * PATH, GIT_* and SSH_* are the requester's to set.
 *
 * Residual (stated, not closed): consume runs in the requester's process and
 * reads files the requester can write, so a same-user requester can defeat
 * this check. Some ways leave a trace in git status: editing this code, or
 * editing the pinned file and making a local unsigned commit (which cannot
 * land unsigned). Others leave none: .git internals such as a nested repo or
 * skip-worktree (replace refs are switched off in toolEnv), a NODE_OPTIONS
 * preload or any other control of the consuming process, or swapping the temp
 * allowed_signers copy before ssh-keygen opens it. Only a separate OS user for
 * the store and the verifier closes it.
 *
 * Self-contained (node built-ins only) so it can be byte-copied into the
 * forge-codex persona package and the 4ge vendor mirror; it always reads the
 * `operator-signers` file that sits next to the copy that is running.
 */

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const NAMESPACE = 'aisle-broker';
const STATEMENT_VERSION = 'aisle-broker-approval-v1';
const SIGNERS_BASENAME = 'operator-signers';
const SIGNERS_FILE = path.join(__dirname, SIGNERS_BASENAME);
// Packaged copies have no Git history. Rotating the shipped policy requires
// updating this pin in the same reviewed revision and rebuilding the copies.
const PACKAGED_SIGNERS_SHA256 = 'fd52db0d231232dd247001925ec8b555fb8f24d3da14ea4b5876bf6f4a5cd447';
const MAX_SIGNERS_BYTES = 16 * 1024;
const MAX_SIGNATURE_BYTES = 8 * 1024;
const MAX_PRINCIPALS = 8;
const TOOL_TIMEOUT_MS = 15 * 1000;
const SIGN_TIMEOUT_MS = 180 * 1000; // the operator answers a prompt while this waits
const SIGNATURE_RE = /^-----BEGIN SSH SIGNATURE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END SSH SIGNATURE-----\r?\n?$/;
const KEY_RE = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}$/;

// One fixed location per tool and platform. Never PATH (see header).
const TOOL_PATHS = {
  posix: { 'ssh-keygen': '/usr/bin/ssh-keygen', git: '/usr/bin/git' },
  win32: {
    'ssh-keygen': 'C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe',
    git: 'C:\\Program Files\\Git\\cmd\\git.exe',
  },
};

function resolveTool(name, platform = process.platform) {
  const table = platform === 'win32' ? TOOL_PATHS.win32 : TOOL_PATHS.posix;
  const candidate = table[name];
  if (!candidate) return null;
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/** Fixed environment for verifier children: nothing inherited from the caller. */
function toolEnv(home) {
  const base = process.platform === 'win32'
    ? { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' }
    : { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
  return {
    ...base,
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', // a replace ref never stands in for the committed signers file
  };
}

function makeWorkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aisle-operator-sig-'));
  return { dir, env: toolEnv(dir) };
}

function removeWorkDir(work) {
  try {
    fs.rmSync(work.dir, { recursive: true, force: true });
  } catch {
    // best effort; the directory holds only public data
  }
}

/**
 * The exact bytes the operator signs and consume verifies: every record field
 * a consumer relies on, in a fixed order.
 */
function approvalStatement(record) {
  const r = record || {};
  const field = (v) => (v === undefined ? null : v);
  return `${JSON.stringify({
    v: STATEMENT_VERSION,
    token_id: field(r.token_id),
    action_class: field(r.action_class),
    targets: field(r.targets),
    artifact_paths: field(r.artifact_paths),
    bindings_digest: field(r.bindings_digest),
    digest_prefix: field(r.digest_prefix),
    nonce_sha256: field(r.nonce_sha256),
    minted_at: field(r.minted_at),
    ttl_ms: field(r.ttl_ms),
    expires_at: field(r.expires_at),
    requestor: field(r.requestor),
  })}\n`;
}

/** allowed_signers entries: [{principals: [..], key: '<type> <base64>'}]. */
function parseSigners(bytes) {
  const entries = [];
  for (const raw of String(bytes).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const keyMatch = line.match(/(?:^|\s)((?:ssh-|ecdsa-|sk-)[^\s]+ [A-Za-z0-9+/]+={0,3})(?:\s|$)/);
    if (!keyMatch || !KEY_RE.test(keyMatch[1])) continue;
    const principals = line.split(/\s+/)[0].split(',')
      .filter((p) => p && !/[*?!"]/.test(p));
    if (principals.length) entries.push({ principals, key: keyMatch[1] });
  }
  return entries;
}

// A repository check that fails is not evidence of a non-Git package. Allow
// the digest fallback only if there is no checkout metadata on the path.
function isOutsideCheckout(dir) {
  for (;;) {
    try {
      fs.lstatSync(path.join(dir, '.git'));
      return false;
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

/**
 * Require the pinned signers file to match HEAD in a checkout or the shipped
 * digest in a non-Git package. Returns {ok:true, bytes} or {ok:false, reason}.
 * opts.signersFile / opts.requireCommitted exist for tests; live callers pass
 * neither.
 */
function loadPinnedSigners(opts, work) {
  const file = (opts && opts.signersFile) || SIGNERS_FILE;
  let disk;
  try {
    disk = fs.readFileSync(file);
  } catch {
    return { ok: false, reason: 'operator-signers-unreadable' };
  }
  if (disk.length === 0 || disk.length > MAX_SIGNERS_BYTES || parseSigners(disk).length === 0) {
    return { ok: false, reason: 'operator-signers-invalid' };
  }
  if (!opts || opts.requireCommitted !== false) {
    if (file === SIGNERS_FILE && isOutsideCheckout(path.dirname(file))) {
      return createHash('sha256').update(disk).digest('hex') === PACKAGED_SIGNERS_SHA256
        ? { ok: true, bytes: disk }
        : { ok: false, reason: 'operator-signers-uncommitted' };
    }
    const git = resolveTool('git');
    if (!git) return { ok: false, reason: 'operator-signature-verifier-unavailable' };
    let committed;
    try {
      committed = execFileSync(
        git,
        // -c beats a repo's core.useReplaceRefs, which before git 2.42 could
        // undo GIT_NO_REPLACE_OBJECTS (r3 review P2-c).
        ['-c', 'core.useReplaceRefs=false', '-C', path.dirname(file), 'cat-file', 'blob', `HEAD:./${path.basename(file)}`],
        {
          cwd: work.dir, env: work.env, stdio: ['ignore', 'pipe', 'ignore'],
          timeout: TOOL_TIMEOUT_MS, maxBuffer: MAX_SIGNERS_BYTES * 2, windowsHide: true,
        },
      );
    } catch {
      return { ok: false, reason: 'operator-signers-uncommitted' };
    }
    if (!Buffer.from(committed).equals(disk)) return { ok: false, reason: 'operator-signers-uncommitted' };
  }
  return { ok: true, bytes: disk };
}

/**
 * Verify record.operator_signature against the pinned signers. Fail closed.
 * @returns {{ok: true, principal: string} | {ok: false, reason: string}}
 */
function verifyApproval(record, opts = {}) {
  const signature = record ? record.operator_signature : undefined;
  if (signature === undefined || signature === null || signature === '') {
    return { ok: false, reason: 'operator-signature-missing' };
  }
  if (typeof signature !== 'string'
    || Buffer.byteLength(signature, 'utf8') > MAX_SIGNATURE_BYTES
    || !SIGNATURE_RE.test(signature)) {
    return { ok: false, reason: 'operator-signature-invalid' };
  }
  const keygen = resolveTool('ssh-keygen');
  if (!keygen) return { ok: false, reason: 'operator-signature-verifier-unavailable' };

  let work;
  try {
    work = makeWorkDir();
  } catch {
    return { ok: false, reason: 'operator-signature-verifier-unavailable' };
  }
  try {
    const signers = loadPinnedSigners(opts, work);
    if (!signers.ok) return signers;
    // Verify against the bytes already checked, never a second read of the file.
    const signersPath = path.join(work.dir, 'allowed_signers');
    const sigPath = path.join(work.dir, 'approval.sig');
    fs.writeFileSync(signersPath, signers.bytes);
    fs.writeFileSync(sigPath, signature);
    const statement = approvalStatement(record);
    const principals = parseSigners(signers.bytes).flatMap((e) => e.principals).slice(0, MAX_PRINCIPALS);
    for (const principal of principals) {
      try {
        execFileSync(
          keygen,
          ['-Y', 'verify', '-f', signersPath, '-I', principal, '-n', NAMESPACE, '-s', sigPath],
          {
            input: statement, cwd: work.dir, env: work.env,
            stdio: ['pipe', 'ignore', 'ignore'], timeout: TOOL_TIMEOUT_MS, windowsHide: true,
          },
        );
        return { ok: true, principal };
      } catch {
        // not this principal; try the next
      }
    }
    return { ok: false, reason: 'operator-signature-invalid' };
  } catch {
    return { ok: false, reason: 'operator-signature-invalid' };
  } finally {
    removeWorkDir(work);
  }
}

// O-P2-5. When true, `show` signs only through a fixed signer: AISLE_BROKER_SIGNER
// when the file and every parent directory are root-owned and not group or
// other writable, else ssh-keygen at its fixed path with the agent; anything
// else is refused (operator-signer-untrusted). Off (the default) keeps the
// operator's current signer, and `show` warns that it is not fixed. Flipping
// it is a one-line commit under an operator pick, together with the signer
// setup; it is deliberately not an env var or a config setting. A fixed
// signer fixes only the program path (run as its checked realpath): its
// environment, agent socket and temp work dir stay same-user reachable.
const REQUIRE_FIXED_SIGNER = false;

// The realpath of `file` when it and every parent directory are root-owned
// and not group or other writable, else null. Callers run the returned path,
// never the one they were given, so a symlink in a directory the user can
// write cannot be repointed between this check and the exec (r3 review P2-a).
function fixedRealpath(file) {
  if (process.platform === 'win32' || typeof file !== 'string' || !path.isAbsolute(file)) return null;
  let real;
  try {
    real = fs.realpathSync(file);
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  let current = real;
  for (;;) {
    let st;
    try {
      st = fs.statSync(current);
    } catch {
      return null;
    }
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) return null;
    const parent = path.dirname(current);
    if (parent === current) return real;
    current = parent;
  }
}

/**
 * Which program `show` signs with. Strict (REQUIRE_FIXED_SIGNER; tests pass
 * opts.requireFixedSigner): a fixed signer or a refusal. Default: opts.signer,
 * else AISLE_BROKER_SIGNER, else the GLOBAL git gpg.ssh.program (never
 * repo-local config), else ssh-keygen; `fixed` says whether that program is
 * fixed; a fixed program is returned as its checked realpath. None of this
 * reaches consume, which verifies against the pinned file.
 * @returns {{ok: true, program: string, fixed: boolean} | {ok: false, reason: string}}
 */
function resolveSigner(opts = {}) {
  const strict = typeof opts.requireFixedSigner === 'boolean' ? opts.requireFixedSigner : REQUIRE_FIXED_SIGNER;
  const requested = opts.signer || process.env.AISLE_BROKER_SIGNER || null;
  if (strict) {
    const real = fixedRealpath(requested || resolveTool('ssh-keygen'));
    return real
      ? { ok: true, program: real, fixed: true }
      : { ok: false, reason: 'operator-signer-untrusted' };
  }
  const program = requested || globalSshProgram() || resolveTool('ssh-keygen');
  if (!program) return { ok: false, reason: 'signer-unavailable' };
  const real = fixedRealpath(program);
  return real ? { ok: true, program: real, fixed: true } : { ok: true, program, fixed: false };
}

/**
 * Operator side (aisle-broker show): sign the approval statement with the
 * program resolveSigner picks. Key: AISLE_BROKER_SIGNING_KEY (a key file),
 * else the first pinned public key, used through the signer's agent (-U), the
 * way git signs with a literal key. Neither choice can weaken consume, which
 * verifies against the pinned file only; a signer that is not fixed can still
 * choose WHAT the operator's key signs, which is why `show` warns about it.
 * A fixed signer fixes only the program path: it still runs with the caller's
 * environment and agent socket, on a statement in a temp dir the same user
 * can write (the stated same-user residual).
 * @returns {{ok: true, signature: string, fixed: boolean} | {ok: false, reason: string}}
 */
function signApproval(record, opts = {}) {
  let work;
  try {
    work = makeWorkDir();
  } catch {
    return { ok: false, reason: 'signer-unavailable' };
  }
  try {
    const signers = loadPinnedSigners({ ...opts, requireCommitted: false }, work);
    if (!signers.ok) return signers;
    const resolved = resolveSigner(opts);
    if (!resolved.ok) return resolved;
    const signer = resolved.program;
    const keyArgs = [];
    const keyFile = opts.signingKey || process.env.AISLE_BROKER_SIGNING_KEY;
    if (keyFile) {
      keyArgs.push('-f', keyFile);
    } else {
      const pub = path.join(work.dir, 'operator-key.pub');
      fs.writeFileSync(pub, `${parseSigners(signers.bytes)[0].key}\n`);
      keyArgs.push('-f', pub, '-U');
    }
    const dataPath = path.join(work.dir, 'approval');
    fs.writeFileSync(dataPath, approvalStatement(record));
    try {
      execFileSync(signer, ['-Y', 'sign', '-n', NAMESPACE, ...keyArgs, dataPath], {
        cwd: work.dir, stdio: ['ignore', 'ignore', 'inherit'], timeout: SIGN_TIMEOUT_MS, windowsHide: true,
      });
    } catch {
      return { ok: false, reason: 'signer-failed' };
    }
    let signature;
    try {
      signature = fs.readFileSync(`${dataPath}.sig`, 'utf8');
    } catch {
      return { ok: false, reason: 'signer-failed' };
    }
    if (!SIGNATURE_RE.test(signature)) return { ok: false, reason: 'signer-failed' };
    return { ok: true, signature, fixed: resolved.fixed };
  } finally {
    removeWorkDir(work);
  }
}

// The operator's GLOBAL git signer only: repo-local .git/config is the
// requester's to write (O-P2-5). --includes follows the operator's include
// files, which git skips when a scope flag is given (r3 review P2-b); running
// outside any repo keeps includeIf gitdir/onbranch from matching a requester's repo.
function globalSshProgram() {
  const git = resolveTool('git');
  if (!git) return null;
  try {
    // Keep legitimate global config and includes, but resolve HOME from the
    // OS account, not from the caller. No inherited GIT_CONFIG_* or XDG paths.
    const operatorHome = os.userInfo().homedir;
    if (!path.isAbsolute(operatorHome)) return null;
    const env = toolEnv(operatorHome);
    delete env.GIT_CONFIG_GLOBAL;
    const out = execFileSync(git, ['config', '--global', '--includes', '--get', 'gpg.ssh.program'], {
      cwd: path.parse(operatorHome).root, env,
      stdio: ['ignore', 'pipe', 'ignore'], timeout: TOOL_TIMEOUT_MS, windowsHide: true,
    }).toString().trim();
    return out || null;
  } catch {
    return null;
  }
}

module.exports = {
  NAMESPACE,
  STATEMENT_VERSION,
  SIGNERS_FILE,
  REQUIRE_FIXED_SIGNER,
  resolveSigner,
  approvalStatement,
  parseSigners,
  verifyApproval,
  signApproval,
  _resolveTool: resolveTool,
  _TOOL_PATHS: TOOL_PATHS,
};
