import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Row 8's ending rule, applied to the two commands whose ending lives in a wizard-engine
// mode file: /4ge:fix (modes/fix.md) and /4ge:wizard list (modes/wizard.md). Each mode ends
// with a "## Next steps" section of plain `Next:` lines that name runnable /4ge: commands,
// never with a sign-off picker, a prompt or the old prose hint. Relationship checks only:
// no pinned counts.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const COMMANDS = path.join(PLUGIN_ROOT, 'commands');
const MODES = path.join(PLUGIN_ROOT, 'skills', 'wizard-engine', 'modes');

// command -> the mode it hands to the wizard engine, and how its command file says so.
const MODE_OWNS_ENDING = {
  fix: { mode: 'fix', handsMode: /with mode=fix\b/ },
  wizard: { mode: 'wizard', handsMode: /"list": set mode to `wizard`/ },
};

const commandNames = Object.keys(MODE_OWNS_ENDING);

function readCommand(name) {
  return fs.readFileSync(path.join(COMMANDS, `${name}.md`), 'utf8');
}

function readMode(name) {
  return fs.readFileSync(path.join(MODES, `${name}.md`), 'utf8');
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

// Digits included: the Operate hub's own command is /4ge:4ge.
function nextCommand(line) {
  return (line.match(/^\/4ge:([a-z0-9-]+)(?:\s|$)/) || [])[1];
}

// The implemented modes: every mode file other than the list router itself.
function implementedModes() {
  return fs
    .readdirSync(MODES)
    .filter((f) => f.endsWith('.md') && f !== 'wizard.md')
    .map((f) => (readMode(f.slice(0, -3)).match(/^name:\s*(\S+)/m) || [])[1])
    .filter(Boolean);
}

describe('fix and wizard list: the ending lives in the mode file the command loads', () => {
  it.each(commandNames)('%s hands its run to the wizard engine with its own mode', (name) => {
    const body = readCommand(name);
    const { mode, handsMode } = MODE_OWNS_ENDING[name];
    expect(body).toMatch(/skills\/wizard-engine\/SKILL\.md/);
    expect(body).toMatch(handsMode);
    expect(fs.existsSync(path.join(MODES, `${mode}.md`)), `modes/${mode}.md`).toBe(true);
  });
});

describe('fix and wizard list: each mode ends with runnable Next lines', () => {
  it.each(commandNames)('modes for %s end with a Next steps section', (name) => {
    const section = nextStepsSection(readMode(MODE_OWNS_ENDING[name].mode));
    expect(section, `modes/${MODE_OWNS_ENDING[name].mode}.md has no "## Next steps"`).not.toBe('');
    // It is the last section: no heading of any level follows it.
    expect(section.split('\n').slice(1).filter((l) => /^#{1,6} /.test(l))).toEqual([]);
  });

  it.each(commandNames)('modes for %s name only runnable 4ge commands on Next lines', (name) => {
    const lines = nextLines(nextStepsSection(readMode(MODE_OWNS_ENDING[name].mode)));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const cmd = nextCommand(line);
      expect(cmd, `"Next: ${line}" does not start with a /4ge: command`).toBeDefined();
      expect(commandExists(cmd), `"Next: ${line}" names a command with no file`).toBe(true);
    }
  });

  it.each(commandNames)('modes for %s never end with a sign-off picker or a prompt', (name) => {
    const section = nextStepsSection(readMode(MODE_OWNS_ENDING[name].mode));
    expect(section).toMatch(/never end with a sign-off picker/i);
    expect(section).not.toMatch(/AskUserQuestion/);
    expect(section).not.toMatch(/\(y\/n\)/i);
    expect(section).not.toMatch(/^> _/m);
    expect(section).not.toMatch(/anything else/i);
  });

  it.each(commandNames)('modes for %s point their last output step at Next steps', (name) => {
    const body = readMode(MODE_OWNS_ENDING[name].mode);
    const before = body.slice(0, body.search(/^## Next steps[ \t]*$/m));
    expect(before).toMatch(/end with the Next steps section/i);
  });
});

describe('fix: the Next lines follow the inbox count', () => {
  const body = readMode('fix');
  const section = nextStepsSection(body);
  const lines = nextLines(section);

  it('drops the old quoted prose hint', () => {
    expect(body).not.toMatch(/Run \/outhouse/);
    expect(body).not.toMatch(/Follow-up suggestion/);
  });

  it('sends the inbox to its consumer, /4ge:outhouse, whole and by category', () => {
    // The confirmation card says a capture "appears in next /outhouse run".
    expect(body).toMatch(/appears in next \/outhouse run/);
    expect(lines).toContain('/4ge:outhouse');
    const byCategory = lines.find((l) => /^\/4ge:outhouse --category\s/.test(l));
    expect(byCategory).toBeDefined();
    // The flag it uses is one the hub declares.
    expect(readCommand('outhouse')).toMatch(/--category <name>/);
  });

  it('keeps a low count quiet and never offers a category the hub cannot scan', () => {
    expect(section).toMatch(/no `Next:` line/);
    expect(section).toMatch(/`uncategorized`/);
  });
});

describe('wizard list: one Next line per implemented mode', () => {
  const body = readMode('wizard');
  const section = nextStepsSection(body);
  const lines = nextLines(section);

  it('drops the old Launch template and the select prompt', () => {
    expect(body).not.toMatch(/^Launch: /m);
    expect(body).not.toMatch(/prompt the user to select/i);
  });

  it('names every implemented mode, by its own command or through /4ge:wizard', () => {
    const modes = implementedModes();
    // A modes/ directory with only the router has lost its modes: fail closed.
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) {
      const named = lines.some(
        (l) =>
          (commandExists(mode) && nextCommand(l) === mode) ||
          new RegExp(`^/4ge:wizard ${mode}(?:\\s|$)`).test(l),
      );
      expect(named, `modes/${mode}.md has no Next line in modes/wizard.md`).toBe(true);
    }
  });

  it('never offers a mode that has no file', () => {
    const modes = implementedModes();
    for (const line of lines.filter((l) => nextCommand(l) === 'wizard')) {
      const arg = line.split(/\s+/)[1];
      expect(modes, `"Next: ${line}" names a mode with no file`).toContain(arg);
    }
    expect(section).toMatch(/not yet implemented/i);
  });
});
