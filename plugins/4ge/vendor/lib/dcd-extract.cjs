'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
// upstream: fail-safe hidden-channel sanitizer, folded into sanitizeString()
// below. The DCD is read back into a later context (by /respawn, and by the
// [compact-recovery] brief after a compaction — upstream cut 2 ended the
// auto-loading rules copy), so a hidden-channel payload in a JSONL-derived
// value would be a cross-session persistence vector. Cleans the EMITTED
// doc only — the source .jsonl are never rewritten, so detectHidden()/
// decodePalimpsest() still see payloads at rest.
const { sanitizeForOutput } = require('../../lib/substrate-sanitize.cjs');
if (typeof sanitizeForOutput !== 'function') throw new Error('Missing DCD text cleaner');
// The decision log holds two writer schemas (legacy /decide rows and the
// current lead-written rows); normalizeDecision maps both to one shape.
const { normalizeDecision } = require('./decision-record.cjs');

// --- Git helpers ---
// Truth path (DFE-06, 2026-09-24): a failed or timed-out git call returns
// null, never ''. '' means git ran and reported nothing (a clean tree); null
// means the state is UNKNOWN and the emitted document must say so instead of
// rendering "(clean working tree)" over a dirty checkout. On this drvfs
// checkout `git status --short` has been timed at 4.7 s, so status gets its
// own budget; the SessionEnd/PreCompact wrappers in settings.json allow 30 s.
const GIT_TIMEOUT_MS = 3000;
const GIT_STATUS_TIMEOUT_MS = 8000;
const UNKNOWN_TREE = '(working tree state UNKNOWN: git status failed or timed out; run `git status --short` before trusting this section)';

function git(cmd, cwd, timeoutMs = GIT_TIMEOUT_MS) {
  try {
    return execSync(cmd, { cwd, encoding: 'utf8', timeout: timeoutMs, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
  } catch { return null; }
}

// --- JSONL sanitization ---
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;  // U+0000-U+001F except \n (\x0a) and \r (\x0d)
const MAX_ENTRY_LEN = 500;

function sanitizeString(s) {
  if (typeof s !== 'string') return String(s || '');
  let clean = s.replace(CONTROL_CHARS, '');
  // upstream: strip hidden-channel Unicode before truncating (so no split
  // surrogate is left behind). Emitted-doc scrub only; source .jsonl intact.
  clean = sanitizeForOutput(clean);
  if (clean.length > MAX_ENTRY_LEN) clean = clean.slice(0, MAX_ENTRY_LEN) + '...';
  return clean;
}

// Decisions: normalizeDecision is the authority on what counts (truthy ts and
// decision, either schema); these are the only fields both schemas share.
const DECISION_REQUIRED = ['ts', 'decision'];
const CONSTRAINT_REQUIRED = ['ts', 'constraint', 'tried', 'failed', 'workaround'];

// mapEntry (optional) turns a parsed row into the entry to keep, or null to
// skip it. It runs before validation and sanitization, so mapped values are
// sanitized like raw ones.
function parseJsonlFile(filePath, requiredFields, mapEntry) {
  if (!fs.existsSync(filePath)) return [];
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const lines = raw.split('\n').filter(l => l.trim());
  const entries = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      const obj = typeof mapEntry === 'function' ? mapEntry(parsed) : parsed;
      if (!obj) continue;
      const hasAll = requiredFields.every(f => obj[f] !== undefined && obj[f] !== null);
      if (!hasAll) continue;
      // Sanitize all string values
      const sanitized = {};
      for (const [k, v] of Object.entries(obj)) {
        sanitized[k] = typeof v === 'string' ? sanitizeString(v) : v;
      }
      entries.push(sanitized);
    } catch {
      // Per-line try/catch: skip malformed lines (concurrent write corruption)
      continue;
    }
  }
  // Return all entries; Goldilocks filter handles the cap
  return entries;
}

// Map a decision-log row to a DCD entry. Goldilocks scoring inputs
// (importance, scope) ride along when the writer supplied them.
function toDecisionEntry(raw) {
  const entry = normalizeDecision(raw);
  if (!entry) return null;
  if (raw.importance != null) entry.importance = raw.importance;
  if (raw.scope != null) entry.scope = raw.scope;
  return entry;
}

// Legacy rows keep their original chose/over/reason line. Current rows render
// topic, decision and why. Constraint-typed rows are labelled.
function renderDecisionLine(d, i) {
  const label = d.type === 'constraint' ? '[constraint] ' : '';
  if (d.chose) {
    return `${i + 1}. ${label}**${d.decision}** -- chose ${d.chose}${d.over ? ` over ${d.over}` : ''}${d.reason ? ` because ${d.reason}` : ''}.`;
  }
  const head = d.topic ? `**${d.topic}**: ${d.decision}` : `**${d.decision}**`;
  return `${i + 1}. ${label}${head}${d.why ? ` -- why: ${d.why}` : ''}`;
}

// --- Goldilocks scoring ---

/**
 * Compute a composite score for a single JSONL entry.
 * score = importance * decay
 *
 * @param {object} entry - Parsed JSONL entry (decision or constraint)
 * @param {number} now - Current timestamp in milliseconds
 * @param {object} [decayOpts] - Optional decay configuration
 * @param {number} [decayOpts.sessionHours=96] - Hours for session scope to decay to floor
 * @param {number} [decayOpts.projectHours=336] - Hours for project scope to decay to floor
 * @param {number} [decayOpts.sessionFloor=0.1] - Minimum decay factor for session scope
 * @param {number} [decayOpts.projectFloor=0.3] - Minimum decay factor for project scope
 * @returns {number} Composite score in range [0, 1]
 */
function scoreEntry(entry, now, decayOpts = {}) {
  const importance = entry.importance != null ? entry.importance : 0.5;
  const scope = entry.scope || 'session';
  const age = now - new Date(entry.ts).getTime();
  const dayAge = age / (1000 * 60 * 60 * 24);

  const sessionHours = decayOpts.sessionHours != null ? decayOpts.sessionHours : 96;
  const projectHours = decayOpts.projectHours != null ? decayOpts.projectHours : 336;
  const sessionFloor = decayOpts.sessionFloor != null ? decayOpts.sessionFloor : 0.1;
  const projectFloor = decayOpts.projectFloor != null ? decayOpts.projectFloor : 0.3;

  let decay;
  if (scope === 'permanent') {
    decay = 1.0;
  } else if (scope === 'project') {
    const projectDays = projectHours / 24;
    decay = Math.max(projectFloor, 1.0 - (dayAge / projectDays) * (1.0 - projectFloor));
  } else { // session
    const sessionDays = sessionHours / 24;
    decay = Math.max(sessionFloor, 1.0 - (dayAge / sessionDays) * (1.0 - sessionFloor));
  }

  return importance * decay;
}

/**
 * Apply the Goldilocks filter to an array of JSONL entries.
 * Steps:
 *   1. Filter by importance threshold
 *   2. Score and rank by composite score
 *   3. Take top N
 *   4. Re-sort chronologically within the selected set
 *
 * @param {object[]} entries - Parsed JSONL entries
 * @param {object} [opts]
 * @param {number} [opts.importanceThreshold=0.3] - Drop entries with importance below this
 * @param {number} [opts.topN=10] - Maximum entries to return
 * @param {number} [opts.now] - Current timestamp in ms (injectable for testing)
 * @param {object} [opts.decayOpts] - Passed through to scoreEntry
 * @returns {{ entries: object[], totalCount: number, filteredCount: number, droppedByThreshold: number }}
 */
function goldilocksFilter(entries, opts = {}) {
  const threshold = opts.importanceThreshold != null ? opts.importanceThreshold : 0.3;
  const topN = opts.topN != null ? opts.topN : 10;
  const now = opts.now != null ? opts.now : Date.now();
  const decayOpts = opts.decayOpts || {};

  // Step 1: Filter by importance threshold
  const eligible = entries.filter(e => (e.importance != null ? e.importance : 0.5) >= threshold);

  // Step 2: Score and rank
  const scored = eligible.map(e => ({ entry: e, score: scoreEntry(e, now, decayOpts) }));
  scored.sort((a, b) => b.score - a.score);

  // Step 3: Take top N
  const selected = scored.slice(0, topN);

  // Step 4: Re-sort chronologically
  selected.sort((a, b) => new Date(a.entry.ts) - new Date(b.entry.ts));

  return {
    entries: selected.map(s => s.entry),
    totalCount: entries.length,
    filteredCount: selected.length,
    droppedByThreshold: entries.length - eligible.length,
  };
}

// --- Data source readers ---
function readSessionFiles(cwd, sessionId) {
  const sid = sessionId || 'default';
  // BL-521: the tracker moved to <cwd>/_runs/os/.session/ (hook-utils
  // sessionPath). Read it first, then the old os.tmpdir() file for a session
  // that started before the move. An empty list falls through to the next
  // file: SessionStart creates the new tracker empty before any edit. A
  // session id with path characters skips the cwd path.
  const candidates = [];
  if (cwd && /^[\w.-]+$/.test(sid)) {
    candidates.push(path.join(cwd, '_runs', 'os', '.session', `claude-session-files-${sid}.json`));
  }
  candidates.push(path.join(os.tmpdir(), `claude-session-files-${sid}.json`));
  for (const trackingFile of candidates) {
    try {
      if (fs.existsSync(trackingFile)) {
        const data = JSON.parse(fs.readFileSync(trackingFile, 'utf8'));
        const files = Array.isArray(data.files) ? data.files.filter(f => typeof f === 'string') : [];
        if (files.length) return files;
      }
    } catch { /* ignore */ }
  }
  return [];
}

function readForgeSession(cwd) {
  const forgePath = path.join(cwd, '.forge-session.json');
  try {
    if (fs.existsSync(forgePath)) {
      return JSON.parse(fs.readFileSync(forgePath, 'utf8'));
    }
  } catch { /* ignore */ }
  return null;
}

function readTaskList(cwd) {
  // Attempt to find first OPEN task from task list
  // Task list is managed by the harness; we parse the plan file or TASKING.md
  const taskingPath = path.join(cwd, 'TASKING.md');
  try {
    if (fs.existsSync(taskingPath)) {
      const content = fs.readFileSync(taskingPath, 'utf8');
      const openTasks = content.split('\n').filter(l => /^\s*- \[ \]/.test(l));
      if (openTasks.length > 0) {
        return { next: openTasks[0].replace(/^\s*- \[ \]\s*/, '').trim(), total: openTasks.length };
      }
    }
  } catch { /* ignore */ }
  return null;
}

// --- DCD extraction ---

/**
 * Extract a Decision Chain Document from the current session state.
 *
 * @param {object} options
 * @param {string} options.cwd - Working directory
 * @param {string} [options.sessionId] - Session ID for file paths
 * @param {string} [options.trigger] - 'compact' | 'respawn' | 'manual'
 * @returns {{ content: string, metadata: { branch: string, phase: string, fileCount: number, decisionCount: number, constraintCount: number } }}
 */
function extractDCD(options) {
  const { cwd, sessionId, trigger = 'compact', gitRunner } = options;
  // gitRunner(cmd, cwd, timeoutMs) is injectable for tests; null = failed.
  const run = typeof gitRunner === 'function' ? gitRunner : git;

  // Git state (null = the call failed or timed out; '' = ran and empty)
  const branch = run('git branch --show-current', cwd);
  const status = run('git status --short', cwd, GIT_STATUS_TIMEOUT_MS);
  const commits = run('git log --oneline -5', cwd);

  // Session files
  const sessionFiles = readSessionFiles(cwd, sessionId);

  // Forge session (plan step context)
  const forge = readForgeSession(cwd);
  let phaseStr = '';
  if (forge) {
    const parts = [];
    if (forge.phase) parts.push(`Phase ${forge.phase}`);
    if (forge.step) parts.push(forge.step);
    if (forge.title) parts.push(forge.title);
    if (forge.slug) parts.push(`(${forge.slug})`);
    phaseStr = parts.join(' -- ');
  }

  // Task list
  const taskInfo = readTaskList(cwd);
  const nextAction = taskInfo ? taskInfo.next : '(no task list found)';

  // Goldilocks config (future: read from .4ge-wizard.json; for now use defaults)
  const goldilocksOpts = {
    importanceThreshold: 0.3,
    topN: 10,
  };
  const constraintGoldilocksOpts = {
    importanceThreshold: 0.3,
    topN: 5,
  };

  // Decisions from JSONL
  const allDecisions = parseJsonlFile(
    path.join(cwd, '_runs', '.decisions.jsonl'),
    DECISION_REQUIRED,
    toDecisionEntry
  );
  const decisionResult = goldilocksFilter(allDecisions, goldilocksOpts);
  const decisions = decisionResult.entries;

  // Constraints from JSONL
  const allConstraints = parseJsonlFile(
    path.join(cwd, '_runs', '.constraints.jsonl'),
    CONSTRAINT_REQUIRED
  );
  const constraintResult = goldilocksFilter(allConstraints, constraintGoldilocksOpts);
  const constraints = constraintResult.entries;

  // If no decisions from JSONL, fall back to commit messages
  let decisionSection;
  if (decisions.length > 0) {
    const filterSummary = `(${decisionResult.filteredCount} of ${decisionResult.totalCount} decisions, filtered by importance)`;
    const decisionLines = decisions.map(renderDecisionLine).join('\n');
    decisionSection = filterSummary + '\n\n' + decisionLines;
  } else if (allDecisions.length > 0) {
    // All decisions dropped by threshold filter
    const filterSummary = `(0 of ${decisionResult.totalCount} decisions, filtered by importance)`;
    decisionSection = filterSummary;
  } else if (commits) {
    decisionSection = '(from recent commits)\n' + commits.split('\n').slice(0, 5).map(c => `- ${c}`).join('\n');
  } else {
    decisionSection = '(no decisions recorded)';
  }

  let constraintSection = '';
  if (constraints.length > 0) {
    const filterSummary = `(${constraintResult.filteredCount} of ${constraintResult.totalCount} constraints, filtered by importance)`;
    const constraintLines = constraints.map((c, i) =>
      `${i + 1}. **${c.constraint}** -- tried ${c.tried}, failed because ${c.failed}. Workaround: ${c.workaround}`
    ).join('\n');
    constraintSection = filterSummary + '\n\n' + constraintLines;
  }

  // Active files
  let activeFilesSection = '(no session files tracked)';
  if (sessionFiles.length > 0) {
    activeFilesSection = sessionFiles.slice(0, 15).map(f => `- \`${f}\``).join('\n');
  }

  // Uncommitted changes. null = git status failed/timed out (UNKNOWN, fail
  // closed); '' = git ran and the tree is clean.
  const gitUnknown = status === null;
  const uncommittedSection = gitUnknown ? UNKNOWN_TREE : (status || '(clean working tree)');

  // Build DCD content
  const ts = new Date().toISOString();
  const lines = [
    '---',
    'description: Decision chain from prior context -- read this first',
    'type: session',
    // upstream (boot diet, cut 2): no `paths:` key — the DCD no longer lives in
    // .claude/rules/, so frontmatter scoping means nothing to its only reader.
    '---',
    '',
    `# Decision Chain: ${branch === null ? '(branch UNKNOWN: git failed)' : (branch || '(detached)')}`,
    '',
    `**Phase:** ${phaseStr || '(no forge session)'}`,
    `**Trigger:** ${trigger}`,
    `**Timestamp:** ${ts}`,
    '',
    '## Active Files',
    activeFilesSection,
    '',
    '## Uncommitted Changes',
    uncommittedSection,
    '',
    '## Decisions Made',
    decisionSection,
    '',
  ];

  // Only include constraints section if there are constraints
  if (constraints.length > 0) {
    lines.push('## Constraints Discovered');
    lines.push(constraintSection);
    lines.push('');
  }

  lines.push('## Next Action');
  lines.push(nextAction);
  lines.push('');

  // Git, file and task text reaches the output unfiltered; clean it at the one exit.
  const content = sanitizeForOutput(lines.join('\n'));

  return {
    content,
    metadata: {
      branch: branch === null ? '(branch UNKNOWN: git failed)' : (sanitizeForOutput(branch) || '(detached)'),
      phase: sanitizeForOutput(phaseStr),
      fileCount: sessionFiles.length,
      decisionCount: decisions.length,
      constraintCount: constraints.length,
      gitUnknown,
    },
  };
}

// --- Atomic single-target write ---

/**
 * Write DCD content to _runs/decision-chain-latest.md atomically
 * (write-to-temp-then-renameSync).
 *
 * upstream (boot diet, cut 2): this used to dual-write a second copy to
 * .claude/rules/_decision-chain.md so the harness would auto-load it. That
 * copy cost ~4,200 tokens on EVERY cold boot and EVERY subagent spawn to
 * serve one moment — re-anchoring the model immediately after a compaction
 * (Context Phoenix stage 4, docs/context-phoenix.md:99). The post-compact
 * anchor is now carried by the [compact-recovery] brief in os-boot.cjs, which
 * points at this file; the cost moves from every boot to compact-only.
 * `paths:`-scoping the rules copy instead would have looked like a saving
 * while silently deleting the feature: a scoped rule loads when a matching
 * file enters the working set, and immediately after a compaction nothing has
 * been touched yet.
 *
 * session-end-handoff.cjs keeps its delete-if-present behaviour for the old
 * location (dcd-lifecycle.cjs also did until it was retired 2026-09-24).
 *
 * @param {string} cwd - Working directory
 * @param {string} content - DCD markdown content
 */
function writeDCD(cwd, content) {
  const runsDir = path.join(cwd, '_runs');
  const runsTarget = path.join(runsDir, 'decision-chain-latest.md');

  try {
    if (!fs.existsSync(runsDir)) fs.mkdirSync(runsDir, { recursive: true });
    const runsTmp = runsTarget + '.tmp.' + process.pid;
    fs.writeFileSync(runsTmp, content, 'utf8');
    fs.renameSync(runsTmp, runsTarget);
  } catch (error) { throw new Error(`Cannot save ${runsTarget}: ${error.message}`, { cause: error }); }
}

module.exports = { extractDCD, writeDCD, parseJsonlFile, sanitizeString, scoreEntry, goldilocksFilter, renderDecisionLine };

// --- Standalone CLI mode ---
if (require.main === module) {
  const args = process.argv.slice(2);
  const cwd = process.cwd();

  if (args.includes('--extract')) {
    // Delegate to context-phoenix library — same pipeline, single source of truth.
    // CJS cache makes the require() free on subsequent calls.
    const { compact } = require('../../lib/context-phoenix.cjs');
    const m = compact({ projectRoot: cwd, trigger: 'manual' }).metadata;
    process.stdout.write(`DCD extracted: ${m.decisionCount} decisions, ${m.constraintCount} constraints, ${m.fileCount} files tracked\n`);
    process.stdout.write(`Written to: _runs/decision-chain-latest.md\n`);
  } else if (args.includes('--status')) {
    const decisionsPath = path.join(cwd, '_runs', '.decisions.jsonl');
    const constraintsPath = path.join(cwd, '_runs', '.constraints.jsonl');
    const dcdPath = path.join(cwd, '_runs', 'decision-chain-latest.md');
    const dCount = fs.existsSync(decisionsPath)
      ? fs.readFileSync(decisionsPath, 'utf8').split('\n').filter(Boolean).length : 0;
    const cCount = fs.existsSync(constraintsPath)
      ? fs.readFileSync(constraintsPath, 'utf8').split('\n').filter(Boolean).length : 0;
    const dcdExists = fs.existsSync(dcdPath);
    const dcdAge = dcdExists ? Math.round((Date.now() - fs.statSync(dcdPath).mtimeMs) / 60000) : -1;
    process.stdout.write(`decisions: ${dCount} | constraints: ${cCount} | dcd: ${dcdExists ? `${dcdAge}m ago` : 'absent'}\n`);
  } else {
    process.stdout.write('Usage: node dcd-extract.cjs [--extract|--status]\n');
  }
}
