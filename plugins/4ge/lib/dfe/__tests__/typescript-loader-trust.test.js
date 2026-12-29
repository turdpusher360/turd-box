import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// 2.11.15 fix 1 (PR #532 review P0): the DFE loader require()d the reviewed
// project's own node_modules/typescript, so code in a reviewed checkout ran as
// the user. By default it now loads no project TypeScript. FORGE_DFE_TYPESCRIPT
// names a TypeScript outside the reviewed checkout; FORGE_DFE_TRUST_PROJECT_TS=1
// restores the 2.11.14 behaviour.
//
// Every fake TypeScript here writes a marker file when it is loaded, so a test
// can tell whether code from that folder ran.

const require = createRequire(import.meta.url);
const LOADER_PATH = require.resolve('../typescript-loader.cjs');
const SCORER_PATH = require.resolve('../complexity-scorer.cjs');

let tmp;

function fakeTypeScript(dir, marker) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'typescript', version: '0.0.0-fake', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), [
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'ran');",
    "module.exports = { version: '0.0.0-fake', createSourceFile() {} };",
    '',
  ].join('\n'));
}

// A reviewed checkout: a .git folder, a source file and a planted TypeScript.
function plantedCheckout(name) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'function f(a) { return a ? 1 : 2; }\nmodule.exports = { f };\n');
  const marker = path.join(tmp, `${name}.planted-ran`);
  fakeTypeScript(path.join(root, 'node_modules', 'typescript'), marker);
  return { root, marker, plantedTs: path.join(root, 'node_modules', 'typescript') };
}

function freshLoader() {
  delete require.cache[LOADER_PATH];
  return require(LOADER_PATH);
}

// A switch left out is removed from the process variables (vi.stubEnv with
// undefined deletes it), because a present but empty FORGE_DFE_TYPESCRIPT is
// path mode.
function switches({ tsPath, trust } = {}) {
  vi.stubEnv('FORGE_DFE_TYPESCRIPT', tsPath);
  vi.stubEnv('FORGE_DFE_TRUST_PROJECT_TS', trust);
}

// A fake TypeScript package whose package.json `main` is an absolute path, so
// the package folder and the file it loads can sit in different places.
function packageWithMain(dir, mainFile, marker) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(mainFile), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'typescript', version: '0.0.0-fake', main: path.relative(dir, mainFile) }));
  fs.writeFileSync(mainFile, [
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'ran');",
    "module.exports = { version: '0.0.0-fake', createSourceFile() {} };",
    '',
  ].join('\n'));
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dfe-ts-trust-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ok */ }
});

describe('default: no project TypeScript is loaded', () => {
  it('reports unavailable and never runs the planted TypeScript', () => {
    const { root, marker } = plantedCheckout('repo');
    switches();
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'unavailable', capability: 'typescript' }));
    expect(result.next_step).toContain('FORGE_DFE_TYPESCRIPT');
    expect(result.next_step).toContain('FORGE_DFE_TRUST_PROJECT_TS=1');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('the analyzer CLI exits 3 with the unavailable result and never runs the planted TypeScript', () => {
    const { root, marker } = plantedCheckout('repo');
    const childVars = { ...process.env };
    delete childVars.FORGE_DFE_TYPESCRIPT;
    delete childVars.FORGE_DFE_TRUST_PROJECT_TS;
    const res = spawnSync(process.execPath, [SCORER_PATH, 'src/a.js'], { cwd: root, env: childVars, encoding: 'utf8', timeout: 60000 });
    expect(res.status).toBe(3);
    const json = JSON.parse(res.stdout);
    expect(json).toEqual(expect.objectContaining({ status: 'unavailable', capability: 'typescript' }));
    expect(json.next_step).toContain('FORGE_DFE_TYPESCRIPT');
    expect(json).not.toHaveProperty('files');
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('FORGE_DFE_TRUST_PROJECT_TS=1', () => {
  it("loads the project's own TypeScript, as 2.11.14 did", () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    switches({ trust: '1' });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: true, source: 'project' }));
    expect(result.path.startsWith(plantedTs)).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('only the exact value 1 switches it on', () => {
    const { root, marker } = plantedCheckout('repo');
    switches({ trust: 'true' });
    expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: false, status: 'unavailable' }));
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('FORGE_DFE_TYPESCRIPT', () => {
  it('loads a TypeScript outside the reviewed checkout and never the planted one', () => {
    const { root, marker } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    const outsideMarker = path.join(tmp, 'outside-ran');
    fakeTypeScript(outsideTs, outsideMarker);
    switches({ tsPath: outsideTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: true, source: 'path' }));
    expect(result.path.startsWith(outsideTs)).toBe(true);
    expect(fs.existsSync(outsideMarker)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses a path inside the reviewed checkout', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    switches({ tsPath: plantedTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error', capability: 'typescript' }));
    expect(result.reason).toMatch(/inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses a symlink outside the checkout that leads into it', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const link = path.join(tmp, 'looks-outside');
    fs.symlinkSync(plantedTs, link, 'dir');
    switches({ tsPath: link });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses a symlink that sits inside the checkout, even when it leads outside', () => {
    const { root, marker } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    const outsideMarker = path.join(tmp, 'outside-ran');
    fakeTypeScript(outsideTs, outsideMarker);
    const link = path.join(root, 'vendor-ts');
    fs.symlinkSync(outsideTs, link, 'dir');
    switches({ tsPath: link });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(outsideMarker)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses a TypeScript elsewhere in the checkout when the review runs from a subfolder', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    switches({ tsPath: plantedTs });
    const result = freshLoader().loadTypeScript(path.join(root, 'src'));
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a missing path is an error and does not fall back to the project, even with the trust switch on', () => {
    const { root, marker } = plantedCheckout('repo');
    switches({ tsPath: path.join(tmp, 'no-such-dir'), trust: '1' });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('wins over the trust switch when both are set', () => {
    const { root, marker } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    fakeTypeScript(outsideTs, path.join(tmp, 'outside-ran'));
    switches({ tsPath: outsideTs, trust: '1' });
    expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: true, source: 'path' }));
    expect(fs.existsSync(marker)).toBe(false);
  });
});

// Round 2 (audit FIX1-SECREAD-r1). Each block names the finding it covers.

describe('F1: a folder whose name starts with .. is still inside the checkout', () => {
  it('refuses a package folder under <root>/..vendor', () => {
    const { root } = plantedCheckout('repo');
    const vendorTs = path.join(root, '..vendor', 'typescript');
    const marker = path.join(tmp, 'dotdot-ran');
    fakeTypeScript(vendorTs, marker);
    switches({ tsPath: vendorTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses an outside package whose entry file sits under <root>/..vendor', () => {
    const { root } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    const marker = path.join(tmp, 'dotdot-entry-ran');
    packageWithMain(outsideTs, path.join(root, '..vendor', 'ts', 'index.js'), marker);
    switches({ tsPath: outsideTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/entry .* lies inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('still loads a sibling folder whose name only starts with the root name', () => {
    const { root, marker } = plantedCheckout('repo');
    const siblingTs = path.join(tmp, 'repo-tools', 'typescript');
    const siblingMarker = path.join(tmp, 'sibling-ran');
    fakeTypeScript(siblingTs, siblingMarker);
    switches({ tsPath: siblingTs });
    expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: true, source: 'path' }));
    expect(fs.existsSync(siblingMarker)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('F2 and F8: the checkout root is the outermost folder with a .git entry', () => {
  it('a planted .git file in a subfolder does not shrink the root', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const app = path.join(root, 'packages', 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, '.git'), '');
    switches({ tsPath: plantedTs });
    const result = freshLoader().loadTypeScript(app);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a planted .git folder in a subfolder does not shrink the root', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const app = path.join(root, 'packages', 'app');
    fs.mkdirSync(path.join(app, '.git'), { recursive: true });
    switches({ tsPath: plantedTs });
    expect(freshLoader().loadTypeScript(app)).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a submodule-style .git file counts the enclosing repository as the checkout', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const sub = path.join(root, 'vendor', 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../../.git/modules/vendor/sub\n');
    switches({ tsPath: plantedTs });
    expect(freshLoader().loadTypeScript(sub)).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a linked worktree inside its main repository refuses the main repository TypeScript', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const wt = path.join(root, '.worktrees', 'wt');
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(root, '.git', 'worktrees', 'wt')}\n`);
    switches({ tsPath: plantedTs });
    expect(freshLoader().loadTypeScript(wt)).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a symlinked project folder is walked through its real path', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const app = path.join(root, 'packages', 'app');
    fs.mkdirSync(app, { recursive: true });
    const link = path.join(tmp, 'link-to-app');
    fs.symlinkSync(app, link, 'dir');
    switches({ tsPath: plantedTs });
    const result = freshLoader().loadTypeScript(link);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('with no .git anywhere, the root is the project folder and a sibling TypeScript loads', () => {
    const project = path.join(tmp, 'plain', 'project');
    fs.mkdirSync(project, { recursive: true });
    const siblingTs = path.join(tmp, 'plain', 'tools', 'typescript');
    const siblingMarker = path.join(tmp, 'plain-ran');
    fakeTypeScript(siblingTs, siblingMarker);
    switches({ tsPath: siblingTs });
    expect(freshLoader().loadTypeScript(project)).toEqual(expect.objectContaining({ ok: true, source: 'path' }));
    expect(fs.existsSync(siblingMarker)).toBe(true);
  });
});

// A case-insensitive mount (a WSL drvfs mount of an NTFS drive) gives one folder two
// spellings that path.relative and realpath both keep apart. The tests fake
// that alias: statSync reports the alias folder as the root folder itself.
describe('F5: a second spelling of the root is found by identity', () => {
  function aliasRootStat(aliasDir, root) {
    const realStat = fs.statSync;
    return vi.spyOn(fs, 'statSync').mockImplementation((p, opts) => (
      path.resolve(String(p)) === aliasDir ? realStat(root, opts) : realStat(p, opts)
    ));
  }

  it('refuses a package folder under a folder that is the root by dev and inode', () => {
    const { root, marker } = plantedCheckout('repo');
    const alias = path.join(tmp, 'REPO-alias');
    const aliasTs = path.join(alias, 'node_modules', 'typescript');
    const aliasMarker = path.join(tmp, 'alias-ran');
    fakeTypeScript(aliasTs, aliasMarker);
    aliasRootStat(alias, root);
    switches({ tsPath: aliasTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/inside the checkout under review/);
    expect(fs.existsSync(aliasMarker)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses an outside package whose entry file sits under such a folder', () => {
    const { root } = plantedCheckout('repo');
    const alias = path.join(tmp, 'REPO-alias');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    const aliasMarker = path.join(tmp, 'alias-entry-ran');
    packageWithMain(outsideTs, path.join(alias, 'ts', 'index.js'), aliasMarker);
    aliasRootStat(alias, root);
    switches({ tsPath: outsideTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(fs.existsSync(aliasMarker)).toBe(false);
  });
});

describe('F6: a present but empty FORGE_DFE_TYPESCRIPT is path mode and an error', () => {
  for (const [label, value] of [['empty', ''], ['whitespace-only', '   ']]) {
    it(`${label}, with the trust switch on, never falls through to the project`, () => {
      const { root, marker } = plantedCheckout('repo');
      switches({ tsPath: value, trust: '1' });
      const result = freshLoader().loadTypeScript(root);
      expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error', capability: 'typescript' }));
      expect(result.reason).toMatch(/FORGE_DFE_TYPESCRIPT is set but empty/);
      expect(fs.existsSync(marker)).toBe(false);
    });
  }

  it('empty, with no trust switch, is an error and not the default unavailable', () => {
    const { root } = plantedCheckout('repo');
    switches({ tsPath: '' });
    expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
  });
});

describe('F7: FORGE_DFE_TYPESCRIPT must be an absolute path', () => {
  it('a relative value is an error and nothing loads', () => {
    const { root, marker } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    const outsideMarker = path.join(tmp, 'relative-ran');
    fakeTypeScript(outsideTs, outsideMarker);
    switches({ tsPath: path.relative(process.cwd(), outsideTs) });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/not an absolute path/);
    expect(fs.existsSync(outsideMarker)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('F4: next_step keeps the switches with the operator', () => {
  it('the default next_step says only the operator sets a switch, before launch, for a trusted checkout', () => {
    const { root } = plantedCheckout('repo');
    switches();
    const { next_step: step } = freshLoader().loadTypeScript(root);
    expect(step).toMatch(/Do not set FORGE_DFE_TYPESCRIPT or FORGE_DFE_TRUST_PROJECT_TS=1 yourself/);
    expect(step).toMatch(/report toolkit coverage as unavailable/);
    expect(step).toMatch(/only the operator/i);
    expect(step).toMatch(/in the shell before launching the session/);
    expect(step).toMatch(/checkout they trust/);
    expect(step).not.toMatch(/and rerun/);
  });

  it('the path-mode and trusted next_step tell the reader not to change a switch itself', () => {
    const { root } = plantedCheckout('repo');
    switches({ tsPath: path.join(tmp, 'no-such-dir') });
    expect(freshLoader().loadTypeScript(root).next_step).toMatch(/yourself/);
    const bare = path.join(tmp, 'bare');
    fs.mkdirSync(bare, { recursive: true });
    switches({ trust: '1' });
    expect(freshLoader().loadTypeScript(bare).next_step).toMatch(/yourself/);
  });
});

describe('F10: further cases', () => {
  const AST_PATH = require.resolve('../ast-analyzer.cjs');
  const CALL_GRAPH_PATH = require.resolve('../call-graph.cjs');

  function cliVars(extra = {}) {
    const vars = { ...process.env };
    delete vars.FORGE_DFE_TYPESCRIPT;
    delete vars.FORGE_DFE_TRUST_PROJECT_TS;
    return { ...vars, ...extra };
  }

  it('refuses an outside package whose entry file points inside the checkout', () => {
    const { root } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    const marker = path.join(tmp, 'entry-inside-ran');
    packageWithMain(outsideTs, path.join(root, 'lib', 'ts', 'index.js'), marker);
    switches({ tsPath: outsideTs });
    const result = freshLoader().loadTypeScript(root);
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    expect(result.reason).toMatch(/entry .* lies inside the checkout under review/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('normalizes trailing separators and .. in the value before the checks', () => {
    const { root, marker } = plantedCheckout('repo');
    const outsideTs = path.join(tmp, 'tools', 'typescript');
    fakeTypeScript(outsideTs, path.join(tmp, 'outside-ran'));
    for (const value of [outsideTs + path.sep, path.join(outsideTs, '..', 'typescript')]) {
      switches({ tsPath: value });
      expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: true, source: 'path' }));
    }
    for (const value of [
      `${tmp}${path.sep}tools${path.sep}..${path.sep}repo${path.sep}node_modules${path.sep}typescript`,
      `${root}${path.sep}src${path.sep}..${path.sep}node_modules${path.sep}typescript${path.sep}`,
    ]) {
      switches({ tsPath: value });
      expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a trusted call does not carry over to a later default or path-mode call on the same loader', () => {
    const { root, plantedTs } = plantedCheckout('repo');
    const loader = freshLoader();
    switches({ trust: '1' });
    expect(loader.loadTypeScript(root)).toEqual(expect.objectContaining({ ok: true, source: 'project' }));
    switches();
    expect(loader.loadTypeScript(root)).toEqual(expect.objectContaining({ ok: false, status: 'unavailable' }));
    switches({ tsPath: plantedTs });
    expect(loader.loadTypeScript(root)).toEqual(expect.objectContaining({ ok: false, status: 'error' }));
  });

  it('trust values other than exactly 1 leave the default on', () => {
    const { root, marker } = plantedCheckout('repo');
    for (const trust of [' 1', '1 ', '01']) {
      switches({ trust });
      expect(freshLoader().loadTypeScript(root)).toEqual(expect.objectContaining({ ok: false, status: 'unavailable' }));
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('ast-analyzer and call-graph exit 3 under the default and never run the planted TypeScript', () => {
    const { root, marker } = plantedCheckout('repo');
    const runs = [
      [AST_PATH, ['src/a.js', '--check', 'imports', '--project', root]],
      [CALL_GRAPH_PATH, ['--entry', 'src/a.js', '--project', root]],
    ];
    for (const [cli, args] of runs) {
      const res = spawnSync(process.execPath, [cli, ...args], { cwd: root, env: cliVars(), encoding: 'utf8', timeout: 60000 });
      expect(res.status).toBe(3);
      expect(JSON.parse(res.stdout)).toEqual(expect.objectContaining({ status: 'unavailable', capability: 'typescript' }));
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a CLI exits 2 when FORGE_DFE_TYPESCRIPT points inside the checkout', () => {
    const { root, marker, plantedTs } = plantedCheckout('repo');
    const res = spawnSync(process.execPath, [SCORER_PATH, 'src/a.js'], { cwd: root, env: cliVars({ FORGE_DFE_TYPESCRIPT: plantedTs }), encoding: 'utf8', timeout: 60000 });
    expect(res.status).toBe(2);
    expect(JSON.parse(res.stdout)).toEqual(expect.objectContaining({ status: 'error', capability: 'typescript' }));
    expect(fs.existsSync(marker)).toBe(false);
  });
});
