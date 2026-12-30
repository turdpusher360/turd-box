import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoFile } from './repo-fixture.js';

let root;
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('runs a comparison whenever its file exists, even outside the source checkout', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-'));
  fs.writeFileSync(path.join(root, 'input.cjs'), '');
  expect(repoFile('input.cjs', root)).toBe(true);
});

it('skips an absent input only in a public copy, never a damaged source checkout', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-'));
  expect(repoFile('input.cjs', root)).toBe(false);
  expect(() => repoFile('plugins/4ge/required.cjs', root)).toThrow('plugins/4ge/required.cjs');
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts/sync-plugin-os.cjs'), '');
  expect(() => repoFile('input.cjs', root)).toThrow('input.cjs');
  fs.writeFileSync(path.join(root, 'input.cjs'), '');
  expect(repoFile('input.cjs', root)).toBe(true);
});

it('does not treat AGENTS.md as a private repository marker', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-'));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# public repo instructions\n');
  expect(repoFile('input.cjs', root)).toBe(false);
});

it('accepts backslashes in the plugins/4ge/ required-fixture check', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-'));
  expect(() => repoFile('plugins\\4ge\\required.cjs', root)).toThrow('plugins\\4ge\\required.cjs');
});
