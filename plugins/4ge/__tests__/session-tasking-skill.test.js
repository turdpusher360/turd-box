import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { repoFile, repoTest } from './repo-fixture.js';

// session-tasking skill contract + behavior. The picker template keeps its DOM-free helpers in a
// delimited block so they run here under vm without a browser; the renderer is plain Node; the
// page wiring (counts, select all/none, chips, search, generate, clipboard fallback) runs the real
// template script inside jsdom. Relationship assertions only — no pinned counts.

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..', 'skills', 'session-tasking');
const read = (rel) => fs.readFileSync(path.join(SKILL_DIR, rel), 'utf8');
const { render, validateRows, escJs } = require(path.join(SKILL_DIR, 'assets', 'render-picker.cjs'));
// jsdom is a claude-commander devDependency (CI installs it with `npm ci --prefix claude-commander`);
// the root package carries no DOM implementation, so resolve it from that package.
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
function loadJsdom() {
  try {
    return require(require.resolve('jsdom', { paths: [path.join(REPO_ROOT, 'claude-commander')] }));
  } catch (e) {
    throw new Error(`session-tasking page tests need jsdom from claude-commander — run \`npm ci --prefix claude-commander --legacy-peer-deps --ignore-scripts\` (${e.message})`);
  }
}
const domPackage = 'claude-commander/package.json';
const { JSDOM } = repoFile(domPackage) ? loadJsdom() : {};
const approvedAgents = '.claude/hooks/enforce-approved-agents.cjs';

const skill = read('SKILL.md');
const template = read('assets/picker-template.html');
const contract = read('references/teammate-contract.md');
const waveDoc = read('references/wave-workflow.md');
const PLUGIN_ROOT = path.resolve(HERE, '..');

// Each named type must be a real, hook-approved agent: a .claude/agents/<name>.md file that
// enforce-approved-agents.cjs lists (its getApprovedAgents export sits behind a require.main guard).
function hookApprovedAgents() {
  const { getApprovedAgents } = require(path.join(REPO_ROOT, '.claude', 'hooks', 'enforce-approved-agents.cjs'));
  return new Set(getApprovedAgents().map((a) => a.name));
}

// The teammate types the skill names: the backticked agent names in its rig-defaults bullet.
function skillTeammateTypes() {
  const bullet = skill.match(/^- \*\*Teammates are approved agent types only\*\*[\s\S]*?(?=^- \*\*)/m);
  expect(bullet, 'SKILL.md keeps the approved-types rig default').not.toBeNull();
  return [...new Set([...bullet[0].matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map((m) => m[1]))];
}

// The ## Run types table: header cells plus one cell array per row.
function runTypesTable() {
  const section = skill.match(/^## Run types$([\s\S]*?)^## /m);
  expect(section, 'SKILL.md carries a ## Run types section').not.toBeNull();
  const lines = section[1].split('\n');
  const head = lines.findIndex((l) => l.startsWith('| run type |'));
  expect(head, 'the Run types section carries its table').toBeGreaterThanOrEqual(0);
  expect(lines[head + 1]).toMatch(/^\|(?:-+\|)+$/);
  const cells = (line) => line.split('|').slice(1, -1).map((c) => c.trim());
  const rows = [];
  for (let i = head + 2; i < lines.length && lines[i].startsWith('|'); i += 1) rows.push(cells(lines[i]));
  return { header: cells(lines[head]), rows };
}

const ticked = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const unTick = (cell) => cell.replace(/^`([^`]+)`$/, '$1');

function coreHelpers() {
  const m = template.match(/\/\/ @core-begin[^\n]*\n([\s\S]*?)\/\/ @core-end/);
  expect(m, 'template must carry the @core-begin/@core-end helper block').not.toBeNull();
  const ctx = {};
  vm.runInNewContext(`${m[1]}\nthis.h = { esc, cleanId, buildRunList, buildOneLine, rowVisible };`, ctx);
  return ctx.h;
}

const count = (hay, needle) => hay.split(needle).length - 1;

describe('in-process helper prompt templates', () => {
  const forgeTemplates = fs.readFileSync(
    path.join(PLUGIN_ROOT, 'skills', 'forge', 'references', 'teammate-templates.md'),
    'utf8',
  );

  it.each([
    ['session-tasking', contract, 'Template'],
    ['forge implementation', forgeTemplates, 'Implementation Template'],
    ['forge research', forgeTemplates, 'Research Template'],
    ['forge review', forgeTemplates, 'Review Template'],
  ])('%s includes the advisor instruction exactly once in the prompt', (_name, markdown, heading) => {
    const [, content] = markdown.split(`## ${heading}\n\n\`\`\`\n`);
    expect(content, `${heading} opens a fenced prompt`).toBeDefined();
    const [prompt, afterPrompt] = content.split('\n```\n');
    expect(afterPrompt, `${heading} closes its fenced prompt`).toBeDefined();
    expect(count(prompt, 'Do not call the advisor tool.')).toBe(1);
  });
});

describe('session-tasking skill contract', () => {
  it('SKILL.md carries name + description frontmatter and no model pin', () => {
    const fm = skill.match(/^---\n([\s\S]*?)\n---/);
    expect(fm).not.toBeNull();
    expect(fm[1]).toMatch(/^name: session-tasking$/m);
    expect(fm[1]).toMatch(/^description: >-$/m);
    expect(fm[1]).not.toMatch(/^model:/m);
  });

  it('SKILL.md binds the rig defaults and names the teammate types', () => {
    expect(skill).toMatch(/Delivery rule \(HARD\)/);
    expect(skill).toMatch(/AskUserQuestion picker/);
    expect(skill).toMatch(/_runs\/<YYYY-MM-DD>\/session-tasking-<NN>\//);
    expect(skill).toMatch(/\/4ge:usage/);
    expect(skill).toMatch(/render-picker\.cjs/);
    for (const agent of ['sonnet-execute', 'sonnet-research', 'opus-review']) {
      expect(skill).toContain(agent);
      expect(contract).toContain(agent);
    }
    for (const doc of [skill, contract]) {
      expect(doc).not.toMatch(/`Explore`/);
    }
  });

  repoTest(approvedAgents)('named agents exist in the checkout and are hook-approved', () => {
    // Each named type must be a real, hook-approved agent (see hookApprovedAgents).
    const approved = hookApprovedAgents();
    for (const agent of ['sonnet-execute', 'sonnet-research', 'opus-review']) {
      expect(fs.existsSync(path.join(REPO_ROOT, '.claude', 'agents', `${agent}.md`)), `${agent}.md exists`).toBe(true);
      expect(approved.has(agent), `${agent} hook-approved`).toBe(true);
    }
    expect(approved.has('Explore')).toBe(false);
  });

  it('SKILL.md never routes a run list to the HTML picker by size or context', () => {
    expect(skill).toMatch(/HTML picker only on request \(HARD\)/);
    const phase0 = skill.match(/## Phase 0[\s\S]*?\n## Phase 1/);
    expect(phase0, 'Phase 0 section').not.toBeNull();
    const tableRows = phase0[0].split('\n').filter((l) => /^\|[^-]/.test(l) && !/^\| items/.test(l));
    expect(tableRows.length).toBeGreaterThan(0);
    for (const row of tableRows) {
      expect(row).toMatch(/AskUserQuestion/);
      expect(row).not.toMatch(/HTML/);
    }
    const fm = skill.match(/^---\n([\s\S]*?)\n---/)[1];
    expect(fm).toMatch(/HTML\s+picker only when the operator asks for the page/);
  });

  it('SKILL.md documents both paste-back forms', () => {
    expect(skill).toMatch(/^RUN LIST — approved \(N run \/ M skipped\)$/m);
    expect(skill).toMatch(/^RUN LIST: \/item-id; /m);
  });

  it('teammate contract keeps the no-spawn, stage-only, no-secrets and basename bans', () => {
    expect(contract).toMatch(/Do NOT call the Agent, Task, or Workflow tools/);
    expect(contract).toMatch(/STAGE-ONLY/);
    expect(contract).toMatch(/Never read or print secret values/);
    expect(contract).toMatch(/REPORT, SUMMARY, FINDINGS or ANALYSIS/);
    expect(contract).toMatch(/not model selectors/);
  });

  it('the argument-hint names exactly the run types the Run types table lists', () => {
    const fm = skill.match(/^---\n([\s\S]*?)\n---/)[1];
    const hint = fm.match(/^argument-hint: "(.*)"$/m);
    expect(hint, 'SKILL.md front matter carries an argument-hint').not.toBeNull();
    const group = hint[1].match(/^\[([^\]]+)\]/);
    expect(group, 'the hint opens with the [run type | ...] group').not.toBeNull();
    const hintTypes = group[1].split('|').map((s) => s.trim());
    const { header, rows } = runTypesTable();
    const tableTypes = rows.map((r) => unTick(r[header.indexOf('run type')]));
    expect(new Set(hintTypes).size).toBe(hintTypes.length);
    expect(new Set(tableTypes).size).toBe(tableTypes.length);
    expect([...hintTypes].sort()).toEqual([...tableTypes].sort());
  });

  it('every Run types route resolves and every default teammate is an approved type', () => {
    const { header, rows } = runTypesTable();
    expect(rows.length).toBeGreaterThan(0);
    const routes = header.indexOf('routes through');
    const teammate = header.indexOf('default teammate');
    expect(routes).toBeGreaterThanOrEqual(0);
    expect(teammate).toBeGreaterThanOrEqual(0);
    const types = skillTeammateTypes();
    const missing = [];
    for (const row of rows) {
      expect(row, `row ${row[0]} has four cells`).toHaveLength(4);
      const ids = ticked(row[routes]);
      expect(ids.length, `row ${row[0]} routes through at least one id`).toBeGreaterThan(0);
      for (const id of ids) {
        const rel = id.startsWith('/4ge:') ? path.join('commands', `${id.slice('/4ge:'.length)}.md`) : path.join('skills', id, 'SKILL.md');
        if (!fs.existsSync(path.join(PLUGIN_ROOT, rel))) missing.push(`${row[0]}: ${id} -> plugins/4ge/${rel}`);
      }
      expect(types, `row ${row[0]} default teammate`).toContain(unTick(row[teammate]));
    }
    expect(missing, 'routed ids must resolve to a command or a skill').toEqual([]);
  });

  it('keeps the two entry rules: a pasted RUN LIST skips the menu, the menu shows only on a bare call', () => {
    expect(skill).toMatch(/A pasted `RUN LIST` skips the menu/);
    expect(skill).toMatch(/The menu shows only on a bare call/);
  });

  it('the skill and the contract both name the wave workflow reference', () => {
    expect(fs.existsSync(path.join(SKILL_DIR, 'references', 'wave-workflow.md'))).toBe(true);
    expect(skill).toContain('references/wave-workflow.md');
    expect(contract).toContain('references/wave-workflow.md');
  });

  it('a command that starts its own agents is lead-run: it resolves and is never a teammate route', () => {
    const bullet = skill.match(/^- \*\*A command that starts its own agents is lead-run\.\*\*[\s\S]*?(?=^- \*\*)/m);
    expect(bullet, 'SKILL.md keeps the lead-run rule bullet').not.toBeNull();
    const commands = [...new Set([...bullet[0].matchAll(/`(\/4ge:[a-z][a-z0-9-]*)`/g)].map((m) => m[1]))];
    for (const id of ['/4ge:audit', '/4ge:dfe', '/4ge:reconcile']) expect(commands).toContain(id);
    for (const id of commands) {
      const rel = path.join('commands', `${id.slice('/4ge:'.length)}.md`);
      expect(fs.existsSync(path.join(PLUGIN_ROOT, rel)), `${id} -> plugins/4ge/${rel}`).toBe(true);
    }
    const { header, rows } = runTypesTable();
    const routes = header.indexOf('routes through');
    expect(routes).toBeGreaterThanOrEqual(0);
    const routed = new Set(rows.flatMap((row) => ticked(row[routes])));
    for (const id of commands) expect(routed.has(id), `${id} is not a teammate route`).toBe(false);
  });

  it('the docs agree with the script: the wave doc says what it does not check, the dispatch step names scarceTierAsk', () => {
    const refuses = waveDoc.search(/^## What it refuses$/m);
    const notChecked = waveDoc.search(/^## What it does not check$/m);
    const returns = waveDoc.search(/^## What it returns$/m);
    expect(refuses).toBeGreaterThanOrEqual(0);
    expect(notChecked).toBeGreaterThan(refuses);
    expect(returns).toBeGreaterThan(notChecked);
    // The docs are hard-wrapped, so a phrase may straddle a line break.
    const notCheckedText = waveDoc.slice(notChecked, returns).replace(/\s+/g, ' ');
    for (const phrase of [
      'Nothing checks that the `script` handed to the tool is this script',
      'No wired hook reads the bundles in `args`',
      'Every other contract rule is prompt text',
    ]) expect(notCheckedText).toContain(phrase);
    const dispatch = skill.match(/^### Dispatch: one Workflow call per wave$([\s\S]*?)^### /m);
    expect(dispatch, 'SKILL.md keeps the dispatch section').not.toBeNull();
    expect(dispatch[1]).toContain('scarceTierAsk');
  });

  it('the three docs agree on the harness relay', () => {
    // The docs are hard-wrapped, so a phrase may straddle a line break.
    const flat = (s) => s.replace(/\s+/g, ' ');
    const block = contract.match(/^## Template\n\n```\n([\s\S]*?)\n```$/m);
    expect(block, 'the contract keeps its fenced template').not.toBeNull();
    expect(flat(block[1])).toContain('relayed above this prompt');
    const notChecked = waveDoc.match(/^## What it does not check$([\s\S]*?)^## What it returns$/m);
    expect(notChecked, 'the wave doc keeps its "What it does not check" section').not.toBeNull();
    expect(flat(notChecked[1])).toContain('latest typed message');
    const dispatch = skill.match(/^### Dispatch: one Workflow call per wave$([\s\S]*?)^### /m);
    expect(dispatch, 'SKILL.md keeps the dispatch section').not.toBeNull();
    expect(flat(dispatch[1])).toContain('latest typed message');
  });

  it('the native picker keeps every question at 2 to 4 options', () => {
    // The docs are hard-wrapped, so a phrase may straddle a line break.
    const flat = (s) => s.replace(/\s+/g, ' ');
    const phase2 = skill.match(/^## Phase 2 — The picker$([\s\S]*?)^## /m);
    expect(phase2, 'SKILL.md keeps the Phase 2 picker section').not.toBeNull();
    expect(flat(phase2[1])).toContain('A question takes 2 to 4 options');
    expect(flat(phase2[1])).toContain('never 4 and 1');
    expect(flat(phase2[1])).toContain('one question with two options');
    const phase0 = skill.match(/^## Phase 0[^\n]*$([\s\S]*?)^## /m);
    expect(phase0, 'SKILL.md keeps the Phase 0 section').not.toBeNull();
    expect(flat(phase0[1])).toContain('2 to 4 options per question');
    expect(flat(phase0[1])).not.toContain(', 4 options per question');
  });

  it('a Workflow wave needs a fresh rig-mode line that reads open with no ceiling', () => {
    // The docs are hard-wrapped, so a phrase may straddle a line break.
    const flat = (s) => s.replace(/\s+/g, ' ');
    const rig = skill.match(/^## Rig defaults \(4ge\)$([\s\S]*?)^## /m);
    expect(rig, 'SKILL.md keeps the Rig defaults section').not.toBeNull();
    const text = flat(rig[1]);
    expect(text).toContain('formatRigModeBrief');
    expect(text).toContain('only when the fresh line reads `helpers: open` and `usage ceiling: none`');
    expect(text).toContain('In every other case');
    expect(text).toContain('dispatch the wave through the Agent tool instead');
    expect(text).toContain('Print it right before the call');
  });
});

describe('wave workflow script', () => {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const ticks = async (n) => { for (let i = 0; i < n; i += 1) await tick(); };

  // These run while the suite is collected, so they throw instead of calling expect.
  function waveScript() {
    const blocks = [...waveDoc.matchAll(/^```js\n([\s\S]*?)^```$/gm)];
    if (blocks.length !== 1) throw new Error(`wave-workflow.md must carry one \`\`\`js block, found ${blocks.length}`);
    return blocks[0][1];
  }
  const src = waveScript();

  // A top-level `const NAME = <literal>` of the script, evaluated as a plain value.
  function scriptConst(name) {
    const m = src.match(new RegExp(`^const ${name} = (.+)$`, 'm'));
    if (!m) throw new Error(`the wave script does not declare ${name}`);
    return JSON.parse(JSON.stringify(vm.runInNewContext(`(${m[1]})`)));
  }
  const AGENT_TYPES = scriptConst('AGENT_TYPES');
  const AGENT_PREFIX = scriptConst('AGENT_PREFIX');
  const MODELS = scriptConst('MODELS');
  const SCARCE_MODELS = scriptConst('SCARCE_MODELS');
  const EFFORTS = scriptConst('EFFORTS');
  const MAX_CONCURRENT = scriptConst('MAX_CONCURRENT');
  const SPAWN_BAN = scriptConst('SPAWN_BAN');

  // The Workflow runtime shape: the body runs as an async function over the runtime globals.
  // parallel runs every thunk; a thunk that throws resolves to null. A test may pass its own.
  const runAll = (thunks) => Promise.all(thunks.map((t) => Promise.resolve().then(t).catch(() => null)));
  const runWave = (args, agent, parallel = runAll) => {
    const fn = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src.replace(/^export const meta/, 'const meta'));
    return fn(agent, parallel, undefined, () => {}, () => {}, args, undefined, undefined);
  };

  const bundle = (i, over = {}) => ({
    label: `lane-${i}`,
    agentType: AGENT_TYPES[i % AGENT_TYPES.length],
    model: MODELS[i % MODELS.length],
    effort: EFFORTS[i % EFFORTS.length],
    isolation: i % 2 === 0,
    prompt: `bundle ${i}\nHARD CONSTRAINTS:\n- ${SPAWN_BAN}. No subagents.`,
    ...over,
  });
  const reported = (label) => ({ summary: `done ${label}`, outputs: [`/abs/${label}/out.md`], worktree: `/abs/${label}`, branch: `b/${label}`, assumptions: [], pending_approvals: [] });

  it('is one deterministic, import-free script with a Wave phase', () => {
    expect([...waveDoc.matchAll(/^```js$/gm)]).toHaveLength(1);
    expect(src.startsWith('export const meta = {')).toBe(true);
    const metaLiteral = src.match(/^export const meta = (\{[\s\S]*?\n\})\n/);
    expect(metaLiteral, 'meta is an object literal').not.toBeNull();
    const meta = JSON.parse(JSON.stringify(vm.runInNewContext(`(${metaLiteral[1]})`)));
    expect(meta.phases.map((p) => p.title)).toContain('Wave');
    expect(src).toMatch(/^phase\('Wave'\)/m);
    expect(src).not.toMatch(/Date\.now/);
    expect(src).not.toMatch(/Math\.random/);
    expect(src).not.toMatch(/new Date\(\s*\)/);
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(src).not.toMatch(/\bimport[\s(]/);
  });

  it('starts one teammate per bundle with its own model, effort, type, schema and isolation, in bundle order', async () => {
    const bundles = [bundle(0, { isolation: true }), bundle(1, { isolation: false }), bundle(2, { isolation: true })];
    const delay = [3, 1, 2]; // the first bundle finishes last
    const finished = [];
    const agent = vi.fn(async (prompt, opts) => {
      await ticks(delay[bundles.findIndex((b) => b.prompt === prompt)]);
      finished.push(opts.label);
      return reported(opts.label);
    });
    const out = await runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles }, agent);
    expect(agent).toHaveBeenCalledTimes(bundles.length);
    expect(finished[0]).not.toBe(bundles[0].label);
    for (const b of bundles) {
      const calls = agent.mock.calls.filter(([prompt]) => prompt === b.prompt);
      expect(calls, `${b.label} started once`).toHaveLength(1);
      const opts = calls[0][1];
      expect(opts).toEqual(expect.objectContaining({ model: b.model, effort: b.effort, agentType: b.agentType }));
      expect(typeof opts.schema).toBe('object');
      expect(opts.schema).not.toBeNull();
      if (b.isolation) expect(opts.isolation).toBe('worktree');
      else expect(opts).not.toHaveProperty('isolation');
    }
    expect(out.wave).toBe(1);
    expect(out.lanes.map((l) => l.label)).toEqual(bundles.map((b) => b.label));
    out.lanes.forEach((lane, i) => {
      const b = bundles[i];
      expect(lane.status).toBe('returned');
      expect(lane.requested).toEqual({ agentType: b.agentType, model: b.model, effort: b.effort, isolation: b.isolation });
      expect(lane.result).toEqual(reported(b.label));
    });
    expect(out.launched).toBe(out.lanes.length);
    expect(out.returned).toBe(out.lanes.filter((l) => l.status === 'returned').length);
    expect(out.failed).toBe(out.lanes.filter((l) => l.status === 'failed').length);
  });

  describe('fails closed before any teammate starts', () => {
    const valid = () => ({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles: [bundle(0), bundle(1)] });

    it('the unmutated baseline args run', async () => {
      const agent = vi.fn(async (_p, opts) => reported(opts.label));
      const out = await runWave(valid(), agent);
      expect(out.returned).toBe(valid().bundles.length);
    });

    it('the bad values used below are outside the script lists', () => {
      expect(EFFORTS).not.toContain('ultra');
      expect(AGENT_TYPES).not.toContain('general-purpose');
    });

    const cases = [
      ['a missing model', (a) => { delete a.bundles[0].model; }],
      ['an empty-string model', (a) => { a.bundles[0].model = ''; }],
      ['a missing effort', (a) => { delete a.bundles[1].effort; }],
      ['an effort outside the five', (a) => { a.bundles[0].effort = 'ultra'; }],
      ['agentType general-purpose', (a) => { a.bundles[0].agentType = 'general-purpose'; }],
      ['a missing agentType', (a) => { delete a.bundles[1].agentType; }],
      ['a missing isolation', (a) => { delete a.bundles[0].isolation; }],
      ['a prompt without the spawn ban', (a) => { a.bundles[0].prompt = 'do the work, delegate as you like'; }],
      ['duplicate labels', (a) => { a.bundles[1].label = a.bundles[0].label; }],
      ['empty bundles', (a) => { a.bundles = []; }],
      ['args that are not an object', (a) => JSON.stringify(a)],
      ['wave 0', (a) => { a.wave = 0; }],
      ['maxConcurrent above the cap', (a) => { a.maxConcurrent = MAX_CONCURRENT + 1; }],
      ['maxConcurrent 0', (a) => { a.maxConcurrent = 0; }],
      ['a missing maxConcurrent', (a) => { delete a.maxConcurrent; }],
      ['maxConcurrent null', (a) => { a.maxConcurrent = null; }],
      ['maxConcurrent 1.5', (a) => { a.maxConcurrent = 1.5; }],
      ['a missing label', (a) => { delete a.bundles[1].label; }],
      ['a blank label', (a) => { a.bundles[1].label = '   '; }],
      ['a missing prompt', (a) => { delete a.bundles[1].prompt; }],
      ['a blank prompt', (a) => { a.bundles[1].prompt = '   '; }],
      ['a bundle that is null', (a) => { a.bundles[1] = null; }],
      ['a bundle that is an array', (a) => { a.bundles[1] = [a.bundles[1]]; }],
      ['bundles that is an object', (a) => { a.bundles = { ...a.bundles }; }],
      ['bundles that is a string', (a) => { a.bundles = 'lane-0'; }],
      ['wave 1.5', (a) => { a.wave = 1.5; }],
      ["isolation 'yes'", (a) => { a.bundles[0].isolation = 'yes'; }],
      ['agentType 42', (a) => { a.bundles[0].agentType = 42; }],
    ];
    it.each(cases)('refuses %s', async (_name, mutate) => {
      const base = valid();
      const replaced = mutate(base);
      const args = replaced === undefined ? base : replaced;
      const agent = vi.fn(async (_p, opts) => reported(opts.label));
      await expect(runWave(args, agent)).rejects.toThrow(/^session-tasking wave refused:/);
      expect(agent).not.toHaveBeenCalled();
    });
  });

  it('keeps at most the cap in flight: maxConcurrent at the script cap and maxConcurrent 2', async () => {
    expect(Number.isInteger(MAX_CONCURRENT) && MAX_CONCURRENT > 2).toBe(true);
    for (const maxConcurrent of [MAX_CONCURRENT, 2]) {
      const cap = maxConcurrent;
      const n = cap + 3;
      let inFlight = 0;
      let peak = 0;
      const agent = vi.fn(async (_p, opts) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await ticks(2);
        inFlight -= 1;
        return reported(opts.label);
      });
      const args = { wave: 2, maxConcurrent, bundles: Array.from({ length: n }, (_, i) => bundle(i)) };
      const out = await runWave(args, agent);
      expect(peak, `peak in flight with maxConcurrent ${maxConcurrent}`).toBe(Math.min(cap, n));
      expect(agent).toHaveBeenCalledTimes(n);
      expect(out.returned).toBe(n);
    }
  });

  repoTest('.claude/hooks/process-cap-gate.cjs')('keeps the script cap at or under the agent cap of the rig process-cap hook', () => {
    const { AGENT_CAP } = require(path.join(REPO_ROOT, '.claude', 'hooks', 'process-cap-gate.cjs'));
    expect(Number.isInteger(AGENT_CAP)).toBe(true);
    expect(MAX_CONCURRENT).toBeLessThanOrEqual(AGENT_CAP);
  });

  it('reports a lane that returned nothing or threw as failed, without rejecting the wave', async () => {
    const bundles = Array.from({ length: 5 }, (_, i) => bundle(i));
    const agent = vi.fn(async (_p, opts) => {
      if (opts.label === 'lane-1') return null;
      if (opts.label === 'lane-3') throw new Error('teammate died');
      return reported(opts.label);
    });
    const out = await runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles }, agent);
    const failed = out.lanes.filter((l) => l.status === 'failed');
    expect(failed.map((l) => l.label)).toEqual(['lane-1', 'lane-3']);
    for (const lane of failed) {
      expect(typeof lane.reason).toBe('string');
      expect(lane.reason.trim()).not.toBe('');
    }
    expect(failed.find((l) => l.label === 'lane-3').reason).toContain('teammate died');
    expect(out.lanes.filter((l) => l.status === 'returned').map((l) => l.label)).toEqual(['lane-0', 'lane-2', 'lane-4']);
    expect(out.failed).toBe(failed.length);
    expect(out.returned).toBe(out.lanes.length - failed.length);
    expect(out.launched).toBe(bundles.length);
  });

  it('reports a lane with no recorded result as failed and keeps the other lanes, when parallel stops waiting for its worker', async () => {
    // The workers share one queue, so a parallel stub that never runs a thunk leaves no lane
    // unset: the other workers take its lanes. A lane is left unset only when a worker claims it
    // and is dropped before it records a result. With one worker per bundle, the worker on
    // the dropped lane hangs in agent(), and the stub resolves once every other worker settles.
    expect(MAX_CONCURRENT).toBeGreaterThanOrEqual(3);
    const bundles = Array.from({ length: Math.min(4, MAX_CONCURRENT) }, (_, i) => bundle(i));
    const dropped = bundles[1].label;
    const agent = vi.fn((_p, opts) => (opts.label === dropped ? new Promise(() => {}) : Promise.resolve(reported(opts.label))));
    const dropOne = (thunks) => new Promise((resolve) => {
      let settled = 0;
      for (const t of thunks) {
        Promise.resolve().then(t).catch(() => null).then(() => {
          settled += 1;
          if (settled === thunks.length - 1) resolve(null);
        });
      }
    });
    const out = await runWave({ wave: 1, maxConcurrent: bundles.length, bundles }, agent, dropOne);
    expect(agent).toHaveBeenCalledTimes(bundles.length);
    expect(out.lanes.map((l) => l.label)).toEqual(bundles.map((b) => b.label));
    const b = bundles.find((x) => x.label === dropped);
    const lane = out.lanes.find((l) => l.label === dropped);
    expect(lane.status).toBe('failed');
    expect(lane.reason).toBe('no result was recorded for this lane');
    expect(lane.requested).toEqual({ agentType: b.agentType, model: b.model, effort: b.effort, isolation: b.isolation });
    for (const other of out.lanes.filter((l) => l.label !== dropped)) {
      expect(other.status, other.label).toBe('returned');
      expect(other.result).toEqual(reported(other.label));
    }
    expect(out.failed).toBe(1);
    expect(out.returned).toBe(bundles.length - 1);
    expect(out.launched).toBe(bundles.length);
  });

  it('allows exactly the teammate types the skill names', () => {
    expect([...AGENT_TYPES].sort()).toEqual([...skillTeammateTypes()].sort());
  });

  repoTest(approvedAgents)('all wave teammate types are hook-approved', () => {
    const approved = hookApprovedAgents();
    for (const type of AGENT_TYPES) expect(approved.has(type), `${type} hook-approved`).toBe(true);
  });

  it('checks for the spawn ban the teammate contract carries', () => {
    expect(typeof SPAWN_BAN).toBe('string');
    expect(SPAWN_BAN.trim()).not.toBe('');
    expect(contract).toContain(SPAWN_BAN);
  });

  const ok = () => vi.fn(async (_p, opts) => reported(opts.label));

  describe('the exact model list', () => {
    // Aliases, inherit, banned and retired ids, a near-miss, a case change, a trailing space, a context suffix.
    const REFUSED_MODELS = ['inherit', 'best', 'opus', 'sonnet', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5', 'claude-opus-55', 'Claude-Opus-5-5', 'claude-opus-5-5 ', 'claude-opus-5-5[1m]'];

    it('the refused ids used below are on neither list', () => {
      for (const id of REFUSED_MODELS) {
        expect(MODELS, JSON.stringify(id)).not.toContain(id);
        expect(SCARCE_MODELS, JSON.stringify(id)).not.toContain(id);
      }
    });

    it.each(REFUSED_MODELS)('refuses model %j and starts no teammate', async (model) => {
      const agent = ok();
      await expect(runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles: [bundle(0), bundle(1, { model })] }, agent)).rejects.toThrow(/^session-tasking wave refused: bundle 1: model .* is not on the model list/);
      expect(agent).not.toHaveBeenCalled();
    });

    it('runs every id on the model list and hands each to agent() as given', async () => {
      expect(MODELS.length).toBeGreaterThan(0);
      expect(new Set(MODELS).size).toBe(MODELS.length);
      const bundles = MODELS.map((model, i) => bundle(i, { model }));
      const agent = ok();
      const out = await runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles }, agent);
      expect(out.returned).toBe(MODELS.length);
      expect(agent.mock.calls.map(([, opts]) => opts.model).sort()).toEqual([...MODELS].sort());
    });
  });

  describe('the scarce tier', () => {
    const MISSING_ASK = [['no scarceTierAsk', undefined], ['an empty scarceTierAsk', ''], ['a blank scarceTierAsk', '   ']];
    const cases = SCARCE_MODELS.flatMap((model) => MISSING_ASK.map(([name, ask]) => [model, name, ask]));

    it('is a non-empty list that does not overlap the model list', () => {
      expect(SCARCE_MODELS.length).toBeGreaterThan(0);
      for (const id of SCARCE_MODELS) expect(MODELS, id).not.toContain(id);
    });

    it.each(cases)('refuses %s with %s', async (model, _name, ask) => {
      const over = ask === undefined ? { model } : { model, scarceTierAsk: ask };
      const b = bundle(1, over);
      if (ask === undefined) expect(b).not.toHaveProperty('scarceTierAsk');
      const agent = ok();
      await expect(runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles: [bundle(0), b] }, agent)).rejects.toThrow(/^session-tasking wave refused: bundle 1: .*scarce tier and needs scarceTierAsk/);
      expect(agent).not.toHaveBeenCalled();
    });

    it('runs a scarce-tier bundle that carries the ask and returns the ask in requested', async () => {
      const scarce = SCARCE_MODELS.map((model, i) => bundle(i + 1, { model, scarceTierAsk: `the operator asked for ${model} on this lane` }));
      const bundles = [bundle(0), ...scarce];
      const agent = ok();
      const out = await runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles }, agent);
      expect(out.returned).toBe(bundles.length);
      expect(MODELS).toContain(bundles[0].model);
      expect(out.lanes[0].requested).not.toHaveProperty('scarceTierAsk');
      scarce.forEach((b, j) => {
        const lane = out.lanes[j + 1];
        expect(lane.label).toBe(b.label);
        expect(lane.requested.model).toBe(b.model);
        expect(lane.requested.scarceTierAsk).toBe(b.scarceTierAsk);
      });
      for (const b of scarce) {
        const call = agent.mock.calls.find(([prompt]) => prompt === b.prompt);
        expect(call, `${b.label} started`).toBeDefined();
        expect(call[1].model).toBe(b.model);
      }
    });
  });

  repoTest('.claude/settings.json', 'scripts/forge-boot.conf')('binds the model lists to the rig pins: the settings aliases, the preferred list and the ask list', () => {
    const settings = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'));
    const pins = ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'].map((k) => settings.env && settings.env[k]);
    for (const pin of pins) expect(typeof pin === 'string' && pin.length > 0, 'settings.json env pins the three aliases').toBe(true);
    const conf = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'forge-boot.conf'), 'utf8');
    const confList = (key) => {
      const lines = [...conf.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))];
      expect(lines, `forge-boot.conf sets ${key} once`).toHaveLength(1);
      return lines[0][1].trim().replace(/^(['"])(.*)\1$/, '$2').split(':').map((s) => s.trim()).filter(Boolean);
    };
    const preferred = confList('FORGE_MODEL_PREFERRED');
    const ask = confList('FORGE_MODEL_ASK');
    const sorted = (list) => [...new Set(list)].sort();
    // The preferred list may hold more than the three aliases name (Opus 5.6 and
    // Sonnet 5.6 sit beside the 5.5 ids), so each alias is on it, not equal to it.
    expect(sorted(MODELS)).toEqual(sorted(preferred));
    for (const pin of pins) expect(MODELS, pin).toContain(pin);
    expect(sorted(SCARCE_MODELS)).toEqual(sorted(ask));
    expect(MODELS.filter((id) => SCARCE_MODELS.includes(id))).toEqual([]);
  });

  describe('the agent type, bare or with the plugin prefix', () => {
    it('runs a prefixed type and hands it to agent() unchanged', async () => {
      const prefixed = ['4ge:opus-review', ...AGENT_TYPES.map((t) => `${AGENT_PREFIX}${t}`)];
      expect(prefixed[0].startsWith(AGENT_PREFIX)).toBe(true);
      const bundles = prefixed.map((agentType, i) => bundle(i, { agentType }));
      const agent = ok();
      const out = await runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles }, agent);
      expect(out.returned).toBe(bundles.length);
      for (const b of bundles) {
        const call = agent.mock.calls.find(([prompt]) => prompt === b.prompt);
        expect(call[1].agentType).toBe(b.agentType);
      }
      expect(out.lanes.map((l) => l.requested.agentType)).toEqual(prefixed);
    });

    it.each(['4ge:general-purpose', 'other:opus-review', '4ge:4ge:opus-review'])('refuses agentType %s', async (agentType) => {
      const agent = ok();
      await expect(runWave({ wave: 1, maxConcurrent: MAX_CONCURRENT, bundles: [bundle(0), bundle(1, { agentType })] }, agent)).rejects.toThrow(/^session-tasking wave refused: bundle 1: agentType must be one of/);
      expect(agent).not.toHaveBeenCalled();
    });
  });

  for (const dir of ['plugins/4ge/agents', '.claude/agents']) {
    const files = AGENT_TYPES.map(name => `${dir}/${name}.md`);
    repoTest(...files)(`none of the teammate types carries a spawn tool in ${dir}`, () => {
      const SPAWN_TOOLS = ['Agent', 'Task', 'Workflow'];
      for (const rel of files) {
        const file = path.join(REPO_ROOT, rel);
        const fm = fs.readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
        expect(fm, `${file} has front matter`).not.toBeNull();
        // A missing tools: line inherits every tool, the spawn tools included, so it fails here too.
        const line = fm[1].match(/^tools:(.*)$/m);
        expect(line, `${file} has a tools: line`).not.toBeNull();
        // Whole tool names: "Agent(sonnet-execute)" is the Agent tool; "TaskOutput" is not Task.
        const tools = line[1].split(',').map((t) => t.trim().replace(/\(.*\)$/, '')).filter(Boolean);
        expect(tools.length, `${file} lists its tools`).toBeGreaterThan(0);
        for (const tool of SPAWN_TOOLS) expect(tools, `${file}`).not.toContain(tool);
      }
    });
  }
});

describe('picker template', () => {
  it('keeps the three placeholders, both copy buttons, and never touches browser storage', () => {
    for (const ph of ['__TITLE__', '__SUBTITLE__', '__DATA__']) expect(template).toContain(ph);
    expect(template).toMatch(/id="copy1"/);
    expect(template).toMatch(/id="copy-status"/);
    expect(template).not.toMatch(/localStorage\s*\.|sessionStorage\s*\./);
  });

  it('awaits the clipboard promise and falls back to execCommand on rejection', () => {
    expect(template).toMatch(/async function copyText/);
    expect(template).toMatch(/await navigator\.clipboard\.writeText/);
    expect(template).toMatch(/document\.execCommand\("copy"\)/);
  });

  it('escapes HTML in row fields', () => {
    const { esc } = coreHelpers();
    expect(esc('<b>&"x\'')).toBe('&lt;b&gt;&amp;&quot;x&#39;');
    expect(esc(null)).toBe('');
  });

  it('strips only the paste-back delimiters from ids; ordinary internal whitespace round-trips', () => {
    const { cleanId } = coreHelpers();
    expect(cleanId('/a;b\r\nc  d')).toBe('/a b c  d');
    expect(cleanId('/a\u2028b\u2029c')).toBe('/a b c');
    expect(cleanId('  /4ge:dfe  ')).toBe('/4ge:dfe');
    // An id is the exact runnable identifier: a quoted argument keeps its double space, a tab survives.
    expect(cleanId('/cmd --label "a  b"')).toBe('/cmd --label "a  b"');
    expect(cleanId('src/a\tb.ts')).toBe('src/a\tb.ts');
  });

  it('emits the multi-line and one-line run-list grammars the skill parses', () => {
    const { buildRunList, buildOneLine } = coreHelpers();
    expect(buildRunList(['/a', '/b [x]'], 5)).toBe('RUN LIST — approved (2 run / 3 skipped)\nRUN (2):\n/a\n/b [x]');
    expect(buildOneLine(['/a', '/b [x]'])).toBe('RUN LIST: /a; /b [x]');
    // Cleaned ids can never re-split either grammar.
    const { cleanId } = coreHelpers();
    const hostileIds = ['/a;b', '/c\r\nd', '/e\u2028f\u2029g'].map(cleanId);
    expect(buildOneLine(hostileIds).split(';')).toHaveLength(hostileIds.length);
    expect(buildRunList(hostileIds, 9).split(/[\r\n\u2028\u2029]/)).toHaveLength(2 + hostileIds.length);
    expect(buildRunList([], 3)).toBe('RUN LIST — approved (0 run / 3 skipped)\nRUN (0):\n');
  });

  it('filters by chip, selection, and query', () => {
    const { rowVisible } = coreHelpers();
    expect(rowVisible('na', false, 'all', '', 'x')).toBe(true);
    expect(rowVisible('yes', false, 'sel', '', 'x')).toBe(false);
    expect(rowVisible('yes', true, 'sel', '', 'x')).toBe(true);
    expect(rowVisible('maybe', true, 'yes', '', 'x')).toBe(false);
    expect(rowVisible('yes', true, 'yes', 'zzz', '/4ge:dfe review')).toBe(false);
    expect(rowVisible('yes', true, 'all', 'dfe', '/4ge:dfe review')).toBe(true);
  });
});

describe('render-picker.cjs', () => {
  const rows = [
    ['Review', '/4ge:dfe', 'six-pass review of the diff', 'yes'],
    ['Review', '/4ge:audit', 'quality audit', 'maybe', 'needs a target'],
    ['Fixes', 'P0-1', 'patch the auth bug', 'na', 'dupe'],
  ];

  it('substitutes every placeholder and keeps "$&" sequences literal', () => {
    const html = render({ title: 'Sweep $& run', subtitle: 'pick', rows });
    for (const ph of ['__TITLE__', '__SUBTITLE__', '__DATA__']) expect(html).not.toContain(ph);
    expect(html).toContain('<title>Sweep $&amp; run</title>');
    expect(html).toContain('<h1>Sweep $&amp; run</h1>');
    expect(html).toContain('"/4ge:dfe"');
  });

  it('keeps literal placeholder text inside a title or a row (one pass, no rescans)', () => {
    const tricky = [['G', '/x', 'desc with __TITLE__ and __DATA__ inside', 'yes']];
    const html = render({ title: '__DATA__ & __TITLE__', subtitle: '__SUBTITLE__', rows: tricky });
    expect(html).toContain('<title>__DATA__ &amp; __TITLE__</title>');
    expect(html).toContain('<p>__SUBTITLE__</p>');
    expect(count(html, 'const DATA = ')).toBe(1);
    const literal = html.match(/const DATA = (\[.*?\]);\n/s)[1];
    expect(JSON.parse(literal)).toEqual(tricky);
  });

  it('HTML-escapes the title and subtitle', () => {
    const html = render({ title: '<b>x</b>', subtitle: 'a "q" & b', rows });
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('a &quot;q&quot; &amp; b');
  });

  it('never lets a row close the script block or break the JS parse', () => {
    const hostile = [
      ['G', '/x', 'desc with </script><script>alert(1)</script> inside', 'yes'],
      ['G', '/y', 'line\u2028terminators\u2029here <!-- and comments', 'maybe'],
    ];
    const html = render({ title: 't', subtitle: 's', rows: hostile });
    expect(count(html, '</script>')).toBe(count(template, '</script>'));
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('\u2029');
    expect(html).toContain('\\u003c/script\\u003e');
    // The escaped literal still parses back to the original rows.
    const literal = html.match(/const DATA = (\[.*?\]);\n/s)[1];
    expect(JSON.parse(literal)).toEqual(hostile);
  });

  it('rejects malformed rows and delimiter-bearing ids', () => {
    expect(() => validateRows([])).toThrow(/non-empty/);
    expect(() => validateRows([['G', '/x', 'd', 'sometimes']])).toThrow(/tag must be/);
    expect(() => validateRows([['G', '/a;b', 'd', 'yes']])).toThrow(/paste-back delimiters/);
    expect(() => validateRows([['G', '/a\nb', 'd', 'yes']])).toThrow(/paste-back delimiters/);
    expect(() => validateRows([['G', '/a\u2028b', 'd', 'yes']])).toThrow(/U\+2028/);
    expect(() => validateRows([['G', '/a\u2029b', 'd', 'yes']])).toThrow(/U\+2029/);
    expect(() => validateRows([['G', '', 'd', 'yes']])).toThrow(/id must be/);
    expect(() => validateRows([['G', '/x', 'd', 'yes', 42]])).toThrow(/warn must be/);
  });

  it('escJs covers the four characters that matter inside <script>', () => {
    expect(escJs('a<b>c&d')).toBe('a\\u003cb\\u003ec\\u0026d');
  });
});

describe('picker page behavior (template script under jsdom)', () => {
  const it = repoTest(domPackage);
  const PAGE_ROWS = [
    ['Review', '/4ge:dfe', 'six-pass review', 'yes'],
    ['Review', '/4ge:audit', 'quality audit', 'maybe', 'needs a target'],
    ['Review', '/4ge:tour', 'walk the plugin', 'na'],
    ['Fixes', 'P0-1', 'patch the auth bug', 'yes'],
    ['Fixes', 'P1-4', 'tidy the hud', 'na', 'dupe'],
  ];
  const YES = PAGE_ROWS.filter((r) => r[3] === 'yes').map((r) => r[1]);
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function page({ clipboard, execCommand, rows: pageRows = PAGE_ROWS } = {}) {
    const html = render({ title: 'Sweep', subtitle: 'pick', rows: pageRows });
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'clipboard', { value: clipboard, configurable: true });
        window.document.execCommand = execCommand ?? (() => { throw new Error('execCommand unavailable'); });
      },
    });
    const d = dom.window.document;
    const $ = (sel) => d.querySelector(sel);
    const rows = (sel = '.row') => [...d.querySelectorAll(sel)];
    const visibleIds = () => rows('.row:not(.hid)').map((r) => r.dataset.id);
    const checkedIds = () => rows().filter((r) => r.querySelector('input').checked).map((r) => r.dataset.id);
    const fire = (el, type) => el.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
    return { d, $, rows, visibleIds, checkedIds, fire };
  }

  it('renders every row in its group, pre-checks the yes rows, and counts them', () => {
    const { d, $, rows, checkedIds } = page();
    expect(rows()).toHaveLength(PAGE_ROWS.length);
    expect(d.querySelectorAll('section')).toHaveLength(new Set(PAGE_ROWS.map((r) => r[0])).size);
    expect(checkedIds()).toEqual(YES);
    expect($('#sel-count').textContent).toBe(`${YES.length} selected`);
    expect($('#hdr-count').textContent).toContain(`${PAGE_ROWS.length} items total`);
    expect($('#hdr-count').textContent).toContain(`${YES.length} selected`);
    expect($('.row[data-id="/4ge:audit"] .warn').textContent).toContain('needs a target');
  });

  it('a checkbox change re-counts', () => {
    const { $, fire, checkedIds } = page();
    const box = $('.row[data-id="/4ge:audit"] input');
    box.checked = true; fire(box, 'change');
    expect(checkedIds()).toEqual([...YES.slice(0, 1), '/4ge:audit', ...YES.slice(1)]);
    expect($('#sel-count').textContent).toBe(`${YES.length + 1} selected`);
    box.checked = false; fire(box, 'change');
    expect($('#sel-count').textContent).toBe(`${YES.length} selected`);
  });

  it('section select all / none touch only that section and only its visible rows', () => {
    const { d, $, checkedIds } = page();
    const review = d.querySelector('section');
    review.querySelector('[data-act="none"]').click();
    expect(checkedIds()).toEqual(['P0-1']);
    expect($('#sel-count').textContent).toBe('1 selected');
    review.querySelector('[data-act="all"]').click();
    expect(checkedIds()).toEqual(['/4ge:dfe', '/4ge:audit', '/4ge:tour', 'P0-1']);
    expect($('#sel-count').textContent).toBe('4 selected');
    // With the "Unlikely" chip active only the na rows are visible, so "select none" spares the rest.
    $('.chip[data-f="na"]').click();
    review.querySelector('[data-act="none"]').click();
    expect(checkedIds()).toEqual(['/4ge:dfe', '/4ge:audit', 'P0-1']);
  });

  it('chips and the search box hide rows and empty sections', () => {
    const { d, $, fire, visibleIds } = page();
    $('.chip[data-f="sel"]').click();
    expect(visibleIds()).toEqual(YES);
    $('.chip[data-f="maybe"]').click();
    expect(visibleIds()).toEqual(['/4ge:audit']);
    expect([...d.querySelectorAll('section')].map((s) => s.classList.contains('hid'))).toEqual([false, true]);
    $('.chip[data-f="all"]').click();
    const q = $('#q'); q.value = 'AUTH'; fire(q, 'input');
    expect(visibleIds()).toEqual(['P0-1']);
    q.value = ''; fire(q, 'input');
    expect(visibleIds()).toHaveLength(PAGE_ROWS.length);
  });

  it('Generate emits the multi-line grammar from the checked rows and shows the output box', () => {
    const { $ } = page();
    $('#gen').click();
    expect($('#out').value).toBe(`RUN LIST — approved (${YES.length} run / ${PAGE_ROWS.length - YES.length} skipped)\nRUN (${YES.length}):\n${YES.join('\n')}`);
    expect($('#out-wrap').style.display).toBe('block');
    $('#close').click();
    expect($('#out-wrap').style.display).toBe('none');
  });

  it('escapes hostile row data at the live DOM sinks: no injected elements, one script, intact ids', () => {
    // Payloads aimed at the four innerHTML sinks (group h2, id code, desc, warn). A regression that
    // drops esc() on any of them would materialise an <img>/<script>/<b> element or split the run list.
    const HOSTILE = [
      ['</script><img src=x onerror="hit()">&"\'', 'P0-<b>x</b>&"\'', '</script><img src=x onerror="hit()"> & "quotes" <i>tag</i>', 'yes', '<script>hit()</script> & "warn"'],
      ['</script><img src=x onerror="hit()">&"\'', 'P1-plain', 'plain', 'na'],
    ];
    const { d, $, rows } = page({ rows: HOSTILE });
    expect(d.querySelectorAll('script')).toHaveLength(1); // only the template's own script block
    expect(d.querySelectorAll('img, [onerror]')).toHaveLength(0);
    expect(d.querySelectorAll('section b, section i')).toHaveLength(0); // the hint <b> outside the sections is the template's own
    expect(rows()).toHaveLength(HOSTILE.length);
    expect(d.querySelector('section h2').textContent).toBe(HOSTILE[0][0]);
    const first = rows()[0];
    expect(first.querySelector('code').textContent).toBe(HOSTILE[0][1]);
    expect(first.querySelector('.desc').textContent).toBe(HOSTILE[0][2]);
    expect(first.querySelector('.warn').textContent).toContain(HOSTILE[0][4]);
    expect(first.dataset.id).toBe(HOSTILE[0][1]);
    $('#gen').click();
    expect($('#out').value).toBe(`RUN LIST — approved (1 run / 1 skipped)\nRUN (1):\n${HOSTILE[0][1]}`);
  });

  it('Copy one-line uses the async clipboard when it resolves', async () => {
    const writeText = vi.fn(async () => {});
    const { $ } = page({ clipboard: { writeText } });
    $('#gen').click(); $('#copy1').click();
    await tick(); await tick();
    expect(writeText).toHaveBeenCalledWith(`RUN LIST: ${YES.join('; ')}`);
    expect($('#out').value).toBe(`RUN LIST: ${YES.join('; ')}`);
    expect($('#copy-status').textContent).toBe('Copied.');
  });

  it('falls back to execCommand when the clipboard promise rejects', async () => {
    const execCommand = vi.fn(() => true);
    const { $ } = page({ clipboard: { writeText: async () => { throw new Error('denied'); } }, execCommand });
    $('#gen').click(); $('#copy').click();
    await tick(); await tick();
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect($('#copy-status').textContent).toBe('Copied.');
  });

  it('reports the block and leaves the text in the box when both paths fail', async () => {
    const { $ } = page({ clipboard: { writeText: async () => { throw new Error('denied'); } }, execCommand: () => false });
    $('#gen').click(); $('#copy1').click();
    await tick(); await tick();
    expect($('#copy-status').textContent).toMatch(/^Clipboard blocked/);
    expect($('#out').value).toBe(`RUN LIST: ${YES.join('; ')}`);
    expect($('#out-wrap').style.display).toBe('block');
    // The requirement is that the text stays SELECTED for a manual copy, not merely present.
    expect($('#out').selectionStart).toBe(0);
    expect($('#out').selectionEnd).toBe($('#out').value.length);
  });

  it('survives a page with no clipboard API at all', async () => {
    const { $ } = page();
    $('#gen').click(); $('#copy').click();
    await tick(); await tick();
    expect($('#copy-status').textContent).toMatch(/^Clipboard blocked/);
    expect($('#out').value).toMatch(/^RUN LIST — approved/);
  });
});
