import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const command = readFileSync(new URL('../commands/dfe.md', import.meta.url), 'utf8');
const [, targetResolution] = command.split(/^### Step [12]:/m);

describe('/4ge:dfe empty diff contract', () => {
  it('asks only after a bare call finds no reviewable unstaged files', () => {
    const bareMode = command.match(/^\| \(empty\) \|.*$/m)?.[0];
    expect(bareMode).toContain('--unstaged');
    expect(targetResolution).toMatch(/If the call was bare and no reviewable files remain, [^\n]*AskUserQuestion/);
    expect(targetResolution).toMatch(/`complete` is not `true`, report the error and stop/);
  });

  it('offers one native choice among the existing staged, branch and all modes', () => {
    expect(targetResolution).toContain('`multiSelect: false`');
    const picker = targetResolution.match(/^\*\*Ask: [^\n]+\*\*\n((?:- [^\n]+\n)+)/m);
    expect(picker).not.toBeNull();
    const options = picker[1].trimEnd().split('\n');

    expect(options.map((option) => option.match(/: Use `([^`]+)`\./)?.[1])).toEqual([
      '--staged',
      '--base <ref>',
      'all',
    ]);
    expect(options[0]).toMatch(/ \(Recommended\): /);
    expect(options.filter((option) => option.includes('(Recommended)'))).toHaveLength(1);
    for (const option of options) expect(option).toMatch(/Warning: \S/);
  });

  it('uses the local default-branch ref and does not ask again for an empty choice', () => {
    expect(targetResolution).toContain('git symbolic-ref --quiet --short refs/remotes/origin/HEAD');
    expect(targetResolution).toMatch(/Use the returned ref with `--base <ref>`/);
    expect(targetResolution).toMatch(/Do not show the picker again/);
    expect(targetResolution).toMatch(/Run the selected mode through the same target resolution and filters/);
  });
});
