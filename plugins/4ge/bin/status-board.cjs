#!/usr/bin/env node
'use strict';

// status-board.cjs: draws the coloured status board on the Bash canvas for any
// session (lead, feed or og).
//
// WHY: docs/hud/status-board.md prescribes a coloured panel for a multi-item
// update, drawn on the Bash canvas until the status-board mod's side pane is
// loaded. This is that drawing as a tested command. It reads the same file the
// side pane reads: <repo root>/_runs/status-board/<first 8 of the session id>.json
//
// It is NOT the /forge status renderer (forge-status.cjs): that surface is
// plain monospace by contract. This board is colour by default, because the
// Bash canvas is the channel the doc names for colour.
//
// INPUT (also printed by --schema):
//   {
//     title?:   string                       // board title
//     updated?: string                       // shown dim beside the title
//     items?:   [ { name, state, text? } ]   // `title` is accepted for `name`
//     lines?:   [ { name?, text } | string ] // the live lines block
//   }
//   state: need | run | hold | wait | done | broken | next
//
// DETERMINISM: render() is a pure function of the board and the options. No
// wall clock and no randomness; the same input gives byte-identical output.
//
// USAGE:
//   node plugins/4ge/bin/status-board.cjs --file <path> [--width <n>] [--plain]
//   node plugins/4ge/bin/status-board.cjs --sid <8 hex chars> [--root <dir>]
//   <json> | node plugins/4ge/bin/status-board.cjs [--json]
//   node plugins/4ge/bin/status-board.cjs --schema
//
// EXIT: 0 drawn, 1 bad input (not JSON, unknown state, missing title, unreadable
// file), 2 bad usage (unknown flag, bad --width, bad --sid).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fg24, ANSI_BOLD, ANSI_DIM, ANSI_RST } = require('../lib/substrate-render.cjs');
const { sanitizeForOutput } = require('../lib/substrate-sanitize.cjs');

const NAME = 'status-board';

// Status symbols and colours: .claude/rules/response-highlighting.md and
// docs/hud/status-board.md (palette RGB). Order here is the legend order.
const QUIET = [150, 160, 175];
const STATES = {
  need: { glyph: '⚑', label: 'needs you', rgb: [229, 192, 123] },
  run: { glyph: '⏵', label: 'running', rgb: [97, 175, 239] },
  hold: { glyph: '‖', label: 'on hold', rgb: QUIET },
  wait: { glyph: '⧗', label: 'waiting', rgb: QUIET },
  done: { glyph: '✓', label: 'done', rgb: [126, 198, 130] },
  broken: { glyph: '✗', label: 'broken', rgb: [230, 110, 120] },
  next: { glyph: '»', label: 'next', rgb: QUIET },
};
const STATE_NAMES = Object.keys(STATES);
const FRAME = [95, 102, 115];
const TEXT = [215, 220, 228];
const DONE_RGB = STATES.done.rgb;

// Title colours: the side pane's eight (status-board mod, hooks/state.ts), in
// the same order, so a job has the same colour in the pane and on the canvas.
// None of them is a status colour.
const TITLE_PALETTE = [
  '#56b6c2', '#c678dd', '#d19a66', '#82aaff',
  '#e096be', '#b4c85a', '#64d2aa', '#f08c64',
];
const TITLE_RGB = TITLE_PALETTE.map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));

const BAR_DONE = '▰';
const BAR_TODO = '▱';
const RULE = '─';
const BAR_MAX = 40;
const DEFAULT_WIDTH = 100;
const MIN_WIDTH = 20;
const MAX_WIDTH = 400;

const SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'status-board input',
  description:
    'The status-board file: <repo root>/_runs/status-board/<sid8>.json. ' +
    'The side pane reads only "name", "state" and "text" of an item and "name" and "text" of an object line: ' +
    'write the file in that form. Two short forms work in this command only: ' +
    '"title" in place of an item\'s "name" (the side pane leaves that item out), and a bare string as a line ' +
    '(the side pane shows it as an empty line). A null value counts as a missing field.',
  type: 'object',
  properties: {
    title: { type: ['string', 'null'] },
    updated: { type: ['string', 'null'] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['state'],
        // normalize() takes "name" when it is not null, else "title".
        anyOf: [
          { required: ['name'], properties: { name: { type: 'string' } } },
          { required: ['title'], properties: { name: { type: 'null' }, title: { type: 'string' } } },
        ],
        properties: {
          name: { type: ['string', 'null'], minLength: 1 },
          title: {
            type: ['string', 'null'],
            minLength: 1,
            description: 'this command only: used when "name" is missing or null; the side pane does not read it',
          },
          state: { type: 'string', enum: STATE_NAMES },
          text: { type: ['string', 'null'], description: 'one line: where it stands' },
        },
      },
    },
    lines: {
      type: 'array',
      description: 'the live lines block',
      items: {
        anyOf: [
          { type: 'string', description: 'this command only: the side pane shows a bare string as an empty line' },
          {
            type: 'object',
            properties: { name: { type: ['string', 'null'] }, text: { type: ['string', 'null'] } },
          },
        ],
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// FNV-1a over UTF-16 code units, as the side pane hashes a title.
function fnv1a(name) {
  let x = 2166136261;
  for (let i = 0; i < name.length; i++) {
    x ^= name.charCodeAt(i);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x;
}

// One fixed palette index per name: the hash picks it, a clash takes the next
// free one. Names are taken in the order given; repeats keep their first index.
function titleColours(names) {
  const used = new Set();
  const out = new Map();
  for (const name of names) {
    if (out.has(name)) continue;
    let i = fnv1a(name) % TITLE_PALETTE.length;
    for (let n = 0; n < TITLE_PALETTE.length && used.has(i); n++) {
      i = (i + 1) % TITLE_PALETTE.length;
    }
    used.add(i);
    out.set(name, i);
  }
  return out;
}

// One line of text: tabs and line breaks become spaces, other C0 and C1
// control characters (ESC and CSI included) are dropped, so input can never
// carry ANSI. Then sanitizeForOutput drops bidi controls, zero-width
// characters, variation selectors and tags (substrate-sanitize.cjs; this also
// strips VS16 and ZWJ, so a ZWJ emoji sequence falls apart into its parts).
// Every message on stderr passes through here too (fail() in main).
function cleanText(value) {
  let out = '';
  for (const ch of String(value)) {
    const c = ch.codePointAt(0);
    if (c === 9 || c === 10 || c === 13) out += ' ';
    else if (c < 32 || (c >= 127 && c <= 159)) continue;
    else out += ch;
  }
  return sanitizeForOutput(out);
}

const cells = (s) => Array.from(s).length;
const padEnd = (s, n) => s + ' '.repeat(Math.max(0, n - cells(s)));

// A text cut to `room` cells at a whole word, with no mark where it was cut.
// A single word longer than the room is cut hard.
function fitWords(words, room) {
  if (room <= 0) return '';
  const chars = Array.from(words);
  if (chars.length <= room) return words;
  // A word that ends exactly at the cut is whole: keep it.
  if (chars[room] === ' ') return chars.slice(0, room).join('').trimEnd().replace(/[,:;]$/, '');
  const cut = chars.slice(0, room);
  const space = cut.lastIndexOf(' ');
  const kept = space > 0 ? cut.slice(0, space) : cut;
  return kept.join('').trimEnd().replace(/[,:;]$/, '');
}

// ---------------------------------------------------------------------------
// Validation and normalisation
// ---------------------------------------------------------------------------

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Returns { board, errors }. board is the normalised shape:
// { title, updated, items: [{ name, state, text }], lines: [{ name, text }] }
function normalize(data) {
  const errors = [];
  if (!isObject(data)) {
    return { board: null, errors: ['input must be a JSON object'] };
  }
  const str = (v, where) => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') {
      errors.push(`${where} must be a string`);
      return '';
    }
    return cleanText(v);
  };

  const title = str(data.title, 'title').trim();
  const updated = str(data.updated, 'updated').trim();

  const items = [];
  if (data.items !== undefined && !Array.isArray(data.items)) {
    errors.push('items must be an array');
  } else {
    (data.items || []).forEach((row, idx) => {
      const where = `item ${idx + 1}`;
      if (!isObject(row)) {
        errors.push(`${where} must be an object`);
        return;
      }
      const raw = row.name !== undefined && row.name !== null ? row.name : row.title;
      const name = str(raw, `${where} name`).trim();
      if (name === '') {
        errors.push(`${where} has no title (give it a "name")`);
        return;
      }
      const state = typeof row.state === 'string' ? row.state : '';
      if (!Object.prototype.hasOwnProperty.call(STATES, state)) {
        const shown = row.state === undefined ? 'no state' : `unknown state ${JSON.stringify(row.state)}`;
        errors.push(`${where} ("${name}") has ${shown} (use ${STATE_NAMES.join(', ')})`);
        return;
      }
      items.push({ name, state, text: str(row.text, `${where} text`).trim() });
    });
  }

  const lines = [];
  if (data.lines !== undefined && !Array.isArray(data.lines)) {
    errors.push('lines must be an array');
  } else {
    (data.lines || []).forEach((row, idx) => {
      const where = `line ${idx + 1}`;
      if (typeof row === 'string') {
        lines.push({ name: '', text: cleanText(row).trim() });
        return;
      }
      if (!isObject(row)) {
        errors.push(`${where} must be a string or an object`);
        return;
      }
      lines.push({ name: str(row.name, `${where} name`).trim(), text: str(row.text, `${where} text`).trim() });
    });
  }

  return { board: errors.length ? null : { title, updated, items, lines }, errors };
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

// render(board, { width, color }) -> string. board must be normalised.
function render(board, opts = {}) {
  const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(opts.width || DEFAULT_WIDTH)));
  const color = opts.color !== false;
  const paint = (rgb, s, extra = '') => (color && s ? `${extra}${fg24(...rgb)}${s}${ANSI_RST}` : s);
  const dim = (s) => (color && s ? `${ANSI_DIM}${fg24(...QUIET)}${s}${ANSI_RST}` : s);

  const names = [
    ...board.items.map((it) => it.name),
    ...board.lines.filter((l) => l.name !== '').map((l) => l.name),
  ];
  const colourOf = titleColours(names);
  const nameRgb = (name) => TITLE_RGB[colourOf.get(name)] || QUIET;

  const out = [];

  // Header: title in bold, updated dim beside it, then a frame rule.
  if (board.title !== '' || board.updated !== '') {
    const title = fitWords(board.title, width);
    const rest = width - cells(title) - 2;
    const updated = board.updated !== '' && rest > 0 ? fitWords(board.updated, rest) : '';
    let line = title === '' ? '' : paint(TEXT, title, ANSI_BOLD);
    if (updated !== '') line += (title === '' ? '' : '  ') + dim(updated);
    out.push(line);
    out.push(paint(FRAME, RULE.repeat(width)));
  }

  // Item rows: symbol, bold title in its fixed colour, then the text.
  const longest = Math.max(4, ...names.map(cells));
  const col = Math.min(longest, Math.max(8, Math.floor(width * 0.35)));
  if (board.items.length === 0) {
    out.push(dim('No items on the board.'));
  }
  for (const item of board.items) {
    const st = STATES[item.state];
    const name = fitWords(item.name, col);
    const room = width - 2 - col - 2;
    const text = fitWords(item.text, room);
    let line = `${paint(st.rgb, st.glyph)} ${paint(nameRgb(item.name), name, ANSI_BOLD)}`;
    if (text !== '') line += ' '.repeat(col - cells(name) + 2) + paint(TEXT, text);
    out.push(line);
  }

  // Done bar: one block per item (scaled past BAR_MAX), then done/total.
  const total = board.items.length;
  if (total > 0) {
    const done = board.items.filter((it) => it.state === 'done').length;
    const label = ` ${done}/${total} done`;
    const barCells = Math.max(1, Math.min(BAR_MAX, total, width - cells(label)));
    // Scaled: full only when all are done, and at least one block once any is
    // done, so the bar never contradicts the label (99/100 is not full).
    const scaled = Math.round((done / total) * barCells);
    // Unscaled (total === barCells) the clamp is a no-op. At barCells 1 a
    // partial count draws empty: never full unless done wins.
    const filled = done === 0 || done === total ? scaled : Math.min(barCells - 1, Math.max(1, scaled));
    out.push('');
    out.push(paint(DONE_RGB, BAR_DONE.repeat(filled)) + dim(BAR_TODO.repeat(barCells - filled) + label));
  }

  // Live lines block.
  if (board.lines.length > 0) {
    out.push('');
    out.push(dim('LIVE LINES'));
    for (const l of board.lines) {
      if (l.name === '') {
        out.push(`  ${paint(TEXT, fitWords(l.text, width - 2))}`);
        continue;
      }
      const name = fitWords(l.name, col);
      const text = fitWords(l.text, width - 2 - col - 2);
      let line = `  ${paint(nameRgb(l.name), name)}`;
      if (text !== '') line += ' '.repeat(col - cells(name) + 2) + paint(TEXT, text);
      out.push(line);
    }
  }

  // Legend: the symbols in use, dim, in the fixed order; entries that do not
  // fit the width are left off.
  const used = STATE_NAMES.filter((s) => board.items.some((it) => it.state === s));
  if (used.length > 0) {
    const parts = [];
    let len = 0;
    for (const s of used) {
      const part = `${STATES[s].glyph} ${STATES[s].label}`;
      const add = cells(part) + (parts.length ? 2 : 0);
      if (len + add > width) break;
      parts.push(part);
      len += add;
    }
    out.push('');
    out.push(dim(parts.join('  ')));
  }

  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

class UsageError extends Error {}
class InputError extends Error {}

function parseArgs(argv) {
  const opts = { file: null, sid: null, root: null, width: null, plain: false, json: false, schema: false, help: false };
  const valueFlags = new Set(['--file', '--sid', '--root', '--width']);
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let value;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (valueFlags.has(arg)) {
      if (value === undefined) {
        value = argv[i + 1];
        i++;
      }
      if (value === undefined || value === '') throw new UsageError(`${arg} needs a value`);
      opts[arg.slice(2)] = value;
      continue;
    }
    if (value !== undefined) throw new UsageError(`${arg} takes no value`);
    if (arg === '--plain') opts.plain = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--schema') opts.schema = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`unknown argument ${JSON.stringify(arg)} (see --help)`);
  }
  if (opts.file && opts.sid) throw new UsageError('give --file or --sid, not both');
  if (opts.sid !== null && !/^[0-9a-fA-F]{8}$/.test(opts.sid)) {
    throw new UsageError('--sid takes the first 8 hex characters of a session id');
  }
  if (opts.width !== null) {
    if (!/^\d+$/.test(opts.width) || Number(opts.width) < MIN_WIDTH || Number(opts.width) > MAX_WIDTH) {
      throw new UsageError(`--width takes a whole number from ${MIN_WIDTH} to ${MAX_WIDTH}`);
    }
    opts.width = Number(opts.width);
  }
  return opts;
}

// The repo root the side pane reads from: --root, then CLAUDE_PROJECT_DIR, then
// the git top level of the current folder, then the current folder.
function resolveRoot(opts, env, cwd) {
  if (opts.root) return path.resolve(cwd, opts.root);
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

// Reads stdin to its end. readFileSync(0) fails with EAGAIN on a pipe whose
// writer is still working, so a slow producer would look like empty input.
function readStdin(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

async function readInput(opts, io) {
  let where;
  let file = null;
  if (opts.file) {
    file = path.resolve(io.cwd, opts.file);
    where = file;
  } else if (opts.sid) {
    file = path.join(resolveRoot(opts, io.env, io.cwd), '_runs', 'status-board', `${opts.sid}.json`);
    where = file;
  } else {
    where = 'stdin';
  }
  let raw;
  if (file) {
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new InputError(`cannot read ${where}: ${err.code || 'read failed'}`);
    }
  } else {
    if (io.stdinIsTTY) throw new InputError('no input: pass --file <path>, --sid <8 chars> or pipe JSON on stdin');
    try {
      raw = await readStdin(io.stdin);
    } catch {
      raw = '';
    }
  }
  if (!raw.trim()) throw new InputError(`no input: ${where} is empty`);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // No parser message: V8 quotes the first characters of the input in it.
    throw new InputError(`${where} is not valid JSON`);
  }
  const { board, errors } = normalize(data);
  if (errors.length) {
    const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
    throw new InputError(`invalid board: ${errors[0]}${more}`);
  }
  return board;
}

const HELP = `usage: status-board [--file <path> | --sid <8 hex> [--root <dir>]] [--width <n>] [--plain | --json]
       status-board --schema
Draws the coloured status board. Input: --file, --sid (reads <root>/_runs/status-board/<sid>.json) or JSON on stdin.
--plain: no ANSI (also chosen when NO_COLOR is set or TERM=dumb). --json: validated, normalised input. --schema: input schema.
`;

async function main(argv, io) {
  const write = (s) => io.stdout.write(s);
  const fail = (code, msg) => {
    io.stderr.write(`${NAME}: ${cleanText(msg)}\n`);
    return code;
  };
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      write(HELP);
      return 0;
    }
    if (opts.schema) {
      write(JSON.stringify(SCHEMA, null, 2) + '\n');
      return 0;
    }
    const board = await readInput(opts, io);
    if (opts.json) {
      write(JSON.stringify(board, null, 2) + '\n');
      return 0;
    }
    const autoPlain = Boolean(io.env.NO_COLOR) || io.env.TERM === 'dumb';
    const width = opts.width || (io.columns > 0 ? io.columns : DEFAULT_WIDTH);
    write(render(board, { width, color: !(opts.plain || autoPlain) }));
    return 0;
  } catch (err) {
    if (err instanceof UsageError) return fail(2, err.message);
    if (err instanceof InputError) return fail(1, err.message);
    return fail(1, `failed: ${cleanText(err && err.message ? err.message : String(err))}`);
  }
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

module.exports = {
  render,
  normalize,
  parseArgs,
  main,
  fnv1a,
  titleColours,
  fitWords,
  cleanText,
  SCHEMA,
  STATES,
  TITLE_PALETTE,
};
