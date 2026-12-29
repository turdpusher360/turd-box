import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Capability-survey row 8 (S790): the review, audit, security and maintenance commands end
// with runnable next steps as plain `Next:` lines, never with a sign-off picker and never
// with nothing. A later row adds the operate kind: the health views of the Operate hub.
// Relationship checks only: no pinned counts.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const COMMANDS = path.join(PLUGIN_ROOT, 'commands');

// The named set. Each of these commands writes its own ending in its command file.
// Maintenance = the maintenance hub (/outhouse) and every command its menu routes to.
const OWNS_ENDING = {
  review: ['dfe'],
  audit: ['audit', 'autoresearch'],
  security: ['aisle'],
  maintenance: ['outhouse', 'evolve', 'lint', 'blueprint'],
  // Operate = the commands the Operate hub's health menu routes to, plus /ps, the process
  // view beside them. /aisle is on that menu too; it owns its ending as security.
  operate: ['infra', 'ps'],
};

// Commands of the same kinds whose ending lives in another file. The command file must keep
// the hand-off, or it must carry its own Next steps section.
const DELEGATES = {
  // wizard-engine modes/fix.md ends the capture with its follow-up suggestion
  fix: /skills\/wizard-engine\/SKILL\.md/,
  // wizard-engine modes/wizard.md ends the list with its `Launch:` line
  wizard: /skills\/wizard-engine\/SKILL\.md/,
  // a redirect: it runs /outhouse and inherits that ending
  maintain: /run `\/outhouse \$ARGUMENTS`/,
};

const owners = Object.values(OWNS_ENDING).flat();

function read(name) {
  return fs.readFileSync(path.join(COMMANDS, `${name}.md`), 'utf8');
}

function commandExists(name) {
  return fs.existsSync(path.join(COMMANDS, `${name}.md`));
}

// The text from the `## Next steps` heading to the end of the file, or '' when absent.
function nextStepsSection(body) {
  const start = body.search(/^## Next steps[ \t]*$/m);
  return start < 0 ? '' : body.slice(start);
}

function nextLines(section) {
  return [...section.matchAll(/`Next: ([^`]+)`/g)].map((m) => m[1].trim());
}

describe('row 8: the named set is complete', () => {
  it('every named command exists, and no command is both an owner and a delegate', () => {
    for (const name of [...owners, ...Object.keys(DELEGATES)]) {
      expect(commandExists(name), `commands/${name}.md`).toBe(true);
    }
    for (const name of Object.keys(DELEGATES)) expect(owners).not.toContain(name);
  });

  it('covers every command the maintenance hub menu routes to', () => {
    const hub = read('outhouse');
    const routed = [...hub.matchAll(/route to `?\/([a-z-]+)/g)].map((m) => m[1]);
    // A hub that routes nowhere has lost its menu: fail closed.
    expect(routed.length).toBeGreaterThan(0);
    for (const name of routed) {
      expect(
        OWNS_ENDING.maintenance.includes(name) || name in DELEGATES,
        `/outhouse routes to /${name}, which is not in the row 8 set`,
      ).toBe(true);
    }
  });

  it('covers every command the Operate hub health menu routes to', () => {
    const hub = read('4ge');
    // The health round: from its heading to the next heading of the same level.
    const start = hub.search(/^### Menu round \S+ \(only if "Health & infra"\)[ \t]*$/m);
    // A hub that lost its health round cannot be checked: fail closed.
    expect(start, 'commands/4ge.md has no "Health & infra" menu round').toBeGreaterThanOrEqual(0);
    const rest = hub.slice(start);
    const bodyStart = rest.indexOf('\n') + 1;
    const end = rest.slice(bodyStart).search(/^#{1,3} /m);
    const round = end < 0 ? rest : rest.slice(0, bodyStart + end);
    const routed = [...round.matchAll(/route to `?\/([a-z-]+)/g)].map((m) => m[1]);
    expect(routed.length).toBeGreaterThan(0);
    for (const name of routed) {
      expect(
        owners.includes(name) || name in DELEGATES,
        `the Operate hub health menu routes to /${name}, which is not in the set`,
      ).toBe(true);
    }
    // The operate kind holds only health views: each one is on that menu, or is /ps.
    for (const name of OWNS_ENDING.operate) {
      expect(routed.includes(name) || name === 'ps', `/${name} is not a health view`).toBe(true);
    }
  });

  it.each(Object.entries(DELEGATES))('%s still hands its ending off', (name, handOff) => {
    const body = read(name);
    // A delegate that drops its hand-off must carry its own ending instead.
    if (!handOff.test(body)) expect(nextStepsSection(body)).not.toBe('');
  });
});

describe('row 8: each owner ends with runnable Next lines', () => {
  it.each(owners)('%s ends with a Next steps section', (name) => {
    const body = read(name);
    const section = nextStepsSection(body);
    expect(section, `commands/${name}.md has no "## Next steps" section`).not.toBe('');
    // It is the last section: no heading of any level follows it.
    expect(section.split('\n').slice(1).filter((l) => /^#{1,6} /.test(l))).toEqual([]);
  });

  it.each(owners)('%s names only runnable 4ge commands on its Next lines', (name) => {
    const lines = nextLines(nextStepsSection(read(name)));
    expect(lines.length, `commands/${name}.md has no \`Next:\` line`).toBeGreaterThan(0);
    for (const line of lines) {
      // Digits included: the Operate hub's own command is /4ge:4ge.
      const cmd = (line.match(/^\/4ge:([a-z0-9-]+)(?:\s|$)/) || [])[1];
      expect(cmd, `"Next: ${line}" does not start with a /4ge: command`).toBeDefined();
      expect(commandExists(cmd), `"Next: ${line}" names a command with no file`).toBe(true);
    }
  });

  it.each(owners)('%s never ends with a sign-off picker or a prompt', (name) => {
    const section = nextStepsSection(read(name));
    expect(section).toMatch(/never end with a sign-off picker/i);
    expect(section).not.toMatch(/AskUserQuestion/);
    expect(section).not.toMatch(/\(y\/n\)/i);
    expect(section).not.toMatch(/^> _/m);
    expect(section).not.toMatch(/anything else/i);
  });

  it.each(owners.filter((n) => /`--ci`/.test(read(n))))(
    '%s keeps --ci output machine-readable',
    (name) => {
      // A command with a JSON-only mode must not append Next lines to that output.
      const ciLine = nextStepsSection(read(name))
        .split('\n')
        .find((l) => l.includes('`--ci`'));
      expect(ciLine, `commands/${name}.md Next steps does not exempt --ci`).toBeDefined();
      expect(ciLine).toMatch(/no `Next:` line/);
    },
  );
});
