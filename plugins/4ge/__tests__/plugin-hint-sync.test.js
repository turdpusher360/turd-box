import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// 2.11.15 fix 7: the plugin manifest's argumentHint for /usage and /board had
// fallen behind the command files (/usage lacked `screen` and `--state`, /board
// lacked `--root`). The command file's frontmatter is the source; the manifest
// copy must match it.
//
// Hint sweep (S790): the sync now covers every command, not just /usage and
// /board. The manifest command set must equal the commands/*.md set, every
// frontmatter hint must equal its manifest hint, and a coverage table pins the
// modes each command body (or the module that parses the flag) accepts, so a
// hint cannot drop a mode the source still takes and a source cannot drop a
// mode the hint still advertises.

const pluginRoot = path.resolve(import.meta.dirname, '..');
const commandsDir = path.join(pluginRoot, 'commands');

const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'));

function manifestCommand(name) {
  return manifest.commands[name];
}

const commandNames = fs
  .readdirSync(commandsDir)
  .filter((f) => f.endsWith('.md'))
  .map((f) => f.slice(0, -3))
  .sort();

// Parse the frontmatter block only: the text between the first two `---` lines.
function frontmatterBlock(name) {
  const md = fs.readFileSync(path.join(commandsDir, `${name}.md`), 'utf8');
  const lines = md.split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0] || '')) return '';
  const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
  return end === -1 ? '' : lines.slice(1, end).join('\n');
}

// Returns the hint string, or null when the frontmatter has no argument-hint.
// Double-quoted values are unescaped (`\"` and `\\`); other values are trimmed.
function frontmatterHint(name) {
  const head = frontmatterBlock(name);
  const m = head.match(/^argument-hint:[ \t]*(.*?)[ \t]*$/m);
  if (!m) return null;
  const raw = m[1];
  const q = raw.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (q) return q[1].replace(/\\(["\\])/g, '$1');
  return raw;
}

describe('plugin.json argumentHint matches the command file', () => {
  for (const name of ['usage', 'board']) {
    it(`/${name}`, () => {
      const hint = frontmatterHint(name);
      expect(hint).toEqual(expect.any(String));
      expect(manifestCommand(name).argumentHint).toBe(hint);
    });
  }

  it('/usage names the screen view and the --state option', () => {
    expect(manifestCommand('usage').argumentHint).toContain('screen');
    expect(manifestCommand('usage').argumentHint).toContain('--state');
  });

  it('/board names the --root option', () => {
    expect(manifestCommand('board').argumentHint).toContain('--root <dir>');
  });
});

describe('every command: manifest and command files agree', () => {
  it('the manifest command set equals the commands/*.md set', () => {
    expect(commandNames.length).toBeGreaterThan(0);
    expect(Object.keys(manifest.commands).sort()).toEqual(commandNames);
  });

  // An ABSENT hint on either side counts as the empty string, so a command
  // with no hint in the frontmatter and none in the manifest (or `""` on one
  // side and absent on the other) is in sync.
  for (const name of commandNames) {
    it(`/${name} frontmatter hint === manifest hint`, () => {
      const fm = frontmatterHint(name) ?? '';
      const entry = manifestCommand(name) || {};
      const mf = entry.argumentHint ?? '';
      expect(mf).toBe(fm);
    });
  }
});

// Each token must appear in the frontmatter hint AND in the named source file.
// The source is the command's own .md body unless `source` says otherwise.
const coverage = [
  { name: '4ge', tokens: ['stats', 'wins', 'mode', 'board', 'projections'] },
  { name: 'hud', tokens: ['setup', 'zen', 'substrate'] },
  { name: 'outhouse', tokens: ['--ci', '--preflight', '--show-suppressed', '--research-depth', '--category'] },
  { name: 'ps', tokens: ['--zombies'] },
  { name: 'ship', tokens: ['--no-push', '--amend'] },
  { name: 'audit', tokens: ['panel'] },
  { name: 'forge', tokens: ['sessions', 'history', 'layout', 'why'] },
  { name: 'aisle', tokens: ['relocate', 'scan'] },
  { name: 'evolve', tokens: ['--dry-run', '--apply'] },
  { name: 'lint', tokens: ['--rule', '--suggest-demotions'] },
  // --file is parsed by the redaction hook, not in the command body.
  { name: 'secret', tokens: ['--file'], source: 'hooks/secret-redact.cjs' },
  { name: 'superdupersecret', tokens: ['--file'], source: 'hooks/secret-redact.cjs' },
];

describe('hint coverage: advertised modes exist at source', () => {
  for (const { name, tokens, source } of coverage) {
    it(`/${name} hint and source both carry ${tokens.join(', ')}`, () => {
      const hint = frontmatterHint(name) ?? '';
      const srcPath = source ? path.join(pluginRoot, source) : path.join(commandsDir, `${name}.md`);
      const src = fs.readFileSync(srcPath, 'utf8');
      const missingInHint = tokens.filter((t) => !hint.includes(t));
      const missingInSource = tokens.filter((t) => !src.includes(t));
      expect({ missingInHint, missingInSource }).toEqual({ missingInHint: [], missingInSource: [] });
    });
  }
});
