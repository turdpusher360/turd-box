import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { detectHidden } = require('../substrate-sanitize.cjs');

const plugin = path.resolve(import.meta.dirname, '../..');
const target = '_runs/decision-chain-latest.md';
let cwd;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'respawn project '));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function invoke(args) {
  return spawnSync(process.execPath, [path.join(plugin, 'bin/context-phoenix-cli.cjs'), ...args], {
    cwd, encoding: 'utf8',
  });
}

function command(file, preview) {
  const text = fs.readFileSync(path.join(plugin, file), 'utf8');
  const lines = [...text.matchAll(/^node "\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/context-phoenix-cli\.cjs" (.*)$/gm)];
  expect(lines).toHaveLength(2);
  expect(text).toContain(target);
  expect(text).toContain(target + '.tmp.<pid>');
  expect(text).not.toContain('.claude/rules/');
  const args = lines[preview ? 0 : 1][1].trim().split(/\s+/);
  return invoke(args);
}

it.each(['commands/respawn.md', 'skills/respawn/SKILL.md'])('%s previews without writing, then saves only the DCD', (file) => {
  const preview = command(file, true);
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.stdout).toContain('**Trigger:** respawn');
  expect(preview.stdout).toContain('(no decisions recorded)');
  expect(fs.readdirSync(cwd)).toEqual([]);
  const saved = command(file, false);
  expect(saved.status, saved.stderr).toBe(0);
  expect(saved.stdout).toContain(path.join(cwd, target));
  expect(fs.readdirSync(cwd)).toEqual(['_runs']);
  expect(fs.readdirSync(path.join(cwd, '_runs'))).toEqual(['decision-chain-latest.md']);
  expect(fs.readFileSync(path.join(cwd, target), 'utf8')).toContain('**Trigger:** respawn');
});

it('reads both decision schemas and cleans the preview and saved document without changing inputs', () => {
  const runs = path.join(cwd, '_runs');
  fs.mkdirSync(runs);
  const source = [
    { ts: '2026-01-01', decision: 'one\u200b choice', chose: 'A', reason: 'first' },
    { ts: '2026-01-02', topic: 'new', decision: 'two\u202e choices', why: 'second' },
  ].map(row => JSON.stringify(row)).join('\n');
  const log = path.join(runs, '.decisions.jsonl');
  fs.writeFileSync(log, source);
  const preview = invoke(['--dry-run']);
  expect(preview.status, preview.stderr).toBe(0);
  expect(fs.readdirSync(runs)).toEqual(['.decisions.jsonl']);
  const saved = invoke([cwd]);
  expect(saved.status, saved.stderr).toBe(0);
  for (const text of [preview.stdout, fs.readFileSync(path.join(cwd, target), 'utf8')]) {
    expect(text).toContain('**one choice** -- chose A because first');
    expect(text).toContain('**new**: two choices -- why: second');
    expect(text).not.toMatch(/[\u200b\u202e]/);
  }
  expect(fs.readFileSync(log, 'utf8')).toBe(source);
  const before = fs.readFileSync(path.join(cwd, target));
  expect(invoke(['--dry-run']).status).toBe(0);
  expect(fs.readFileSync(path.join(cwd, target))).toEqual(before);
});

it('collects Git context without a decision file, including an unborn branch', () => {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  };
  git('init', '-b', 'fixture');
  fs.writeFileSync(path.join(cwd, 'notes.md'), 'fixture');
  const preview = invoke(['--dry-run']);
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.stdout).toContain('# Decision Chain: fixture');
  expect(preview.stdout).toContain('?? notes.md');
  expect(preview.stdout).toContain('(no decisions recorded)');
  expect(fs.readdirSync(cwd).sort()).toEqual(['.git', 'notes.md']);
  const saved = invoke([]);
  expect(saved.status, saved.stderr).toBe(0);
  expect(fs.readFileSync(path.join(cwd, target), 'utf8')).toContain('?? notes.md');
  fs.writeFileSync(path.join(cwd, '_runs/.decisions.jsonl'), JSON.stringify({ ts: '2026-01-01', decision: 'keep notes' }));
  const withDecision = command('commands/respawn.md', false);
  expect(withDecision.status, withDecision.stderr).toBe(0);
  expect(withDecision.stdout).toContain('"decisionCount":1');
  expect(fs.readFileSync(path.join(cwd, target), 'utf8')).toContain('keep notes');
});

it('does not claim success when the project cannot accept the output', () => {
  fs.writeFileSync(path.join(cwd, '_runs'), 'not a directory');
  const saved = invoke([]);
  expect(saved.status).not.toBe(0);
  expect(saved.stdout).not.toContain('complete');
});

it('prints usage on --help and exits 0 without writing', () => {
  const res = invoke(['--help']);
  expect(res.status, res.stderr).toBe(0);
  expect(res.stderr).toBe('');
  const lines = res.stdout.trim().split(/\r?\n/);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/usage:/i);
  expect(fs.readdirSync(cwd)).toEqual([]);
});

it('refuses unknown flags and extra project folders with one usage line on stderr', () => {
  const badArgs = [
    ['--dryrun'],
    ['-h'],
    ['-x'],
    ['--bogus'],
    ['--respawn', '--unknown'],
    ['--help', '--unknown'],
    [cwd, cwd],
    ['--dry-run', cwd, cwd],
  ];
  for (const args of badArgs) {
    const res = invoke(args);
    expect(res.status, `expected non-zero for ${JSON.stringify(args)}`).not.toBe(0);
    expect(res.stdout).toBe('');
    const lines = res.stderr.trim().split(/\r?\n/);
    expect(lines, `expected single usage line for ${JSON.stringify(args)}`).toHaveLength(1);
    expect(lines[0]).toMatch(/usage:/i);
    expect(fs.readdirSync(cwd)).toEqual([]);
  }
});

it('refuses missing or non-directory project paths without creating them, while accepting paths with spaces', () => {
  const missing = path.join(cwd, 'missing project dir');
  for (const args of [[missing], ['--dry-run', missing], ['']]) {
    const res = invoke(args);
    expect(res.status, `expected non-zero for ${JSON.stringify(args)}`).not.toBe(0);
    expect(res.stdout).toBe('');
    expect(res.stderr.trim()).not.toBe('');
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.readdirSync(cwd)).toEqual([]);
  }

  const plainFile = path.join(cwd, 'plain file.txt');
  fs.writeFileSync(plainFile, 'not a dir');
  const fileRes = invoke([plainFile]);
  expect(fileRes.status).not.toBe(0);
  expect(fileRes.stdout).toBe('');
  expect(fileRes.stderr.trim()).not.toBe('');
  expect(fs.readdirSync(cwd)).toEqual(['plain file.txt']);

  const subDir = path.join(cwd, 'sub project dir');
  fs.mkdirSync(subDir);
  const okRes = invoke([subDir]);
  expect(okRes.status, okRes.stderr).toBe(0);
  expect(fs.existsSync(path.join(subDir, target))).toBe(true);
  expect(fs.existsSync(path.join(cwd, '_runs'))).toBe(false);
});

it('strips hidden characters from git subjects, file names, TASKING.md, forge session, session files, and list constraints', () => {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  };
  git('init', '-b', 'feat\u200b-branch');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  git('config', 'core.quotePath', 'false');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'init\n');
  git('add', 'README.md');
  git('commit', '-m', 'feat: keep\u200b café 🟢 subject\u202e\u{E0041}');

  const dirtyName = 'dirty\u200b-file.md';
  fs.writeFileSync(path.join(cwd, dirtyName), 'untracked\n');

  const taskingSrc = '- [ ] ship\u200b café\u202e\u{E0041}\n';
  fs.writeFileSync(path.join(cwd, 'TASKING.md'), taskingSrc);

  const forgeSrc = JSON.stringify({
    phase: '2\u200b',
    step: 'S1\u202e',
    title: 'plan\u{E0041}',
    slug: 'slug\u200b',
  });
  fs.writeFileSync(path.join(cwd, '.forge-session.json'), forgeSrc);

  const sessionDir = path.join(cwd, '_runs', 'os', '.session');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, 'claude-session-files-default.json'),
    JSON.stringify({ files: ['src/app\u200b.cjs', 'src/lib\u202e.cjs', 'src/tag\u{E0041}.cjs'] })
  );

  const constraintsSrc = JSON.stringify({
    ts: '2026-01-01T00:00:00Z',
    constraint: ['c1\u200b', 'c2\u{E0041}'],
    tried: ['t\u202e'],
    failed: ['f\u200b'],
    workaround: ['w\u{E0041}'],
  }) + '\n';
  fs.writeFileSync(path.join(cwd, '_runs', '.constraints.jsonl'), constraintsSrc);

  const preview = invoke(['--respawn', '--dry-run']);
  expect(preview.status, preview.stderr).toBe(0);
  const saved = invoke(['--respawn']);
  expect(saved.status, saved.stderr).toBe(0);
  expect(detectHidden(saved.stdout)).toEqual([]);
  const metaLine = saved.stdout.split('\n').find(line => line.startsWith('Metadata: '));
  expect(metaLine).toBeTruthy();
  const metadata = JSON.parse(metaLine.slice('Metadata: '.length));
  expect(metadata.branch).toBe('feat-branch');
  expect(metadata.phase).toBe('Phase 2 -- S1 -- plan -- (slug)');

  const savedText = fs.readFileSync(path.join(cwd, target), 'utf8');
  for (const text of [preview.stdout, savedText]) {
    expect(detectHidden(text)).toEqual([]);
    expect(text).toContain('# Decision Chain: feat-branch');
    expect(text).toContain('keep café 🟢 subject');
    expect(text).toContain('dirty-file.md');
    expect(text).toContain('ship café');
    expect(text).toContain('Phase 2 -- S1 -- plan -- (slug)');
    expect(text).toContain('src/app.cjs');
    expect(text).toContain('src/lib.cjs');
    expect(text).toContain('src/tag.cjs');
    expect(text).toContain('**c1,c2** -- tried t, failed because f. Workaround: w');
  }

  expect(fs.readFileSync(path.join(cwd, 'TASKING.md'), 'utf8')).toBe(taskingSrc);
  expect(fs.readFileSync(path.join(cwd, '.forge-session.json'), 'utf8')).toBe(forgeSrc);
  expect(fs.readFileSync(path.join(cwd, '_runs', '.constraints.jsonl'), 'utf8')).toBe(constraintsSrc);
});

it('fails with a clear message and writes nothing when substrate-sanitize.cjs is missing or empty', () => {
  const tmpPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'respawn plugin '));
  try {
    const files = [
      'bin/context-phoenix-cli.cjs',
      'lib/context-phoenix.cjs',
      'lib/substrate-sanitize.cjs',
      'vendor/lib/dcd-extract.cjs',
      'vendor/lib/decision-record.cjs',
    ];
    for (const rel of files) {
      const dst = path.join(tmpPlugin, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(plugin, rel), dst);
    }

    const cli = path.join(tmpPlugin, 'bin/context-phoenix-cli.cjs');
    const cleaner = path.join(tmpPlugin, 'lib/substrate-sanitize.cjs');

    fs.unlinkSync(cleaner);
    const missingRes = spawnSync(process.execPath, [cli, '--respawn'], { cwd, encoding: 'utf8' });
    expect(missingRes.status).not.toBe(0);
    expect(missingRes.stderr).toMatch(/Cannot find module|substrate-sanitize/i);
    expect(missingRes.stdout).not.toContain('complete');
    expect(fs.readdirSync(cwd)).toEqual([]);

    fs.writeFileSync(cleaner, 'module.exports = {};\n', 'utf8');
    const emptyRes = spawnSync(process.execPath, [cli, '--respawn'], { cwd, encoding: 'utf8' });
    expect(emptyRes.status).not.toBe(0);
    expect(emptyRes.stderr).toContain('Missing DCD text cleaner');
    expect(emptyRes.stdout).not.toContain('complete');
    expect(fs.readdirSync(cwd)).toEqual([]);
  } finally {
    fs.rmSync(tmpPlugin, { recursive: true, force: true });
  }
});
