import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { countSessionToolUses } = require('../hud-tool-count.cjs');
const fixture = path.join(import.meta.dirname, 'fixtures/fleet');
const entry = path.join(import.meta.dirname, '../fleet.cjs');
const NOW = Date.parse('2026-11-26T07:00:00Z');
const GATE = '2026-11-26T06:53:00.000Z';
const SID = {
  lead: 'bbbbbbbb-0000-4000-8000-000000000001',
  gate: 'aaaaaaaa-0000-4000-8000-000000000002',
  done: 'cccccccc-0000-4000-8000-000000000003',
  done2: 'dddddddd-0000-4000-8000-000000000004',
  hung: 'eeeeeeee-0000-4000-8000-000000000005',
  waiting: 'ffffffff-0000-4000-8000-000000000006',
  helper: '11111111-0000-4000-8000-000000000007',
  stale: '22222222-0000-4000-8000-000000000008',
  dead: '33333333-0000-4000-8000-000000000009',
  codex: '44444444-0000-4000-8000-000000000010',
  agy: '55555555-0000-4000-8000-000000000011',
};

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-'));
  tempDirs.push(folder);
  return folder;
}

function setup() {
  const home = tempDir();
  const write = (relative, contents) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return file;
  };
  const registry = (pid, sid, name, status, procStart = String(pid * 10)) =>
    write('.claude/sessions/' + pid + '.json', {
      pid, sessionId: sid, procStart, name, status,
      statusUpdatedAt: NOW - 60_000, cwd: 'SECRET-FIXTURE-VALUE',
    });
  const stat = (pid, ppid = 1) => write('proc/' + pid + '/stat',
    [pid, '(name with ) paren)', 'S', ppid, ...Array(17).fill(0), pid * 10].join(' '));
  const log = (sid, name, at, extra = '') => {
    const contents = fs.readFileSync(path.join(fixture, name + '.jsonl'), 'utf8') + extra;
    const file = write('.claude/projects/project-one/' + sid + '.jsonl', contents);
    fs.utimesSync(file, new Date(at), new Date(at));
    return file;
  };
  registry(101, SID.lead, 'lead-S791', 'busy');
  registry(102, SID.gate, 'lane-121-S791', 'busy');
  registry(103, SID.done, 'lane-120-S791', 'idle');
  registry(104, SID.done2, 'lane-124-S791', 'idle');
  registry(105, SID.hung, 'lane-122-S791', 'busy');
  registry(106, SID.waiting, 'lane-126-S791', 'waiting');
  registry(108, SID.stale, 'stale-S791', 'idle', '1');
  registry(109, SID.dead, 'dead-S791', 'idle');
  write('.claude/sessions/secret.key', 'SECRET-FIXTURE-VALUE');
  for (let pid = 101; pid <= 108; pid += 1) stat(pid);
  const leadFile = log(SID.lead, 'streaming', NOW - 5_000);
  const gateFile = log(SID.gate, 'gate', NOW - 20_000);
  log(SID.done, 'done', NOW - 25 * 60_000);
  log(SID.done2, 'done', NOW - 25 * 60_000);
  log(SID.hung, 'old', NOW - 34 * 60_000);
  log(SID.helper, 'helper', NOW - 230 * 60_000);
  write('.claude/teams/session-bbbbbbbb/config.json', {
    name: 'session-bbbbbbbb', leadSessionId: SID.lead,
    members: [{ name: 'reader', agentType: 'helper', tmuxPaneId: '%7', isActive: false }],
  });
  write('_runs/os/launch-receipts.jsonl', JSON.stringify({
    role: 'lead', session_id: SID.lead, model: 'claude-opus-5-5',
  }) + '\n');
  let ps = Array.from({ length: 8 }, (_, index) => {
    const pid = index + 101;
    const team = pid === 107 ? ' --agent-id reader@session-bbbbbbbb --lead-verify-key SECRET-FIXTURE-VALUE' : '';
    return pid + ' 1 pts/' + pid + ' 20000 0.1 /opt/claude/versions/2.1.332' + team;
  }).join('\n');
  let tmux = 'lane-120 %3 103\nlane-124 %4 104\nlead %1 101\nlead %7 107\n';
  let cpu = 0;
  const deps = {
    home, root: home, procRoot: path.join(home, 'proc'), now: () => NOW,
    sleep: vi.fn(async () => {}),
    readProc: (name) => {
      if (name === 'stat') {
        cpu += 1;
        return 'cpu ' + [cpu * 10, 0, 0, cpu * 90, 0, 0, 0, 0].join(' ') + '\n';
      }
      if (name === 'meminfo') return 'MemAvailable: 16777216 kB\n';
      if (name.startsWith('pressure/')) return 'some avg10=0.25 avg60=0.00 avg300=0.00 total=0\n';
      const file = path.join(home, 'proc', name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    },
    ps: () => ps,
    tmux: () => tmux,
  };
  return {
    home, deps, write, gateFile, leadFile,
    addPs: (row) => { ps += '\n' + row; },
    addPane: (line) => { tmux += line + '\n'; },
  };
}

async function command(fleet, collect, args, isTTY = false) {
  let stdout = '';
  let stderr = '';
  const code = await fleet.run(args, {
    write: (value) => { stdout += value; },
    error: (value) => { stderr += value; },
    columns: 50, isTTY,
  }, collect);
  return { code, stdout, stderr };
}

describe('fleet controller discovery', () => {
  it('checks a valid override before the project checkout', async () => {
    const fleet = require(entry);
    const rig = setup();
    const override = path.join(rig.home, 'separate-controller');
    rig.write('separate-controller/_runs/os/launch-receipts.jsonl',
      JSON.stringify({ role: 'override-lane', session_id: SID.gate }) + '\n');
    const inputs = { override, projectDir: rig.home, cwd: rig.home };
    expect(fleet.resolveFleetRoot(inputs)).toEqual({ root: override, note: null });

    const collect = fleet.createCollector({ ...rig.deps, root: undefined, rootInputs: inputs });
    const result = await command(fleet, collect, ['--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).rows.find((row) => row.label === 'lane-121').role).toBe('override-lane');
  });

  it('reports an invalid override without echoing it and falls through to discovery', async () => {
    const fleet = require(entry);
    const rig = setup();
    const override = path.join(rig.home, 'missing-override-marker');
    const dirWithoutLedger = path.join(rig.home, 'empty-override');
    fs.mkdirSync(path.join(dirWithoutLedger, '_runs/os'), { recursive: true });
    const notADir = rig.write('not-a-directory', '');
    const note = 'FORGE_FLEET_ROOT is set but holds no launch ledger; ignored';

    for (const invalid of [override, dirWithoutLedger, notADir, '']) {
      expect(fleet.resolveFleetRoot({ override: invalid, projectDir: rig.home, cwd: rig.home }))
        .toEqual({ root: rig.home, note });
    }
    rig.write('_runs/os/launch-receipts.jsonl',
      JSON.stringify({ role: 'discovered-lane', session_id: SID.gate }) + '\n');
    const collect = fleet.createCollector({
      ...rig.deps, root: undefined, rootInputs: { override, projectDir: rig.home, cwd: rig.home },
    });
    const result = await command(fleet, collect, ['--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('fleet: ' + note + '\n');
    expect(result.stdout + result.stderr).not.toContain(override);
    expect(JSON.parse(result.stdout).rows.find((row) => row.label === 'lane-121').role).toBe('discovered-lane');
  });

  it('skips a nested worktree with a bare receipt folder and picks the nearest marked ancestor', () => {
    const fleet = require(entry);
    const rig = setup();
    const nearest = path.join(rig.home, 'nearby-controller');
    const lane = path.join(nearest, 'lane');
    const nested = path.join(lane, 'deep');
    fs.mkdirSync(path.join(lane, '_runs/os'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    rig.write('nearby-controller/_runs/os/codex-launch-receipts.jsonl', '');
    expect(fleet.resolveFleetRoot({ projectDir: nested, cwd: rig.home }))
      .toEqual({ root: nearest, note: null });
  });

  it('checks project, cwd and script ancestors in that order', () => {
    const fleet = require(entry);
    const rig = setup();
    const missing = tempDir();
    const project = path.join(rig.home, 'project');
    const cwd = path.join(rig.home, 'cwd');
    const script = path.join(rig.home, 'script');
    for (const name of ['project', 'cwd', 'script']) {
      rig.write(name + '/_runs/os/launch-receipts.jsonl', '');
    }
    const scriptDir = path.join(script, 'bin');
    expect(fleet.resolveFleetRoot({ projectDir: project, cwd, scriptDir }).root).toBe(project);
    expect(fleet.resolveFleetRoot({ projectDir: missing, cwd, scriptDir }).root).toBe(cwd);
    expect(fleet.resolveFleetRoot({ projectDir: missing, cwd: missing, scriptDir }).root).toBe(script);
  });

  it('prints the census and one path-free diagnostic with exit zero on a miss', async () => {
    const fleet = require(entry);
    const rig = setup();
    const missing = tempDir();
    rig.write('_runs/os/launch-receipts.jsonl',
      JSON.stringify({ role: 'unused-lane', session_id: SID.gate }) + '\n');
    const inputs = { projectDir: missing, cwd: missing, scriptDir: missing };
    const note = 'no controller checkout found; launch roles not shown';
    expect(fleet.resolveFleetRoot(inputs)).toEqual({ root: null, note });

    const collect = fleet.createCollector({ ...rig.deps, root: undefined, rootInputs: inputs });
    const result = await command(fleet, collect, ['--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('fleet: ' + note + '\n');
    expect(result.stdout + result.stderr).not.toContain(missing);
    const snapshot = JSON.parse(result.stdout);
    expect(snapshot.schema).toBe('fleet/v1');
    expect(snapshot.rows.find((row) => row.label === 'lane-121')).toMatchObject({ role: null, state: 'need' });
  });

  it('rejects a symlinked ledger as a controller marker', () => {
    const fleet = require(entry);
    const rig = setup();
    const linked = path.join(rig.home, 'symlinked-checkout');
    const ledger = path.join(linked, '_runs/os/launch-receipts.jsonl');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.symlinkSync(path.join(rig.home, '_runs/os/launch-receipts.jsonl'), ledger);
    expect(fleet.resolveFleetRoot({ projectDir: linked, cwd: rig.home }))
      .toEqual({ root: rig.home, note: null });
  });
});

describe('fleet CLI', () => {
  it('runs the entry and rejects bad usage before collecting', () => {
    const result = spawnSync(process.execPath, [entry, '--width', '19'], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('identifies the four sweep problems from the same snapshot', async () => {
    const fleet = require(entry);
    const { deps } = setup();
    const snapshot = await fleet.createCollector(deps)();
    const row = (name) => snapshot.rows.find((entry) => entry.label === name);
    expect(row('lane-121')).toMatchObject({ state: 'need', gateSince: GATE });
    expect(row('lane-120')).toMatchObject({ state: 'done' });
    expect(row('lane-124')).toMatchObject({ state: 'done' });
    expect(row('lead/reader')).toMatchObject({
      state: 'hold', lastActivityAt: '2026-11-26T03:10:00.000Z',
    });
    const text = fleet.renderDiff(snapshot, 50);
    expect(text).toContain('GATE 7m');
    expect(text.match(/seat held/g)).toHaveLength(2);
    expect(text).toContain('idle 3h50m');
    expect(text).toContain('cx0');
  });

  it('distinguishes a registry wait, a suspected hang and a busy parent with active children', async () => {
    const fleet = require(entry);
    const rig = setup();
    let snapshot = await fleet.createCollector(rig.deps)();
    const lookup = (name) => snapshot.rows.find((entry) => entry.label === name);
    expect(lookup('lane-126')).toMatchObject({ state: 'need', gateSince: null });
    expect(lookup('lane-122')).toMatchObject({ state: 'broken' });
    expect(fleet.renderDiff(snapshot, 50)).toContain('hung?');
    rig.addPs('200 105 ? 21 2.0 node worker');
    snapshot = await fleet.createCollector(rig.deps)();
    expect(lookup('lane-122').state).not.toBe('broken');
    expect(lookup('dead')).toBeUndefined();
    expect(lookup('stale')).toBeUndefined();
  });

  it('clears a GATE only when a later message from the lead arrives, including across cache reads', async () => {
    const fleet = require(entry);
    const rig = setup();
    const collect = fleet.createCollector(rig.deps);
    const gate = async () => (await collect()).rows.find((row) => row.label === 'lane-121');
    expect((await gate()).gateSince).toBe(GATE);
    const inbound = (pid) => JSON.stringify({
      type: 'user', timestamp: '2026-11-26T06:58:00Z',
      message: { content: '<cross-session-message from="uds:/run/user/1000/cc-socks/' + pid
        + '.sock">SECRET-FIXTURE-VALUE</cross-session-message>' },
    }) + '\n';
    fs.appendFileSync(rig.gateFile, inbound(106));
    expect((await gate()).gateSince).toBe(GATE);
    fs.appendFileSync(rig.gateFile, inbound(101));
    fs.utimesSync(rig.gateFile, new Date(NOW - 1000), new Date(NOW - 1000));
    expect(await gate()).toMatchObject({ state: 'run', gateSince: null });
  });

  it('uses matched bind receipts and served rollout models, without reusing a stale bind', async () => {
    const fleet = require(entry);
    const rig = setup();
    rig.addPs('201 1 pts/1 60 0 bash /bin/go-codex 12');
    rig.addPs('202 201 pts/1 59 1 codex');
    rig.addPs('203 1 pts/2 60 0 codex');
    rig.addPs('204 1 ? 5000 0 codex app-server');
    rig.addPs('205 204 ? 4500 0 codex app-server');
    rig.addPane('cx-12 %12 201');
    rig.addPane('cx-13 %13 203');
    const earlier = '2026-11-26T06:50:00Z';
    const current = '2026-11-26T06:59:00Z';
    const bound = { launcher: 'go-codex', kind: 'bind', session_id: SID.codex, model: 'gpt-6.1-sol' };
    rig.write('_runs/os/codex-launch-receipts.jsonl', [
      { ...bound, role: 'codex-13', launch: 'old', ts: earlier },
      { ...bound, role: 'codex-12', launch: 'new', ts: current },
      { launcher: 'go-codex', kind: 'lane', role: 'codex-13', launch: 'unbound', ts: current },
    ].map(JSON.stringify).join('\n') + '\n');
    rig.write('.codex/sessions/2026/11/25/rollout-2026-11-25T22-59-00-' + SID.codex + '.jsonl',
      '{"type":"turn_context","payload":{"model":"gpt-6.2-sol","cwd":"SECRET-FIXTURE-VALUE"}}\n');
    const snapshot = await fleet.createCollector(rig.deps)();
    expect(snapshot.rows.find((row) => row.label === 'cx-12')).toMatchObject({
      runtime: 'codex', role: 'codex-12', servedModel: 'gpt-6.2-sol', cap: null,
    });
    expect(snapshot.rows.find((row) => row.label === 'cx-13')).toMatchObject({ state: 'unbound' });
    expect(snapshot.rows.filter((row) => row.label === 'codex-app-server')).toHaveLength(1);
    expect(snapshot.header.trees.count).toBe(10);
    expect(fleet.renderDiff(snapshot, 89)).toContain('req gpt-6.1-sol');
  });

  it('finds a live agy brain without assigning it a state, and attributes heavy descendants', async () => {
    const fleet = require(entry);
    const rig = setup();
    rig.addPs('301 1 ? 60 0 agy');
    rig.addPane('agy-1 %13 301');
    rig.addPs('401 101 ? 90 0 bash /run/full-run.sh');
    rig.addPs('402 401 ? 2 0 sleep 5');
    rig.addPs('403 103 ? 90 1 node /repo/node_modules/vitest/vitest.mjs run');
    const logfile = rig.write('.gemini/antigravity-cli/brain/' + SID.agy
      + '/.system_generated/logs/transcript_full.jsonl', '{"model":"gemini-4-neon"}\n');
    const fdDir = path.join(rig.home, 'proc/301/fd');
    fs.mkdirSync(fdDir, { recursive: true });
    fs.symlinkSync(logfile, path.join(fdDir, '12'));
    const snapshot = await fleet.createCollector(rig.deps)();
    expect(snapshot.rows.find((row) => row.label === 'agy-1')).toMatchObject({
      runtime: 'agy', servedModel: 'gemini-4-neon', state: null, toolCalls: null,
    });
    expect(snapshot.header.heavy).toEqual([
      { label: 'lane-120', state: 'running' }, { label: 'lead', state: 'waiting' },
    ]);
  });

  it('takes a session named LEAD-S<N>, the name go-claude shows for the lead, as the lead when no receipt names it', async () => {
    const fleet = require(entry);
    const fixtureFrame = 'S905';
    for (const [name, want] of [[`LEAD-${fixtureFrame}`, 'lead'], [`Lead-${fixtureFrame}`, null]]) {
      const rig = setup();
      const file = path.join(rig.home, '.claude/sessions/101.json');
      rig.write('.claude/sessions/101.json', { ...JSON.parse(fs.readFileSync(file, 'utf8')), name });
      rig.write('_runs/os/launch-receipts.jsonl', '');
      const result = await command(fleet, fleet.createCollector(rig.deps), ['--json']);
      expect(result.code, name).toBe(0);
      const row = JSON.parse(result.stdout).rows.find((r) => r.label === name.replace(/-S\d+$/, ''));
      expect(row, name).toBeDefined();
      expect(row.role, name).toBe(want);
    }
  });

  it('keeps the v1 JSON keys exact and reports measured rig fields', async () => {
    const fleet = require(entry);
    const { deps } = setup();
    const result = await command(fleet, fleet.createCollector(deps), ['--json']);
    expect(result.code).toBe(0);
    const snapshot = JSON.parse(result.stdout);
    expect(Object.keys(snapshot)).toEqual(['schema', 'generatedAt', 'header', 'rows']);
    expect(snapshot.schema).toBe('fleet/v1');
    expect(Object.keys(snapshot.header)).toEqual(['trees', 'freeCores', 'memAvailableGiB', 'psi', 'heavy']);
    expect(snapshot.header).toMatchObject({
      trees: { count: 8, cap: 16 }, freeCores: 12.4, memAvailableGiB: 16, psi: { io: 0.25, cpu: 0.25 },
    });
    expect(Object.keys(snapshot.rows[0])).toEqual([
      'label', 'runtime', 'role', 'servedModel', 'toolCalls', 'cap', 'lastActivityAt', 'state', 'stateSince', 'gateSince',
    ]);
  });

  it.each([40, 50, 89])('puts alerts first and stays at %d terminal cells', async (width) => {
    const fleet = require(entry);
    const { deps } = setup();
    const snapshot = await fleet.createCollector(deps)();
    const seed = snapshot.rows.find((row) => row.state === 'hold');
    for (let i = 0; i < 15; i += 1) snapshot.rows.push({ ...seed, label: '寬'.repeat(30) });
    const lines = fleet.renderDiff(snapshot, width).trimEnd().split('\n').slice(1, -1);
    expect(lines[0]).toMatch(/^- ⚑/);
    expect(lines.filter((line) => /^- [⚑✗]/u.test(line))).toHaveLength(3);
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines.at(-1)).toMatch(/… \+\d+ more/);
    expect(lines.every((line) => [...line].reduce((n, ch) => n + (ch === '寬' ? 2 : 1), 0) <= width)).toBe(true);
  });

  it('never exposes raw argv, cwd, or message text in output or cache', async () => {
    const fleet = require(entry);
    const { home, deps } = setup();
    const collect = fleet.createCollector(deps);
    for (const args of [['--diff'], ['--json'], ['--watch', '--plain']]) {
      const result = await command(fleet, collect, args);
      expect(result.code).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('SECRET-FIXTURE-VALUE');
    }
    const cache = path.join(home, '.cache/forge-fleet');
    const files = fs.readdirSync(cache, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(fs.readFileSync(path.join(file.parentPath, file.name), 'utf8')).not.toContain('SECRET-FIXTURE-VALUE');
    }
  });

  it('baselines events silently and reports changes only once until state changes again', async () => {
    const fleet = require(entry);
    const { deps } = setup();
    const snapshot = await fleet.createCollector(deps)();
    const events = fleet.createEvents();
    expect(events(snapshot)).toBe('');
    const edited = { ...snapshot, rows: snapshot.rows.map((row) => row.label === 'lane-121'
      ? { ...row, state: 'run', gateSince: null } : row) };
    expect(events(edited)).toBe('2026-11-26T07:00:00.000Z lane-121 need->run\n');
    expect(events(edited)).toBe('');
    expect(events(snapshot)).toBe('2026-11-26T07:00:00.000Z lane-121 run->need\n');
  });

  it('draws a single plain watch frame to a pipe and returns 2 for malformed options', async () => {
    const fleet = require(entry);
    const { deps } = setup();
    const collect = vi.fn(fleet.createCollector(deps));
    const watched = await command(fleet, collect, ['--watch', '5', '--plain']);
    expect(watched.code).toBe(0);
    expect(watched.stdout.match(/Fleet/g)).toHaveLength(1);
    expect(watched.stdout).not.toContain('\u001b');
    expect(collect).toHaveBeenCalledTimes(1);
    for (const args of [['--nope'], ['--width', '201'], ['--watch', '4'], ['--events', '--interval', '0'], ['--json', '--diff']]) {
      expect((await command(fleet, collect, args)).code).toBe(2);
    }
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('restores the terminal cursor and exits zero when watch receives Ctrl+C', async () => {
    const fleet = require(entry);
    const { deps } = setup();
    let listener;
    const frames = [];
    const unregister = vi.fn();
    const code = await fleet.run(['--watch', '5'], {
      isTTY: true, columns: 50,
      onInterrupt: (fn) => { listener = fn; },
      offInterrupt: unregister,
      error: vi.fn(),
      write: (value) => {
        frames.push(value);
        if (value.includes('Fleet')) listener();
      },
    }, fleet.createCollector(deps));
    expect(code).toBe(0);
    expect(frames[0]).toBe('\u001b[?25l');
    expect(frames[1]).toBe('\u001b[2J\u001b[H');
    expect(frames.at(-1)).toBe('\u001b[?25h');
    expect(unregister).toHaveBeenCalledOnce();
  });
});

describe('fleet count calibration', () => {
  it('agrees with the HUD cap counter on replayed chunks and a sidechain', async () => {
    const fleet = require(entry);
    const { deps, leadFile } = setup();
    const expected = countSessionToolUses({ transcriptPath: leadFile, sessionId: SID.lead });
    const snapshot = await fleet.createCollector(deps)();
    expect(expected).not.toBeNull();
    expect(snapshot.rows.find((row) => row.label === 'lead').toolCalls).toBe(expected.count);
  });
});
