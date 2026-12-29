'use strict';
// Per-session render cache for `hud-engine.cjs --mode=statusline`.
//
// Claude Code polls the statusline every 2 s in every live session. A full
// render requires ~25 modules and reads OS state from the Windows drive mount (drvfs, 9p),
// which piles up as D-state processes when a dozen sessions poll at once.
// This cache lets an idle session answer from one small file on os.tmpdir()
// (WSL ext4) and exit before any of that work.
//
// Key: session_id (one file per session). A hit also needs a matching
// fingerprint of the inputs that change the output (the stdin JSON minus its
// wall-clock duration counters, the transcript's mtime and size, argv and the
// project-dir env) and an entry younger than CACHE_TTL_MS. Anything missing,
// corrupt or unreadable is a miss, and the caller renders in full.
//
// A busy session changes its transcript and token counters on every tool call,
// so its fingerprint misses almost every poll. Two rules bound its renders
// (operator pick 2026-10-29, option 1):
// - Hold: a frame younger than MIN_RENDER_MS is served even when stdin or the
//   transcript changed, as long as argv and the env (width, color) match.
// - Single flight: one full render per session at a time. A poll that misses
//   while another render for its session holds the lock serves the last frame.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Longest a cached frame is reused while the inputs stay the same (before
// deterministic per-session jitter). Disk-backed state that is not in the
// fingerprint (companion messages, board, reactive events, git) can lag by
// at most CACHE_TTL_MS + CACHE_JITTER_MAX_MS.
const CACHE_TTL_MS = 60000;
// Shortest gap between two full renders of one session while argv and env are
// unchanged: the ⊥ count, ◈ %, cost and reactive rows can lag by this much.
const MIN_RENDER_MS = 15000;
// Upper bound of deterministic positive per-session TTL jitter to spread
// idle expirations across parallel sessions and avoid synchronized stampedes.
const CACHE_JITTER_MAX_MS = 10000;
// A render lock older than this is abandoned (its process hung or died).
const LOCK_STALE_MS = 15000;
// Oldest frame served while another render for the session is in flight.
const STALE_FRAME_MAX_MS = 120000;
// Maximum TTL for cached frames carrying transient boot/alert banners (e.g. the
// 12s `⚡ OS BOOT` boot-pulse or active anomaly/reactive alert rows) so they
// clear on time instead of sticking for 60-70s (idle) or 15s (busy).
const TRANSIENT_BANNER_TTL_MS = 4000;
// Upper clamp for env-configured cache/render/jitter intervals (1 hour).
const MAX_INTERVAL_MS = 3600000;
// v2: entries carry `xfp`, the fingerprint of argv and env alone.
const CACHE_VERSION = 2;

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const TRANSIENT_BANNER_RE = /(?:\bOS BOOT\b|^[ \t]*anomaly (?:critical|signal|flash) |^[ \t]*reactive \S+ \S+ ago\b)/m;

function hasTransientBanner(output) {
  if (typeof output !== 'string' || !output) return false;
  const plain = output.indexOf('\x1b') === -1 ? output : output.replace(ANSI_RE, '');
  return TRANSIENT_BANNER_RE.test(plain);
}

function hasEnvValue(env, key) {
  if (!env || typeof env !== 'object') return false;
  const raw = env[key];
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'string' && !raw.trim()) return false;
  return true;
}

function parseEnvMs(env, key, fallback) {
  if (!env || typeof env !== 'object') return fallback;
  const raw = env[key];
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) return fallback;
    return raw === 0 ? 0 : Math.min(MAX_INTERVAL_MS, raw);
  }
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return Math.min(MAX_INTERVAL_MS, parsed);
}

function resolveEnv(opts) {
  return opts && typeof opts === 'object' && opts.env && typeof opts.env === 'object'
    ? opts.env
    : process.env;
}

function resolveTtlMs(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.ttlMs === 'number' && Number.isFinite(o.ttlMs) && o.ttlMs >= 0) {
    return o.ttlMs === 0 ? 0 : o.ttlMs;
  }
  return parseEnvMs(resolveEnv(o), 'FORGE_HUD_CACHE_TTL_MS', CACHE_TTL_MS);
}

function resolveMinRenderMs(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.minRenderMs === 'number' && Number.isFinite(o.minRenderMs) && o.minRenderMs >= 0) {
    return o.minRenderMs === 0 ? 0 : o.minRenderMs;
  }
  return parseEnvMs(resolveEnv(o), 'FORGE_HUD_MIN_RENDER_MS', MIN_RENDER_MS);
}

function resolveJitterMaxMs(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.jitterMs === 'number' && Number.isFinite(o.jitterMs) && o.jitterMs >= 0) {
    return o.jitterMs === 0 ? 0 : o.jitterMs;
  }
  const env = resolveEnv(o);
  if (hasEnvValue(env, 'FORGE_HUD_CACHE_JITTER_MS')) {
    return parseEnvMs(env, 'FORGE_HUD_CACHE_JITTER_MS', CACHE_JITTER_MAX_MS);
  }
  return parseEnvMs(env, 'FORGE_HUD_JITTER_MS', CACHE_JITTER_MAX_MS);
}

// Deterministic positive per-session jitter in [0, jitterMaxMs).
function sessionJitterMs(sessionId, jitterMaxMs = CACHE_JITTER_MAX_MS) {
  if (typeof sessionId !== 'string' || !sessionId) return 0;
  if (typeof jitterMaxMs !== 'number' || !Number.isFinite(jitterMaxMs) || jitterMaxMs <= 0) return 0;
  const bound = Math.floor(jitterMaxMs);
  if (bound <= 0) return 0;
  const digest = crypto.createHash('sha256').update(sessionId).digest();
  return digest.readUInt32BE(0) % bound;
}

function effectiveTtlMs(sessionId, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let ttl;
  if (typeof o.ttlMs === 'number' && Number.isFinite(o.ttlMs) && o.ttlMs >= 0) {
    const base = o.ttlMs === 0 ? 0 : o.ttlMs;
    const jitter = typeof o.jitterMs === 'number' ? sessionJitterMs(sessionId, o.jitterMs) : 0;
    ttl = base + jitter;
  } else {
    ttl = resolveTtlMs(o) + sessionJitterMs(sessionId, resolveJitterMaxMs(o));
  }
  if (hasTransientBanner(o.output)) {
    ttl = Math.min(ttl, TRANSIENT_BANNER_TTL_MS);
  }
  return ttl;
}

function defaultCacheDir() {
  return path.join(os.tmpdir(), '4ge-hud-statusline-cache');
}

function safeSessionName(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  return safe || null;
}

function cacheFileFor(sessionId, dir) {
  const safe = safeSessionName(sessionId);
  return safe ? path.join(dir || defaultCacheDir(), `${safe}.json`) : null;
}

function lockFileFor(sessionId, dir) {
  const safe = safeSessionName(sessionId);
  return safe ? path.join(dir || defaultCacheDir(), `${safe}.lock`) : null;
}

// Stdin fields that tick every poll without changing anything the statusline
// draws at minute resolution. Dropped from the fingerprint so an idle session
// can hit.
function stripVolatile(stdin) {
  const copy = Object.assign({}, stdin);
  if (copy.cost && typeof copy.cost === 'object') {
    const cost = Object.assign({}, copy.cost);
    delete cost.total_duration_ms;
    delete cost.total_api_duration_ms;
    copy.cost = cost;
  }
  return copy;
}

function transcriptStamp(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  try {
    const st = fs.statSync(transcriptPath);
    return [st.mtimeMs, st.size];
  } catch {
    return 'missing';
  }
}

function computeFingerprint(stdin, extra) {
  const parts = {
    stdin: stripVolatile(stdin),
    transcript: transcriptStamp(stdin.transcript_path),
    extra: extra || null,
  };
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

function extraFingerprint(extra) {
  return crypto.createHash('sha1').update(JSON.stringify(extra || null)).digest('hex');
}

function parseStdin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// This session's entry with its age, or null when absent, corrupt, from
// another session, empty or dated in the future.
function readEntry(stdin, opts) {
  if (!stdin || typeof stdin !== 'object') return null;
  const file = cacheFileFor(stdin.session_id, opts.dir);
  if (!file) return null;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!entry || entry.v !== CACHE_VERSION) return null;
  if (entry.sid !== stdin.session_id) return null;
  if (typeof entry.out !== 'string' || !entry.out) return null;
  if (typeof entry.at !== 'number' || now - entry.at < 0) return null;
  return { entry, age: now - entry.at };
}

// Returns the cached output string on a hit, otherwise null.
function lookup(stdin, opts = {}) {
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const found = readEntry(stdin, o);
    if (!found) return null;
    const { entry, age } = found;
    let ttl = effectiveTtlMs(stdin.session_id, o);
    if (hasTransientBanner(entry.out)) {
      ttl = Math.min(ttl, TRANSIENT_BANNER_TTL_MS);
    }
    if (age >= ttl) return null;
    const minRender = resolveMinRenderMs(o);
    if (age < minRender && entry.xfp === extraFingerprint(o.extra)) return entry.out;
    if (entry.fp !== computeFingerprint(stdin, o.extra)) return null;
    return entry.out;
  } catch {
    return null;
  }
}

// The last frame for this session regardless of its inputs, for a poll that
// finds another render in flight. Argv and env must still match, and the frame
// must be younger than STALE_FRAME_MAX_MS.
function lookupStale(stdin, opts = {}) {
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const found = readEntry(stdin, o);
    if (!found) return null;
    const maxAge = typeof o.maxAgeMs === 'number' && Number.isFinite(o.maxAgeMs) && o.maxAgeMs >= 0
      ? o.maxAgeMs
      : STALE_FRAME_MAX_MS;
    if (found.age >= maxAge) return null;
    if (found.entry.xfp !== extraFingerprint(o.extra)) return null;
    return found.entry.out;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!err && err.code === 'EPERM';
  }
}

// Takes this session's render lock. Returns { release() } when this process
// may render, or null when a live render for the session already holds it.
// Any filesystem failure returns a no-op lock, so a broken tmp dir never stops
// a render. Best effort: two processes that both find the same stale lock can
// both render once.
function acquireRender(stdin, opts = {}) {
  const noop = { release() {} };
  try {
    if (!stdin || typeof stdin !== 'object') return noop;
    const dir = opts.dir || defaultCacheDir();
    const file = lockFileFor(stdin.session_id, dir);
    if (!file) return noop;
    fs.mkdirSync(dir, { recursive: true });
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const pid = typeof opts.pid === 'number' ? opts.pid : process.pid;
    const token = crypto.randomBytes(6).toString('hex');
    const body = JSON.stringify({ pid, at: now, token });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, body, { flag: 'wx' });
        let released = false;
        return {
          release() {
            if (released) return;
            released = true;
            try {
              const held = JSON.parse(fs.readFileSync(file, 'utf8'));
              if (held && held.token === token) fs.unlinkSync(file);
            } catch { /* already gone or taken over */ }
          },
        };
      } catch (err) {
        if (!err || err.code !== 'EEXIST') return noop;
      }
      let held = null;
      try { held = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { held = null; }
      const live = held && typeof held.at === 'number'
        && now - held.at >= 0 && now - held.at < LOCK_STALE_MS
        && (opts.isAlive || pidAlive)(held.pid);
      if (live) return null;
      try { fs.unlinkSync(file); } catch { /* another process took it over */ }
    }
    return noop;
  } catch {
    return noop;
  }
}

// Best-effort atomic write: temp file in the same directory, then rename.
function store(stdin, output, opts = {}) {
  try {
    if (!stdin || typeof stdin !== 'object') return false;
    if (typeof output !== 'string' || !output) return false;
    const dir = opts.dir || defaultCacheDir();
    const file = cacheFileFor(stdin.session_id, dir);
    if (!file) return false;
    fs.mkdirSync(dir, { recursive: true });
    const entry = {
      v: CACHE_VERSION,
      sid: stdin.session_id,
      at: typeof opts.now === 'number' ? opts.now : Date.now(),
      fp: computeFingerprint(stdin, opts.extra),
      xfp: extraFingerprint(opts.extra),
      out: output,
    };
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry));
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  CACHE_TTL_MS,
  MIN_RENDER_MS,
  CACHE_JITTER_MAX_MS,
  LOCK_STALE_MS,
  STALE_FRAME_MAX_MS,
  TRANSIENT_BANNER_TTL_MS,
  CACHE_VERSION,
  defaultCacheDir,
  cacheFileFor,
  lockFileFor,
  hasTransientBanner,
  resolveTtlMs,
  resolveMinRenderMs,
  resolveJitterMaxMs,
  sessionJitterMs,
  effectiveTtlMs,
  computeFingerprint,
  parseStdin,
  lookup,
  lookupStale,
  acquireRender,
  store,
};
