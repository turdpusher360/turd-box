import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', 'status-board-current.cjs');
const EXAMPLE = path.resolve(__dirname, '..', 'examples', 'status-board.example.json');
const COMMAND = path.resolve(__dirname, '..', '..', 'commands', 'board.md');

const require = createRequire(import.meta.url);
const { plan, sessionSid, newestBoard, widthFromColumns, scanArgs } = require(BIN);

const ESC = String.fromCharCode(27);
const exampleRaw = readFileSync(EXAMPLE, 'utf8');
const exampleTitle = JSON.parse(exampleRaw).title;

const SID_A = 'aaaa1111';
const SID_B = 'bbbb2222';

let root;
let dir;

// A clean env so the runner's session id, COLUMNS, NO_COLOR and project dir
// never choose the board or the mode.
function run(args, env = {}) {
  const base = { PATH: process.env.PATH, TERM: 'xterm-256color', CLAUDE_PROJECT_DIR: root };
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', timeout: 10000, env: { ...base, ...env }, cwd: root,
  });
}

function writeBoard(sid, mtimeSec) {
  const file = path.join(dir, `${sid}.json`);
  writeFileSync(file, exampleRaw);
  if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'board-current-'));
  dir = path.join(root, '_runs', 'status-board');
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('status-board-current: which board', () => {
  it('draws the session board named by CLAUDE_CODE_SESSION_ID', () => {
    writeBoard(SID_A, 1000);
    writeBoard(SID_B, 2000);
    const res = run(['--plain'], { CLAUDE_CODE_SESSION_ID: `${SID_A}-0000-4000-8000-000000000000` });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(exampleTitle);
    expect(res.stderr).toBe('');
    expect(plan([], { env: { CLAUDE_CODE_SESSION_ID: SID_A + 'ffff' }, cwd: root }).argv).toEqual(
      expect.arrayContaining(['--sid', SID_A]),
    );
  });

  it('gives one plain line, exit 0, when the session has no board, and never falls back', () => {
    writeBoard(SID_B, 2000);
    const res = run([], { CLAUDE_CODE_SESSION_ID: SID_A + '-rest' });
    expect(res.status).toBe(0);
    const lines = res.stdout.trimEnd().split('\n');
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(new RegExp(`^board: no status board yet for session ${SID_A} `));
    expect(res.stdout).not.toContain(exampleTitle);
    expect(res.stdout).not.toContain(ESC);
  });

  it('draws the newest board and names its session when no session id is known', () => {
    writeBoard(SID_A, 1000);
    writeBoard(SID_B, 2000);
    const res = run(['--plain']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(exampleTitle);
    expect(res.stderr.trimEnd()).toBe(`board: session id unknown: showing the newest board, ${SID_B}`);
  });

  it('gives one plain line, exit 0, when the folder has no board at all', () => {
    rmSync(dir, { recursive: true, force: true });
    const res = run([]);
    expect(res.status).toBe(0);
    expect(res.stdout.trimEnd().split('\n').length).toBe(1);
    expect(res.stdout).toMatch(/^board: no status board found in /);
  });

  it('ignores a session id that is not 8 hex characters', () => {
    expect(sessionSid({ CLAUDE_CODE_SESSION_ID: 'not-a-session' })).toBeNull();
    expect(sessionSid({})).toBeNull();
    expect(sessionSid({ CLAUDE_CODE_SESSION_ID: 'ABCDEF12-x' })).toBe('ABCDEF12');
  });

  it('newestBoard skips files that are not <8 hex>.json', () => {
    writeBoard(SID_A, 1000);
    writeFileSync(path.join(dir, 'notes.json'), '{}');
    writeFileSync(path.join(dir, `${SID_B}.json.tmp`), '{}');
    expect(newestBoard(dir)).toEqual({ sid: SID_A, file: path.join(dir, `${SID_A}.json`) });
    expect(newestBoard(path.join(root, 'missing'))).toBeNull();
  });
});

describe('status-board-current: user arguments win', () => {
  it('passes a given --sid through and injects no second one', () => {
    writeBoard(SID_B, 1000);
    const p = plan(['--sid', SID_B], { env: { CLAUDE_CODE_SESSION_ID: SID_A }, cwd: root });
    expect(p.argv.filter((a) => a === '--sid').length).toBe(1);
    expect(p.argv).toEqual(['--sid', SID_B]);
    const res = run(['--sid', SID_B, '--plain'], { CLAUDE_CODE_SESSION_ID: SID_A });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(exampleTitle);
  });

  it('passes a given --file through and injects no --sid', () => {
    const p = plan([`--file=${EXAMPLE}`], { env: { CLAUDE_CODE_SESSION_ID: SID_A }, cwd: root });
    expect(p.argv).toEqual([`--file=${EXAMPLE}`]);
    const res = run(['--file', EXAMPLE, '--plain'], { CLAUDE_CODE_SESSION_ID: SID_A });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(exampleTitle);
  });

  it('keeps an explicit --root and reads the board from it', () => {
    const other = mkdtempSync(path.join(os.tmpdir(), 'board-current-root-'));
    try {
      mkdirSync(path.join(other, '_runs', 'status-board'), { recursive: true });
      writeFileSync(path.join(other, '_runs', 'status-board', `${SID_A}.json`), exampleRaw);
      const p = plan(['--root', other], { env: { CLAUDE_CODE_SESSION_ID: SID_A }, cwd: root });
      expect(p.argv).toEqual(['--root', other, '--sid', SID_A]);
      const res = run(['--root', other, '--plain'], { CLAUDE_CODE_SESSION_ID: SID_A });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(exampleTitle);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('scanArgs reads both the spaced and the = forms', () => {
    expect(scanArgs(['--sid', SID_A]).sid).toBe(true);
    expect(scanArgs([`--file=${EXAMPLE}`]).file).toBe(true);
    expect(scanArgs(['--root=x']).root).toBe('x');
    expect(scanArgs(['--width', '60']).width).toBe(true);
  });
});

describe('status-board-current: width and colour', () => {
  it('uses COLUMNS only when no --width is given and it is in range', () => {
    expect(widthFromColumns({ COLUMNS: '72' })).toBe(72);
    expect(widthFromColumns({ COLUMNS: '5' })).toBeNull();
    expect(widthFromColumns({ COLUMNS: 'wide' })).toBeNull();
    expect(widthFromColumns({})).toBeNull();
    writeBoard(SID_A);
    const env = { CLAUDE_CODE_SESSION_ID: SID_A, COLUMNS: '72' };
    expect(plan([], { env, cwd: root }).argv).toEqual(expect.arrayContaining(['--width', '72']));
    const own = plan(['--width', '50'], { env, cwd: root }).argv;
    expect(own.filter((a) => a === '--width').length).toBe(1);
  });

  it('draws within the width it is given', () => {
    writeBoard(SID_A);
    const res = run(['--plain', '--width', '40'], { CLAUDE_CODE_SESSION_ID: SID_A });
    expect(res.status).toBe(0);
    for (const line of res.stdout.trimEnd().split('\n')) expect([...line].length).toBeLessThanOrEqual(40);
  });

  it('is colour by default and plain with --plain', () => {
    writeBoard(SID_A);
    expect(run([], { CLAUDE_CODE_SESSION_ID: SID_A }).stdout).toContain(ESC);
    expect(run(['--plain'], { CLAUDE_CODE_SESSION_ID: SID_A }).stdout).not.toContain(ESC);
  });
});

describe('status-board-current: exit codes come from the renderer', () => {
  it('exit 1 with one stderr line for a board that is not JSON', () => {
    writeFileSync(path.join(dir, `${SID_A}.json`), 'not json');
    const res = run([], { CLAUDE_CODE_SESSION_ID: SID_A });
    expect(res.status).toBe(1);
    expect(res.stdout).toBe('');
    expect(res.stderr.trimEnd().split('\n').length).toBe(1);
    expect(res.stderr).toMatch(/^status-board: /);
  });

  it('exit 2 for a bad argument', () => {
    writeBoard(SID_A);
    const res = run(['--bogus'], { CLAUDE_CODE_SESSION_ID: SID_A });
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/^status-board: unknown argument/);
  });
});

describe('/board command text', () => {
  const text = readFileSync(COMMAND, 'utf8');

  it('runs the entry with the plugin root quoted and the arguments passed through', () => {
    expect(text).toContain('node "${CLAUDE_PLUGIN_ROOT}/bin/status-board-current.cjs" $ARGUMENTS');
  });

  it('tells the model not to re-paste the panel and to keep the reply short', () => {
    expect(text).toContain('Do NOT paste it again into the reply');
    expect(text).toContain('12 lines or fewer');
  });

  it('separates itself from the /4ge board subcommand', () => {
    expect(text).toMatch(/not `\/4ge board`/);
  });
});
