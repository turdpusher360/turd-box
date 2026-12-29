// @ts-check
'use strict';

/**
 * closeout-tripwire.cjs
 *
 * Postmortem P3 (_runs/2026-07-02/postmortem-ecosystem-stranded-work.md):
 * the exact failure this catches happened to the postmortem's OWN fix
 * session twelve hours after it landed — upstream closed with commit `7ff1bf47`
 * (continuity work: cartridge + TASKING + logs) sitting one commit ahead of
 * `origin/main`, unpushed, and no `_runs/HANDOFF-S521.md` was ever written.
 * upstream's boot reconciliation caught it manually. This module encodes that
 * exact manual check as a boot-brief tripwire.
 *
 * SBD-only in practice: the checks below assume the `TASKING.md` /
 * `_runs/HANDOFF-S###.md` / session-cartridge conventions documented in this
 * repo's CLAUDE.md. They are written generically (repoRoot-parameterized,
 * matching backlog-staleness.cjs's shape) but are only meaningful where
 * those conventions exist — same posture as backlog-staleness.cjs, which is
 * also SBD-only in practice despite being repo-agnostic in code.
 *
 * Three independent checks, all cheap and synchronous (local git only for (a) —
 * no fetch, no network; (b) and (c) are filesystem-only):
 *
 *   (a) unpushed continuity work — `main` ahead of `origin/main` where the
 *       unpushed commits touch a continuity file (TASKING.md,
 *       _runs/session-cartridge.json) or carry a `docs(session):` subject.
 *   (b) missing handoff — the session-cartridge's derived current session
 *       number has no matching `_runs/HANDOFF-S<N>.md`.
 *   (c) frame minting — the upstream incident minted labels upstream-upstream for one
 *       continuing lane. Since the 2026-10-12 ruling every lead boot opens the
 *       next S on purpose, so handoff-file counts and mtimes say nothing: 130+
 *       boots carried a false "burst" warning (DFE ADV-06, 2026-10-23). The
 *       check reads `_runs/.decisions.jsonl` instead: frame-open rows ("lead
 *       boot: frame opened", "frame opened for the next lead", "Frame flip")
 *       grouped by the session id inside the row id (`S<sn>.<role>-<hex>.<n>`).
 *       One session owns one frame and may open one more as it rotates (a
 *       rotation row, its last frame-open row). A second mint, or a new frame
 *       opened with no rotation row, is the upstream shape and warns. The newest
 *       frame must also follow the previous one by exactly one: a stray row
 *       with a high `sn` makes go-claude jump a frame, and since each session
 *       opens one frame nothing else would notice (Opus 5.5 audit of #543, P2).
 *
 * Fail-open by design, same contract as backlog-staleness.cjs: any missing
 * repo, non-git directory, git failure, or unparseable state returns a null
 * result for that check rather than throwing. This is an advisory tripwire,
 * not a gate — it must never block or alter boot.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { gitRead } = require('../../fast-git.cjs');

// Local-only git calls (no network) — cheap even on drvfs; a few hundred ms
// worst case. Still timeout-guarded per the file-integrity.cjs precedent of
// never letting a hung git call silently masquerade as "clean".
const GIT_TIMEOUT_MS = 5000;

const CONTINUITY_FILES = ['TASKING.md', path.join('_runs', 'session-cartridge.json')];
const DOCS_SESSION_SUBJECT_RE = /^docs\(session\)/i;

function runGit(args, cwd) {
  try {
    const result = gitRead(args, { cwd, timeout: GIT_TIMEOUT_MS });
    if (result.error || result.signal) {
      const reason = result.error ? (/** @type {NodeJS.ErrnoException} */(result.error).code || result.error.message) : `killed:${result.signal}`;
      return { ok: false, stdout: '', reason };
    }
    if (result.status !== 0) {
      const reason = (result.stderr || '').trim().split('\n')[0] || `exit:${result.status}`;
      return { ok: false, stdout: result.stdout || '', reason };
    }
    return { ok: true, stdout: result.stdout || '', reason: null };
  } catch (err) {
    return { ok: false, stdout: '', reason: (err && err.message) || 'unknown error' };
  }
}

/**
 * Check (a): is `main` ahead of `origin/main`, and if so, do the unpushed
 * commits touch a continuity file or carry a `docs(session):` subject?
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {{ ahead: number|null, continuityTouch: boolean, files: string[], subjects: string[], warning: string|null }}
 */
function checkUnpushedContinuity(opts) {
  const options = opts || {};
  const repoRoot = options.repoRoot || process.cwd();
  const empty = { ahead: null, continuityTouch: false, files: [], subjects: [], warning: null };

  try {
    const aheadResult = runGit(['rev-list', '--count', 'origin/main..main'], repoRoot);
    if (!aheadResult.ok) return empty; // no origin/main ref, no git, etc. — nothing to warn about
    const ahead = parseInt(aheadResult.stdout.trim(), 10);
    if (!Number.isFinite(ahead) || ahead <= 0) return { ...empty, ahead: Number.isFinite(ahead) ? ahead : null };

    const filesResult = runGit(['diff', '--name-only', 'origin/main..main'], repoRoot);
    const subjectsResult = runGit(['log', 'origin/main..main', '--format=%s'], repoRoot);

    const files = filesResult.ok ? filesResult.stdout.split('\n').filter(Boolean) : [];
    const subjects = subjectsResult.ok ? subjectsResult.stdout.split('\n').filter(Boolean) : [];

    const touchedContinuityFiles = files.filter((f) => CONTINUITY_FILES.some((c) => f === c || f.replace(/\\/g, '/') === c.replace(/\\/g, '/')));
    const docsSessionSubjects = subjects.filter((s) => DOCS_SESSION_SUBJECT_RE.test(s));
    const continuityTouch = touchedContinuityFiles.length > 0 || docsSessionSubjects.length > 0;

    let warning = null;
    if (continuityTouch) {
      const parts = [];
      if (touchedContinuityFiles.length) parts.push(`files: ${touchedContinuityFiles.join(', ')}`);
      if (docsSessionSubjects.length) parts.push(`${docsSessionSubjects.length} docs(session) commit${docsSessionSubjects.length === 1 ? '' : 's'}`);
      warning = `main is ${ahead} commit${ahead === 1 ? '' : 's'} ahead of origin/main including continuity work (${parts.join('; ')}) — push before ending`;
    }

    return { ahead, continuityTouch, files: touchedContinuityFiles, subjects: docsSessionSubjects, warning };
  } catch {
    return empty;
  }
}

/**
 * The cartridge's checked content as JSON text, or null. The number read from
 * it goes into a boot line the model reads, so a file whose checksum is missing
 * or wrong gives none. The parsed value is used, never the raw text.
 * @param {string} cartridgePath
 * @returns {string|null}
 */
function readCheckedCartridgeText(cartridgePath) {
  try {
    const { checkCartridgeFile } = require('../../../../lib/cartridge-digest.cjs');
    const { cartridge } = checkCartridgeFile(cartridgePath);
    return cartridge ? JSON.stringify(cartridge) : null;
  } catch {
    return null;
  }
}

/**
 * Check (b): does the session-cartridge's derived current session number
 * have a matching `_runs/HANDOFF-S<N>.md`?
 *
 * Reimplements the same "highest S### token in the cartridge text" heuristic
 * as backlog-staleness.cjs's `getCurrentSessionNumber` (kept local/duplicated
 * rather than imported, so this module has no cross-module coupling and
 * degrades independently if the sibling module is ever removed/renamed).
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {{ currentSession: number|null, handoffExists: boolean|null, warning: string|null }}
 */
function checkHandoffGap(opts) {
  const options = opts || {};
  const repoRoot = options.repoRoot || process.cwd();
  const empty = { currentSession: null, handoffExists: null, warning: null };

  try {
    const cartridgePath = path.join(repoRoot, '_runs', 'session-cartridge.json');
    const text = readCheckedCartridgeText(cartridgePath);
    if (text === null) return empty;

    const matches = text.match(/S(\d{3,4})\b/g);
    if (!matches || matches.length === 0) return empty;
    let currentSession = null;
    for (const m of matches) {
      const n = parseInt(m.slice(1), 10);
      if (Number.isFinite(n) && (currentSession === null || n > currentSession)) currentSession = n;
    }
    if (currentSession === null) return empty;

    const handoffPath = path.join(repoRoot, '_runs', `HANDOFF-S${currentSession}.md`);
    const handoffExists = fs.existsSync(handoffPath);

    const warning = handoffExists
      ? null
      : `session S${currentSession} has no matching _runs/HANDOFF-S${currentSession}.md — write one before ending`;

    return { currentSession, handoffExists, warning };
  } catch {
    return empty;
  }
}

const DECISIONS_REL = path.join('_runs', '.decisions.jsonl');
/** Row ids look like `S755.lead-d7808566.1`: frame, then `<role>-<session hex>`, then a counter. */
const ROW_ID_RE = /^S(\d+)\.([A-Za-z0-9]+-[0-9A-Za-z]+)\.\d+$/;
/** The three observed frame-open topics (see the module header). */
const FRAME_OPEN_RE = /frame\s+(?:opened|flip)|lead\s+boot/i;
/** A frame-open row that hands the frame to the next lead. */
const ROTATION_RE = /for the next lead|rotat|frame\s+flip/i;
/** A boot row is never a rotation row, even when it says "after rotation". */
const BOOT_RE = /lead\s+boot/i;

/**
 * Check (c): frame minting, read from `_runs/.decisions.jsonl` (DFE ADV-06,
 * 2026-10-23; replaces the handoff-file gap and mtime-burst branches, which
 * contradicted the per-boot-S ruling of 2026-10-12 and fired falsely).
 *
 * Frame-open rows are grouped by the session id in the row id. A session's
 * first frame is its own. It may open exactly one more frame, and only as its
 * last frame-open row and only with a rotation row ("frame opened for the next
 * lead", "Frame flip", "rotation"). Anything else — a second mint, or a new
 * frame opened by a boot row from the same session — is the upstream shape.
 *
 * The distinct frames across every frame-open row are also sorted; when the
 * newest frame is more than one past the previous one, the check warns about
 * the numbering gap (only the newest pair: the log rotates, and a historical
 * gap must not warn on every boot).
 *
 * Fail-open: a missing decisions file, malformed lines, rows without a
 * parsable id or any thrown error return the empty shape with no warnings —
 * same contract as the other two checks in this module.
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {{ rowsRead: number, sessions: Array<{ session: string, frames: number[] }>, frames: number[], warnings: string[] }}
 */
function checkHandoffNumberGap(opts) {
  const options = opts || {};
  const repoRoot = options.repoRoot || process.cwd();
  const empty = { rowsRead: 0, sessions: [], frames: [], warnings: [] };

  try {
    let text;
    try {
      text = fs.readFileSync(path.join(repoRoot, DECISIONS_REL), 'utf8');
    } catch {
      return empty;
    }

    /** @type {Map<string, Array<{ frame: number, rotation: boolean }>>} */
    const bySession = new Map();
    let rowsRead = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      rowsRead++;
      const topic = typeof row.topic === 'string' ? row.topic : '';
      if (!FRAME_OPEN_RE.test(topic)) continue;
      const idm = typeof row.id === 'string' ? ROW_ID_RE.exec(row.id) : null;
      if (!idm) continue;
      const frame = typeof row.sn === 'number' && Number.isFinite(row.sn) ? row.sn : parseInt(idm[1], 10);
      if (!Number.isFinite(frame)) continue;
      const session = idm[2];
      let opens = bySession.get(session);
      if (!opens) {
        opens = [];
        bySession.set(session, opens);
      }
      opens.push({ frame, rotation: ROTATION_RE.test(topic) && !BOOT_RE.test(topic) });
    }

    /** @type {Array<{ session: string, frames: number[] }>} */
    const sessions = [];
    /** @type {string[]} */
    const warnings = [];
    for (const [session, opens] of bySession) {
      /** @type {number[]} */
      const frames = [];
      for (const o of opens) if (!frames.includes(o.frame)) frames.push(o.frame);
      sessions.push({ session, frames });
      if (frames.length < 2) continue;
      const minted = frames.slice(1);
      const last = opens[opens.length - 1];
      const legit = minted.length === 1 && last.rotation && last.frame === minted[0];
      if (legit) continue;
      warnings.push(
        `session ${session} opened frames ${frames.map((f) => `S${f}`).join(', ')} with no rotation row between them — one continuing session must not mint multiple S-numbers (upstream class)`
      );
    }

    /** @type {number[]} */
    const allFrames = [];
    for (const opens of bySession.values()) {
      for (const o of opens) if (!allFrames.includes(o.frame)) allFrames.push(o.frame);
    }
    allFrames.sort((a, b) => a - b);
    if (allFrames.length >= 2) {
      const newest = allFrames[allFrames.length - 1];
      const previous = allFrames[allFrames.length - 2];
      const gap = newest - previous;
      if (gap > 1) {
        warnings.push(
          `frame numbering gap: S${previous} → S${newest} skips ${gap - 1} number(s) — a frame opened past the next number; look for a stray high-sn row (upstream class)`
        );
      }
    }

    return { rowsRead, sessions, frames: allFrames, warnings };
  } catch {
    return empty;
  }
}

/**
 * Run all three checks and collect any warnings. Independent — a failure in
 * one check never suppresses the others.
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {{ continuity: object, handoff: object, numbering: object, warnings: string[] }}
 */
function checkCloseoutTripwire(opts) {
  let continuity;
  try {
    continuity = checkUnpushedContinuity(opts);
  } catch {
    continuity = { ahead: null, continuityTouch: false, files: [], subjects: [], warning: null };
  }

  let handoff;
  try {
    handoff = checkHandoffGap(opts);
  } catch {
    handoff = { currentSession: null, handoffExists: null, warning: null };
  }

  let numbering;
  try {
    numbering = checkHandoffNumberGap(opts);
  } catch {
    numbering = { rowsRead: 0, sessions: [], frames: [], warnings: [] };
  }

  const warnings = [continuity.warning, handoff.warning, ...(numbering.warnings || [])].filter(Boolean);
  return { continuity, handoff, numbering, warnings };
}

module.exports = {
  CONTINUITY_FILES,
  DOCS_SESSION_SUBJECT_RE,
  checkUnpushedContinuity,
  checkHandoffGap,
  checkHandoffNumberGap,
  checkCloseoutTripwire,
};
