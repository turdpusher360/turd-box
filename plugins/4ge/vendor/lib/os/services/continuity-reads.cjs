// @ts-check
'use strict';

/**
 * continuity-reads.cjs — who read which continuity file, and what it looked like
 * (spec DOC-OPS-081 C2; register: continuity-overwrite-gate).
 *
 * Miss 2 (upstream, 2026-10-22): a lead used Write over the Codex upstream pickup without
 * reading it. The guard needs a record of reads that survives across hook
 * processes, so this module owns one: _runs/os/continuity-reads.json, keyed by the
 * real, lower-cased path (the repo sits on a case-insensitive mount), holding one
 * record per session { ts, mtimeMs, size }. The stat is recorded at read time so the
 * write guard can tell "read it, unchanged since" from "read it, then Codex or the
 * Windows app rewrote it" (spec DFE SPEC-04): only the first allows a Write.
 *
 * r4 (Codex deep review H-001, E-1, L-001): a record is a RECEIPT of a completed
 * operation, never a prediction. The PostToolUse hook continuity-record.cjs writes
 * every record (a whole-file Read, a Bash command that read the file, and this
 * session's own completed Write or Edit, all recorded from the stat AFTER the tool
 * ran), so a denied or failed call leaves no record and a same-size foreign rewrite
 * is caught by its mtime. The old size-only `written` records are read as unread.
 *
 * The store lives in the MAIN checkout (storeRootFor: the hook's own repo root,
 * following a worktree's .git file to the common dir), not the event cwd, which a
 * Bash `cd` moves and a worktree lacks (Sonnet r1 P1-3, P2-d). A cwd outside the
 * repo (tests, another project) keeps its own store.
 *
 * Writer: continuity-record.cjs (PostToolUse Read|Write|Edit|Bash). A Bash command
 * counts when a simple command whose verb reads files (cat, sed, head, tail, less,
 * more, bat, awk) names the file as an argument, not as a redirect target; quoted
 * text, heredoc bodies and comments are data and never count (Codex H-002).
 * Reader: pre-write-check.cjs. The economy read cache is untouched (spec DFE
 * SPEC-03). Every store update runs under a short lock (wx lock file, bounded
 * wait) and lands by tmp + rename; a corrupt store reads as empty; an update that
 * cannot take the lock is dropped, never written unlocked (L-001).
 */

const fs = require('node:fs');
const path = require('node:path');

const STORE_REL = path.join('_runs', 'os', 'continuity-reads.json');
const RECORD_TTL_MS = 14 * 24 * 3600e3;
const CONTINUITY_NAME = /^(handoff-[^/]*\.md|[^/]*pickup[^/]*\.md)$/i;
const CODEX_CHANNEL_NAME = /^(from-lead|to-lead|status)\.md$/i;
// A Bash command counts as a read only inside a simple command whose verb reads the
// file (Sonnet r2 P2-A: `ls -l <pickup> | head` names a reader verb but reads nothing).
const READER_VERBS = new Set(['cat', 'sed', 'head', 'tail', 'less', 'more', 'bat', 'awk']);
/** Reader verbs that an in-place flag turns into writers (Sonnet r4 P2-2): `sed -i[SUF]`, `-ni`, `--in-place`; `awk -i inplace`. */
const IN_PLACE_VERBS = new Set(['sed', 'awk', 'gawk']);
const IN_PLACE_FLAG = /^(?:-[A-Za-z]*i|--in-place|--include)/;
const COMMAND_PREFIX = new Set(['sudo', 'command', 'builtin', 'exec', 'time', 'nice', 'nohup', 'env']);
const CONTINUITY_PATH_TOKEN = /^(?:[A-Za-z]:)?[^|;&<>()]*_runs\/[^|;&<>()]*\.md$/i;
const MAX_COMMAND_CHARS = 65536;
const LOCK_WAIT_MS = 5;
const LOCK_TRIES = 16;
const LOCK_STALE_MS = 2000;

/**
 * A continuity file: HANDOFF-*.md or *PICKUP*.md anywhere under _runs, or a Codex
 * channel file (FROM-LEAD.md, TO-LEAD.md, STATUS.md) under a codex/ directory in _runs.
 * Trailing dots and spaces and an NTFS stream suffix are dropped first, as Windows
 * writes the name (Sonnet r1 P3).
 * @param {string} p any spelling; `\` and case are normalized
 */
function isContinuityPath(p) {
  let s = String(p || '').replace(/\\/g, '/').toLowerCase();
  const slash = s.lastIndexOf('/');
  const colon = s.indexOf(':', Math.max(slash + 1, /^[a-z]:/.test(s) ? 2 : 0));
  if (colon >= 0) s = s.slice(0, colon);
  s = s.replace(/[. ]+$/, '');
  const i = s.lastIndexOf('/_runs/');
  const rel = i >= 0 ? s.slice(i + 7) : (s.startsWith('_runs/') ? s.slice(6) : null);
  if (rel === null) return false;
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  if (CODEX_CHANNEL_NAME.test(base)) return /(^|\/)codex\//.test(rel);
  return CONTINUITY_NAME.test(base);
}

/**
 * The main checkout's root for a directory inside a checkout: walks up to the
 * nearest `.git`; a `.git` FILE (a linked worktree) is followed through its
 * `commondir` to the main checkout. Falls back to the start directory.
 * @param {string} start
 * @returns {string}
 */
function mainCheckoutRoot(start) {
  const from = path.resolve(start || process.cwd());
  let dir = from;
  for (let i = 0; i < 64; i++) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(dotGit); } catch { st = null; }
    if (st) {
      if (st.isDirectory()) return dir;
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (m) {
          const gitdir = path.resolve(dir, m[1]);
          const common = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
          if (common) return path.dirname(path.resolve(gitdir, common));
        }
      } catch { /* an unreadable worktree pointer: use this checkout */ }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return from;
}

/** @param {string} child @param {string} parent */
function isUnder(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The store root for an event: the main checkout when the event cwd lies inside this
 * hook's checkout (or its main checkout); otherwise the cwd itself.
 * @param {string} cwd the event cwd
 * @param {string} hookRoot the repo root the calling hook lives in
 * @returns {string}
 */
function storeRootFor(cwd, hookRoot) {
  const c = path.resolve(cwd || process.cwd());
  const h = path.resolve(hookRoot || process.cwd());
  const main = mainCheckoutRoot(h);
  return isUnder(c, main) || isUnder(c, h) ? main : c;
}

/** @param {string} root @param {string} filePath */
function keyFor(root, filePath) {
  const abs = path.resolve(root, filePath);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { real = abs; }
  return real.replace(/\\/g, '/').toLowerCase();
}

/** @param {string} root */
function storePath(root) {
  return path.join(root, STORE_REL);
}

/**
 * @param {string} file
 * @returns {{ mtimeMs: number, size: number }|{ error: string }|null} null when absent
 */
function statOf(file) {
  try {
    const s = fs.statSync(file);
    return s.isFile() ? { mtimeMs: s.mtimeMs, size: s.size } : null;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : { error: code || String(err) };
  }
}

/** @param {string} root @returns {Record<string, Record<string, object>>} */
function load(root) {
  try {
    const j = JSON.parse(fs.readFileSync(storePath(root), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

/** @param {string} root @param {object} store */
function save(root, store) {
  const file = storePath(root);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

/** @param {number} ms */
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no-op */ }
}

/**
 * Run fn under `<file>.lock` (bounded wait; a stale lock is removed). When the lock
 * cannot be taken within the tries, the update is NOT run: an error with code
 * ELOCKBUSY is thrown and the caller drops or retries its update (Codex L-001: an
 * unlocked read-modify-write lost records to the holder's rename). Callers with a
 * longer budget (scripts/decide.cjs) pass more tries and a longer wait.
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @param {{ tries?: number, waitMs?: number, staleMs?: number }} [opts]
 * @returns {T}
 */
function withLock(file, fn, opts) {
  const o = opts || {};
  const tries = Number.isInteger(o.tries) && o.tries > 0 ? o.tries : LOCK_TRIES;
  const waitMs = Number.isFinite(o.waitMs) && o.waitMs >= 0 ? o.waitMs : LOCK_WAIT_MS;
  const staleMs = Number.isFinite(o.staleMs) && o.staleMs > 0 ? o.staleMs : LOCK_STALE_MS;
  const lock = `${file}.lock`;
  let fd = -1;
  for (let i = 0; i < tries && fd < 0; i++) {
    try { fd = fs.openSync(lock, 'wx'); break; } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      if (code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.unlinkSync(lock); continue; }
      } catch { /* raced away */ }
      sleepMs(waitMs);
    }
  }
  if (fd < 0) {
    const busy = new Error(`lock busy: ${lock}`);
    // @ts-ignore code is the Node convention for error kinds
    busy.code = 'ELOCKBUSY';
    throw busy;
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

/** Drop session records older than RECORD_TTL_MS and empty entries. @param {object} store @param {number} nowMs */
function prune(store, nowMs) {
  for (const [key, entry] of Object.entries(store)) {
    if (!entry || typeof entry !== 'object') { delete store[key]; continue; }
    for (const [sid, rec] of Object.entries(entry)) {
      const t = rec && typeof rec === 'object' ? Date.parse(rec.ts || '') : NaN;
      if (!Number.isFinite(t) || nowMs - t > RECORD_TTL_MS) delete entry[sid];
    }
    if (Object.keys(entry).length === 0) delete store[key];
  }
}

/**
 * Load, mutate, prune and save the store under the lock. Throws on I/O failure.
 * @param {string} root @param {Date} now @param {(store: object) => void} mutate
 */
function updateStore(root, now, mutate) {
  const file = storePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withLock(file, () => {
    const store = load(root);
    mutate(store);
    prune(store, now.getTime());
    save(root, store);
  });
}

/**
 * Record that `sessionId` read (or wrote; the receipt is the same) `filePath` as it
 * is on disk now. Called from PostToolUse only, after the tool completed. Never throws;
 * false when nothing is on disk, the stat failed or the store lock was busy.
 * @param {string} root store root (storeRootFor)
 * @param {string} filePath
 * @param {string} sessionId
 * @param {{ now?: Date }} [opts]
 * @returns {boolean} true when a record was written
 */
function recordRead(root, filePath, sessionId, opts) {
  try {
    const st = statOf(path.resolve(root, filePath));
    if (!st || 'error' in st) return false; // nothing on disk to have read
    const now = (opts && opts.now) || new Date();
    const key = keyFor(root, filePath);
    updateStore(root, now, (store) => {
      const entry = store[key] && typeof store[key] === 'object' ? store[key] : {};
      entry[sessionId || 'unknown'] = { ts: now.toISOString(), mtimeMs: st.mtimeMs, size: st.size };
      store[key] = entry;
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * This session's record for the file, or null.
 * @param {string} root
 * @param {string} filePath
 * @param {string} sessionId
 */
function findRecord(root, filePath, sessionId) {
  // Same key as recordRead/recordWrite for a missing session id (Sonnet r2 P3-9).
  const sid = sessionId || 'unknown';
  const entry = load(root)[keyFor(root, filePath)];
  const rec = entry && typeof entry === 'object' ? entry[sid] : null;
  return rec && typeof rec === 'object' ? rec : null;
}

/**
 * Whether a Write by `sessionId` may overwrite the file: 'new' (nothing on disk),
 * 'unreadable' (stat failed for a reason other than absence), 'unread' (no record, or
 * only a pre-r4 size-only `written` record), 'changed' (read, but the file differs
 * from the record by mtime or size), or 'ok' (read or written by this session and
 * unchanged since).
 * @param {string} root
 * @param {string} filePath
 * @param {string} sessionId
 * @returns {{ state: 'new'|'unreadable'|'unread'|'changed'|'ok', record: object|null, current: object|null }}
 */
function overwriteState(root, filePath, sessionId) {
  const current = statOf(path.resolve(root, filePath));
  if (!current) return { state: 'new', record: null, current: null };
  if ('error' in current) return { state: 'unreadable', record: null, current };
  const record = findRecord(root, filePath, sessionId);
  // A record with no mtime was a size-only prediction (pre-r4 `written`): not a receipt.
  if (!record || record.written === true || !Number.isFinite(Number(record.mtimeMs))) return { state: 'unread', record: null, current };
  const same = Number(record.mtimeMs) === current.mtimeMs && Number(record.size) === current.size;
  return { state: same ? 'ok' : 'changed', record, current };
}

/**
 * Split a shell command into simple commands, each a list of words, the way the
 * shell would before running them (Codex H-002): single and double quotes, backslash
 * escapes and heredoc bodies wrap DATA, which can neither separate commands nor name a
 * file the command reads; `$(…)` and backticks RUN their contents, so they open a new
 * simple command; `#` at a word start comments out the rest of the line; `<<< word`
 * (a here-string) supplies data, not a file. Quotes are stripped from the words they
 * wrap, so `cat '_runs/x.md'` still names its file. A double-quoted span that holds a
 * command substitution is closed at it and re-opened at the matching `)` or backtick
 * (Sonnet r4 P2-1: without the re-open, the span's closing quote would open one and
 * every later quoted span would read as code). A heredoc body ends at its terminator;
 * only `<<-` strips the terminator's leading tabs (Sonnet r4 P3-2). Linear in the
 * command length.
 * @param {string} text
 * @returns {string[][]} simple commands, each as its words in order
 */
function splitSimpleCommands(text) {
  /** @type {string[][]} */
  const segments = [];
  /** @type {string[]} */
  let tokens = [];
  let word = '';
  let hasWord = false;
  let skipNextWord = false;
  /** @type {string|null} */
  let quote = null;
  /** Per open `(`/`$(`: the quote to resume at its `)` ('"') or null. */
  /** @type {(string|null)[]} */
  const parens = [];
  /** Inside a backtick substitution: the quote to resume at its close ('"') or null; undefined outside one. */
  /** @type {string|null|undefined} */
  let backtick;
  /** @type {{ term: string, dash: boolean }[]} */
  const heredocs = [];
  const n = text.length;
  const endWord = () => {
    if (hasWord) {
      if (skipNextWord) skipNextWord = false;
      else tokens.push(word);
    }
    word = '';
    hasWord = false;
  };
  const endSegment = () => {
    endWord();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null; else word += c;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '"') { quote = null; i++; continue; }
      if (c === '\\' && i + 1 < n) { word += text[i + 1]; i += 2; continue; }
      if (c === '`') { quote = null; backtick = '"'; endSegment(); i++; continue; }
      if (c === '$' && text[i + 1] === '(') { quote = null; parens.push('"'); endSegment(); i += 2; continue; }
      word += c;
      i++;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; hasWord = true; i++; continue; }
    if (c === '\\') {
      if (i + 1 < n && text[i + 1] !== '\n') { word += text[i + 1]; hasWord = true; }
      i += 2;
      continue;
    }
    if (c === '#' && !hasWord) {
      const eol = text.indexOf('\n', i);
      i = eol === -1 ? n : eol;
      continue;
    }
    if (c === '\n') {
      endSegment();
      i++;
      // Every heredoc opened on the line just ended has its body here, in order; each
      // body is data and ends at a line equal to its terminator (leading tabs allowed).
      while (heredocs.length && i < n) {
        const { term, dash } = heredocs.shift();
        for (;;) {
          const eol = text.indexOf('\n', i);
          const line = eol === -1 ? text.slice(i) : text.slice(i, eol);
          i = eol === -1 ? n : eol + 1;
          if ((dash ? line.replace(/^\t+/, '') : line) === term || i >= n) break;
        }
      }
      heredocs.length = 0;
      continue;
    }
    if (c === '|' || c === ';' || c === '&') { endSegment(); i++; continue; }
    if (c === '(') { endSegment(); parens.push(null); i++; continue; }
    if (c === '$' && text[i + 1] === '(') { endSegment(); parens.push(null); i += 2; continue; }
    if (c === ')') {
      endSegment();
      if (parens.pop() === '"') { quote = '"'; hasWord = true; } // back into the quoted span
      i++;
      continue;
    }
    if (c === '`') {
      endSegment();
      if (backtick === undefined) backtick = null; // opens a substitution
      else { if (backtick === '"') { quote = '"'; hasWord = true; } backtick = undefined; } // closes one
      i++;
      continue;
    }
    if (c === '<' && text[i + 1] === '<') {
      endWord();
      if (text[i + 2] === '<') { skipNextWord = true; i += 3; continue; }
      i += 2;
      const dash = text[i] === '-';
      if (dash) i++;
      while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
      let term = '';
      if (text[i] === "'" || text[i] === '"') {
        const q = text[i];
        const close = text.indexOf(q, i + 1);
        term = text.slice(i + 1, close === -1 ? n : close);
        i = close === -1 ? n : close + 1;
      } else {
        while (i < n && !/[\s|;&()<>]/.test(text[i])) { if (text[i] !== '\\') term += text[i]; i++; }
      }
      heredocs.push({ term, dash });
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    word += c;
    hasWord = true;
    i++;
  }
  endSegment();
  return segments;
}

/**
 * Continuity files a Bash command READS, resolved against cwd (deduplicated): the
 * command must use a reader verb, and a path that is a redirect target (`> file`)
 * is not a read. The command is capped at MAX_COMMAND_CHARS before matching.
 * @param {string} command
 * @param {string} cwd
 * @returns {string[]}
 */
function continuityPathsInCommand(command, cwd) {
  const out = [];
  const text = String(command || '').slice(0, MAX_COMMAND_CHARS);
  if (!text.includes('_runs')) return out;
  const seen = new Set();
  // Each segment is one simple command as the shell would run it (splitSimpleCommands).
  // Only a segment whose verb is a reader contributes paths, and only from its words
  // tested with an anchored regex (linear per word, Sonnet r2 P3-10). A redirect target
  // (`> f`, `>f`, `2>f`) is not a read; `< f` is.
  for (const tokens of splitSimpleCommands(text)) {
    let i = 0;
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || COMMAND_PREFIX.has(tokens[i]))) i++;
    const verb = (tokens[i] || '').replace(/^.*[\\/]/, '');
    if (!READER_VERBS.has(verb)) continue;
    const args = tokens.slice(i + 1);
    // An in-place sed/awk edits the file blind; it is a write, never a read (Sonnet r4 P2-2).
    if (IN_PLACE_VERBS.has(verb) && args.some((t) => IN_PLACE_FLAG.test(t))) continue;
    let afterRedirect = false;
    for (const token of args) {
      if (token.includes('>')) { afterRedirect = /^\d*>+$/.test(token); continue; }
      if (afterRedirect) { afterRedirect = false; continue; }
      let raw = token.replace(/^<+/, '');
      const eq = raw.lastIndexOf('=');
      if (eq >= 0 && raw.slice(eq + 1).includes('_runs/')) raw = raw.slice(eq + 1);
      if (!CONTINUITY_PATH_TOKEN.test(raw) || !isContinuityPath(raw)) continue;
      const abs = path.resolve(cwd, raw);
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

module.exports = {
  isContinuityPath, mainCheckoutRoot, storeRootFor, recordRead, findRecord, overwriteState,
  continuityPathsInCommand, splitSimpleCommands, withLock, storePath, keyFor, STORE_REL, RECORD_TTL_MS,
};
