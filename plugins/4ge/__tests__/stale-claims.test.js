import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { repoFile, repoTest } from './repo-fixture.js';

// Stale-claims guard (capability-survey row 9, part 2). Plugin copy kept saying
// "70 checks across 10 domains", "10 OS capabilities", "grouped by tier",
// "self-improving loops" and "start with /blueprint setup" long after the source
// moved on. Each check below reads the source of truth and compares the copy to
// it. No moving value (a count of commands, skills, hooks, capabilities, phases
// or reference files) is pinned as a literal: a count in copy must equal the
// count the test derives from disk, and a list in copy must match the list the
// test reads from source.

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');
const read = (rel) => fs.readFileSync(path.join(pluginRoot, rel), 'utf8');
const manifest = JSON.parse(read('.claude-plugin/plugin.json'));
const vocabPath = 'docs/reference/plugin-vocabulary.md';
const vocabulary = repoFile(vocabPath) ? fs.readFileSync(path.join(repoRoot, vocabPath), 'utf8') : undefined;
const vocabTest = repoTest(vocabPath);

// Copy surfaces this guard owns.
const copy = {
  'plugin.json description': manifest.description,
  'plugin.json commands.audit.description': manifest.commands.audit.description,
  'plugin.json commands.help.description': manifest.commands.help.description,
  'README.md': read('README.md'),
  'commands/tour.md': read('commands/tour.md'),
  'commands/help.md': read('commands/help.md'),
  'commands/audit.md': read('commands/audit.md'),
  'plugin-vocabulary.md': vocabulary,
};

function frontmatter(rel) {
  const lines = read(rel).split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0] || '')) return '';
  const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
  return end === -1 ? '' : lines.slice(1, end).join('\n');
}

function frontmatterField(rel, key) {
  const m = frontmatter(rel).match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, 'm'));
  if (!m) return null;
  const q = m[1].match(/^"((?:[^"\\]|\\.)*)"$/);
  return q ? q[1].replace(/\\(["\\])/g, '$1') : m[1];
}

// Text of one `### Command: \`/name\`` entry in the vocabulary.
function vocabEntry(name) {
  const start = vocabulary.indexOf(`### Command: \`/${name}\``);
  expect(start, `vocabulary has no entry for /${name}`).toBeGreaterThan(-1);
  const rest = vocabulary.slice(start + 1);
  const next = rest.search(/\n### |\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

// Every "<n> <noun>" claim in a text, as numbers.
function countsClaimed(text, nounPattern) {
  const re = new RegExp(`\\b(\\d+)[\\s-]+(?:${nounPattern})\\b`, 'gi');
  return [...text.matchAll(re)].map((m) => Number(m[1]));
}

const skillCount = fs
  .readdirSync(path.join(pluginRoot, 'skills'), { withFileTypes: true })
  .filter((e) => e.isDirectory() && fs.existsSync(path.join(pluginRoot, 'skills', e.name, 'SKILL.md'))).length;
const capabilityCount = fs
  .readdirSync(path.join(pluginRoot, 'vendor/lib/os/capabilities'))
  .filter((f) => f.endsWith('.cjs')).length;

describe('counts in plugin copy equal the counts on disk', () => {
  it('found the skills and capabilities to count', () => {
    expect(skillCount).toBeGreaterThan(0);
    expect(capabilityCount).toBeGreaterThan(0);
  });

  for (const [where, text] of Object.entries(copy)) {
    const check = text === undefined ? vocabTest : it;
    check(`${where}: every "<n> skills" claim equals skills/*/SKILL.md`, () => {
      const wrong = countsClaimed(text, 'skills').filter((n) => n !== skillCount);
      expect(wrong).toEqual([]);
    });
    check(`${where}: every "<n> OS capabilities" claim equals the vendored capabilities`, () => {
      const wrong = countsClaimed(text, '(?:OS )?capabilities').filter((n) => n !== capabilityCount);
      expect(wrong).toEqual([]);
    });
  }
});

describe('/audit copy claims no check or domain count', () => {
  // No source defines a fixed number of checks, and the full run's domain list
  // lives in commands/audit.md, so the copy describes the routes instead.
  // "<n> domain passes" is the DFE pass count, checked against commands/dfe.md below.
  for (const [where, text] of Object.entries(copy)) {
    const check = text === undefined ? vocabTest : it;
    check(`${where}`, () => {
      expect(countsClaimed(text, 'checks?|domains?(?![\\s-]+pass)')).toEqual([]);
    });
  }

  it('the tour describes the three tools the quick row runs', () => {
    const quickRow = read('commands/audit.md').split('\n').find((l) => l.startsWith('| `quick` |'));
    expect(quickRow).toBeDefined();
    for (const tool of ['tsc', 'eslint', 'vitest']) expect(quickRow).toContain(tool);
    const tourAudit = copy['commands/tour.md'].split('/4ge:audit quick')[1].split('\n').slice(0, 2).join(' ');
    expect(tourAudit.toLowerCase()).toMatch(/typecheck, lint and tests/);
  });

  vocabTest('the vocabulary names the three quick tools', () => {
    const workflow = vocabEntry('audit');
    for (const cmd of ['npx tsc --noEmit', 'npx eslint .', 'npx vitest run']) expect(workflow).toContain(cmd);
  });
});

describe('/help is the front door, not a tiered index', () => {
  const emptyRow = read('commands/help.md').split('\n').find((l) => l.startsWith('| (empty) |'));

  it('help.md routes an empty call to the front door menu', () => {
    expect(emptyRow).toMatch(/front door/);
  });

  it('the help hint (frontmatter and manifest) names the front door for an empty call', () => {
    const fmHint = frontmatterField('commands/help.md', 'argument-hint');
    for (const hint of [fmHint, manifest.commands.help.argumentHint]) {
      expect(hint).not.toMatch(/full index/);
      expect(hint).toMatch(/empty for the front door menu/);
    }
  });

  it('the help description and the copy that sends readers to /help name the front door', () => {
    expect(frontmatterField('commands/help.md', 'description')).toMatch(/front door/i);
    const helpRow = copy['README.md'].split('\n').find((l) => l.startsWith('| `/help` |'));
    expect(helpRow).toMatch(/front door/i);
    const tourHelp = copy['commands/tour.md'].split('Run:  /4ge:help')[1].split('\n\n')[0];
    expect(tourHelp).toMatch(/front door/i);
  });

  vocabTest('the vocabulary names the help front door', () => {
    expect(vocabEntry('help')).toMatch(/front door/i);
  });

  it('the index is sorted by name', () => {
    expect(read('commands/help.md')).toMatch(/Sort alphabetically by command name/);
  });
  for (const [where, text] of Object.entries(copy)) {
    const check = text === undefined ? vocabTest : it;
    check(`${where} does not say the index is grouped by tier`, () => {
      expect(text, where).not.toMatch(/grouped by tier/i);
    });
  }

  vocabTest('the vocabulary help trigger carries the same empty-call wording as the hint', () => {
    const fmHint = frontmatterField('commands/help.md', 'argument-hint');
    const emptyClause = fmHint.slice(fmHint.indexOf(' or empty'));
    expect(emptyClause.length).toBeGreaterThan(0);
    const trigger = vocabEntry('help').split('\n').find((l) => l.startsWith('**Trigger:**'));
    expect(trigger).toContain(emptyClause.trim());
  });
});

describe('help.md Hooks table matches the wired hooks', () => {
  const hooksJson = JSON.parse(read('hooks/hooks.json'));
  const startup = JSON.parse(read('hooks/session-start.json'));
  const wired = new Set();
  for (const groups of Object.values(hooksJson.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks || []) {
        const m = String(hook.command).match(/hooks\/([\w.-]+)\.cjs/);
        if (m) wired.add(m[1]);
      }
    }
  }
  if (startup.sync && startup.sync.file) wired.add(startup.sync.file.replace(/\.cjs$/, ''));
  for (const hook of startup.hooks || []) wired.add(hook.file.replace(/\.cjs$/, ''));

  const help = read('commands/help.md');
  const section = help.slice(help.indexOf('### Hooks'), help.indexOf('### Tips'));
  const listed = new Set(
    section
      .split('\n')
      .map((l) => l.match(/^\| `([\w.-]+)` \|/))
      .filter(Boolean)
      .map((m) => m[1]),
  );

  it('found wired hooks and a hooks table', () => {
    expect(wired.size).toBeGreaterThan(0);
    expect(listed.size).toBeGreaterThan(0);
  });

  it('every wired hook has a row', () => {
    expect([...wired].filter((n) => !listed.has(n)).sort()).toEqual([]);
  });

  it('every row is a wired hook', () => {
    expect([...listed].filter((n) => !wired.has(n)).sort()).toEqual([]);
  });
});

describe('autoresearch and blueprint copy match their commands', () => {
  it('autoresearch is read-only at source', () => {
    expect(frontmatterField('commands/autoresearch.md', 'description')).toMatch(/read-only/i);
  });
  for (const [where, text] of Object.entries(copy)) {
    const check = text === undefined ? vocabTest : it;
    check(`${where} does not call autoresearch self-improving`, () => {
      expect(text, where).not.toMatch(/self-improving|improve over time/i);
    });
  }

  it('the marketplace plugin lacks the Blueprint installers, so the first-time tip does not start with /blueprint setup', () => {
    expect(read('commands/blueprint.md')).toMatch(/not bundled with the marketplace plugin/);
    const tip = read('commands/help.md').split('\n').find((l) => l.includes('**First time?**'));
    expect(tip).toBeDefined();
    expect(tip).not.toMatch(/Start with `\/blueprint setup`/);
  });
});

describe('forge copy matches the forge skill', () => {
  const skillDesc = frontmatterField('skills/forge/SKILL.md', 'description');
  const phases = skillDesc
    .slice(skillDesc.indexOf(':') + 1)
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  it('read the phase list from the skill', () => {
    expect(phases.length).toBeGreaterThan(1);
    expect(phases[0]).toBe('scope');
  });

  vocabTest('every vocabulary phase list equals the skill phase list', () => {
    const lists = [...vocabulary.matchAll(/scope, brainstorm, [a-z, ]+/g)].map((m) =>
      m[0].split(',').map((p) => p.trim()).filter(Boolean),
    );
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list.slice(0, phases.length)).toEqual(phases);
  });

  for (const [where, text] of Object.entries(copy)) {
    const check = text === undefined ? vocabTest : it;
    check(`${where}: every "<n>-phase" claim equals the skill phase count`, () => {
      expect(countsClaimed(text, 'phases?').filter((n) => n !== phases.length), where).toEqual([]);
    });
  }

  it('the README /forge row lists the skill phases in order', () => {
    const row = copy['README.md'].split('\n').find((l) => l.startsWith('| `/forge` |'));
    const arrows = row.split('|')[3].split(':').pop().split('→').map((p) => p.trim().toLowerCase());
    expect(arrows).toEqual(phases);
  });

  vocabTest('the vocabulary names every forge reference file', () => {
    const refs = fs
      .readdirSync(path.join(pluginRoot, 'skills/forge/references'))
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.slice(0, -3));
    expect(refs.length).toBeGreaterThan(0);
    const line = vocabulary.split('\n').find((l) => l.includes('`skills/forge/references/`') && l.startsWith('**Mechanism:**'));
    expect(line).toBeDefined();
    expect(refs.filter((r) => !line.includes(r))).toEqual([]);
    expect(countsClaimed(line, 'files')).toEqual([]);
  });
});

describe('vocabulary command entries match their command files', () => {
  it('commands/dfe.md names minion domains and uses Opus', () => {
    const dfe = read('commands/dfe.md');
    const minions = [...dfe.matchAll(/^\| dfe-pass\d \| dfe-([a-z]+) \|/gm)].map((m) => m[1]);
    expect(minions.length).toBeGreaterThan(0);
    expect(dfe).toMatch(/model: "opus"/);
  });

  vocabTest('the vocabulary names every DFE minion and no Sonnet pass', () => {
    const dfe = read('commands/dfe.md');
    const minions = [...dfe.matchAll(/^\| dfe-pass\d \| dfe-([a-z]+) \|/gm)].map((m) => m[1]);
    const meaning = vocabEntry('dfe').split('\n').find((l) => l.startsWith('**Meaning:**'));
    expect(minions.filter((d) => !meaning.includes(d))).toEqual([]);
    expect(meaning).not.toMatch(/Sonnet/);
  });

  for (const [where, text] of Object.entries(copy)) {
    const check = text === undefined ? vocabTest : it;
    check(`${where}: every "<n> domain passes" claim equals the minion rows in commands/dfe.md`, () => {
      const minions = [...read('commands/dfe.md').matchAll(/^\| dfe-pass\d \| dfe-[a-z]+ \|/gm)].length;
      expect(minions).toBeGreaterThan(0);
      expect(countsClaimed(text, 'domain pass(?:es)?').filter((n) => n !== minions), where).toEqual([]);
    });
  }

  it('/dfe does not describe dfe-post-edit as running a review', () => {
    expect(read('hooks/dfe-post-edit.cjs')).toMatch(/suggests \/dfe/);
  });

  vocabTest('the vocabulary does not describe dfe-post-edit as running a review', () => {
    expect(vocabEntry('dfe')).not.toMatch(/runs a lightweight DFE|runs a subset/);
  });

  for (const name of ['audit', 'dfe', 'hud', 'ship']) {
    vocabTest(`/${name} trigger shows the command's argument-hint`, () => {
      const hint = frontmatterField(`commands/${name}.md`, 'argument-hint');
      const trigger = vocabEntry(name).split('\n').find((l) => l.startsWith('**Trigger:**'));
      expect(trigger).toContain(hint);
    });
  }

  it('/hud workflow does not say numbered views set the active flag', () => {
    expect(read('commands/hud.md')).toMatch(/numbered HUD views were retired/);
  });

  vocabTest('the vocabulary does not describe numbered HUD views as setting the flag', () => {
    expect(vocabEntry('hud')).not.toMatch(/`\/hud 1-5` sets/);
  });

  vocabTest('/4ge trigger and dispatch table cover every subcommand in the hint', () => {
    const hint = frontmatterField('commands/4ge.md', 'argument-hint');
    // Split on top-level `|` only: `os [health|caps|scene]` is one subcommand.
    const parts = [];
    let depth = 0;
    let cur = '';
    for (const ch of hint) {
      if (ch === '[' || ch === '(') depth += 1;
      if (ch === ']' || ch === ')') depth -= 1;
      if (ch === '|' && depth === 0) {
        parts.push(cur);
        cur = '';
      } else cur += ch;
    }
    parts.push(cur);
    const words = [...new Set(parts.map((p) => p.trim().split(/\s+/)[0]).filter((w) => /^[a-z]+$/.test(w)))];
    expect(words.length).toBeGreaterThan(0);
    const entry = vocabEntry('4ge');
    const trigger = entry.split('\n').find((l) => l.startsWith('**Trigger:**'));
    const tableRows = entry.split('\n').filter((l) => l.startsWith('| `'));
    expect(words.filter((w) => !trigger.includes(w))).toEqual([]);
    expect(words.filter((w) => !tableRows.some((r) => r.startsWith(`| \`${w}`)))).toEqual([]);
  });

  it('/4ge empty call is the Operate hub, not the full HUD', () => {
    expect(read('commands/4ge.md')).toMatch(/^\| \(empty\) \| \*\*Show the Operate hub menu\*\*/m);
  });

  vocabTest('the vocabulary names the Operate hub for an empty /4ge call', () => {
    const entry = vocabEntry('4ge');
    expect(entry).not.toMatch(/`os` \/ \(empty\)/);
    expect(entry.split('\n').find((l) => l.startsWith('| (empty) |'))).toMatch(/Operate hub/);
  });

  it('the /4ge command calls firstRun.hasTourFlag()', () => {
    expect(read('commands/4ge.md')).toContain('firstRun.hasTourFlag()');
  });

  vocabTest('first-run.cjs: suggestNext and hasTourFlag are described as the code has them', () => {
    const src = read('lib/first-run.cjs');
    const body = src.slice(src.indexOf('function suggestNext'), src.indexOf('\n}\n', src.indexOf('function suggestNext')));
    const suggested = [...body.matchAll(/'(\/4ge [a-z][a-z -]*?)\s{2,}/g)].map((m) => m[1].trim());
    expect(suggested.length).toBeGreaterThan(0);
    const line = vocabulary.split('\n').find((l) => l.startsWith('- `suggestNext(projectRoot)`'));
    expect(suggested.filter((s) => !line.includes(s))).toEqual([]);
    const tourLine = vocabulary.split('\n').find((l) => l.startsWith('- `hasTourFlag()`'));
    expect(tourLine).not.toMatch(/deferred/);
  });
});
