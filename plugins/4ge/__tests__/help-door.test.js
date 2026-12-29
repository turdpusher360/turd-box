import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Capability-survey row 5 (2026-11-18): a bare /4ge:help is the front door over every
// hub menu. AskUserQuestion takes at most 4 options, so the hubs sit behind a grouped
// two-step picker. Build, review and plan route to the forge hub, never a copy of it.
// Relationship checks only: the hub set is derived from the "## Empty Args: ... Hub"
// headings, so a new hub without a front-door route fails here by construction.

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(pluginRoot, relativePath), 'utf8');

const commandNames = fs
  .readdirSync(path.join(pluginRoot, 'commands'))
  .filter((name) => name.endsWith('.md'))
  .map((name) => name.slice(0, -3));
const skillNames = fs
  .readdirSync(path.join(pluginRoot, 'skills'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(pluginRoot, 'skills', d.name, 'SKILL.md')))
  .map((d) => d.name);

const HUB_HEADING = /^## Empty Args: .*Hub$/m;
const FRONT_DOOR_HEADING = /^## Empty Args: Front Door Hub$/m;

function sectionAfter(text, headingRe) {
  const m = text.match(headingRe);
  if (!m) return '';
  const rest = text.slice(m.index + m[0].length);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}

function askBlocks(section) {
  return section
    .split(/^### Ask: /m)
    .slice(1)
    .map((chunk) => {
      const [question, ...lines] = chunk.split('\n');
      const options = lines
        .filter((l) => l.startsWith('- '))
        .map((l) => {
          const text = l.slice(2);
          const colon = text.indexOf(': ');
          return { label: colon < 0 ? text : text.slice(0, colon), text };
        });
      return { question, options };
    });
}

// A slash preceded by a word char, ".", "/", "}" or "-" is a path segment, not a route.
// `/4ge` alone is the Operate hub (commands/4ge.md); `/4ge:<name>` and `/<name>` name <name>.
function slashRoutes(text) {
  const re = /(?<![\w./}-])\/(?:4ge(?::([a-z][a-z0-9-]*))?|([a-z][a-z0-9-]*))(?![\w-])/g;
  return [...text.matchAll(re)].map((m) => m[1] ?? m[2] ?? '4ge');
}

function hubCommands() {
  const hubs = commandNames.filter((name) => HUB_HEADING.test(read(`commands/${name}.md`)));
  // A hub hosted in a skill is reached through the command of the same name (forge).
  for (const skill of skillNames) {
    if (commandNames.includes(skill) && HUB_HEADING.test(read(`skills/${skill}/SKILL.md`))) hubs.push(skill);
  }
  return [...new Set(hubs)];
}

const stripRecommended = (label) => label.replace(/\s*\(Recommended\)$/, '').trim().toLowerCase();

describe('/help front door', () => {
  const help = read('commands/help.md');
  const frontDoor = () => sectionAfter(help, FRONT_DOOR_HEADING);
  const tableRow = (pattern) => help.split('\n').find((l) => l.startsWith(`| ${pattern} |`)) ?? '';
  const allOptions = () => askBlocks(frontDoor()).flatMap((b) => b.options);

  it('sends only the empty call to the front door; calls with arguments keep their behaviour', () => {
    expect(frontDoor(), 'help.md needs a "## Empty Args: Front Door Hub" section').not.toBe('');
    expect(tableRow('(empty)')).toMatch(/Front Door Hub/);
    for (const pattern of ['`hooks`', '`skills`', '`<command-name>`']) {
      const row = tableRow(pattern);
      expect(row, `argument row ${pattern} is missing`).not.toBe('');
      expect(row, `argument row ${pattern} must not open the menu`).not.toMatch(/Front Door|AskUserQuestion|menu/i);
    }
  });

  it('asks with native pickers: 2 to 4 options, the recommended one first, a Warning on each', () => {
    expect(help).toMatch(/Delivery rule \(HARD\)/);
    expect(help).not.toMatch(/^> _/m);
    expect(help).not.toMatch(/\(Action Menu\)/);
    const section = frontDoor();
    expect(section).toMatch(/AskUserQuestion/);
    const blocks = askBlocks(section);
    expect(blocks.length, 'a grouped picker needs a first round and at least one follow-up').toBeGreaterThanOrEqual(2);
    for (const { question, options } of blocks) {
      expect(options.length, question).toBeGreaterThanOrEqual(2);
      expect(options.length, question).toBeLessThanOrEqual(4);
      expect(options[0].label, question).toMatch(/\(Recommended\)$/);
      for (const opt of options.slice(1)) expect(opt.label, question).not.toMatch(/Recommended/);
      for (const opt of options) expect(opt.text, `${question}: ${opt.label}`).toMatch(/Warning: \S/);
    }
  });

  it('reaches every hub menu from the front door', () => {
    const hubs = hubCommands().filter((name) => name !== 'help');
    expect(hubs.length, 'no hub headings found (walk sanity)').toBeGreaterThan(0);
    expect(hubs).toContain('forge');
    const routes = new Set(slashRoutes(frontDoor()));
    const unreached = hubs.filter((hub) => !routes.has(hub));
    expect(unreached, 'hub menus the front door does not route to').toEqual([]);
    // help's own Learn leaves stay reachable: the command index is one of the options
    expect(allOptions().some((o) => /Glossary/.test(o.text))).toBe(true);
  });

  it('routes build, review and plan to the forge hub and does not copy its menu', () => {
    const forgeOption = allOptions().find((o) => /build/i.test(o.label) && /review/i.test(o.label) && /plan/i.test(o.label));
    expect(forgeOption, 'no "build, review or plan" option').toBeDefined();
    expect(forgeOption.text).toContain('/4ge:forge');
    const forgeHub = sectionAfter(read('skills/forge/SKILL.md'), HUB_HEADING);
    const forgeLabels = forgeHub
      .split('\n')
      .filter((l) => l.startsWith('- '))
      .map((l) => stripRecommended(l.slice(2).split(': ')[0]));
    expect(forgeLabels.length, 'forge hub has no option lines').toBeGreaterThan(0);
    const copied = allOptions().map((o) => stripRecommended(o.label)).filter((label) => forgeLabels.includes(label));
    expect(copied, 'front door repeats forge hub options').toEqual([]);
  });

  it('routes only to commands that exist', () => {
    const routes = slashRoutes(frontDoor());
    expect(routes.length).toBeGreaterThan(0);
    const missing = [...new Set(routes.filter((name) => !commandNames.includes(name)))];
    expect(missing, 'front door routes to commands that do not exist').toEqual([]);
  });

  it('starts the session-tasking sweep run type for the see-everything leaf', () => {
    const everything = allOptions().find((o) => /everything/i.test(o.label));
    expect(everything, 'no "see everything" option').toBeDefined();
    expect(everything.text).toMatch(/session-tasking/);
    expect(everything.text).toMatch(/`sweep`/);
    const tasking = read('skills/session-tasking/SKILL.md');
    expect(tasking.split('\n').some((l) => l.startsWith('| `sweep` |')), 'session-tasking has no sweep run type').toBe(true);
  });

  it('ends a shown index with runnable Next lines', () => {
    const nextRoutes = help
      .split('\n')
      .filter((l) => /^Next: \//.test(l))
      .flatMap((l) => slashRoutes(l));
    expect(nextRoutes.length, 'help.md has no "Next: /..." lines').toBeGreaterThan(0);
    const missing = nextRoutes.filter((name) => !commandNames.includes(name) && !skillNames.includes(name));
    expect(missing, 'Next lines name commands or skills that do not exist').toEqual([]);
  });
});
