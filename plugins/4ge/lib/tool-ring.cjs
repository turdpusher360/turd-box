'use strict';
/**
 * tool-ring.cjs — Append-and-rotate ring buffer of recent tool events.
 *
 * Stored at `_runs/os/tool-ring.json` (project-local, gitignored).
 * Keeps the last N tool events of every session in the project, each stamped
 * with its session id, for intent detection and session analytics.
 *
 * Location decision (S303 C7): kept at `_runs/os/` rather than
 * `CLAUDE_PLUGIN_DATA` because (a) tool ring is per-project activity
 * matching `_runs/` semantic, (b) repo hooks (e.g. .claude/hooks/) do
 * not auto-receive `CLAUDE_PLUGIN_DATA` env var — same constraint that
 * drove S302 d7bb876 to move session-history.json out of PLUGIN_DATA,
 * (c) PLUGIN_DATA is reserved for cross-project state (badges, telemetry,
 * checkpoint buddy) — different category from per-session activity.
 *
 * Storage format: JSONL — one JSON object per line.
 *
 * Race-condition fix: each append is a single `appendFileSync` call,
 * which is atomic at the OS level (O_APPEND). Concurrent PostToolUse
 * hooks writing simultaneously each get their line written without
 * clobbering each other.
 *
 * Capacity enforcement: after every append, if the file has more than
 * `capacity` entries, it is rewritten to exactly the last `capacity`
 * entries via an atomic tmp/rename. This preserves the same behavioural
 * contract as the old JSON read-modify-write approach.
 *
 * Disk-bloat optimization: skip the rewrite check when the file has
 * grown beyond TRIM_THRESHOLD (capacity × TRIM_FACTOR = 600 lines) but
 * is still within TRIM_SKIP_BELOW. In practice the check fires on every
 * append that pushes past capacity (i.e. on the 121st append and every
 * few appends thereafter), keeping file size tightly bounded.
 *
 * Old JSON-array format (single-line `[{...}]`): treated as corrupt
 * and dropped on first read. The ring is ephemeral — no migration.
 *
 * All functions are fail-safe — never throw, always return sensibly
 * on I/O failure (empty array / no-op write).
 */

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('./atomic-write.cjs');

// The ring is stored on disk, so a command and an output preview are redacted
// before they are cut. A copy of this file without the
// redactor beside it stores a fixed marker in their place, never the raw text.
const REDACTOR_UNAVAILABLE = '[redactor-unavailable]';
let redactBounded = null;
try { ({ redactBounded } = require('./redact-text.cjs')); } catch { /* marker below */ }

function storedText(value, max) {
  if (typeof redactBounded !== 'function') return REDACTOR_UNAVAILABLE;
  try { return redactBounded(value, max); } catch { return REDACTOR_UNAVAILABLE; }
}

// DEFAULT_CAPACITY is the read window: the last N entries a reader sees (its own
// when it passes a session id). Every session in a project appends to this one
// file, so the file keeps FILE_CAPACITY entries, room for about four sessions'
// windows. Measured on drvfs 2026-10-29: an append costs ~26ms at 30 entries and
// ~30ms at 120.
const DEFAULT_CAPACITY = 30;
const FILE_CAPACITY = 120;
const TRIM_FACTOR = 5;
const RING_FILENAME = 'tool-ring.json';

function ringPath(stateDir) {
  return path.join(stateDir || path.join(process.cwd(), '_runs', 'os'), RING_FILENAME);
}

/**
 * Parse raw JSONL file content into an array of objects.
 * Malformed lines (non-JSON or non-object) are silently skipped.
 * Lines that look like a JSON array (`[...`) are treated as corrupt
 * (old JSON-array storage format — migration policy: drop and move on).
 */
function parseJsonl(raw) {
  const lines = raw.split('\n');
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[')) continue; // old format — drop
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        entries.push(obj);
      }
    } catch {
      // Malformed line — skip
    }
  }
  return entries;
}

// opts.sessionId keeps only that session's entries (id-less entries excluded)
// before the window is applied; no id reads the whole ring, as before.
function readRing(stateDir, capacity, opts = {}) {
  try {
    const p = ringPath(stateDir);
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, 'utf8');
    let entries = parseJsonl(raw);
    const sessionId = opts && opts.sessionId;
    if (sessionId) entries = entries.filter(e => e.sessionId === sessionId);
    const limit = capacity || DEFAULT_CAPACITY;
    return entries.length > limit ? entries.slice(-limit) : entries;
  } catch {
    return [];
  }
}

/**
 * Rewrite the file to only the last `capacity` entries.
 * Delegates to writeFileAtomic (tmp+rename with EPERM retry + fallback).
 */
function trimFile(p, entries, capacity) {
  const trimmed = entries.slice(-capacity);
  writeFileAtomic(p, trimmed.map(e => JSON.stringify(e)).join('\n') + '\n');
}

function appendTool(entry, opts = {}) {
  try {
    const stateDir = opts.stateDir || path.join(process.cwd(), '_runs', 'os');
    const capacity = opts.capacity || FILE_CAPACITY;
    const trimThreshold = capacity * TRIM_FACTOR;

    if (!fs.existsSync(stateDir)) {
      try { fs.mkdirSync(stateDir, { recursive: true }); } catch { /* best-effort */ }
    }

    const normalized = normalizeEntry(entry);
    if (!normalized) return;

    const p = ringPath(stateDir);

    // Atomic single-syscall append — no read-modify-write race
    fs.appendFileSync(p, JSON.stringify(normalized) + '\n', 'utf8');

    // Capacity enforcement: rewrite when file exceeds capacity entries.
    // Skip the read+rewrite when file is still small (< trimThreshold lines)
    // AND within the first `capacity` entries — fast path for the common case.
    try {
      const raw = fs.readFileSync(p, 'utf8');
      const nonEmpty = raw.split('\n').filter(l => l.trim());
      // Trim whenever over capacity OR when bloat threshold is hit
      if (nonEmpty.length > capacity) {
        const entries = parseJsonl(raw);
        trimFile(p, entries, capacity);
      } else if (nonEmpty.length > trimThreshold) {
        // Defensive: trimThreshold > capacity, so this branch is unreachable
        // in normal operation, but keeps the file bounded if capacity is 0.
        const entries = parseJsonl(raw);
        trimFile(p, entries, capacity);
      }
    } catch {
      // Best-effort trim check
    }
  } catch {
    // Ring buffer is best-effort — no-op on failure
  }
}

// Extract text from PostToolUse `tool_response` (untyped, varies by tool) for a searchable
// string for the ring's output preview. Harness field is `tool_response` (schema:
// coreSchemas.ts z.unknown()), NOT `tool_result`. Reading the wrong field blinded
// the ring's output capture and anomaly-flagger's output-pattern error detection.
// Verified S392 against harness-intel/playbook/architecture-map.md:345.
function coerceToolOutput(toolResponse) {
  if (toolResponse == null) return '';
  if (typeof toolResponse === 'string') return toolResponse;
  if (typeof toolResponse === 'object') {
    // Extract genuine output text only; metadata-only objects (e.g. Write/Edit
    // {filePath,success}) return '' rather than their JSON, so the ring's output
    // preview stays clean and anomaly-flagger's pattern checks don't match
    // stringified metadata (S392 adversarial-verify P3).
    const cand = [toolResponse.stdout, toolResponse.stderr, toolResponse.output, toolResponse.content]
      .filter(v => typeof v === 'string' && v.length > 0);
    return cand.length ? cand.join('\n') : '';
  }
  return '';
}

// True for PostToolUseFailure hook input that is not a user interrupt.
function isToolFailure(input) {
  return !!input && input.hook_event_name === 'PostToolUseFailure' && input.is_interrupt !== true;
}

// The one list of probe commands. A probe answers a yes/no question through its
// exit code: exit 1 from grep or rg means no match, from test or [ means false,
// from diff, cmp or `git diff --quiet` means the inputs differ. Claude Code
// reports every non-zero Bash exit as a failed call, so without this list a few
// routine probes in a row raised the critical burst-of-errors alert.
const PROBE_COMMANDS = [
  /^(grep|egrep|fgrep|zgrep|rg)(\s|$)/,
  /^(test|\[|\[\[)(\s|$)/,
  /^(diff|cmp)(\s|$)/,
  /^git(\s+-C\s+\S+)*\s+grep(\s|$)/,
  /^git(\s+-C\s+\S+)*\s+diff\s(.*\s)?--(quiet|exit-code)(\s|$)/,
];

function isProbeCommand(cmd) {
  return PROBE_COMMANDS.some(re => re.test(cmd));
}

// Splits a shell command into its top-level list segments, each with the
// operator that joins it to the segment before (null, ';', '&&' or '||').
// Quotes and backslash escapes are honoured. A segment keeps only its last
// pipeline stage, whose exit status is the segment's. `$(...)` and backticks
// are not parsed; a misread there only makes a call count as an error.
function listSegments(command) {
  const segs = [];
  let stage = '';
  let op = null;
  let quote = '';
  const end = (nextOp) => {
    segs.push({ op, cmd: stage.trim() });
    stage = '';
    op = nextOp;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const n = command[i + 1];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < command.length) { stage += c + n; i++; continue; }
      if (c === quote) quote = '';
      stage += c;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) { stage += c + n; i++; continue; }
    if (c === '\'' || c === '"') { quote = c; stage += c; continue; }
    if (c === '&' && n === '&') { end('&&'); i++; continue; }
    if (c === '|' && n === '|') { end('||'); i++; continue; }
    if (c === '|') { stage = ''; if (n === '&') i++; continue; }
    if (c === ';' || c === '\n' || c === '&') { end(';'); continue; }
    stage += c;
  }
  end(null);
  return segs.filter(s => s.cmd);
}

// True for a failed Bash call that is a probe's "no": exit code exactly 1, and
// every segment that could have set that status is a probe. The status comes
// from the last segment, or from an earlier segment of the && run that ends the
// command. A `cd` may lead that run (`cd dir && grep x f`) unless the error
// output shows the cd itself failed. Any other exit code, a failing test run
// (exit 1 from npm or vitest) and anything unparsed still count as errors.
function isProbeMiss(input) {
  if (!isToolFailure(input) || input.tool_name !== 'Bash') return false;
  const error = typeof input.error === 'string' ? input.error : '';
  const m = /^Exit code (\d+)/.exec(error);
  if (!m || Number(m[1]) !== 1) return false;
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string' || !command.trim()) return false;
  const segs = listSegments(command);
  if (segs.length === 0) return false;
  const last = segs[segs.length - 1];
  if (!isProbeCommand(last.cmd)) return false;
  for (let i = segs.length - 1; i > 0 && segs[i].op === '&&'; i--) {
    const prev = segs[i - 1].cmd;
    if (isProbeCommand(prev)) continue;
    if (/^cd(\s|$)/.test(prev) && !/\bcd: /.test(error)) continue;
    return false;
  }
  return true;
}

function normalizeEntry(input) {
  if (!input) return null;
  const tool = (typeof input.tool_name === 'string' && input.tool_name)
    || (typeof input.tool === 'string' ? input.tool : '');
  if (!tool) return null;
  const ti = input.tool_input || {};
  const out = { tool, ts: Date.now() };
  // The ring is shared by every session in the project; readers filter on this.
  if (typeof input.session_id === 'string' && input.session_id) out.sessionId = input.session_id;
  if (tool === 'Bash' && typeof ti.command === 'string' && ti.command) {
    const command = storedText(ti.command, 200);
    if (command) out.command = command;
  }
  if (typeof ti.file_path === 'string' && ti.file_path) out.filePath = ti.file_path;
  if (ti.replace_all === true) out.replaceAll = true;

  // Error signal for anomaly-flagger's rapid-error-cascade and error-regression
  // checks. A failed tool call reaches PostToolUseFailure, never PostToolUse
  // (its input carries `error` and `is_interrupt`, no isError), so that event is
  // the error source. A user interrupt is not an error, and neither is a
  // probe's exit 1 (isProbeMiss: a grep with no match, a false test).
  if (input.isError === true || (isToolFailure(input) && !isProbeMiss(input))) out.isError = true;

  // Preserve a short preview of tool output for pattern-based error detection
  // (e.g., "FAIL src/foo.test.js" in vitest output). Cap at 400 chars so the
  // ring file doesn't bloat — we only need substring matching, not full text.
  // The preview is redacted before the cut, like the command.
  // Harness field is `tool_response` (NOT `tool_result` — see coerceToolOutput).
  const result = coerceToolOutput(input.tool_response);
  if (result.length > 0) {
    const preview = storedText(result, 400);
    if (preview) out.output = preview;
  }
  return out;
}

// Every session in a project shares the ring file, so a clear removes only one
// session's entries: opts.sessionId names it, and no id means the id-less
// entries. Another session's stamped entries are never removed; entries of
// sessions that have ended age out through the FILE_CAPACITY trim in appendTool.
// Like trimFile, the rewrite can drop an append another session makes between
// the read and the rename.
function clearRing(stateDir, opts = {}) {
  try {
    const p = ringPath(stateDir);
    if (!fs.existsSync(p)) return;
    const sessionId = opts && typeof opts.sessionId === 'string' ? opts.sessionId : '';
    const entries = parseJsonl(fs.readFileSync(p, 'utf8'));
    const kept = entries.filter(e => (sessionId ? e.sessionId !== sessionId : !!e.sessionId));
    if (kept.length === entries.length) return;
    if (kept.length === 0) {
      fs.unlinkSync(p);
      return;
    }
    writeFileAtomic(p, kept.map(e => JSON.stringify(e)).join('\n') + '\n');
  } catch {
    // Best-effort
  }
}

module.exports = {
  appendTool,
  readRing,
  clearRing,
  normalizeEntry,
  isToolFailure,
  isProbeMiss,
  PROBE_COMMANDS,
  DEFAULT_CAPACITY,
  FILE_CAPACITY,
  RING_FILENAME,
};
