import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// S539 HARD (native-picker-for-menus): any plugin surface that instructs an
// Action Menu or shows a `> _` interactive prompt must also carry the picker
// delivery rule, so a session following the skill never renders a text menu
// as the interactive surface. Relationship test — no pinned file counts; a
// new menu-instructing file without the rule fails here by construction.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const SCAN_ROOTS = ['commands', 'skills'].map((d) => path.join(PLUGIN_ROOT, d));

const MENU_SIGNS = [/\(Action Menu\)/, /^> _/m];
const RULE_MARKS = [/AskUserQuestion picker/, /Delivery rule \(HARD\)/];

function mdFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...mdFiles(p));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(p);
  }
  return out;
}

describe('S539 picker delivery rule coverage', () => {
  const all = SCAN_ROOTS.flatMap((r) => (fs.existsSync(r) ? mdFiles(r) : []));
  const menuInstructing = all.filter((f) => {
    const body = fs.readFileSync(f, 'utf8');
    return MENU_SIGNS.some((re) => re.test(body));
  });

  it('finds at least one menu-instructing surface (walk sanity)', () => {
    expect(menuInstructing.length).toBeGreaterThan(0);
  });

  it.each(menuInstructing.map((f) => [path.relative(PLUGIN_ROOT, f), f]))(
    '%s carries the S539 picker delivery rule',
    (_rel, file) => {
      const body = fs.readFileSync(file, 'utf8');
      for (const re of RULE_MARKS) {
        expect(body).toMatch(re);
      }
    }
  );
});

// Operator ruling 2026-10-30: a terminal session cannot open an HTML picker, so any surface
// that can render one must also say it renders only when the operator asks for the page.
const HTML_PICKER_SIGNS = [/picker\.html/, /picker-template\.html/, /render-picker\.cjs/];
const HTML_RULE_MARK = /HTML picker only on request \(HARD\)/;

describe('HTML picker on-request rule coverage', () => {
  const all = SCAN_ROOTS.flatMap((r) => (fs.existsSync(r) ? mdFiles(r) : []));
  const htmlInstructing = all.filter((f) => {
    const body = fs.readFileSync(f, 'utf8');
    return HTML_PICKER_SIGNS.some((re) => re.test(body));
  });

  it('finds at least one HTML-picker surface (walk sanity)', () => {
    expect(htmlInstructing.length).toBeGreaterThan(0);
  });

  it.each(htmlInstructing.map((f) => [path.relative(PLUGIN_ROOT, f), f]))(
    '%s renders the HTML picker only on request',
    (_rel, file) => {
      const body = fs.readFileSync(file, 'utf8');
      expect(body).toMatch(HTML_RULE_MARK);
      expect(body).toMatch(/AskUserQuestion/);
    }
  );
});

// Capability-survey row 7 (CLAIMS-CHECK D7): a quoted question that carries its options
// inline, such as `ask: "What are you designing? [UI component / API endpoint / ...]"`,
// is a text menu by another name. It names no Action Menu and no `> _` prompt, so the
// S539 scan above never saw it. No command or skill may instruct one: ask with a native
// AskUserQuestion picker instead.
const TEXT_MENU_ASK_SIGNS = [
  // A question mark, then a bracketed or parenthesised option list split by " / " or " | ".
  /\?["”']?[ \t]*[[(][^\])\n]*?[ \t][/|][ \t][^\])\n]*[\])]/,
  // An ask whose quoted question numbers or letters its options inline: "...? (1) ... (2) ...".
  /\bask\b[^\n]*["“][^"”\n]*\?[^"”\n]*\((?:1|a)\)/i,
];

function textMenuAskLines(body) {
  return body
    .split('\n')
    .map((line, i) => `${i + 1}: ${line.trim()}`)
    .filter((entry) => TEXT_MENU_ASK_SIGNS.some((re) => re.test(entry)));
}

describe('inline text-menu ask coverage (capability-survey row 7)', () => {
  it('catches the old design-suite text menu and its numbered and piped forms', () => {
    for (const menu of [
      '4. If no clear signal, ask: "What are you designing? [UI component / API endpoint / Data model / Architecture]"',
      'Then ask: "Which target? (1) staged (2) branch"',
      'Ask "Keep going? (yes | no)"',
    ]) {
      expect(textMenuAskLines(menu), menu).toHaveLength(1);
    }
  });

  it('leaves argument hints, picker questions and picker option lines alone', () => {
    for (const legal of [
      'argument-hint: "[visual|api|data|system] or describe what you\'re designing"',
      'argument-hint: "[file path | all | --staged | --unstaged | --base <ref> | --ref <ref>]"',
      '### Ask: What are you designing?',
      '- UI component (Recommended): Visual mode. Warning: it writes Tailwind classes.',
    ]) {
      expect(textMenuAskLines(legal), legal).toEqual([]);
    }
  });

  const all = SCAN_ROOTS.flatMap((r) => (fs.existsSync(r) ? mdFiles(r) : []));

  it.each(all.map((f) => [path.relative(PLUGIN_ROOT, f), f]))(
    '%s instructs no inline text-menu ask',
    (_rel, file) => {
      expect(textMenuAskLines(fs.readFileSync(file, 'utf8'))).toEqual([]);
    }
  );
});

// Each `### Ask: <question>` heading and the `- label: description` option lines under it.
function askBlocks(text) {
  return text
    .split(/^### Ask: /m)
    .slice(1)
    .map((chunk) => {
      const [question, ...rest] = chunk.split('\n');
      const options = [];
      for (const line of rest) {
        if (line.startsWith('- ')) options.push(line.slice(2));
        else if (options.length > 0 || line.trim() !== '') break;
      }
      return {
        question,
        options: options.map((text) => {
          const colon = text.indexOf(': ');
          return { label: colon < 0 ? text : text.slice(0, colon), text };
        }),
      };
    });
}

// Row 7 itself: the design-suite skill asks for the design mode with a native picker.
// The option count and the mode names come from the skill's own Mode Workflows headings.
describe('design-suite asks the design mode with a native picker (capability-survey row 7)', () => {
  const skill = fs.readFileSync(path.join(PLUGIN_ROOT, 'skills', 'design-suite', 'SKILL.md'), 'utf8');

  const modes = [...skill.matchAll(/^### (\w+) Mode$/gm)].map((m) => m[1]);
  const modeAsk = askBlocks(skill).find((b) => /what are you designing/i.test(b.question));

  it('sends the no-signal case to the picker under the delivery rule', () => {
    expect(skill).toMatch(/Delivery rule \(HARD\)/);
    expect(skill).toMatch(/AskUserQuestion picker/);
    const step = skill.split('\n').find((l) => /no clear signal/i.test(l)) ?? '';
    expect(step).toMatch(/Ask the mode/);
    expect(modeAsk).toBeDefined();
  });

  it('offers each workflow mode once, the recommended one first, with a Warning on each', () => {
    expect(modes.length).toBeGreaterThanOrEqual(2);
    const { question, options } = modeAsk;
    expect(options.length, question).toBe(modes.length);
    expect(options.length, question).toBeLessThanOrEqual(4);
    for (const mode of modes) {
      expect(options.filter((o) => o.text.includes(`${mode} mode`)), mode).toHaveLength(1);
    }
    expect(options[0].label).toMatch(/\(Recommended\)$/);
    for (const opt of options.slice(1)) expect(opt.label).not.toMatch(/Recommended/);
    for (const opt of options) expect(opt.text, opt.label).toMatch(/Warning: \S/);
  });
});

// Capability-survey F1: a yes/no prompt typed as text, such as "Apply changes?" followed by
// a bracketed y/N, asks a real decision without a picker. Neither detector above sees it:
// it names no Action Menu and no `> _` prompt, and its options carry no spaced separator.
const YES_NO_TEXT_SIGNS = [/\((?:y|yes)\/(?:n|no)\)/i];

// Files that still type a yes/no prompt. The list only shrinks: a listed file with no hit
// fails, so a fix must also take the file off the list. A new prompt anywhere else fails.
const YES_NO_KNOWN_OPEN = ['commands/signoff.md'];

function yesNoTextLines(body) {
  return body
    .split('\n')
    .map((line, i) => `${i + 1}: ${line.trim()}`)
    .filter((entry) => YES_NO_TEXT_SIGNS.some((re) => re.test(entry)));
}

function pluginRel(file) {
  return path.relative(PLUGIN_ROOT, file).split(path.sep).join('/');
}

describe('yes/no text prompt coverage (capability-survey F1)', () => {
  it('catches typed yes/no prompts in each case form', () => {
    for (const prompt of [
      'Apply changes? (y/N)',
      'Rebuild current-session cartridge? (y/n)',
      'Proceed? (Yes/No)',
    ]) {
      expect(yesNoTextLines(prompt), prompt).toHaveLength(1);
    }
  });

  it('leaves argument hints, picker questions and plain slashes alone', () => {
    for (const legal of [
      'argument-hint: "[--dry-run | --apply]"',
      '### Ask: Apply these suggestions to `.4ge/config.json`?',
      '- Keep config (Recommended): Writes nothing.',
      'Read the input (input/output) table.',
    ]) {
      expect(yesNoTextLines(legal), legal).toEqual([]);
    }
  });

  const all = SCAN_ROOTS.flatMap((r) => (fs.existsSync(r) ? mdFiles(r) : []));

  it.each(all.filter((f) => !YES_NO_KNOWN_OPEN.includes(pluginRel(f))).map((f) => [pluginRel(f), f]))(
    '%s types no yes/no prompt',
    (_rel, file) => {
      expect(yesNoTextLines(fs.readFileSync(file, 'utf8'))).toEqual([]);
    }
  );

  it.each(YES_NO_KNOWN_OPEN)('%s is still open, so it stays on the list', (rel) => {
    const file = path.join(PLUGIN_ROOT, rel);
    expect(fs.existsSync(file), rel).toBe(true);
    expect(yesNoTextLines(fs.readFileSync(file, 'utf8')).length, `${rel} is fixed: take it off the list`).toBeGreaterThan(0);
  });
});

// F1 itself: /4ge:evolve asks before it writes `.4ge/config.json` with a native picker.
describe('evolve asks before it applies with a native picker (capability-survey F1)', () => {
  const body = fs.readFileSync(path.join(PLUGIN_ROOT, 'commands', 'evolve.md'), 'utf8');
  const applyAsk = askBlocks(body).find((b) => /apply/i.test(b.question));

  it('sends the confirm step to the picker under the delivery rule', () => {
    expect(body).toMatch(/Delivery rule \(HARD\)/);
    expect(body).toMatch(/AskUserQuestion picker/);
    const step = body.split('\n').find((l) => /^\d+\. Displays suggestions/.test(l)) ?? '';
    expect(step).toMatch(/Ask to apply/);
    const noFlagRow = body.split('\n').find((l) => /^\| \(none\) \|/.test(l)) ?? '';
    expect(noFlagRow).toMatch(/picker/);
    expect(applyAsk).toBeDefined();
  });

  it('asks only without a flag: --apply and --dry-run skip it', () => {
    const start = body.search(/^## Ask to apply[ \t]*$/m);
    expect(start).toBeGreaterThan(-1);
    const section = body.slice(start, body.indexOf('\n## ', start + 1));
    expect(section).toMatch(/`--apply` skips/);
    expect(section).toMatch(/`--dry-run` skips/);
    // The ask sits before the ending, which must never hold a picker (row 8).
    expect(start).toBeLessThan(body.search(/^## Next steps[ \t]*$/m));
  });

  it('recommends writing nothing, with a Warning on each option', () => {
    const { question, options } = applyAsk;
    expect(options.length, question).toBeGreaterThanOrEqual(2);
    expect(options.length, question).toBeLessThanOrEqual(4);
    expect(options[0].label).toMatch(/\(Recommended\)$/);
    // Step 5: a 0-fire hook is a candidate to verify, never an auto-remove.
    expect(options[0].text).toMatch(/Writes nothing/);
    for (const opt of options.slice(1)) expect(opt.label).not.toMatch(/Recommended/);
    for (const opt of options) expect(opt.text, opt.label).toMatch(/Warning: \S/);
  });
});
