#!/usr/bin/env node
'use strict';

// status-board-current.cjs: the /board command's entry. Works out which
// session's board to draw, then hands off to status-board.cjs.
//
// WHY: a slash command cannot name its own session id in the command text, and
// the board file is keyed by it: <repo root>/_runs/status-board/<sid8>.json.
// Claude Code sets CLAUDE_CODE_SESSION_ID in the Bash tool's environment, so
// this reads it there. The renderer itself stays a pure drawing tool.
//
// WHICH BOARD (first match wins):
//   1. --sid or --file given: passed through untouched (nothing is injected).
//   2. CLAUDE_CODE_SESSION_ID set: its first 8 characters. If that session has
//      no board yet, say so in one line. Never fall back to another session's
//      board here: it would look like the caller's own.
//   3. No session id known: the newest *.json in _runs/status-board/, named on
//      stderr so the reader knows whose board it is.
//   No board at all: one plain line, exit 0. "No board yet" is a state, not a
//   failure.
//
// WIDTH: --width if given, else COLUMNS if set and in range, else the
// renderer's own default. In the Bash tool stdout is not a terminal and
// COLUMNS is usually unset, so the operator's real width cannot be known.
//
// EXIT: the renderer's code (0 drawn, 1 bad input, 2 bad usage); 0 when there
// is no board to draw.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const board = require('./status-board.cjs');

const NAME = 'board';
const SID_RE = /^[0-9a-fA-F]{8}$/;
const MIN_WIDTH = 20;
const MAX_WIDTH = 400;

// Flags the renderer reads a value for, so a value is not mistaken for a flag.
const VALUE_FLAGS = new Set(['--file', '--sid', '--root', '--width']);

// Splits argv into the flags this wrapper cares about. Unknown flags stay in
// argv and the renderer reports them.
function scanArgs(argv) {
  const seen = { file: false, sid: false, width: false, root: null, help: false, schema: false };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let value;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    } else if (VALUE_FLAGS.has(arg)) {
      value = argv[i + 1];
      i++;
    }
    if (arg === '--file') seen.file = true;
    else if (arg === '--sid') seen.sid = true;
    else if (arg === '--width') seen.width = true;
    else if (arg === '--root') seen.root = value === undefined ? null : value;
    else if (arg === '--help' || arg === '-h') seen.help = true;
    else if (arg === '--schema') seen.schema = true;
  }
  return seen;
}

// The same order the renderer uses: --root, CLAUDE_PROJECT_DIR, git top level,
// then the current folder.
function resolveRoot(rootArg, env, cwd) {
  if (rootArg) return path.resolve(cwd, rootArg);
  if (env.CLAUDE_PROJECT_DIR) return env.CLAUDE_PROJECT_DIR;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
    if (top) return top;
  } catch {
    // Not a git folder: fall through to cwd.
  }
  return cwd;
}

// First 8 characters of the session id, or null when unset or not hex.
function sessionSid(env) {
  const id = typeof env.CLAUDE_CODE_SESSION_ID === 'string' ? env.CLAUDE_CODE_SESSION_ID.trim() : '';
  const sid = id.slice(0, 8);
  return SID_RE.test(sid) ? sid : null;
}

// Newest board file in dir by modification time, as { sid, file }, or null.
function newestBoard(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const sid = name.slice(0, -5);
    if (!SID_RE.test(sid)) continue;
    const file = path.join(dir, name);
    let mtime;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      mtime = st.mtimeMs;
    } catch {
      continue;
    }
    if (!best || mtime > best.mtime || (mtime === best.mtime && sid > best.sid)) best = { sid, file, mtime };
  }
  return best ? { sid: best.sid, file: best.file } : null;
}

function widthFromColumns(env) {
  const raw = typeof env.COLUMNS === 'string' ? env.COLUMNS.trim() : '';
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n >= MIN_WIDTH && n <= MAX_WIDTH ? n : null;
}

// plan(argv, io) -> { argv } to hand to the renderer, or { message } to print
// instead. Pure apart from reading the board folder and the git top level.
function plan(argv, io) {
  const seen = scanArgs(argv);
  const out = [...argv];
  if (!seen.width) {
    const w = widthFromColumns(io.env);
    if (w) out.push('--width', String(w));
  }
  if (seen.file || seen.sid || seen.help || seen.schema) return { argv: out };

  const root = resolveRoot(seen.root, io.env, io.cwd);
  const dir = path.join(root, '_runs', 'status-board');
  if (!seen.root) out.push('--root', root);

  const sid = sessionSid(io.env);
  if (sid) {
    const file = path.join(dir, `${sid}.json`);
    if (!fs.existsSync(file)) return { message: `no status board yet for session ${sid} (${file})` };
    return { argv: [...out, '--sid', sid] };
  }

  const newest = newestBoard(dir);
  if (!newest) return { message: `no status board found in ${dir}` };
  return { argv: [...out, '--sid', newest.sid], note: `session id unknown: showing the newest board, ${newest.sid}` };
}

async function main(argv, io) {
  const p = plan(argv, io);
  if (p.message) {
    io.stdout.write(`${NAME}: ${p.message}\n`);
    return 0;
  }
  if (p.note) io.stderr.write(`${NAME}: ${p.note}\n`);
  return board.main(p.argv, io);
}

if (require.main === module) {
  main(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    columns: process.stdout.isTTY ? process.stdout.columns : 0,
  }).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { plan, main, scanArgs, sessionSid, newestBoard, widthFromColumns, resolveRoot };
