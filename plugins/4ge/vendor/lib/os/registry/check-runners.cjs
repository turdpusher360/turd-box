// @ts-check
'use strict';

/**
 * check-runners.cjs
 *
 * Pure evaluators for constraint-register.json check objects. **Corrected upstream review
 * (opus-review P2-4):** this module has NO SHELL-INJECTION surface — every spawn is
 * argv-array with `shell:false`, and it never writes to a persistent surface (no
 * `writeFileSync`/`crontab -`/etc. anywhere in this file — the ONLY crontab WRITE path is
 * `rearmCrontabLine()` in scripts/rig-sentinel.cjs, gated by an auto-only + enforced-only
 * filter). But it is NOT "zero mutation capability" in the general sense the earlier
 * comment claimed: `cmd` checks execute an **arbitrary binary with arbitrary argv** by
 * design (`{bin:'rm', args:['-rf','x']}` would run `rm -rf x` — no injection needed, since
 * the binary and args are explicit register data, not shell-parsed strings). The register
 * is a reviewed, PR-able artifact (that's the whole design premise — "the enforcement layer
 * lives OUTSIDE .claude/", spec §2), so this is a residual to disclose honestly, not a hole:
 * a `cmd` check's `bin`/`args` are as trusted as any other register field, and the (not-yet-
 * built) monthly reconciliation sweep only ever *proposes* a register patch for human review,
 * never applies one unattended.
 *
 * upstream battery constraint (reprised in the upstream design's HARD RULES): every `cmd`/`grep` check
 * executes via arg-array spawn with `shell:false` — no string interpolated into a shell. The
 * upstream adversarial battery proved an arg-injection surface on this rig; `spawnSync(bin, args)`
 * with an explicit argv array never touches a shell parser, so a malicious `pattern`/`file`/`args`
 * value in a corrupted register can, at worst, become a literal (harmless) argv token — it cannot
 * break out into `; rm -rf` style injection. A grep `pattern` also sits after `--`, so it cannot
 * become a grep option (BL-412). This holds for EVERY check type below, including
 * `crontab-line`'s read (`crontab -l`, no interpolation) — the crontab-line WRITE (rearm) lives in
 * rig-sentinel.cjs, also argv-only.
 *
 * Check types (see the schema for full field docs):
 *   grep            — spawn the `grep` binary (`-E -q`) against a file; pass = pattern found.
 *                     Optional `flags` must come from GREP_FLAG_ALLOWLIST (both grep types, BL-412).
 *   grep-absent     — same command, inverted; passes only on grep exit 1. A missing file, exit 2
 *                     (bad regex, unreadable file) or a spawn error fails closed (BL-330).
 *   json-path       — read+parse a JSON file, resolve a dot path, optionally compare to `expect`.
 *   json-path-absent — pass = the file reads and parses and the dot path does NOT resolve in it.
 *                     A missing file, a directory, an unreadable file or invalid JSON fails
 *                     closed (BL-411).
 *   cmd             — spawn an arbitrary binary with an argv array; exit-code + optional stdout
 *                     assertions (`expectStdoutContains`, `expectStdoutNotContains`,
 *                     `expectStdoutEmpty`, `stdoutNumberAtMost`). The optional
 *                     report:"advisory-watch/v1" projects only bounded public advisory fields.
 *   heartbeat       — file mtime age in hours, pass if <= maxAgeHours.
 *   crontab-line    — pass if a regex matches somewhere in `crontab -l` output.
 *
 * `evaluateCheck(checkOrArray, repoRoot)` accepts either a single check object or an array of
 * check objects (AND semantics — every entry must pass). This is how the register expresses
 * compound checks (e.g. agent-cap-8: a grep on the constant AND a `cmd` running its test file)
 * without inventing a combinator field.
 *
 * Run deadline (L-104): `opts.deadlineMs` (epoch ms) caps every check, and every element of
 * an AND-array, at the time left before it: the check runs with its own `timeoutMs` (or the
 * 8 s default) or what is left, whichever is less. A check that has no time left is not
 * started. A check that the cap stopped, or that was never started, carries `budgetCut: true`.
 * The evaluateCheck result carries it too, unless another element already failed for real:
 * then the AND is red whatever the cut element would have returned, and `budgetCut` is false.
 * So a caller can tell an unknown result from a failure without reading detail text. A spawn
 * killed at its own timeout carries `timedOut: true` and no
 * `budgetCut`: that is the check's own limit, a real failure. Without `deadlineMs` nothing
 * changes.
 *
 * `{{MEMORY_INDEX}}` is the one supported symbolic path token — it resolves to this rig's
 * auto-memory index (~/.claude/projects/<slug>/memory/MEMORY.md, slug derived the way Claude
 * Code names a project folder, as os-boot.cjs and feedback-ratchet.cjs also do: every
 * character that is not a letter or digit becomes `-`). The
 * memory dir lives outside the repo, so a register entry can't reference it with a normal
 * repo-relative path.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 8000;

/** spawnSync sets error.code ETIMEDOUT when it killed the child at its `timeout`. */
function spawnTimedOut(r) {
  return !!(r && r.error && r.error.code === 'ETIMEDOUT');
}

/** The `timedOut` marker for a spawn result: present only when the spawn hit its timeout. */
function timedOutField(r) {
  return spawnTimedOut(r) ? { timedOut: true } : {};
}

/**
 * Match Claude Code's project-folder naming: every character that is not a letter or digit
 * becomes `-`. Claude Code keeps auto-memory under the main checkout's folder, so a repoRoot
 * inside a linked worktree names a folder that has no `memory/`.
 * `lib/os/__tests__/memory-slug-parity.test.js` keeps this, the os-boot.cjs slug line and
 * `lib/os/services/feedback-ratchet.cjs` computeMemorySlug() in step.
 */
function computeMemorySlug(repoRoot) {
  return (repoRoot || process.cwd()).replace(/[^A-Za-z0-9]/g, '-');
}

function resolvePath(file, repoRoot) {
  if (file === '{{MEMORY_INDEX}}') {
    return path.join(os.homedir(), '.claude', 'projects', computeMemorySlug(repoRoot), 'memory', 'MEMORY.md');
  }
  if (path.isAbsolute(file)) return file;
  return path.join(repoRoot || process.cwd(), file);
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Dot-path resolver distinguishing "absent" from "present but falsy/null". */
function getAtPath(obj, dotPath) {
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
      return { found: false, value: undefined };
    }
    cur = cur[part];
  }
  return { found: true, value: cur };
}

/**
 * The only `flags` a grep or grep-absent check may carry (BL-412). Each one changes how a line
 * matches without inverting the result or changing what grep reads: no -v (inverts), no
 * -e/-f/-r (more patterns, a pattern file, a tree), no matcher switch, no bare operand (a second
 * file). register-loader.cjs rejects anything else at load; the runners refuse it again here,
 * because evaluateCheck is also called on checks that never went through the loader.
 */
const GREP_FLAG_ALLOWLIST = Object.freeze(['-i', '-w', '-x']);

/** null when `flags` is absent or allowed, else a reason string. */
function grepFlagsProblem(flags) {
  if (flags === undefined) return null;
  if (!Array.isArray(flags)) return 'flags must be an array';
  const bad = flags.filter((f) => typeof f !== 'string' || !GREP_FLAG_ALLOWLIST.includes(f));
  if (bad.length === 0) return null;
  return `flags not allowed: ${bad.map((f) => JSON.stringify(f)).join(', ')} (allowed: ${GREP_FLAG_ALLOWLIST.join(' ')})`;
}

/**
 * One argv for both grep checks, so `grep` and `grep-absent` always run the same command.
 * `--` ends option parsing: a pattern that starts with "-" ("-v", "--help") is matched as
 * text, never read as an option that inverts the check or exits 0 without reading the file.
 */
function spawnGrep(check, resolved) {
  const args = ['-E', '-q', ...(Array.isArray(check.flags) ? check.flags : []), '--', check.pattern, resolved];
  return spawnSync('grep', args, { shell: false, timeout: check.timeoutMs || DEFAULT_TIMEOUT_MS });
}

function runGrep(check, repoRoot) {
  const flagProblem = grepFlagsProblem(check.flags);
  if (flagProblem) return { ok: false, detail: `grep: ${flagProblem}` };
  const resolved = resolvePath(check.file, repoRoot);
  if (!fs.existsSync(resolved)) {
    return { ok: false, detail: `grep: file not found: ${check.file}` };
  }
  const r = spawnGrep(check, resolved);
  if (r.error) return { ok: false, detail: `grep: spawn error: ${r.error.message}`, ...timedOutField(r) };
  const found = r.status === 0;
  return { ok: found, detail: `grep -E -q -- '${check.pattern}' ${check.file} -> ${found ? 'found' : 'not found'}` };
}

/**
 * Fails closed (BL-330). Only grep's exit 1 ("read the file, no line matched") proves the
 * pattern absent. A missing file, a spawn error or timeout, exit 2 (bad regex, unreadable
 * file, a directory) and a signal all fail, so a moved file or a broken pattern can never
 * read as green.
 */
function runGrepAbsent(check, repoRoot) {
  const flagProblem = grepFlagsProblem(check.flags);
  if (flagProblem) return { ok: false, detail: `grep-absent: ${flagProblem}` };
  const resolved = resolvePath(check.file, repoRoot);
  if (!fs.existsSync(resolved)) {
    return { ok: false, detail: `grep-absent: file not found: ${check.file}` };
  }
  const r = spawnGrep(check, resolved);
  if (r.error) return { ok: false, detail: `grep-absent: spawn error: ${r.error.message}`, ...timedOutField(r) };
  const cmd = `grep -E -q -- '${check.pattern}' ${check.file}`;
  if (r.status === 1) return { ok: true, detail: `${cmd} -> not found` };
  if (r.status === 0) return { ok: false, detail: `${cmd} -> found` };
  return { ok: false, detail: `grep-absent: ${cmd} -> grep error (status ${r.status}, signal ${r.signal})` };
}

function runJsonPath(check, repoRoot) {
  const resolved = resolvePath(check.file, repoRoot);
  let data;
  try {
    data = readJsonFile(resolved);
  } catch (err) {
    return { ok: false, detail: `json-path: cannot read/parse ${check.file}: ${err.message}` };
  }
  const { found, value } = getAtPath(data, check.path);
  if (!found) return { ok: false, detail: `json-path: ${check.path} absent in ${check.file}` };
  if (Object.prototype.hasOwnProperty.call(check, 'expect')) {
    const ok = value === check.expect;
    return { ok, detail: `json-path: ${check.path} = ${JSON.stringify(value)} (expect ${JSON.stringify(check.expect)}) -> ${ok}` };
  }
  const ok = value !== null && value !== undefined;
  return { ok, detail: `json-path: ${check.path} present -> ${ok}` };
}

function runJsonPathAbsent(check, repoRoot) {
  const resolved = resolvePath(check.file, repoRoot);
  let data;
  try {
    data = readJsonFile(resolved);
  } catch (err) {
    // Fails closed (BL-411): only a file that reads and parses can prove the path absent, so
    // a moved, unreadable or corrupted file never reads as green. The JSON error text is left
    // out on purpose: V8 quotes the bytes around the error, and the file may hold a secret.
    const why = err && typeof err.code === 'string' ? err.code : 'invalid JSON';
    return { ok: false, detail: `json-path-absent: cannot read/parse ${check.file} (${why})` };
  }
  // A root that is not an object holds no paths, so it proves nothing about the one checked.
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, detail: `json-path-absent: ${check.file} is not a JSON object` };
  }
  const { found } = getAtPath(data, check.path);
  return { ok: !found, detail: `json-path-absent: ${check.path} ${found ? 'PRESENT (violation)' : 'absent'} in ${check.file}` };
}

/**
 * upstream review P1-C: the sentinel runs under the WSL user crontab, which has NO `PATH=` line
 * (verified `crontab -l`), so cron's default PATH (`/usr/bin:/bin`) resolves `node` to the
 * apt-installed v18.19.1, not the nvm-managed Node binary the crontab uses for the sentinel.
 * Proven empirically during the review:
 * `PATH=/usr/bin:/bin npx vitest --version` throws `SyntaxError` under v18 (can't load vite);
 * the identical command under the sentinel's nvm-managed Node runs clean. Every `cmd` check whose `bin` is
 * `node`/`npx`/`npm` (or any other PATH-resolved tool) must resolve to the SAME runtime this
 * process is running under, not whatever cron's bare default PATH happens to find.
 *
 * Fix: prepend (never replace) `path.dirname(process.execPath)` to the child's PATH. Since
 * this process is itself invoked via the absolute nvm node path in the crontab line,
 * `process.execPath` is that nvm-managed binary, and `npx`/`npm` live alongside `node` in the
 * same bin directory — prepending puts them first in PATH resolution while leaving every
 * other PATH-resolved bin (`grep`, `systemctl`, `curl`, `git`, `crontab`, `stat`) unaffected,
 * since those aren't nvm-version-sensitive and this directory rarely if ever shadows them.
 *
 * The seed set's "every enforced check observed passing live" proof (upstream build report) ran
 * in the INTERACTIVE shell (nvm-activated PATH), not the cron environment — this fix plus a
 * re-verification under a cron-equivalent env (`env -i HOME=$HOME PATH=/usr/bin:/bin <nvm-node>
 * scripts/rig-sentinel.cjs --dry-run`) is what makes that proof hold for the environment the
 * checks actually run in.
 */
function cmdChildEnv() {
  const nodeBinDir = path.dirname(process.execPath);
  return {
    ...process.env,
    PATH: `${nodeBinDir}${path.delimiter}${process.env.PATH || ''}`,
  };
}

// Project only bounded version fields and this fixed list, never child stdout
// or its recheck array. Non-matches are informational at the doctrine-only entry.
function projectAgyVersionReport(stdout) {
  if (stdout.length > 4096) return null;
  let report;
  try { report = JSON.parse(stdout); } catch { return null; }
  if (!report || report.schema !== 'agy-version-drift/v1') return null;
  const { state, checked, installed } = report;
  const isVersion = (v) => typeof v === 'string' && v.length <= 64
    && /^[0-9]+(?:\.[0-9]+){2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
  if (state === 'baseline-unavailable' && checked === null && installed === null) {
    return 'agy version drift: last-checked version unavailable';
  }
  if (!isVersion(checked)) return null;
  if (state === 'missing' && installed === null) return `agy not found (last checked ${checked})`;
  if (state === 'unavailable' && installed === null) return `agy version unavailable (last checked ${checked})`;
  if (!isVersion(installed)) return null;
  if (state === 'match' && installed === checked) return `agy version matches last checked: ${checked}`;
  if (state !== 'drift' || installed === checked) return null;
  const recheck = [
    'docs/agent-reference/model-registry.md',
    'scripts/agy-boot.conf',
    'plugins/forge-agy/rules/forge-agy.md',
    'plugins/forge-agy/docs/LIVE-RUNBOOK.md',
    'plugins/forge-agy/README.md',
    'plugins/forge-agy/docs/HOOKS-PLAN.md',
    'scripts/launch/go-agy.sh',
  ];
  return `agy version DRIFT: installed ${installed}; last checked ${checked}; re-check ${recheck.join(', ')}`;
}

/**
 * Extract a strictly bounded, numeric/enum-only plain-words metric for known alarm check
 * scripts. Never echoes arbitrary stdout/stderr text.
 * @param {any} check
 * @param {string} stdout
 * @param {string} stderr
 * @param {number|null} exitStatus
 * @param {{ metric?: string }|null} advisoryReport
 * @returns {string|null}
 */
function extractBoundedCmdMetric(check, stdout, stderr, exitStatus, advisoryReport) {
  if (advisoryReport && typeof advisoryReport.metric === 'string') return advisoryReport.metric;
  if (check.bin !== 'node' || !Array.isArray(check.args) || typeof check.args[0] !== 'string') return null;
  const scriptRel = check.args[0].replace(/\\/g, '/');
  const combined = `${stdout}\n${stderr}`;

  if (scriptRel === 'scripts/checks/gh-minutes-cache.cjs') {
    const m = /gh-minutes-cache:\s+(?:ok\s+)?usage=(\d+(?:\.\d+)?)\s+quota=(\d+)\s+percent=([0-9.]+)\s+runs_tracked=(\d+)\s+runs_pending=(\d+|unknown)\s+last_success_at=([^\s]+)\s+coverage=(complete|lower-bound)(?:\s+scan_age_h=(\d+|none))?(?:\s+pace_allowance=(\d+))?/.exec(combined);
    if (!m) return exitStatus === 0 ? null : 'minutes state unreadable or incomplete';
    const [, usage, quota, percent, , runsPending, lastSuccessAt, coverage, scanAgeH, paceAllowance] = m;
    const plus = coverage === 'lower-bound' ? '+' : '';
    const parts = [`${usage}${plus}/${quota} min (${percent}%)`];
    if (paceAllowance && Number(usage) > Number(paceAllowance)) parts.push(`over pace ${paceAllowance}`);
    if (scanAgeH && scanAgeH !== 'none' && Number(scanAgeH) > 36) parts.push(`last scan ${scanAgeH}h ago`);
    else if (lastSuccessAt === 'none' || scanAgeH === 'none') parts.push('no complete scan');
    else if (runsPending !== '0') parts.push(`${runsPending} runs pending`);
    return parts.join(', ');
  }

  if (scriptRel === 'scripts/checks/security-sop-status.cjs') {
    let overdue = 0;
    let late = 0;
    let broken = 0;
    for (const line of stderr.split('\n')) {
      if (/^security-sop-status: red: [^:]+: finding-overdue\b/.test(line)) overdue += 1;
      else if (/^security-sop-status: red: [^:]+: (?:cadence-|review-overdue|acceptance-overdue)/.test(line)) late += 1;
      else if (/^security-sop-status: broken: /.test(line)) broken += 1;
    }
    const parts = [];
    if (overdue > 0) parts.push(`${overdue} finding${overdue === 1 ? '' : 's'} overdue`);
    if (late > 0) parts.push(`${late} procedure${late === 1 ? '' : 's'} late`);
    if (broken > 0) parts.push(`${broken} register error${broken === 1 ? '' : 's'}`);
    if (parts.length > 0) return parts.join(', ');
    return exitStatus === 0 ? 'all current' : null;
  }

  if (scriptRel === 'scripts/deploy-currency-check.cjs') {
    const items = [];
    const re = /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+): (\d+) undeployed commit\(s\)[^\n]*?(\d+)h undeployed, window (\d+)h/g;
    let m;
    while ((m = re.exec(stderr)) !== null && items.length < 3) {
      const commits = Number(m[2]);
      items.push(`${commits} commit${commits === 1 ? '' : 's'} not live, ${m[3]}h (limit ${m[4]}h)`);
    }
    if (items.length > 0) return items.join('; ');
    if (/receipts (?:file missing|ledger is empty|ledger has no parseable)/i.test(stderr)) return 'deploy receipts missing or unreadable';
    if (/no head resolvable/i.test(stderr)) return 'remote/local main head unavailable';
    return exitStatus === 0 ? 'current' : null;
  }

  if (scriptRel === 'scripts/checks/primary-behind-main.cjs') {
    const m = /branch ([A-Za-z0-9._/-]+), behind (\d+), ahead (\d+), oldest missing commit ([^,]+), last fetch of main ([^.]+)\./.exec(stdout);
    if (m) return `behind ${m[2]}, ahead ${m[3]} (branch ${m[1]}, fetch ${m[5]})`;
    return exitStatus === 2 ? 'primary checkout unreadable (exit 2)' : null;
  }

  if (scriptRel === 'scripts/checks/local-disk-headroom.cjs') {
    const redM = /([A-Z]): RED ([0-9.]+) GB free of ([0-9.]+) GB[^\n]*threshold >= ([0-9.]+) GB/.exec(combined);
    if (redM) return `${redM[1]}: ${redM[2]} GB free (min ${redM[4]} GB)`;
    const unkM = /([A-Z]): UNKNOWN/.exec(combined);
    if (unkM) return `${unkM[1]}: disk unreadable or unmounted`;
    const okM = /([A-Z]): OK ([0-9.]+) GB free/.exec(combined);
    if (okM) return `${okM[1]}: ${okM[2]} GB free`;
    return null;
  }

  if (scriptRel === 'scripts/checks/backup-continuity-status.cjs') {
    if (exitStatus === 0) return 'backup ok';
    const ageM = /(\d+(?:\.\d+)?)h old/.exec(stderr);
    const errLines = stderr.split('\n').filter((l) => l.startsWith('backup-continuity:')).length;
    if (ageM) return `backup ${ageM[1]}h old`;
    if (errLines > 0) return `${errLines} backup check${errLines === 1 ? '' : 's'} failed`;
    return null;
  }

  if (scriptRel === 'scripts/checks/main-ci-status.cjs') {
    if (exitStatus === 0) {
      const okM = /(\d+) workflow pair\(s\) green/.exec(stdout);
      return okM ? `${okM[1]} workflow pairs green` : 'main CI green';
    }
    const failLines = combined.split('\n').filter((l) => /^FAIL main-ci-status:/.test(l)).length;
    if (failLines > 0) return `${failLines} workflow pair${failLines === 1 ? '' : 's'} red on main`;
    const redCountM = /main-ci-status:\s+RED\s+(\d+)/.exec(combined);
    if (redCountM) return `${redCountM[1]} workflow pair${redCountM[1] === '1' ? '' : 's'} red on main`;
    return exitStatus === 2 ? 'CI status unreadable (exit 2)' : 'main CI failed';
  }

  if (scriptRel === 'scripts/checks/model-identity-drift.cjs') {
    const re = / requested ([a-z0-9._-]+)(?: \([^)\n]*\))? but [a-f0-9-]+ was served ([a-z0-9._-]+) \((\d+) records\)/gi;
    let count = 0;
    /** @type {Set<string>} */
    const pairs = new Set();
    let m;
    while ((m = re.exec(combined)) !== null) {
      count += 1;
      if (pairs.size < 2) pairs.add(`${m[1]} -> ${m[2]}`);
    }
    const parts = [];
    if (count > 0) {
      parts.push(`${count} session${count === 1 ? '' : 's'} drifted (${[...pairs].join('; ')})`);
    }
    const catLine = combined.split('\n').find((l) => l.startsWith('codex-catalog-drift: '));
    if (catLine) {
      const catParts = [];
      const unkM = /unknown id\(s\): ([a-z0-9._-]+(?:, [a-z0-9._-]+)*)/i.exec(catLine);
      if (unkM) catParts.push(`unknown: ${unkM[1].split(', ').slice(0, 3).join(', ')}`);
      const astraM = /newer Astra: ([a-z0-9._-]+(?:, [a-z0-9._-]+)*)/i.exec(catLine);
      if (astraM) catParts.push(`newer Astra: ${astraM[1].split(', ').slice(0, 2).join(', ')}`);
      const oddM = /(\d+) odd\/invalid catalog id/.exec(catLine);
      if (oddM) catParts.push(`${oddM[1]} odd id${oddM[1] === '1' ? '' : 's'}`);
      if (catParts.length > 0) parts.push(`Codex catalog drift (${catParts.join('; ')})`);
    } else if (combined.includes('codex-catalog-drift check could not load')) {
      parts.push('Codex catalog check failed to load');
    }
    if (parts.length > 0) return parts.join('; ');
    return exitStatus === 2 ? 'transcript unreadable (exit 2)' : null;
  }

  return null;
}

function runCmd(check, repoRoot) {
  const cwd = check.cwd ? resolvePath(check.cwd, repoRoot) : (repoRoot || process.cwd());
  // Resolve the {{MEMORY_INDEX}} symbolic token inside individual argv entries too (not just
  // check.file) — a `cmd` check like `stat --format=%s {{MEMORY_INDEX}}` needs its target path
  // resolved the same way a `heartbeat`/`grep` check.file would be. Only the exact-match token
  // is substituted; everything else passes through as a literal argv string (no interpolation).
  const rawArgs = Array.isArray(check.args) ? check.args : [];
  const args = rawArgs.map((a) => (a === '{{MEMORY_INDEX}}' ? resolvePath(a, repoRoot) : a));
  const r = spawnSync(check.bin, args, {
    cwd,
    shell: false,
    encoding: 'utf8',
    timeout: check.timeoutMs || DEFAULT_TIMEOUT_MS,
    env: cmdChildEnv(),
  });
  if (r.error) return { ok: false, detail: `cmd: ${check.bin} spawn error: ${r.error.message}`, ...timedOutField(r) };
  const expectExitCode = Object.prototype.hasOwnProperty.call(check, 'expectExitCode') ? check.expectExitCode : 0;
  const stdout = r.stdout || '';
  const stderr = r.stderr || '';
  let ok = r.status === expectExitCode;
  let assertionsOk = true;
  const reasons = [`exit=${r.status} (expect ${expectExitCode})`];

  if (typeof check.expectStdoutContains === 'string') {
    const has = stdout.includes(check.expectStdoutContains);
    ok = ok && has;
    assertionsOk = assertionsOk && has;
    reasons.push(`stdoutContains(${JSON.stringify(check.expectStdoutContains)})=${has}`);
  }
  if (typeof check.expectStdoutNotContains === 'string') {
    const has = stdout.includes(check.expectStdoutNotContains);
    ok = ok && !has;
    assertionsOk = assertionsOk && !has;
    reasons.push(`stdoutNotContains(${JSON.stringify(check.expectStdoutNotContains)})=${!has}`);
  }
  if (check.expectStdoutEmpty === true) {
    const empty = stdout.trim() === '';
    ok = ok && empty;
    assertionsOk = assertionsOk && empty;
    reasons.push(`stdoutEmpty=${empty}`);
  }
  if (typeof check.stdoutNumberAtMost === 'number') {
    const n = parseFloat(stdout.trim());
    const within = Number.isFinite(n) && n <= check.stdoutNumberAtMost;
    ok = ok && within;
    assertionsOk = assertionsOk && within;
    reasons.push(`stdoutNumber=${Number.isFinite(n) ? n : 'NaN'} atMost ${check.stdoutNumberAtMost} -> ${within}`);
  }

  // Only explicit protocols are projected; never echo arbitrary stdout/stderr.
  if (check.report === 'agy-version-drift/v1') {
    const detail = projectAgyVersionReport(stdout);
    ok = ok && detail !== null;
    assertionsOk = assertionsOk && detail !== null;
    reasons.push(detail ?? 'invalid agy version report (versions unavailable)');
  }
  let advisoryReport = null;
  let advisoryTimedOut = false;
  if (check.report === 'advisory-watch/v1') {
    const report = require('./advisory-report.cjs').projectAdvisoryReport(stdout);
    advisoryReport = report;
    ok = ok && report.ok;
    reasons.push(report.detail);
    if (r.status === 2 && report.timedOut === true && assertionsOk) {
      advisoryTimedOut = true;
    }
  }

  const metric = extractBoundedCmdMetric(check, stdout, stderr, r.status, advisoryReport);
  return {
    ok,
    detail: `cmd: ${check.bin} ${args.join(' ')} -> ${reasons.join(', ')}`,
    ...(advisoryTimedOut ? { timedOut: true } : {}),
    ...(metric ? { metric } : {}),
  };
}

function runHeartbeat(check, repoRoot) {
  const resolved = resolvePath(check.file, repoRoot);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { ok: false, detail: `heartbeat: file missing: ${check.file}` };
  }
  const ageHours = (Date.now() - stat.mtimeMs) / 3600000;
  const ok = ageHours <= check.maxAgeHours;
  return { ok, detail: `heartbeat: ${check.file} age=${ageHours.toFixed(2)}h (max ${check.maxAgeHours}h) -> ${ok}` };
}

/**
 * Read-only. The ONLY crontab WRITE path in this whole feature lives in rig-sentinel.cjs's
 * rearmCrontabLine(). `overrideFn`, when provided, is called instead of spawning the real
 * `crontab` binary — this is how tests exercise crontab-line checks (including via
 * rig-sentinel.cjs's runSentinel({ crontabIo })) without ever touching the real system
 * crontab. Production code paths never pass an override; only test fixtures do.
 *
 * **upstream review P1-A fix.** Returns THREE distinct shapes, not two — this distinction is
 * load-bearing for `rearmCrontabLine`'s read-modify-write safety, not cosmetic:
 *   - a string (possibly `''`) — the crontab was read successfully. `''` specifically means
 *     "genuinely no crontab exists for this user" (`crontab -l` exits 1 with a
 *     "no crontab for <user>" stderr message on every standard cron implementation) — a real,
 *     legitimate state that a rearm may safely treat as "start from empty."
 *   - `null` — the read FAILED for an unknown/unexpected reason (spawn error, timeout, an
 *     exit code that ISN'T the documented "no crontab" case). The caller must NOT treat this
 *     as empty. Before this fix, `readCrontab()` collapsed every failure into `''`, so a
 *     transient `crontab -l` blip (spawn timeout, EAGAIN, crond hiccup) while a real crontab
 *     DID exist would make `rearmCrontabLine`'s read-modify-write compute `next = <one line>`
 *     and overwrite the ENTIRE crontab with just the rearmed line — destroying every other
 *     scheduled job (memory-batcher, memory-prune, janitor-weekly, rig-blackbox) AND the
 *     sentinel's own line, silently disabling itself. `rearmCrontabLine()` now aborts on
 *     `null` rather than writing.
 */
function readCrontab(overrideFn, timeoutMs) {
  if (typeof overrideFn === 'function') return overrideFn();
  return crontabContent(spawnCrontabRead(timeoutMs));
}

function spawnCrontabRead(timeoutMs) {
  return spawnSync('crontab', ['-l'], { shell: false, encoding: 'utf8', timeout: timeoutMs || DEFAULT_TIMEOUT_MS });
}

/** The three-shape result described above, from one `crontab -l` spawn result. */
function crontabContent(r) {
  if (r.error) return null; // spawn-level failure (ENOENT, timeout) — cannot distinguish from a real crontab, must not be treated as empty
  if (r.status === 0) return r.stdout || '';
  const stderr = r.stderr || '';
  if (r.status === 1 && /no crontab for/i.test(stderr)) return ''; // genuinely empty — the one legitimate non-zero-exit case
  return null; // unexpected non-zero exit — treat as a read failure, not "empty"
}

function runCrontabLine(check, _repoRoot, opts) {
  let re;
  try {
    re = new RegExp(check.pattern, 'm');
  } catch (err) {
    return { ok: false, detail: `crontab-line: invalid pattern: ${err.message}`, metric: 'schedule check has a bad pattern' };
  }
  // An injected reader (tests) is used as is. The real read honours check.timeoutMs, so a
  // run deadline (evaluateSingle) can cap it and a cut read is reported as `timedOut`.
  let content;
  let readTimedOut = {};
  if (opts && typeof opts.readCrontab === 'function') {
    content = opts.readCrontab();
  } else {
    const r = spawnCrontabRead(check.timeoutMs);
    content = crontabContent(r);
    readTimedOut = timedOutField(r);
  }
  if (content === null) {
    // Read failure is a check FAIL, never a silent pass and never coerced into the string
    // "null" via naive regex.test(null) — this is a genuine "cannot verify" state.
    return { ok: false, detail: 'crontab-line: crontab read failed (transient error) — cannot verify, treating as fail', metric: 'schedule could not be read', ...readTimedOut };
  }
  const ok = re.test(content);
  return { ok, detail: `crontab-line: /${check.pattern}/ -> ${ok ? 'present' : 'MISSING'}`, ...(ok ? {} : { metric: 'schedule line missing or changed' }) };
}

const EVALUATORS = Object.freeze({
  'grep': runGrep,
  'grep-absent': runGrepAbsent,
  'json-path': runJsonPath,
  'json-path-absent': runJsonPathAbsent,
  'cmd': runCmd,
  'heartbeat': runHeartbeat,
  'crontab-line': runCrontabLine,
});

/** @returns {{ ok: boolean, detail: string, timedOut?: boolean, budgetCut?: boolean, metric?: string }} */
function evaluateSingle(check, repoRoot, opts) {
  if (!check || typeof check.type !== 'string') {
    return { ok: false, detail: 'malformed check: missing type' };
  }
  const fn = EVALUATORS[check.type];
  if (!fn) return { ok: false, detail: `unknown check type: ${check.type}` };
  // Run deadline (see the module header): cap this check at the time left before it.
  const deadlineMs = opts && typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : null;
  const ownTimeoutMs = check.timeoutMs || DEFAULT_TIMEOUT_MS;
  let capMs = null;
  if (deadlineMs !== null) {
    const leftMs = Math.floor(deadlineMs - Date.now());
    if (leftMs <= 0) {
      return { ok: false, budgetCut: true, detail: `${check.type}: not started, the run deadline has passed` };
    }
    if (leftMs < ownTimeoutMs) capMs = leftMs;
  }
  try {
    /** @type {{ ok: boolean, detail: string, timedOut?: boolean, metric?: string }} */
    const r = fn(capMs === null ? check : { ...check, timeoutMs: capMs }, repoRoot, opts);
    if (capMs !== null && r && r.timedOut === true) {
      return { ...r, ok: false, budgetCut: true, detail: `${r.detail} (cut at ${capMs} ms by the run deadline, before its own ${ownTimeoutMs} ms timeout)` };
    }
    return r;
  } catch (err) {
    return { ok: false, detail: `check threw: ${err && err.message ? err.message : String(err)}` };
  }
}

/**
 * Evaluate a check field (single object or AND-array). Returns null-shaped result
 * ({ok:null}) for an absent check — callers (doctrine-only/retiring entries with no
 * check yet) must treat that as "not evaluated", not as a failure.
 *
 * @param {object|object[]|undefined|null} checkOrArray
 * @param {string} repoRoot
 * @param {{ readCrontab?: () => string, deadlineMs?: number }} [opts] - `readCrontab` is a
 *   test-only injection point (see readCrontab()); `deadlineMs` is the run deadline (see the
 *   module header).
 * @returns {{ ok: boolean|null, detail: string, budgetCut: boolean, timedOut: boolean, metric?: string, results: Array<{ok:boolean,detail:string,timedOut?:boolean,budgetCut?:boolean,metric?:string}> }}
 */
function evaluateCheck(checkOrArray, repoRoot, opts) {
  if (checkOrArray == null) return { ok: null, detail: 'no check defined', budgetCut: false, timedOut: false, results: [] };
  const list = Array.isArray(checkOrArray) ? checkOrArray : [checkOrArray];
  // Elements run one after another, so each one's cap is computed when it starts.
  const results = list.map((c) => evaluateSingle(c, repoRoot, opts));
  const ok = results.every((r) => r.ok);
  const detail = results.map((r) => r.detail).join(' AND ');
  // A cut decides the result only when it leaves the outcome unknown: once an element has
  // failed for real, the AND is red whatever the cut element would have returned.
  const failedNonTimeout = results.some((r) => r.ok === false && r.budgetCut !== true && r.timedOut !== true);
  const failedForReal = results.some((r) => r.ok === false && r.budgetCut !== true);
  const budgetCut = !failedForReal && results.some((r) => r.budgetCut === true);
  const timedOut = !failedNonTimeout && !budgetCut && results.some((r) => r.timedOut === true);
  // The metric of a failure comes from a part that failed. A number of a passing part would
  // make a real alarm look healthy.
  const metricMatch = results.find((r) => (ok || r.ok === false) && typeof r.metric === 'string' && r.metric);
  let metric = metricMatch ? metricMatch.metric : undefined;
  if (!metric && failedNonTimeout && results.length > 1) {
    const failedAt = results.findIndex((r) => r.ok === false && r.budgetCut !== true && r.timedOut !== true);
    metric = `part ${failedAt + 1} of ${results.length} failed`;
  }
  return { ok, detail, budgetCut, timedOut, ...(metric ? { metric } : {}), results };
}

module.exports = {
  evaluateCheck,
  extractBoundedCmdMetric,
  resolvePath,
  computeMemorySlug,
  readCrontab,
  DEFAULT_TIMEOUT_MS,
  GREP_FLAG_ALLOWLIST,
  grepFlagsProblem,
};
