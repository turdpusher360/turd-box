import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// 2.11.15 fix 1, audit F3 (git part) and security read round 2: diff-scoper
// runs git inside the checkout under review, and that checkout can make git
// run programs: an external diff (diff.external), a textconv driver, an
// fsmonitor hook, a git hook (post-index-change runs on an index write), and
// the transport program of a partial clone's lazy fetch. The scoper turns
// those off for its git calls, refuses a ref that git would read as an option
// (such as --ext-diff), and keeps its diff target a revision even when a file
// has the same name.
//
// Each planted program appends to a marker file, so a test can tell whether
// git ran it. Where a test has a control, the control runs plain git with
// none of the scoper's options in the same fixture, to show the planted
// program does run without them on this git.
//
// Every git call runs with the fixture (a mkdtemp folder) as its working
// folder, and no test writes a hooks path into any config.

const require = createRequire(import.meta.url);
const SCOPER_PATH = require.resolve('../diff-scoper.cjs');
const diffScoper = require('../diff-scoper.cjs');

const OPTION_PREFIX = [
  '-c', 'core.fsmonitor=',
  '-c', 'diff.external=',
  '-c', 'core.hooksPath=/dev/null',
  'diff',
  '--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty',
];

let tmp;

// Child processes get no GIT_* variables, so a test run from inside a git hook
// cannot point the fixture's git at some other repository.
function childVars() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

function rawGit(repo, args) {
  return spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: childVars(), timeout: 60000 });
}

function git(repo, args) {
  const res = rawGit(repo, args);
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

function markerFor(name) {
  return path.join(tmp, 'markers', name);
}

function plantedProgram(name, body) {
  const file = path.join(tmp, 'bin', `${name}.sh`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'markers'), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho ran >> '${markerFor(name)}'\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

// A repository with one indexed file, changed in the worktree since. The ref
// is the index's tree, so no commit (and no signing) is needed.
function fixture(name, plant) {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, ['add', 'a.txt']);
  const tree = git(repo, ['write-tree']).trim();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  plant(repo);
  return { repo, tree };
}

function runScoper(repo, args) {
  const res = spawnSync(process.execPath, [SCOPER_PATH, ...args], { cwd: repo, env: childVars(), encoding: 'utf8', timeout: 60000 });
  return { status: res.status, json: JSON.parse(res.stdout) };
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dfe-scoper-git-')));
});

afterEach(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ok */ }
});

describe('diff-scoper git calls', () => {
  it('pass the safety options and child variables to git through execFile, with no shell', () => {
    const calls = [];
    const execFile = vi.fn((file, args, options) => { calls.push([file, args, options]); return ''; });
    diffScoper.scope({ ref: 'HEAD~1', execFile });
    expect(calls).toHaveLength(2);
    for (const [file, args, options] of calls) {
      expect(file).toBe('git');
      expect(args.slice(0, OPTION_PREFIX.length)).toEqual(OPTION_PREFIX);
      expect(args.slice(-3)).toEqual(['--end-of-options', 'HEAD~1', '--']);
      expect(options.env.GIT_ALLOW_PROTOCOL).toBe('none');
      expect(options.env.GIT_NO_LAZY_FETCH).toBe('1');
      expect(options.shell).toBeUndefined();
    }
    expect(calls[0][1]).toContain('--name-status');
    expect(calls[1][1]).toContain('--unified=3');
  });

  it('put --end-of-options before a base range and -- after it', () => {
    const calls = [];
    const execFile = vi.fn((_file, args) => { calls.push(args); return ''; });
    const result = diffScoper.scope({ base: 'main', execFile });
    for (const args of calls) expect(args.slice(-3)).toEqual(['--end-of-options', 'main...HEAD', '--']);
    expect(result.ref).toBe('main...HEAD');
  });

  it('run the staged and unstaged modes with the same options and no ref', () => {
    for (const [mode, modeArgs] of [['staged', ['--cached']], ['unstaged', []]]) {
      const calls = [];
      const execFile = vi.fn((_file, args, options) => { calls.push([args, options]); return ''; });
      const result = diffScoper.scope({ mode, execFile });
      expect(result.ref).toBe(`--${mode}`);
      expect(calls).toHaveLength(2);
      for (const [args, options] of calls) {
        expect(args.slice(0, OPTION_PREFIX.length)).toEqual(OPTION_PREFIX);
        expect(args.slice(OPTION_PREFIX.length, OPTION_PREFIX.length + modeArgs.length)).toEqual(modeArgs);
        expect(args[args.length - 1]).toBe('--');
        expect(args).not.toContain('--end-of-options');
        expect(options.env.GIT_ALLOW_PROTOCOL).toBe('none');
      }
    }
  });

  it('refuse an unknown mode, and a mode given with a ref or base', () => {
    const execFile = vi.fn(() => '');
    expect(() => diffScoper.scope({ mode: 'cached', execFile })).toThrow('Invalid diff mode');
    expect(() => diffScoper.scope({ mode: 'toString', execFile })).toThrow('Invalid diff mode');
    expect(() => diffScoper.scope({ mode: 'staged', ref: 'HEAD', execFile })).toThrow('takes no ref or base');
    expect(() => diffScoper.scope({ mode: 'unstaged', base: 'main', execFile })).toThrow('takes no ref or base');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('refuse a ref or base that git would read as an option', () => {
    const execFile = vi.fn(() => '');
    for (const ref of ['--ext-diff', '--textconv', '-p']) {
      expect(() => diffScoper.scope({ ref, execFile })).toThrow('Invalid git ref');
    }
    expect(() => diffScoper.scope({ base: '--ext-diff', execFile })).toThrow('Invalid git ref');
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')('a reviewed checkout cannot make diff-scoper run its programs', () => {
  it('diff.external is not run', () => {
    const program = plantedProgram('external', 'exit 0');
    const { repo, tree } = fixture('external', (r) => git(r, ['config', 'diff.external', program]));
    const { status, json } = runScoper(repo, ['--ref', tree]);
    expect(fs.existsSync(markerFor('external'))).toBe(false);
    expect(status).toBe(0);
    expect(json.files.map((f) => f.path)).toEqual(['a.txt']);
    expect(json.summary.total_lines).toBe(2);
  });

  it('a textconv driver is not run', () => {
    const program = plantedProgram('textconv', 'cat "$1"');
    const { repo, tree } = fixture('textconv', (r) => {
      git(r, ['config', 'diff.x.textconv', program]);
      fs.writeFileSync(path.join(r, '.git', 'info', 'attributes'), '*.txt diff=x\n');
    });
    const { status, json } = runScoper(repo, ['--ref', tree]);
    expect(fs.existsSync(markerFor('textconv'))).toBe(false);
    expect(status).toBe(0);
    expect(json.files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('a core.fsmonitor hook is not run', () => {
    const program = plantedProgram('fsmonitor', 'exit 1');
    const { repo, tree } = fixture('fsmonitor', (r) => git(r, ['config', 'core.fsmonitor', program]));
    const { status, json } = runScoper(repo, ['--ref', tree]);
    expect(fs.existsSync(markerFor('fsmonitor'))).toBe(false);
    expect(status).toBe(0);
    expect(json.files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('the post-index-change hook does not run when a stat-only change makes git rewrite the index', () => {
    plantedProgram('hook', 'exit 0');
    const repo = path.join(tmp, 'hook');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    const file = path.join(repo, 'a.txt');
    fs.writeFileSync(file, 'one\n');
    git(repo, ['add', 'a.txt']);
    const tree = git(repo, ['write-tree']).trim();
    // The hook sits in the fixture's own default hooks folder.
    fs.copyFileSync(path.join(tmp, 'bin', 'hook.sh'), path.join(repo, '.git', 'hooks', 'post-index-change'));
    fs.chmodSync(path.join(repo, '.git', 'hooks', 'post-index-change'), 0o755);

    // Control: plain git with a stat-only change (same content, new mtime).
    fs.utimesSync(file, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
    const control = rawGit(repo, ['diff', '--name-status', tree]);
    const controlRan = fs.existsSync(markerFor('hook'));
    fs.rmSync(markerFor('hook'), { force: true });

    // The scoper, after a fresh stat-only change.
    fs.utimesSync(file, new Date('2002-01-01T00:00:00Z'), new Date('2002-01-01T00:00:00Z'));
    const { status, json } = runScoper(repo, ['--ref', tree]);
    const scoperRan = fs.existsSync(markerFor('hook'));
    process.stderr.write(`[git-safety] post-index-change: control rc ${control.status} hook ran ${controlRan}; scoper rc ${status} hook ran ${scoperRan}\n`);

    expect(control.status).toBe(0);
    expect(controlRan).toBe(true);
    expect(scoperRan).toBe(false);
    expect(status).toBe(0);
    expect(json.files).toEqual([]);
  });

  it("a partial clone's lazy fetch does not run the checkout's ssh program", () => {
    const program = plantedProgram('ssh', 'exit 1');
    const { repo, tree } = fixture('lazy', (r) => {
      const blob = git(r, ['rev-parse', ':a.txt']).trim();
      fs.rmSync(path.join(r, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
      git(r, ['config', 'core.repositoryformatversion', '1']);
      git(r, ['config', 'extensions.partialClone', 'origin']);
      git(r, ['config', 'remote.origin.url', 'ssh://example.invalid/r']);
      git(r, ['config', 'remote.origin.promisor', 'true']);
      git(r, ['config', 'core.sshCommand', program]);
    });

    // Control: the unified diff needs the missing blob, so plain git fetches it.
    const control = rawGit(repo, ['diff', '--unified=3', tree]);
    const controlRan = fs.existsSync(markerFor('ssh'));
    fs.rmSync(markerFor('ssh'), { force: true });

    const { json } = runScoper(repo, ['--ref', tree]);
    const scoperRan = fs.existsSync(markerFor('ssh'));
    process.stderr.write(`[git-safety] lazy fetch: control rc ${control.status} ssh ran ${controlRan}; scoper complete ${json.complete} ssh ran ${scoperRan}\n`);

    expect(controlRan).toBe(true);
    expect(scoperRan).toBe(false);
    expect(json.complete).toBe(false);
    expect(json.errors.map((e) => e.phase)).toContain('unified');
  });

  it('a ref that names no revision is not read as a path when a file has its name (--ref and --base)', () => {
    const { repo } = fixture('pathspec', (r) => {
      fs.writeFileSync(path.join(r, 'nosuchref'), 'x\n');
      fs.writeFileSync(path.join(r, 'nosuch...HEAD'), 'x\n');
    });

    // Control: plain git takes each name as a path and succeeds, so a scope
    // would shrink without notice.
    expect(rawGit(repo, ['diff', '--name-status', 'nosuchref']).status).toBe(0);
    expect(rawGit(repo, ['diff', '--name-status', 'nosuch...HEAD']).status).toBe(0);

    const byRef = runScoper(repo, ['--ref', 'nosuchref']);
    expect(byRef.status).toBe(1);
    expect(byRef.json.complete).toBe(false);
    expect(byRef.json.errors.map((e) => e.phase)).toEqual(['name-status', 'unified']);

    const byBase = runScoper(repo, ['--base', 'nosuch']);
    expect(byBase.status).toBe(1);
    expect(byBase.json.ref).toBe('nosuch...HEAD');
    expect(byBase.json.complete).toBe(false);
  });

  it('--staged lists the index against HEAD and --unstaged the work tree against the index, with no planted program run', () => {
    const program = plantedProgram('fsmonitor', 'exit 1');
    const { repo } = fixture('modes', (r) => git(r, ['config', 'core.fsmonitor', program]));

    const staged = runScoper(repo, ['--staged']);
    expect(staged.status).toBe(0);
    expect(staged.json.ref).toBe('--staged');
    expect(staged.json.files.map((f) => [f.path, f.status])).toEqual([['a.txt', 'added']]);

    const unstaged = runScoper(repo, ['--unstaged']);
    expect(unstaged.status).toBe(0);
    expect(unstaged.json.ref).toBe('--unstaged');
    expect(unstaged.json.files.map((f) => [f.path, f.status])).toEqual([['a.txt', 'modified']]);
    expect(unstaged.json.summary.total_lines).toBe(2);

    expect(fs.existsSync(markerFor('fsmonitor'))).toBe(false);
  });
});
