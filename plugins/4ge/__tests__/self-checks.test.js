// Pins the two self-check skills (session-audit, repo-hygiene) to records and
// commands that exist in this repo, and keeps their four copies identical.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoTest } from './repo-fixture.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MARKER = '> Consolidated card (S536 row D):';

function copies(name) {
  return [
    `.claude/skills/${name}/SKILL.md`,
    `components/skills/${name}/SKILL.md`,
    `plugins/4ge/skills/${name}/SKILL.md`,
    `.agents/skills/${name}/REFERENCE.md`,
  ];
}

function read(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

// The REFERENCE copy carries one extra consolidation line; everything else matches.
function body(rel) {
  return read(rel).split('\n').filter((line) => !line.startsWith(MARKER)).join('\n');
}

// A recursive grep whose target is the whole _runs/ folder.
const GREP_ALL_RUNS = /\bgrep\s+-[a-zA-Z]*r[a-zA-Z]*\b[^\n]*\s_runs\/?(\s|$)/;
const LS_ALL_RUNS = /\bls\s+_runs\/?(\s|$)/;

describe('self-check skills: four identical copies', () => {
  for (const name of ['session-audit', 'repo-hygiene']) {
    repoTest(...copies(name))(`${name}: every copy has the same body`, () => {
      const [first, ...rest] = copies(name);
      for (const rel of rest) expect(body(rel), rel).toBe(body(first));
    });
  }
});

describe('session-audit reads this session records, not all of _runs/', () => {
  const text = body('plugins/4ge/skills/session-audit/SKILL.md');

  it('never looks for the claude-verified marker that nothing writes', () => {
    expect(text).not.toContain('claude-verified-');
  });

  repoTest('.claude/hooks/superpowers-remind.cjs')('reads the verification marker the commit gate writes', () => {
    expect(read('.claude/hooks/superpowers-remind.cjs')).toContain('blueprint-verified-');
  });

  it('the plugin names the verification marker', () => {
    expect(text).toContain('blueprint-verified-');
  });

  repoTest('.claude/hooks/track-session-files.cjs', '.claude/hooks/memory-store-marker.cjs', 'lib/hook-utils.cjs')(
    'reads the edited-files and memory records the hooks write', () => {
      expect(read('.claude/hooks/track-session-files.cjs')).toContain("sessionPath('session-files'");
      expect(read('.claude/hooks/memory-store-marker.cjs')).toContain("sessionPath('memory-stored'");
      expect(read('lib/hook-utils.cjs')).toContain("path.join(cwd, '_runs', 'os', '.session')");
    });

  it('the plugin names the edited-files and memory records', () => {
    expect(text).toContain('_runs/os/.session/claude-session-files-');
    expect(text).toContain('_runs/os/.session/claude-memory-stored-');
  });

  it('never falls back to the memory marker that no hook writes', () => {
    expect(text).not.toContain('.memory-stored-this-session');
  });

  it('keys every record to this session id', () => {
    expect(text).toContain('${CLAUDE_SESSION_ID}');
  });

  it('never searches or lists the whole _runs/ folder', () => {
    expect(text).not.toMatch(GREP_ALL_RUNS);
    expect(text).not.toMatch(LS_ALL_RUNS);
  });
});

describe('repo-hygiene scans tracked files, not the disk', () => {
  const text = body('plugins/4ge/skills/repo-hygiene/SKILL.md');

  it('has no unbounded find or recursive grep from the repository root', () => {
    expect(text).not.toMatch(/\bfind\s+\.\s(?![^\n]*-maxdepth)/);
    expect(text).not.toMatch(/\s\.\s+(\\|2>)/);
  });

  it('pipes nothing into xargs (a repo guard denies xargs ahead of git)', () => {
    expect(text).not.toMatch(/\|\s*xargs\b/);
  });

  it('does not count CLI prints as dead code', () => {
    const start = text.indexOf("console\\.log\\(");
    expect(start).toBeGreaterThan(-1);
    const command = text.slice(start, text.indexOf('awk', start));
    expect(command).toContain("':!**/bin/**'");
    expect(command).toContain("':!**/scripts/**'");
    expect(command).toContain("'#!'");
  });

  it('marks the dependency category UNKNOWN when its check did not run', () => {
    expect(text).toContain('UNKNOWN');
    expect(text).toContain('Never award points for a check that did not run');
  });
});
