import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', 'status-board.cjs');
const EXAMPLE = path.resolve(__dirname, '..', 'examples', 'status-board.example.json');

const require = createRequire(import.meta.url);
const { render, normalize, fnv1a, titleColours, fitWords, STATES, TITLE_PALETTE, SCHEMA } = require(BIN);

const ESC = String.fromCharCode(27);
const hasAnsi = (s) => s.includes(ESC);
const strip = (s) => s.split(ESC).map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*m/, ''))).join('');
const exampleRaw = readFileSync(EXAMPLE, 'utf8');
const example = normalize(JSON.parse(exampleRaw)).board;

// A clean env so NO_COLOR / TERM in the runner never choose the mode.
function run(args, input, env = {}) {
  const base = { PATH: process.env.PATH, TERM: 'xterm-256color' };
  return spawnSync(process.execPath, [BIN, ...args], {
    input, encoding: 'utf8', timeout: 10000, env: { ...base, ...env },
  });
}

function expectOneLineError(res) {
  expect(res.status).not.toBe(0);
  expect(res.stdout).toBe('');
  const lines = res.stderr.trimEnd().split('\n');
  expect(lines.length).toBe(1);
  expect(lines[0].startsWith('status-board: ')).toBe(true);
  expect(res.stderr).not.toMatch(/\n\s+at /);
}

describe('status-board example', () => {
  it('the example validates', () => {
    expect(normalize(JSON.parse(exampleRaw)).errors).toEqual([]);
  });

  it('uses every state, so every symbol is exercised', () => {
    const used = new Set(example.items.map((it) => it.state));
    for (const state of Object.keys(STATES)) expect(used.has(state)).toBe(true);
  });
});

describe('rows and symbols', () => {
  it('each item row opens with its state symbol, then the title, then the text', () => {
    const out = render(example, { width: 100, color: false }).split('\n');
    for (const item of example.items) {
      const row = out.find((l) => l.startsWith(`${STATES[item.state].glyph} ${item.name} `));
      expect(row, item.name).toBeDefined();
      expect(row.indexOf(item.name)).toBeLessThan(row.indexOf(item.text.split(' ')[0]));
    }
  });

  it('colours each symbol with its state colour', () => {
    const out = render(example, { width: 100, color: true });
    for (const st of Object.values(STATES)) {
      expect(out).toContain(`${ESC}[38;2;${st.rgb.join(';')}m${st.glyph}`);
    }
  });

  it('plain mode has no ANSI escape at all and matches the colour output with escapes removed', () => {
    const plain = render(example, { width: 100, color: false });
    expect(hasAnsi(plain)).toBe(false);
    expect(strip(render(example, { width: 100, color: true }))).toBe(plain);
  });

  it('bidi controls and zero-width characters never reach the output', () => {
    const hidden = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
    const { board } = normalize({
      title: 'ti\u202etle',
      items: [{ name: 'na\u200bme', state: 'run', text: 'te\u2066x\u200dt' }],
      lines: ['li\ufeffne'],
    });
    for (const color of [false, true]) {
      const out = render(board, { width: 60, color });
      expect(out).not.toMatch(hidden);
      for (const word of ['title', 'name', 'text', 'line']) expect(out).toContain(word);
    }
  });

  it('an ESC planted in the input never reaches plain output', () => {
    const { board } = normalize({
      title: `t${ESC}[31mred`,
      items: [{ name: `n${ESC}[1m`, state: 'run', text: `x${ESC}[2Jy` }],
      lines: [`l${ESC}[0m`],
    });
    expect(hasAnsi(render(board, { width: 60, color: false }))).toBe(false);
  });

  it('never draws a line wider than the width', () => {
    const long = normalize({
      title: 'a very long board title '.repeat(10),
      updated: 'now',
      items: [{ name: 'some-rather-long-item-name-that-goes-on', state: 'run', text: 'word '.repeat(80) }],
      lines: [{ name: 'x', text: 'word '.repeat(80) }, 'free '.repeat(80)],
    }).board;
    for (const width of [20, 40, 80]) {
      for (const line of render(long, { width, color: false }).split('\n')) {
        expect(Array.from(line).length).toBeLessThanOrEqual(width);
      }
    }
  });

  it('legend lists exactly the symbols in use', () => {
    const { board } = normalize({ items: [{ name: 'a', state: 'done' }, { name: 'b', state: 'broken' }] });
    const lines = render(board, { width: 80, color: false }).trimEnd().split('\n');
    const legend = lines[lines.length - 1];
    expect(legend).toContain(STATES.done.glyph);
    expect(legend).toContain(STATES.broken.glyph);
    for (const s of ['need', 'run', 'hold', 'wait', 'next']) expect(legend).not.toContain(STATES[s].glyph);
  });

  it('draws the live lines block only when lines are present', () => {
    expect(render(example, { width: 100, color: false })).toContain('LIVE LINES');
    const { board } = normalize({ items: [{ name: 'a', state: 'done' }] });
    expect(render(board, { width: 100, color: false })).not.toContain('LIVE LINES');
  });
});

describe('done bar', () => {
  it('counts match the input', () => {
    const out = render(example, { width: 100, color: false });
    const done = example.items.filter((it) => it.state === 'done').length;
    const total = example.items.length;
    const bar = out.split('\n').find((l) => l.includes(`${done}/${total} done`));
    expect(bar).toBeDefined();
    const cells = bar.split(' ')[0];
    expect(Array.from(cells).filter((c) => c === '▰').length).toBe(done);
    expect(Array.from(cells).filter((c) => c === '▱').length).toBe(total - done);
  });

  it('a scaled bar is full only when all are done and never empty once one is', () => {
    // 100 items at width 100 scale onto 40 cells (BAR_MAX), the path the
    // example (total === cells) never takes.
    const barFor = (done) => {
      const items = Array.from({ length: 100 }, (_, i) => ({ name: `i${i}`, state: i < done ? 'done' : 'wait' }));
      const out = render(normalize({ items }).board, { width: 100, color: false });
      const line = out.split('\n').find((l) => l.includes(`${done}/100 done`));
      expect(line, `${done}/100`).toBeDefined();
      const cells = Array.from(line.split(' ')[0]);
      return { filled: cells.filter((c) => c === '▰').length, size: cells.length };
    };
    const full = barFor(100);
    expect(full.filled).toBe(full.size);
    expect(barFor(0).filled).toBe(0);
    const nearlyAll = barFor(99);
    expect(nearlyAll.filled).toBe(nearlyAll.size - 1);
    expect(barFor(1).filled).toBe(1);
    expect(barFor(50).filled).toBe(full.size / 2);
  });

  it('a board with no items draws no bar', () => {
    const out = render(normalize({ title: 'empty' }).board, { width: 60, color: false });
    expect(out).not.toMatch(/\d+\/\d+ done/);
  });
});

describe('title colours', () => {
  const rgbOf = (index) => {
    const hex = TITLE_PALETTE[index];
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';');
  };

  it('the same title keeps the same colour across boards', () => {
    const a = titleColours(['alpha', 'beta', 'gamma']);
    const b = titleColours(['alpha', 'zeta']);
    expect(b.get('alpha')).toBe(a.get('alpha'));
    const outA = render(normalize({ items: [{ name: 'alpha', state: 'run' }] }).board, { width: 60, color: true });
    const outB = render(normalize({ items: [{ name: 'alpha', state: 'done' }, { name: 'q', state: 'run' }] }).board, { width: 60, color: true });
    const paint = `${ESC}[1m${ESC}[38;2;${rgbOf(a.get('alpha'))}malpha`;
    expect(outA).toContain(paint);
    expect(outB).toContain(paint);
  });

  it('fnv1a gives the published FNV-1a 32-bit vectors (the pane uses the same hash)', () => {
    expect(fnv1a('')).toBe(2166136261);
    expect(fnv1a('a')).toBe(0xe40c292c);
    expect(fnv1a('foobar')).toBe(0xbf9cf968);
  });

  it('the hash picks the colour when free', () => {
    const name = 'board-command';
    expect(titleColours([name]).get(name)).toBe(fnv1a(name) % TITLE_PALETTE.length);
  });

  it('a clash takes the next free colour', () => {
    const want = fnv1a('seed-0') % TITLE_PALETTE.length;
    let other = null;
    for (let i = 1; i < 10000 && other === null; i++) {
      if (fnv1a(`seed-${i}`) % TITLE_PALETTE.length === want) other = `seed-${i}`;
    }
    expect(other).not.toBeNull();
    const map = titleColours(['seed-0', other]);
    expect(map.get('seed-0')).toBe(want);
    expect(map.get(other)).toBe((want + 1) % TITLE_PALETTE.length);
  });

  it('gives distinct colours while the palette lasts', () => {
    const names = Array.from({ length: TITLE_PALETTE.length }, (_, i) => `job-${i}`);
    expect(new Set(titleColours(names).values()).size).toBe(TITLE_PALETTE.length);
  });
});

describe('fitWords', () => {
  it('cuts at a whole word', () => {
    const out = fitWords('one two three four', 11);
    expect(out).toBe('one two');
    expect('one two three four'.startsWith(out)).toBe(true);
  });

  it('keeps a word that ends exactly at the cut', () => {
    expect(fitWords('one two three', 7)).toBe('one two');
  });

  it('leaves text that fits alone', () => {
    expect(fitWords('short', 20)).toBe('short');
  });
});

describe('determinism', () => {
  it('identical input gives identical output', () => {
    const a = run(['--width', '90'], exampleRaw);
    const b = run(['--width', '90'], exampleRaw);
    expect(a.status).toBe(0);
    expect(a.stdout).toBe(b.stdout);
    expect(render(example, { width: 90 })).toBe(render(example, { width: 90 }));
  });
});

describe('CLI', () => {
  it('colour is the default, even with stdout not a terminal', () => {
    const res = run(['--width', '80'], exampleRaw);
    expect(res.status).toBe(0);
    expect(hasAnsi(res.stdout)).toBe(true);
  });

  it('--plain, NO_COLOR and TERM=dumb give no ANSI', () => {
    for (const [args, env] of [[['--plain'], {}], [[], { NO_COLOR: '1' }], [[], { TERM: 'dumb' }]]) {
      const res = run([...args, '--width', '80'], exampleRaw, env);
      expect(res.status).toBe(0);
      expect(hasAnsi(res.stdout)).toBe(false);
    }
  });

  it('waits for a slow stdin writer instead of calling the input empty', () => {
    const script = `setTimeout(() => process.stdout.write(${JSON.stringify(exampleRaw)}), 300)`;
    const res = spawnSync('sh', ['-c', `"${process.execPath}" -e '${script.replace(/'/g, "'\\''")}' | "${process.execPath}" "${BIN}" --plain --width 80`], {
      encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, TERM: 'xterm-256color' },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(run(['--plain', '--width', '80'], exampleRaw).stdout);
  });

  it('--file reads a file and matches stdin', () => {
    const fromFile = run(['--file', EXAMPLE, '--plain', '--width', '80']);
    const fromStdin = run(['--plain', '--width', '80'], exampleRaw);
    expect(fromFile.status).toBe(0);
    expect(fromFile.stdout).toBe(fromStdin.stdout);
  });

  it('--sid reads <root>/_runs/status-board/<sid>.json', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'status-board-'));
    try {
      mkdirSync(path.join(root, '_runs', 'status-board'), { recursive: true });
      writeFileSync(path.join(root, '_runs', 'status-board', 'ab12cd34.json'), exampleRaw);
      const res = run(['--sid', 'ab12cd34', '--root', root, '--plain', '--width', '80']);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(run(['--plain', '--width', '80'], exampleRaw).stdout);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--json echoes the normalised input', () => {
    const res = run(['--json'], JSON.stringify({ items: [{ title: ' a ', state: 'done' }], extra: 1 }));
    expect(res.status).toBe(0);
    expect(hasAnsi(res.stdout)).toBe(false);
    expect(JSON.parse(res.stdout)).toEqual({
      title: '', updated: '', items: [{ name: 'a', state: 'done', text: '' }], lines: [],
    });
  });

  it('--schema prints the input schema', () => {
    const res = run(['--schema']);
    expect(res.status).toBe(0);
    const schema = JSON.parse(res.stdout);
    expect(schema).toEqual(SCHEMA);
    expect(schema.properties.items.items.properties.state.enum).toEqual(Object.keys(STATES));
  });

  // The side pane reads only row.name and row.text of object rows, so the
  // published example and schema must not teach the two short forms as the
  // file's form (PR 611 review, P2-1).
  it('the example uses only forms the side pane reads', () => {
    const raw = JSON.parse(exampleRaw);
    for (const item of raw.items) expect(typeof item.name).toBe('string');
    for (const line of raw.lines) {
      expect(line !== null && typeof line === 'object' && !Array.isArray(line)).toBe(true);
    }
  });

  it('the schema marks the two short forms as not read by the side pane', () => {
    const item = SCHEMA.properties.items.items;
    const [bare, objectLine] = SCHEMA.properties.lines.items.anyOf;
    expect(SCHEMA.description).toContain('side pane');
    expect(item.properties.title.description).toContain('side pane');
    expect(bare.type).toBe('string');
    expect(bare.description).toContain('side pane');
    expect(objectLine.required).toBeUndefined();
  });

  it('the schema agrees with normalize on line text, null names and null fields', () => {
    // An object line needs no text; a null name falls back to title; null is a missing field.
    expect(normalize({ lines: [{ name: 'x' }] }).board.lines).toEqual([{ name: 'x', text: '' }]);
    const viaTitle = normalize({ items: [{ name: null, title: 't', state: 'run', text: null }], updated: null });
    expect(viaTitle.errors).toEqual([]);
    expect(viaTitle.board.items).toEqual([{ name: 't', state: 'run', text: '' }]);
    // A null name with no title has no name: both the schema branches and normalize refuse it.
    expect(normalize({ items: [{ name: null, state: 'run' }] }).board).toBeNull();
    const nullable = ['string', 'null'];
    const item = SCHEMA.properties.items.items;
    expect(item.properties.name.type).toEqual(nullable);
    expect(item.properties.text.type).toEqual(nullable);
    expect(item.anyOf).toEqual([
      { required: ['name'], properties: { name: { type: 'string' } } },
      { required: ['title'], properties: { name: { type: 'null' }, title: { type: 'string' } } },
    ]);
  });

  it('accepts a board the side pane draws: missing text and nameless lines', () => {
    const res = run(['--plain', '--width', '60'], JSON.stringify({
      items: [{ name: 'a', state: 'run' }], lines: [{ text: 'note' }],
    }));
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('note');
  });
});

describe('bad input', () => {
  it('not JSON', () => expectOneLineError(run(['--width', '60'], '{nope')));
  it('unknown state', () => {
    const res = run([], JSON.stringify({ items: [{ name: 'a', state: 'sideways' }] }));
    expectOneLineError(res);
    expect(res.stderr).toContain('sideways');
  });
  it('C1 controls in an unknown state never reach stderr', () => {
    const c1 = /[\u0080-\u009f]/;
    const res = run([], JSON.stringify({ items: [{ name: 'a', state: '\u009d0;pwned\u009c\u009b2J' }] }));
    expectOneLineError(res);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('unknown state');
    expect(res.stderr).not.toMatch(c1);
    const arg = run(['--x\u009b2J'], exampleRaw);
    expectOneLineError(arg);
    expect(arg.status).toBe(2);
    expect(arg.stderr).toContain('unknown argument');
    expect(arg.stderr).not.toMatch(c1);
  });
  it('a JSON error does not echo the input', () => {
    const res = run([], 'NOTJSON_abcdefghijklmnop');
    expectOneLineError(res);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not valid JSON');
    expect(res.stderr).not.toContain('NOTJSON');
    expect(res.stderr).not.toContain('abcdef');
  });
  it('missing title', () => {
    const res = run([], JSON.stringify({ items: [{ state: 'run', text: 'x' }] }));
    expectOneLineError(res);
    expect(res.stderr).toContain('item 1');
  });
  it('not an object', () => expectOneLineError(run([], '[1,2]')));
  it('empty stdin', () => expectOneLineError(run([], '')));
  it('a sid that is not 8 hex characters', () => expectOneLineError(run(['--sid', '../../etc'])));
  it('a missing --sid file', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'status-board-'));
    try {
      expectOneLineError(run(['--sid', 'deadbeef', '--root', root]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('an unknown flag', () => expectOneLineError(run(['--bogus'], exampleRaw)));
  it('a bad width', () => expectOneLineError(run(['--width', 'wide'], exampleRaw)));
});
