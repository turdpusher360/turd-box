// @ts-check
'use strict';

/**
 * feedback-ratchet.cjs
 *
 * Boot-time tripwire for the feedback-memory pile (R-08, upstream
 * recurring-failures register). Memory is the only zero-friction fold
 * surface in this repo's correction pipeline, so every doctrine correction
 * routes there and nothing counted or capped its growth -- the 7/06
 * postmortem declared consolidation at a baseline of 56 feedback_* files;
 * by upstream the pile had gone backward to 169 (~3x), unnoticed. This service
 * counts `feedback_*` entries in the live memory dir and compares against a
 * recorded baseline, WARNing on growth so the next regression cannot hide.
 * Counted: files named `feedback_*` or `feedback-*` (both spellings exist in
 * the live dir; DFE ADV-03, 2026-10-23), minus the `feedback_index.md` index.
 *
 * The memory dir lives OUTSIDE the repo (`~/.claude/projects/<slug>/memory`)
 * so CI cannot see it -- boot time is the only enforcement surface.
 *
 * Fail-open by design: a missing memory dir, a missing/malformed baseline
 * file, or any unexpected internal throw never throws and never warns. Since
 * ADV-03 the null-shape carries a `line` naming the reason
 * (`feedback files: unknown (<reason>)`), so a silent read failure cannot pass
 * for a clean count (the 2026-10 pile grew 25 files behind a frozen message).
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

/** Both spellings are live in the memory dir (13 `feedback-*.md` on 2026-10-23). */
const FEEDBACK_FILE_RE = /^feedback[_-]/;
/** The hand-maintained index of moved entries: a pointer file, not a memory. */
const FEEDBACK_INDEX = 'feedback_index.md';

/**
 * Match Claude Code's project-folder naming: every character that is not a
 * letter or digit becomes `-` (`/home/me/my_repo` -> `-home-me-my-repo`,
 * `C:\work\my_repo` -> `C--work-my-repo`). Callers rely on it matching the
 * live memory dir path. Claude Code keeps auto-memory under the main
 * checkout's folder, so a cwd inside a linked worktree names a folder that
 * has no `memory/`. `lib/os/__tests__/memory-slug-parity.test.js` keeps this,
 * the os-boot.cjs slug line and `lib/os/registry/check-runners.cjs`
 * `computeMemorySlug` in step.
 *
 * @param {string} [cwd]
 * @returns {string}
 */
function computeMemorySlug(cwd) {
  const base = cwd || process.cwd();
  return base.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Derive the default memory directory for a given cwd, mirroring os-boot.cjs.
 *
 * @param {string} [cwd]
 * @returns {string}
 */
function getDefaultMemoryDir(cwd) {
  const slug = computeMemorySlug(cwd);
  return path.join(os.homedir(), '.claude', 'projects', slug, 'memory');
}

/**
 * Check the feedback-memory pile against its recorded baseline.
 *
 * @param {{
 *   memoryDir?: string,
 *   baselinePath?: string,
 *   cwd?: string,
 *   repoRoot?: string,
 * }} [opts]
 * @returns {{
 *   count: number|null,
 *   baseline: number|null,
 *   warning: string|null,
 *   line: string|null,
 * }}
 */
function checkFeedbackRatchet(opts) {
  const options = opts || {};
  /** @param {string} reason */
  const unknown = (reason) => ({ count: null, baseline: null, warning: null, line: `feedback files: unknown (${reason})` });

  try {
    const memoryDir = options.memoryDir || getDefaultMemoryDir(options.cwd);
    const baselinePath =
      options.baselinePath ||
      path.join(options.repoRoot || process.cwd(), 'lib', 'os', 'config', 'feedback-baseline.json');

    let entries;
    try {
      entries = fs.readdirSync(memoryDir, { withFileTypes: true });
    } catch {
      // The memory dir lives outside the repo and may legitimately be
      // absent (fresh checkout, different machine). Fail-open, named.
      return unknown(`memory dir unreadable: ${memoryDir}`);
    }

    const count = entries.filter(
      (e) => e.isFile() && FEEDBACK_FILE_RE.test(e.name) && e.name !== FEEDBACK_INDEX
    ).length;

    let baseline = null;
    try {
      const raw = fs.readFileSync(baselinePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Number.isFinite(parsed.baseline)) {
        baseline = parsed.baseline;
      } else {
        return unknown(`baseline has no numeric "baseline": ${baselinePath}`);
      }
    } catch {
      return unknown(`baseline unreadable or malformed: ${baselinePath}`);
    }

    const line = `feedback files: ${count} (baseline ${baseline})`;
    let warning = null;
    if (count > baseline) {
      warning = `feedback memory pile growing (${count} > baseline ${baseline}) — consolidate, don't accrete (upstream R-08)`;
    }

    return { count, baseline, warning, line };
  } catch (err) {
    // Fail-open: a tripwire must never break boot.
    return unknown(`internal error: ${err && err.message ? err.message : String(err)}`);
  }
}

module.exports = {
  FEEDBACK_FILE_RE,
  FEEDBACK_INDEX,
  checkFeedbackRatchet,
  computeMemorySlug,
  getDefaultMemoryDir,
};
