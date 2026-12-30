import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { repoTest } from './repo-fixture.js';

// Census ledger rows BL-1580 and BL-1584.
//
// BL-1580: when BACKLOG.md is a frozen snapshot, /reconcile stops at Step 1 and
// writes nothing, and no text said so before a run. The command, manifest and
// skill descriptions now say so, and the command body names the stop before
// it hands off to the skill.
//
// BL-1584: the skill has three copies: the plugin copy, the Blueprint template
// and this repo's .claude/ copy. They had drifted, and two of them passed
// `mode:` to the Agent call, which the Agent tool ignores. The three copies are
// now byte-identical, and no copy passes `mode:`. This test reads the .claude/
// copy and never writes it.

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');

const COPIES = {
  plugin: 'plugins/4ge/skills/reconcile/SKILL.md',
  blueprint: 'components/skills/reconcile/SKILL.md',
  repo: '.claude/skills/reconcile/SKILL.md',
};

const HANDOFF = 'Read `${CLAUDE_PLUGIN_ROOT}/skills/reconcile/SKILL.md` in full';

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function frontmatterField(text, field) {
  const block = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!block) return '';
  const line = block[1].split('\n').find((l) => l.startsWith(`${field}:`));
  return line ? line.slice(field.length + 1).trim() : '';
}

// The phrase Step 1 tests for, read from the skill and never kept here.
function frozenPhrase(skill) {
  const match = skill.match(/grep -qF '([^']+)' && echo "FROZEN/);
  return match ? match[1] : null;
}

// The first line where two texts differ, or null when they are equal.
function firstDifference(a, b) {
  if (a === b) return null;
  const left = a.split('\n');
  const right = b.split('\n');
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) {
      return `line ${i + 1}: ${JSON.stringify(left[i])} vs ${JSON.stringify(right[i])}`;
    }
  }
  return 'same lines, different bytes';
}

describe('/reconcile frozen-backlog stop (BL-1580)', () => {
  const skill = read(COPIES.plugin);
  const command = read('plugins/4ge/commands/reconcile.md');
  const manifest = JSON.parse(read('plugins/4ge/.claude-plugin/plugin.json'));

  it('the skill still stops at Step 1 on a frozen BACKLOG.md', () => {
    expect(frozenPhrase(skill)).not.toBeNull();
    expect(skill).toContain('If that prints `FROZEN`, stop here');
  });

  it('the command description says a frozen BACKLOG.md stops the run', () => {
    expect(frontmatterField(command, 'description')).toMatch(/frozen snapshot/i);
  });

  it('the manifest description says a frozen BACKLOG.md stops the run', () => {
    expect(manifest.commands.reconcile.description).toMatch(/frozen snapshot/i);
  });

  it('the skill description says a frozen BACKLOG.md stops the run', () => {
    expect(frontmatterField(skill, 'description')).toMatch(/frozen snapshot/i);
  });

  it('the command body names the stop, with the phrase the skill tests for, before the handoff', () => {
    const phrase = frozenPhrase(skill);
    const handoffAt = command.indexOf(HANDOFF);
    expect(handoffAt).toBeGreaterThan(-1);
    const beforeHandoff = command.slice(0, handoffAt);
    expect(beforeHandoff).toContain(phrase);
    expect(beforeHandoff).toContain('FROZEN: stop (Step 4)');
  });
});

describe('/reconcile skill copies (BL-1584)', () => {
  const plugin = read(COPIES.plugin);

  for (const [name, relativePath] of Object.entries(COPIES)) {
    repoTest(relativePath)(`the ${name} copy passes no mode: to the Agent call`, () => {
      const lines = read(relativePath)
        .split('\n')
        .map((text, i) => ({ text, n: i + 1 }))
        .filter(({ text }) => /\bmode:/.test(text))
        .map(({ text, n }) => `${relativePath}:${n}: ${text}`);
      expect(lines).toEqual([]);
    });
  }

  repoTest(COPIES.blueprint)('the Blueprint copy equals the plugin copy', () => {
    expect(firstDifference(read(COPIES.blueprint), plugin)).toBeNull();
  });

  // Turns green only when the .claude/ copy is replaced with the plugin text.
  // That file is owner-gated: it lands with the operator's file-level approval.
  repoTest(COPIES.repo)("this repo's .claude/ copy equals the plugin copy", () => {
    expect(firstDifference(read(COPIES.repo), plugin)).toBeNull();
  });
});

// Survey row 11, part B2: a frozen BACKLOG.md beside a source list
// (.4ge/reconcile-sources.json) routes to the live charter, Step 2L. The charter runs
// the read-only digest (lib/os/services/reconcile-digest.cjs, vendored), has one fold
// agent write proposals only, and changes the census ledger only through
// ledger-apply.cjs, dry first. A frozen BACKLOG.md with no source list still stops.
describe('/reconcile live charter (survey row 11, B2)', () => {
  const skill = read(COPIES.plugin);
  const command = read('plugins/4ge/commands/reconcile.md');
  const manifest = JSON.parse(read('plugins/4ge/.claude-plugin/plugin.json'));
  const step = (name) => {
    const at = skill.indexOf(`## ${name}`);
    if (at < 0) return '';
    const next = skill.indexOf('\n## ', at + 1);
    return skill.slice(at, next < 0 ? undefined : next);
  };

  it('Step 1 checks for the source list and routes frozen-with-sources to Step 2L', () => {
    const step1 = step('Step 1');
    expect(step1).toContain('.4ge/reconcile-sources.json');
    expect(step1).toMatch(/echo "LIVE SOURCES/);
    expect(step1).toMatch(/prints both[^.]*Step 2L/);
    // The frozen stop itself is unchanged: the phrase test above still holds.
    expect(step1).toContain('If that prints `FROZEN`, stop here');
  });

  it('Step 2L runs the vendored digest first, the dev copy second, and keeps the stop without either', () => {
    const live = step('Step 2L');
    const vendored = live.indexOf('${CLAUDE_PLUGIN_ROOT}/vendor/lib/os/services/reconcile-digest.cjs');
    const dev = live.indexOf('lib/os/services/reconcile-digest.cjs', vendored + 1);
    expect(vendored).toBeGreaterThan(-1);
    expect(dev).toBeGreaterThan(vendored);
    expect(live).toContain('LIVE NOT AVAILABLE');
    expect(fs.existsSync(path.join(pluginRoot, 'vendor', 'lib', 'os', 'services', 'reconcile-digest.cjs'))).toBe(true);
  });

  repoTest('.4ge/reconcile-sources.json')('the checkout has the live source list for Step 2L', () => {
    expect(fs.existsSync(path.join(repoRoot, '.4ge', 'reconcile-sources.json'))).toBe(true);
  });

  it('Step 2L has one fold agent write proposals only, in the four named files', () => {
    const live = step('Step 2L');
    for (const file of ['_runs/reconcile-S<N>.md', 'tasking-proposals.md', 'queue-proposals.md', 'ledger-proposals.json']) {
      expect(live, file).toContain(file);
    }
    expect(live).toMatch(/opus-audit/);
    expect(live).toMatch(/writes nothing else/i);
  });

  it('Step 2L changes the ledger only through ledger-apply.cjs, dry before write', () => {
    const live = step('Step 2L');
    const spec = live.indexOf('"$DIGEST" spec');
    const dry = live.indexOf('ledger-apply.cjs" dry');
    const write = live.indexOf('ledger-apply.cjs" write');
    expect(spec).toBeGreaterThan(-1);
    expect(dry).toBeGreaterThan(spec);
    expect(write).toBeGreaterThan(dry);
  });

  it('Step 2L skips the archive step and BACKLOG.md stays untouched', () => {
    const live = step('Step 2L');
    expect(live).toMatch(/Step 3[^.]*does not run/);
    expect(live).toMatch(/BACKLOG\.md`? stays as it\s+is/);
  });

  it('the command, manifest and skill descriptions name the live route', () => {
    for (const [where, text] of [
      ['command', frontmatterField(command, 'description')],
      ['manifest', manifest.commands.reconcile.description],
      ['skill', frontmatterField(skill, 'description')],
    ]) {
      expect(text, where).toMatch(/frozen snapshot/i);
      expect(text, where).toMatch(/live sources/i);
    }
  });

  it('the command body names the live route before the handoff', () => {
    const beforeHandoff = command.slice(0, command.indexOf(HANDOFF));
    expect(beforeHandoff).toContain('.4ge/reconcile-sources.json');
    expect(beforeHandoff).toContain('Step 2L');
  });
});
