import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { repoTest } from './repo-fixture.js';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(pluginRoot, '../..');

function readPluginFile(relativePath) {
  return fs.readFileSync(path.join(pluginRoot, relativePath), 'utf8');
}

function readManifest() {
  return JSON.parse(readPluginFile('.claude-plugin/plugin.json'));
}

describe('4ge command contracts', () => {
  it('documents /recall as the canonical guided Knowledge hub (self-contained; /recon retired)', () => {
    const manifest = readManifest();
    const readme = readPluginFile('README.md');
    const recallCommand = readPluginFile('commands/recall.md');

    // /recall owns the canonical memory-search implementation directly
    expect(recallCommand).toContain('mcp__dev-memory__memory_search');
    expect(recallCommand).toContain('Default Mode (bare query)');
    expect(recallCommand).toContain('Guided Knowledge Hub');
    expect(recallCommand).toContain('AskUserQuestion');

    // /recon was a pure redirect stub retired from the public surface — must not
    // resurface in the manifest or as a command file
    expect(manifest.commands.recon).toBeUndefined();
    expect(fs.existsSync(path.join(pluginRoot, 'commands/recon.md'))).toBe(false);

    // manifest: /recall is a Knowledge hub linked to dev-memory
    expect(manifest.commands.recall.description).toContain('Knowledge hub');
    expect(manifest.commands.recall.description).toContain('dev-memory');

    // README: hub framing in the command table; /recall now runs search directly (no forward)
    expect(readme).toContain('| `/recall` | Free | Guided Knowledge hub');
    expect(readme).toContain('`/recall` runs dev-memory search directly');
  });

  it('keeps the four retired redirect stubs (/commit /map /recon /resp4wn) out of the plugin surface', () => {
    // Redirect-stub retirement is the canonical MAJOR-bump justification for
    // 3.0.0 (docs/plugin-versioning.md §2/§5.6). This contract guards the
    // retirement against the stubs creeping back into the manifest, README,
    // or commands/ directory. Their non-stub targets (/ship, /recall,
    // /respawn) are asserted elsewhere and must remain untouched.
    const manifest = readManifest();
    const readme = readPluginFile('README.md');
    const retired = ['commit', 'map', 'recon', 'resp4wn'];

    for (const name of retired) {
      expect(manifest.commands[name]).toBeUndefined();
      expect(fs.existsSync(path.join(pluginRoot, `commands/${name}.md`))).toBe(false);
      expect(readme).not.toMatch(new RegExp('\\`/' + name + '\\`'));
    }

    expect(manifest.commands.ship).toBeDefined();
    expect(manifest.commands.recall).toBeDefined();
    expect(manifest.commands.respawn).toBeDefined();
  });

  it('keeps /public-portfolio out of the public plugin surface (privacy scrub, S399)', () => {
    const manifest = readManifest();
    const readme = readPluginFile('README.md');

    // 762fc80f (S399 privacy scrub): /public-portfolio is internal control-plane
    // tooling, removed from the published plugin entirely — command, skill,
    // manifest entry, and README. This contract guards the scrub against the
    // surface creeping back into the public product.
    expect(manifest.commands['public-portfolio']).toBeUndefined();
    expect(readme).not.toContain('public-portfolio');
    expect(fs.existsSync(path.join(pluginRoot, 'commands/public-portfolio.md'))).toBe(false);
    expect(fs.existsSync(path.join(pluginRoot, 'skills/public-portfolio'))).toBe(false);
  });

  it('routes /4ge run/resume/park to the installed 4ge forge skill namespace', () => {
    const command = readPluginFile('commands/4ge.md');

    expect(command).toContain('Invoke the `4ge:forge` skill with `"run <task>"`');
    expect(command).toContain('Invoke the `4ge:forge` skill with `"resume"`');
    expect(command).toContain('Invoke the `4ge:forge` skill with `"park"`');
    expect(command).toContain('For `run`/`resume`/`park`: invoke the `4ge:forge` skill directly.');
    expect(command).not.toContain('`forge:forge`');
  });

  it('routes /debug through 4ge debug-investigate before any Superpowers fallback', () => {
    const command = readPluginFile('commands/debug.md');

    expect(command).toContain('INVOKE debug-investigate');
    expect(command).toContain('internal sub-protocol/fallback');
    expect(command).not.toMatch(/INVOKE\s+superpowers:systematic-debugging/);
  });

  it('keeps DFE synthesis disk-first with the tools the DFE agent actually has', () => {
    const command = readPluginFile('commands/dfe.md');
    const skill = readPluginFile('skills/dfe-review/SKILL.md');

    expect(command).toContain('the `DFE` agent does not have the Write tool');
    expect(command).toContain('via Bash heredoc');
    expect(command).toContain('before any optional reflection, consultation, advisor/server-side tool use, or inline summary');
    expect(command).toContain('not to perform nested fan-out');
    expect(command).not.toContain('using Write tool\n8. Instruction to return executive summary inline');

    expect(skill).toContain('You do not have the Write tool. Write the report via Bash heredoc');
    expect(skill).toContain('Do not call advisor/server-side consultation before the disk report exists.');
    expect(skill).toContain('Do not perform nested fan-out; the 5 minion reports are already complete.');
  });

  it('keeps DFE minion report writes compatible with approved minion tools', () => {
    const command = readPluginFile('commands/dfe.md');
    const skill = readPluginFile('skills/dfe-review/SKILL.md');

    expect(command).toContain('Write findings to `_runs/review/dfe-{pass}-$DATE.md` via Bash heredoc');
    expect(command).toContain('Minions are source-read-only scanners. They may use Bash only');
    expect(command).not.toContain('Minions are source-read-only scanners. They may use Write only');

    expect(skill).toContain('Write findings to _runs/review/dfe-existence-$DATE.md via Bash heredoc');
    expect(skill).toContain('Minions are source-read-only scanners. They may use Bash only');
    expect(skill).not.toContain('Write findings to _runs/review/dfe-existence-$DATE.md using the Write tool');
  });

  function servedModelRules() {
    const ruleLines = [
      ['commands/dfe.md', 'The accepted Opus ids are'],
      ['skills/dfe-review/SKILL.md', 'The accepted Opus ids are'],
      ['skills/forge/SKILL.md', 'served-model gate (`/4ge:dfe` Step 4)'],
    ].map(([file, marker]) => {
      const lines = readPluginFile(file).split('\n').filter((line) => line.includes(marker));
      expect(lines).toHaveLength(1);
      return lines[0];
    });
    expect(ruleLines[0]).toBe(ruleLines[1]);
    return ruleLines;
  }

  it('the packaged served-model rules agree on the accepted Opus ids', () => {
    const rules = servedModelRules();
    const ids = line => line.match(/`claude-opus-[a-z0-9-]+`/g).filter(id => id !== '`claude-opus-5`').sort();
    expect(ids(rules[0]).length).toBeGreaterThan(0);
    for (const line of rules) {
      expect(ids(line)).toEqual(ids(rules[0]));
      expect(line).toContain('one and the same accepted id');
    }
  });

  repoTest('scripts/checks/served-model-gate.cjs')('names the same accepted Opus ids in every served-model rule as the gate script (lane-770)', () => {
    const { ACCEPTED_OPUS } = createRequire(import.meta.url)(path.join(repoRoot, 'scripts/checks/served-model-gate.cjs'));
    for (const line of servedModelRules()) {
      const named = new Set(line.match(/`claude-opus-[a-z0-9-]+`/g).map((id) => id.replace(/`/g, '')));
      named.delete('claude-opus-5'); // named only as the look-alike that is not accepted
      expect([...named].sort()).toEqual([...ACCEPTED_OPUS].sort());
      expect(line).toContain('one and the same accepted id');
    }
    // session-tasking names the ids that `opus` can stand for before a launch.
    const tasking = readPluginFile('skills/session-tasking/SKILL.md').replace(/\s+/g, ' ');
    expect(tasking).toContain(`for \`opus\` one of ${ACCEPTED_OPUS.map((id) => `\`${id}\``).join(' and ')}:`);
  });

  it('names a model on every DFE Agent template and passes no mode (BL-260)', () => {
    const command = readPluginFile('commands/dfe.md');
    const skill = readPluginFile('skills/dfe-review/SKILL.md');

    // The Agent tool ignores `mode:` (deprecated), and the A6 gate wants a model on every spawn.
    for (const source of [command, skill]) {
      expect(source).not.toMatch(/\bmode:\s*"/);
      const templates = source.match(/Agent\(\s*subagent_type:[^)]*/g) || [];
      expect(templates.length).toBeGreaterThan(0);
      for (const template of templates) expect(template).toContain('model: "opus"');
    }
    expect(command).toContain('using `run_in_background: true` and `model: "opus"` on each spawn');
  });

  it('starts wizard-engine by reading its SKILL.md, since the skill disables model invocation (BL-247)', () => {
    const skill = readPluginFile('skills/wizard-engine/SKILL.md');
    expect(skill).toMatch(/^disable-model-invocation: true$/m);

    for (const name of ['outhouse', 'fix', 'wizard']) {
      const command = readPluginFile(`commands/${name}.md`);
      expect(command).not.toMatch(/invoke the wizard-engine skill/i);
      expect(command).toContain('Read `${CLAUDE_PLUGIN_ROOT}/skills/wizard-engine/SKILL.md` in full');
    }
  });

  it('starts design-suite, repo-onboard and reconcile by reading their SKILL.md, since each disables model invocation', () => {
    const startPaths = [
      ['design', 'design-suite'],
      ['onboard', 'repo-onboard'],
      ['reconcile', 'reconcile'],
    ];

    for (const [commandName, skillName] of startPaths) {
      const skill = readPluginFile(`skills/${skillName}/SKILL.md`);
      expect(skill).toMatch(/^disable-model-invocation: true$/m);

      const command = readPluginFile(`commands/${commandName}.md`);
      expect(command).not.toMatch(new RegExp(`invoke\\s+the\\s+\`?(?:4ge:)?${skillName}\`?\\s+skill`, 'i'));
      expect(command).toContain(`Read \`\${CLAUDE_PLUGIN_ROOT}/skills/${skillName}/SKILL.md\` in full`);
    }

    // A file read returns the skill raw, so the command must say what the skill's own
    // input slots mean. Each check holds only while the skill still carries the slot.
    if (readPluginFile('skills/repo-onboard/SKILL.md').includes('$ARGUMENTS')) {
      expect(readPluginFile('commands/onboard.md')).toContain('the `ARGUMENTS` placeholder means');
    }
    if (readPluginFile('skills/reconcile/SKILL.md').includes('REPO="${1:-$(pwd)}"')) {
      expect(readPluginFile('commands/reconcile.md')).toContain('set `REPO` to the parsed repo path');
    }
  });

  it('never tells the model to invoke a skill that disables model invocation', () => {
    const commandNames = fs
      .readdirSync(path.join(pluginRoot, 'commands'))
      .filter((file) => file.endsWith('.md'))
      .map((file) => file.slice(0, -'.md'.length));

    // The flag is read from each skill's frontmatter, never from a list kept here.
    const disabledSkills = new Set();
    for (const dir of fs.readdirSync(path.join(pluginRoot, 'skills'))) {
      const file = path.join(pluginRoot, 'skills', dir, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const frontmatter = (fs.readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || '';
      if (!/^disable-model-invocation: true$/m.test(frontmatter)) continue;
      const declaredName = (frontmatter.match(/^name:\s*["']?([A-Za-z0-9-]+)["']?\s*$/m) || [])[1];
      disabledSkills.add((declaredName || dir).toLowerCase());
    }
    // A scan that finds no commands or no disabled skill has lost its target: fail closed.
    expect(commandNames.length).toBeGreaterThan(0);
    expect(disabledSkills.has('wizard-engine')).toBe(true);

    const offenders = [];
    for (const commandName of commandNames) {
      const lines = readPluginFile(`commands/${commandName}.md`).split(/\r?\n/);
      lines.forEach((line, index) => {
        for (const match of line.matchAll(/invoke\s+the\s+`?(?:4ge:)?([A-Za-z0-9-]+)`?\s+skill/gi)) {
          const skillName = match[1].toLowerCase();
          if (!disabledSkills.has(skillName)) continue;
          // `4ge:<name>` reaches a same-named command, and that command reads the skill file.
          // The hop only works from a different command: a command that names itself loops.
          if (commandNames.includes(skillName) && skillName !== commandName) continue;
          offenders.push(`commands/${commandName}.md:${index + 1} invokes ${skillName}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('keeps /dfe diagnostics mode packaged, fail-loud, and indexed', () => {
    const manifest = readManifest();
    const command = readPluginFile('commands/dfe.md');
    const skill = readPluginFile('skills/dfe-review/SKILL.md');

    expect(manifest.commands.dfe.argumentHint).toContain('--diagnostics');
    expect(fs.existsSync(path.join(pluginRoot, 'lib/dfe/diff-scoper.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(pluginRoot, 'lib/dfe/diagnostics-profile.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(pluginRoot, 'lib/dfe/diagnostics-index.cjs'))).toBe(true);

    for (const source of [command, skill]) {
      expect(source).toContain('${CLAUDE_PLUGIN_ROOT}/lib/dfe/diff-scoper.cjs');
      expect(source).toContain('test -f "${CLAUDE_PLUGIN_ROOT}/lib/dfe/diagnostics-profile.cjs"');
      expect(source).toContain('[dfe] --diagnostics requires lib/dfe/diagnostics-profile.cjs');
      expect(source).toContain('node "${CLAUDE_PLUGIN_ROOT}/lib/dfe/diagnostics-index.cjs" _runs/review');
      expect(source).toContain('_runs/review/dfe-existence-$DATE.md');
      expect(source).toContain('_runs/review/dfe-adversarial-$DATE.md');
      expect(source).toContain('_runs/review/index.json');
      expect(source).not.toContain('node lib/dfe/');
      expect(source).not.toContain('test -f lib/dfe/');
    }
  });

  for (const file of ['diff-scoper.cjs', 'diagnostics-profile.cjs', 'diagnostics-index.cjs']) {
    const rel = `lib/dfe/${file}`;
    repoTest(rel)(`the packaged ${rel} equals its source`, () => {
      expect(readPluginFile(rel)).toBe(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
    });
  }

  it('keeps /signoff rig context advisory-only before cartridge enrichment', () => {
    const command = readPluginFile('commands/signoff.md');

    expect(command).toContain('## Step 0: Rig Health Advisory');
    expect(command).toContain('lib/os/kernel/rig-advisory.cjs');
    expect(command).toContain('_runs/os/rig-context.json');
    expect(command).toContain('Advisory only');
    expect(command).toContain('Do not abort, block, stage, commit, mutate runtime state, or change signing behavior because of rig warnings.');
    expect(command).toContain('include relevant rig warnings in `momentum.blockers`');

    const step0 = command.indexOf('## Step 0: Rig Health Advisory');
    const step1 = command.indexOf('## Step 1: Read Current State');
    expect(step0).toBeGreaterThanOrEqual(0);
    expect(step1).toBeGreaterThan(step0);
  });

  it('keeps /signoff cartridge writes parse-checked and atomic', () => {
    const command = readPluginFile('commands/signoff.md');

    expect(command).toContain('--print _runs/session-cartridge.json');
    expect(command).not.toContain('process.stdout.write(raw)');
    expect(command).toContain('tmp="_runs/session-cartridge.json.$$.$RANDOM.tmp"');
    expect(command).toContain('JSON.parse(require(\'fs\').readFileSync(process.argv[1], \'utf8\'))');
    expect(command).toContain('mv "$tmp" _runs/session-cartridge.json');
    expect(command).toContain('leave the prior `_runs/session-cartridge.json` untouched');
    expect(command).not.toContain('cat > _runs/session-cartridge.json <<');
  });

  it('keeps /signoff from preserving stale prior-session cartridge fields', () => {
    const command = readPluginFile('commands/signoff.md');

    expect(command).toContain('If `session_id` exists and does not match the current session ID');
    expect(command).toContain('Always rebuild session-scoped fields from current live state');
    expect(command).toContain('Never preserve prior-session `git`, `modified_files`, `decisions`, or `tasks`');
    expect(command).not.toContain('preserve all fields from it and overwrite only `momentum`, `enriched`, and `enriched_at`');
  });

  it('/signoff stages the archives and the frame pickup, and runs the closeout check before the commit', () => {
    const command = readPluginFile('commands/signoff.md');
    expect(command).toContain('for f in _runs/.decisions.archive.jsonl _runs/.constraints.archive.jsonl _runs/tasking-archive.md; do');
    expect(command).toContain('[ -f "$f" ] && [ ! -L "$f" ] && git ls-files --error-unmatch -- "$f" >/dev/null 2>&1 && git add -- "$f"');
    expect(command).toContain('PICKUP="_runs/HANDOFF-S${SN}-PICKUP.md"');
    expect(command).not.toContain('gitignored archives');
    const stage = command.indexOf('PICKUP=');
    const check = command.indexOf('node scripts/closeout-check.cjs');
    const commit = command.indexOf('timeout 120 git commit');
    expect(stage).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(stage);
    expect(commit).toBeGreaterThan(check);
  });
});

describe('command-count surfaces derive from the manifest', () => {
  // Counts in copy are derived, never literal-pinned: the manifest is the
  // registry of record and PRO_GATED the tier split, so this stays green
  // across future command additions while catching stale copy.
  it('total and free counts in plugin copy match manifest minus PRO_GATED', async () => {
    const manifest = readManifest();
    const total = Object.keys(manifest.commands).length;

    expect(manifest.description).toContain(`${total} commands`);
    expect(readPluginFile('commands/tour.md')).toContain(`${total} commands`);

    const { createRequire } = await import('node:module');
    const requireCjs = createRequire(import.meta.url);
    const { PRO_GATED } = requireCjs('../lib/tier-gate.cjs');
    const free = total - PRO_GATED.length;
    expect(readPluginFile('README.md')).toContain(`${free} free commands`);

    // every PRO_GATED name must exist in the manifest (a retired command left
    // in the gate list would silently skew the derived free count)
    for (const name of PRO_GATED) {
      expect(manifest.commands[name], `PRO_GATED entry "${name}" missing from manifest`).toBeDefined();
    }
  });

  // The public count gate (manifest-integrity) reads the first "<n> commands" in
  // each manifest and compares it with the command files on disk. Nothing here
  // read the two root manifests, so both said 40 while the disk had 41.
  it('the root manifests name the number of command files on disk', () => {
    const onDisk = fs
      .readdirSync(path.join(pluginRoot, 'commands'))
      .filter((name) => name.endsWith('.md')).length;
    expect(onDisk, 'no command files were found').toBeGreaterThan(0);

    const readRoot = (relativePath) => JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
    const descriptions = {
      '.claude-plugin/plugin.json': readRoot('.claude-plugin/plugin.json').description,
      '.claude-plugin/marketplace.json': readRoot('.claude-plugin/marketplace.json').plugins[0].description,
    };
    const claimed = Object.fromEntries(
      Object.entries(descriptions).map(([file, text]) => [file, Number(/(\d+)\s+commands/.exec(text)?.[1])]),
    );

    expect(claimed, `command files on disk: ${onDisk}`).toEqual({
      '.claude-plugin/plugin.json': onDisk,
      '.claude-plugin/marketplace.json': onDisk,
    });
  });
});

describe('commands inherit the session model', () => {
  // A "model" on a manifest command makes the harness run that command's turn as
  // the pinned alias instead of the model the operator selected. The pins sat in
  // the manifest from S230 because earlier sweeps only read markdown frontmatter
  // (agents were already `inherit`). Commands never choose the model.
  it('no manifest command pins a model', () => {
    const manifest = readManifest();
    const pinned = Object.entries(manifest.commands)
      .filter(([, entry]) => entry.model !== undefined)
      .map(([name, entry]) => `${name}=${entry.model}`);

    expect(pinned, 'manifest commands must not carry a "model" key').toEqual([]);
  });

  it('no command or skill frontmatter pins a model', () => {
    // Tolerates a UTF-8 BOM and blank lines ahead of the opening fence.
    const frontmatterOf = (text) => {
      const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      const match = /^(?:[ \t]*\r?\n)*---\r?\n([\s\S]*?)\r?\n---/.exec(body);
      return match ? match[1] : '';
    };
    // Top-level key only: `model:`, `model :`, `"model":`, `'model':`. An indented
    // (nested) `model:` and keys such as `models:` / `model_prefix:` do not match.
    const pinsModel = (frontmatter) => /^["']?model["']?[ \t]*:/m.test(frontmatter);
    const commandFiles = fs
      .readdirSync(path.join(pluginRoot, 'commands'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `commands/${name}`);
    const skillFiles = fs
      .readdirSync(path.join(pluginRoot, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `skills/${entry.name}/SKILL.md`)
      .filter((relativePath) => fs.existsSync(path.join(pluginRoot, relativePath)));

    // An empty scan would pass vacuously; assert the relationship, not a count.
    expect(commandFiles.length, 'no command files were scanned').toBeGreaterThan(0);
    expect(skillFiles.length, 'no skill files were scanned').toBeGreaterThan(0);

    const pinned = [...commandFiles, ...skillFiles].filter((relativePath) =>
      pinsModel(frontmatterOf(readPluginFile(relativePath))),
    );

    expect(pinned, 'command and skill frontmatter must not carry a "model" key').toEqual([]);
  });
});

describe('/usage installed-path contract', () => {
  it('quotes CLAUDE_PLUGIN_ROOT so whitespace-bearing plugin paths remain executable', () => {
    const command = readPluginFile('commands/usage.md');
    expect(command).toContain('node "${CLAUDE_PLUGIN_ROOT}/bin/usage.cjs" $ARGUMENTS');
    expect(command).not.toContain('node ${CLAUDE_PLUGIN_ROOT}/bin/usage.cjs $ARGUMENTS');
  });
});

// Capability-survey row 3 (2026-11-17): a bare /4ge:audit asks what to review and how deep.
// master-auditor carries no Agent and no AskUserQuestion tool, so a bare call that hands
// straight to it can neither ask nor fan out. Relationship checks only: no pinned counts.
describe('/audit bare front door', () => {
  const command = readPluginFile('commands/audit.md');

  function bareSection() {
    const start = command.search(/^## Bare call/m);
    if (start < 0) return '';
    const rest = command.slice(start + 1);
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

  function tableRow(pattern) {
    return command.split('\n').find((l) => l.startsWith(`| ${pattern} |`)) ?? '';
  }

  it('routes the empty call to a bare-call section, not to master-auditor', () => {
    const row = tableRow('(empty)');
    expect(row).not.toBe('');
    expect(row).not.toMatch(/master-auditor/);
    expect(row).toMatch(/Bare call/);
    // no instruction may send an "interactive" run to the synthesis agent
    for (const line of command.split('\n')) {
      if (/master-auditor/.test(line)) expect(line).not.toMatch(/interactive/i);
    }
  });

  it('routes a <domain> call to a domain auditor, never straight to master-auditor', () => {
    const row = tableRow('`<domain>`');
    expect(row).not.toBe('');
    expect(row).not.toMatch(/master-auditor/);
  });

  it('asks what to review and how deep with native pickers', () => {
    const section = bareSection();
    expect(section).not.toBe('');
    expect(section).toMatch(/AskUserQuestion/);
    const questions = askBlocks(section).map((b) => b.question);
    expect(questions.some((q) => /what should i review/i.test(q))).toBe(true);
    expect(questions.some((q) => /how deep/i.test(q))).toBe(true);
    expect(command).toMatch(/Delivery rule \(HARD\)/);
  });

  it('gives every picker 2-4 options, the recommended one first, and a Warning on each', () => {
    const blocks = askBlocks(bareSection());
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const { question, options } of blocks) {
      expect(options.length, question).toBeGreaterThanOrEqual(2);
      expect(options.length, question).toBeLessThanOrEqual(4);
      expect(options[0].label, question).toMatch(/\(Recommended\)$/);
      for (const opt of options.slice(1)) expect(opt.label, question).not.toMatch(/Recommended/);
      for (const opt of options) expect(opt.text, `${question}: ${opt.label}`).toMatch(/Warning: \S/);
    }
  });

  it('has the lead fan out the domain auditors before master-auditor merges', () => {
    const full = command.slice(command.search(/^## Full run/m));
    expect(command.search(/^## Full run/m)).toBeGreaterThan(-1);
    expect(full).toMatch(/SINGLE Agent tool block/);
    expect(full.indexOf('opus-audit')).toBeGreaterThan(-1);
    expect(full.indexOf('opus-audit')).toBeLessThan(full.indexOf('master-auditor'));
  });
});
