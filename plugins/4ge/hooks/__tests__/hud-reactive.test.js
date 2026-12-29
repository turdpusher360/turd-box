import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import childProcess from 'child_process';

// Isolate companion-state writes: companion-state.cjs resolves STATE_PATH from
// COMPANION_STATE_PATH || a __dirname-relative REAL _runs/os/.companion-state.json,
// which the cwd mock below does NOT cover. signalCompanion writes companion-state,
// so without this the throttle-test would touch the live HUD state file. (S441 sweep.)
process.env.COMPANION_STATE_PATH = path.join(os.tmpdir(), 'hud-reactive-companion-state.json');

// ── Real temp-dir approach for throttle state ────────────────────────────────
// vi.mock('fs') doesn't reliably intercept CJS require('fs') across module
// boundaries.  We instead point the throttle file at a real temp dir so
// recordRender/shouldThrottle exercise real I/O without touching _runs/.

let tmpDir;
let originalCwd;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-reactive-test-'));
  originalCwd = process.cwd();
  // companion-config.cjs resolves its root as CLAUDE_PROJECT_DIR || cwd (companion-config.cjs:71).
  // Under bg-verify (hook-spawned vitest), the hook env sets CLAUDE_PROJECT_DIR=<repo>, which WINS
  // over the mocked cwd below — so config writes to tmpDir/.4ge are silently ignored and the module
  // reads the REAL operator config (4 S440 anomaly-row tests flaked on exactly this). Stub it to ''
  // (falsy -> falls through to the mocked cwd). S399 pattern (mem 1bb37258): a cwd mock alone is not
  // enough for any module using CLAUDE_PROJECT_DIR||cwd resolution.
  vi.stubEnv('CLAUDE_PROJECT_DIR', '');
  // The module resolves THROTTLE_FILE via process.cwd() at load time, so we
  // must patch cwd() BEFORE requiring the module.
  vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs(); // restoreAllMocks does NOT unstub envs (S399 mem 1bb37258)
  // Clean up temp dir
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
});

// ── Module loader ─────────────────────────────────────────────────────────────
function requireFresh() {
  const modPath = path.resolve(__dirname, '../hud-reactive.cjs');
  delete require.cache[modPath];
  // hook-utils.cjs must also be cache-busted so its self-destruct timer re-arms
  const hookUtilsPath = path.resolve(__dirname, '../hook-utils.cjs');
  delete require.cache[hookUtilsPath];
  return require(modPath);
}

// ── detectEvent ───────────────────────────────────────────────────────────────
describe('detectEvent', () => {

  // ── commit ──────────────────────────────────────────────────────────────────
  describe('commit event', () => {
    it('returns "commit" for Bash git commit command', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "feat: add tests"' },
        tool_response: 'main 1234abc] feat: add tests',
      })).toBe('commit');
    });

    it('does NOT return "commit" when output says nothing to commit', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "empty"' },
        tool_response: 'On branch main\nnothing to commit, working tree clean',
      });
      expect(result).not.toBe('commit');
    });

    it('does NOT classify non-git bash commands as commit', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'echo hello' },
        tool_response: 'hello',
      })).toBeNull();
    });
  });

  // ── push (S495) ───────────────────────────────────────────────────────────────
  describe('push event', () => {
    it('returns "push" for a standalone git push command', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
        tool_response: 'To github.com:org/repo.git\n   1234abc..5678def  main -> main',
      })).toBe('push');
    });

    it('returns "push" for git -C <dir> push', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git -C /absolute/path/to/repo push' },
        tool_response: 'Everything up-to-date',
      })).toBe('push');
    });

    it('does NOT return "push" for git push --dry-run (no actual push)', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git push --dry-run origin main' },
        tool_response: '',
      });
      expect(result).not.toBe('push');
    });

    it('does NOT misclassify a commit message mentioning push as a push', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "feat: push notifications"' },
        tool_response: 'main 1234abc] feat: push notifications',
      })).toBe('commit');
    });

    it('combined `git commit && git push` returns commit (push never seen) — documented edge', () => {
      const { detectEvent } = requireFresh();
      // The commit branch returns first; the push in the same Bash call is not
      // detected. Run pushes as separate Bash calls to get the excited reaction.
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "feat: x" && git push' },
        tool_response: 'main 1234abc] feat: x\nTo github.com:org/repo.git',
      })).toBe('commit');
    });
  });

  // ── skill-load (S495, DORMANT until Skill is in the matcher) ───────────────────
  describe('skill-load event', () => {
    it('returns "skill-load" for the Skill tool', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Skill',
        tool_input: { name: 'fix-hud' },
        tool_response: 'loaded',
      })).toBe('skill-load');
    });

    it('returns "skill-load" for the SlashCommand tool', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'SlashCommand',
        tool_input: { command: '/forge' },
        tool_response: 'ok',
      })).toBe('skill-load');
    });
  });

  // ── test-pass ────────────────────────────────────────────────────────────────
  describe('test-pass event', () => {
    it('returns "test-pass" when vitest output shows 0 failed', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run' },
        tool_response: 'Tests  450 passed | 0 failed',
      })).toBe('test-pass');
    });

    it('returns "test-pass" when jest output shows Tests passed', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx jest --ci' },
        tool_response: 'Tests  12 passed\nTest Suites: 3 passed',
      })).toBe('test-pass');
    });

    it('returns "test-pass" for vitest output with "Tests  X passed" pattern', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run src/' },
        tool_response: 'Tests  100 passed (100)',
      })).toBe('test-pass');
    });
  });

  // ── test-fail ────────────────────────────────────────────────────────────────
  describe('test-fail event', () => {
    it('returns "test-fail" when vitest output contains failed count > 0', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run' },
        tool_response: 'Tests  3 failed | 97 passed',
      })).toBe('test-fail');
    });

    it('does NOT return "test-fail" when failed count is 0', () => {
      const { detectEvent } = requireFresh();
      // "0 failed" is present — should be test-pass path
      const result = detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run' },
        tool_response: 'Tests  450 passed | 0 failed',
      });
      expect(result).toBe('test-pass');
    });

    it('does NOT emit test-fail for non-vitest/jest bash commands that mention "failed"', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npm install' },
        tool_response: '1 package install failed',
      });
      // no vitest/jest in command — falls through
      expect(result).not.toBe('test-fail');
    });
  });

  // ── test-result boundary: '0 failed' substring bug (S578 regression) ──────────
  // A failure count ENDING IN 0 ("10 failed", "20 failed") CONTAINS the substring
  // "0 failed", so the pre-fix guard `!outputStr.includes('0 failed')` skipped the
  // fail branch and the run was misclassified as test-pass. The FP-benchmark
  // (_runs/2026-07-16/fp-benchmark) flagged this as a live bug. Detection must key
  // on the numeric failure COUNT, not a substring.
  describe("test-result boundary — '0 failed' substring (S578 regression)", () => {
    it('returns "test-fail" for "10 failed" (contains the "0 failed" substring)', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run' },
        tool_response: 'Tests  10 failed | 90 passed',
      })).toBe('test-fail');
    });

    it('returns "test-fail" for "20 failed" (another count ending in 0)', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run' },
        tool_response: 'Tests  20 failed | 80 passed',
      })).toBe('test-fail');
    });

    it('still returns "test-pass" for a genuine "0 failed" run (no over-correction)', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npx vitest run' },
        tool_response: 'Tests  100 passed | 0 failed',
      })).toBe('test-pass');
    });
  });

  // ── forge-phase ───────────────────────────────────────────────────────────────
  describe('forge-phase event', () => {
    it('returns "forge-phase" for TaskUpdate with forge in subject', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'TaskUpdate',
        tool_input: { subject: 'Forge Phase 5 — execute plan' },
        tool_response: '',
      })).toBe('forge-phase');
    });

    it('returns "forge-phase" for TaskCreate with P5: in subject', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'TaskCreate',
        tool_input: { subject: 'P5: ship the feature' },
        tool_response: '',
      })).toBe('forge-phase');
    });

    it('returns "forge-phase" for Agent output matching forge-session', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Agent',
        tool_input: {},
        tool_response: 'forge-session started for implementation',
      })).toBe('forge-phase');
    });

    it('returns "forge-phase" for Task output matching phase keyword', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Task',
        tool_input: {},
        tool_response: 'Completed phase 3 of the plan',
      })).toBe('forge-phase');
    });

    it('does NOT return "forge-phase" for TaskUpdate without forge/P5', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'TaskUpdate',
        tool_input: { subject: 'Review code quality' },
        tool_response: '',
      });
      expect(result).not.toBe('forge-phase');
    });
  });

  // ── badge-earned ──────────────────────────────────────────────────────────────
  describe('badge-earned event', () => {
    it('returns "badge-earned" for Write to badges.json', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Write',
        tool_input: { file_path: '/project/_runs/badges.json' },
        tool_response: '',
      })).toBe('badge-earned');
    });

    it('returns "badge-earned" for Edit to badges.json', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Edit',
        tool_input: { file_path: '/project/_runs/badges.json' },
        tool_response: '',
      })).toBe('badge-earned');
    });

    it('does NOT return "badge-earned" for Write to other JSON files', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Write',
        tool_input: { file_path: '/project/package.json' },
        tool_response: '',
      });
      expect(result).not.toBe('badge-earned');
    });
  });

  // ── export ────────────────────────────────────────────────────────────────────
  describe('export event', () => {
    it('returns "export" for Write to a *-brief.md file', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Write',
        tool_input: { file_path: '/docs/session-brief.md' },
        tool_response: '',
      })).toBe('export');
    });

    it('returns "export" for Edit to a *-brief.md file', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Edit',
        tool_input: { file_path: '/docs/handoff-brief.md' },
        tool_response: '',
      })).toBe('export');
    });

    it('returns "export" for Bash with export-pipeline command', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'node export-pipeline.cjs --session S280' },
        tool_response: 'Export complete',
      })).toBe('export');
    });

    it('does NOT return "export" for Write to a regular .md file', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Write',
        tool_input: { file_path: '/docs/README.md' },
        tool_response: '',
      });
      expect(result).not.toBe('export');
    });
  });

  // ── zone-change ───────────────────────────────────────────────────────────────
  describe('zone-change event', () => {
    it('returns "zone-change" for Write to hud-zone-* file', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Write',
        tool_input: { file_path: '/project/bin/hud-zone-forge.cjs' },
        tool_response: '',
      })).toBe('zone-change');
    });

    it('returns "zone-change" for Edit to hud-expressions file', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Edit',
        tool_input: { file_path: '/project/bin/hud-expressions.cjs' },
        tool_response: '',
      })).toBe('zone-change');
    });

    it('returns "zone-change" for Agent output longer than 10 chars', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Agent',
        tool_input: {},
        tool_response: 'Completed reviewing the implementation details',
      })).toBe('zone-change');
    });

    it('returns "zone-change" for Task output longer than 10 chars (no forge match)', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Task',
        tool_input: {},
        tool_response: 'Done with the review task successfully',
      })).toBe('zone-change');
    });

    it('does NOT return "zone-change" for Agent output <=10 chars', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Agent',
        tool_input: {},
        tool_response: 'ok',
      });
      // Short output — falls through to later checks
      expect(result).not.toBe('zone-change');
    });
  });

  // ── session-end ───────────────────────────────────────────────────────────────
  // session-end now takes priority over commit when command contains handoff/session-end.
  describe('session-end event', () => {
    it('returns "session-end" for handoff commit with successful output', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "docs: handoff S280"' },
        tool_response: 'main 5678def] docs: handoff S280',
      })).toBe('session-end');
    });

    it('returns "session-end" when commit output says nothing to commit', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "docs: handoff S280"' },
        tool_response: 'nothing to commit, working tree clean',
      })).toBe('session-end');
    });

    it('returns "session-end" for session end phrase regardless of output', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "session end wrap-up"' },
        tool_response: 'main abc123] session end wrap-up',
      })).toBe('session-end');
    });

    it('returns "commit" for regular commit without handoff/session-end', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "feat: add feature"' },
        tool_response: 'main 1234abc] feat: add feature',
      })).toBe('commit');
    });
  });

  // ── rate-limit-warn ───────────────────────────────────────────────────────────
  describe('rate-limit-warn event', () => {
    it('returns "rate-limit-warn" when five_hour used_percentage > 95', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
        rate_limits: {
          five_hour: { used_percentage: 96 },
        },
      })).toBe('rate-limit-warn');
    });

    it('returns "rate-limit-warn" when seven_day used_percentage > 95', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
        rate_limits: {
          seven_day: { used_percentage: 97 },
        },
      })).toBe('rate-limit-warn');
    });

    it('does NOT return "rate-limit-warn" when all tiers are under 95%', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
        rate_limits: {
          five_hour: { used_percentage: 50 },
          seven_day: { used_percentage: 40 },
        },
      });
      expect(result).not.toBe('rate-limit-warn');
    });

    it('does NOT return "rate-limit-warn" when rate_limits is absent', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
      });
      expect(result).not.toBe('rate-limit-warn');
    });
  });

  // ── error-state ───────────────────────────────────────────────────────────────
  describe('error-state event', () => {
    it('returns "error-state" when success === false for non-Bash', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Write',
        tool_input: {},
        tool_response: '',
        success: false,
      })).toBe('error-state');
    });

    it('returns "error-state" when output matches typed error pattern for non-Bash/Read/Grep tool', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Write',
        tool_input: {},
        tool_response: 'Error: ENOENT: no such file or directory',
      })).toBe('error-state');
    });

    it('does NOT return "error-state" for Bash tool output containing "error"', () => {
      const { detectEvent } = requireFresh();
      const result = detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'npm install' },
        tool_response: 'error in some package',
      });
      expect(result).not.toBe('error-state');
    });

    it('does NOT return "error-state" when success is undefined and no error keyword', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: 'file contents here',
      })).toBeNull();
    });

    it('does NOT false-positive error-state on object tool_response metadata', () => {
      // Write/Edit tool_response is {filePath, success} — metadata, no text field.
      // coerceToolOutput returns '' for it, so the error-pattern regexes never run.
      // Guards the S392 adversarial-verify P3: a path literally containing
      // 'tool_use_error' must not mis-fire error-state. (Regression test.)
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Write',
        tool_input: { file_path: '/x/tool_use_error.js' },
        tool_response: { filePath: '/x/tool_use_error.js', success: true },
      })).not.toBe('error-state');
    });
  });

  // ── context-high ──────────────────────────────────────────────────────────────
  describe('context-high event', () => {
    it('returns "context-high" when used_percentage > 75', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
        context_window: { used_percentage: 80 },
      })).toBe('context-high');
    });

    it('does NOT return "context-high" when used_percentage is exactly 75', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
        context_window: { used_percentage: 75 },
      })).not.toBe('context-high');
    });

    it('does NOT return "context-high" when context_window is absent', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: '',
      })).toBeNull();
    });
  });

  // ── null (no match) ───────────────────────────────────────────────────────────
  describe('null event (no match)', () => {
    it('returns null for empty input object', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({})).toBeNull();
    });

    it('returns null for unknown tool name with no special output', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Glob',
        tool_input: {},
        tool_response: 'some/path/file.js',
      })).toBeNull();
    });

    it('returns null for Bash command that is not git/vitest/export-pipeline', () => {
      const { detectEvent } = requireFresh();
      expect(detectEvent({
        tool_name: 'Bash',
        tool_input: { command: 'ls -la' },
        tool_response: 'total 42',
      })).toBeNull();
    });

    it('handles missing tool_name gracefully (no throw)', () => {
      const { detectEvent } = requireFresh();
      expect(() => detectEvent({ tool_input: {}, tool_response: '' })).not.toThrow();
    });

    it('handles non-string tool_response (object) gracefully', () => {
      const { detectEvent } = requireFresh();
      expect(() => detectEvent({
        tool_name: 'Read',
        tool_input: {},
        tool_response: { some: 'object' },
      })).not.toThrow();
    });
  });
});

// ── shouldThrottle ────────────────────────────────────────────────────────────
describe('shouldThrottle', () => {
  it('returns false when throttle file does not exist', () => {
    const { shouldThrottle } = requireFresh();
    expect(shouldThrottle('commit', 30000)).toBe(false);
  });

  it('returns true when event fired within threshold', () => {
    const { shouldThrottle, recordRender } = requireFresh();
    recordRender('commit');
    // Immediately after recording, should throttle
    expect(shouldThrottle('commit', 30000)).toBe(true);
  });

  it('returns false when event fired outside threshold (threshold=0)', () => {
    const { shouldThrottle, recordRender } = requireFresh();
    recordRender('session-end');
    // threshold=0 means never throttle
    expect(shouldThrottle('session-end', 0)).toBe(false);
  });

  it('throttles per-event independently (different events do not share state)', () => {
    const { shouldThrottle, recordRender } = requireFresh();
    recordRender('commit');
    // A different event that has not been recorded should not be throttled
    expect(shouldThrottle('test-pass', 30000)).toBe(false);
  });

  it('returns false on corrupt throttle file (parse error)', () => {
    const { shouldThrottle } = requireFresh();
    // Write invalid JSON to the throttle file path
    const runsDir = path.join(tmpDir, '_runs', 'os');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'hud-last-reactive.json'), 'CORRUPTED{{{');
    expect(shouldThrottle('commit', 30000)).toBe(false);
  });

  it('EVENT_THROTTLE defines per-event overrides for all known events', () => {
    const { EVENT_THROTTLE } = requireFresh();
    // Key events must have entries
    expect(typeof EVENT_THROTTLE['commit']).toBe('number');
    expect(typeof EVENT_THROTTLE['rate-limit-warn']).toBe('number');
    expect(typeof EVENT_THROTTLE['session-end']).toBe('number');
    // session-end has 0 throttle (always fires)
    expect(EVENT_THROTTLE['session-end']).toBe(0);
    // compact-start removed (unreachable via PostToolUse)
    expect(EVENT_THROTTLE['compact-start']).toBeUndefined();
    // rate-limit-warn has a long throttle (120s)
    expect(EVENT_THROTTLE['rate-limit-warn']).toBe(120000);
  });
});

// ── signalCompanion ───────────────────────────────────────────────────────────
describe('signalCompanion and COMPANION_EVENT_MAP', () => {
  it('COMPANION_EVENT_MAP maps commit -> commit', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['commit']).toBe('commit');
  });

  it('COMPANION_EVENT_MAP maps push -> push (S495 — chain completeness)', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    // Without this entry signalCompanion would fall through to tool-running
    // instead of signalling the excited face.
    expect(COMPANION_EVENT_MAP['push']).toBe('push');
  });

  it('COMPANION_EVENT_MAP maps skill-load -> skill-load (S495 — chain completeness)', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['skill-load']).toBe('skill-load');
  });

  it('COMPANION_EVENT_MAP maps test-pass -> tests-pass', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['test-pass']).toBe('tests-pass');
  });

  it('COMPANION_EVENT_MAP maps test-fail -> tests-fail', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['test-fail']).toBe('tests-fail');
  });

  it('COMPANION_EVENT_MAP maps error-state -> error', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['error-state']).toBe('error');
  });

  it('COMPANION_EVENT_MAP maps rate-limit-warn -> rate-limited', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['rate-limit-warn']).toBe('rate-limited');
  });

  it('COMPANION_EVENT_MAP maps context-high -> context-warn', () => {
    const { COMPANION_EVENT_MAP } = requireFresh();
    expect(COMPANION_EVENT_MAP['context-high']).toBe('context-warn');
  });

  it('signalCompanion does not throw when companion-state module is unavailable', () => {
    const { signalCompanion } = requireFresh();
    // companion-state.cjs require path may or may not resolve in test env;
    // signalCompanion swallows errors — must never throw
    expect(() => signalCompanion('commit', { tool_name: 'Bash' })).not.toThrow();
  });

  it('signalCompanion does not throw for null event with activity tool', () => {
    const { signalCompanion } = requireFresh();
    expect(() => signalCompanion(null, { tool_name: 'Read' })).not.toThrow();
  });
});

// ── Wave 4: live git refresh writer ─────────────────────────────────────────
// GATE 1(b): the hook starts a detached refresh (smart-order spawnDetachedRefresh)
// and never runs git itself; the child writes the cache the statusline reads.
describe('Wave 4: live git refresh writer', () => {
  it('starts a detached refresh for write-class tools when the cache is stale', () => {
    const { refreshGitState } = requireFresh();
    const calls = [];
    const smartOrder = {
      readGitState: (opts = {}) => {
        calls.push(opts);
        return { branch: 'main', dirty: false, uncommittedFiles: 0, timestamp: new Date(Date.now() - 60_000).toISOString() };
      },
      spawnDetachedRefresh: vi.fn(() => ({ spawned: true, pid: 4242 })),
    };

    const result = refreshGitState({ tool_name: 'Write' }, Date.now(), smartOrder);

    expect(result).toEqual({ spawned: true, pid: 4242 });
    expect(smartOrder.spawnDetachedRefresh).toHaveBeenCalledTimes(1);
    // Only the cache read; never the inline { refresh: true } probe.
    expect(calls).toEqual([{ refresh: false }]);
  });

  it('does not refresh git state for read-only tools', () => {
    const { refreshGitState } = requireFresh();
    const smartOrder = { readGitState: vi.fn(), spawnDetachedRefresh: vi.fn() };

    expect(refreshGitState({ tool_name: 'Read' }, Date.now(), smartOrder)).toBeNull();
    expect(refreshGitState({ tool_name: 'Grep' }, Date.now(), smartOrder)).toBeNull();
    expect(refreshGitState({ tool_name: 'Glob' }, Date.now(), smartOrder)).toBeNull();
    expect(smartOrder.readGitState).not.toHaveBeenCalled();
    expect(smartOrder.spawnDetachedRefresh).not.toHaveBeenCalled();
  });

  it('does not refresh when the cached git state is still inside throttle', () => {
    const { refreshGitState } = requireFresh();
    const now = Date.now();
    const smartOrder = {
      readGitState: () => ({ branch: 'main', dirty: false, uncommittedFiles: 0, timestamp: new Date(now - 2_000).toISOString() }),
      spawnDetachedRefresh: vi.fn(),
    };

    expect(refreshGitState({ tool_name: 'Bash' }, now, smartOrder)).toBeNull();
    expect(smartOrder.spawnDetachedRefresh).not.toHaveBeenCalled();
  });

  it('refreshes when cached git state is unknown even if its timestamp is recent', () => {
    const { refreshGitState } = requireFresh();
    const smartOrder = {
      readGitState: () => ({ branch: null, dirty: null, uncommittedFiles: null, recentCommits: [], timestamp: new Date().toISOString() }),
      spawnDetachedRefresh: vi.fn(() => ({ spawned: true, pid: 4242 })),
    };

    expect(refreshGitState({ tool_name: 'Edit' }, Date.now(), smartOrder)).toEqual({ spawned: true, pid: 4242 });
    expect(smartOrder.spawnDetachedRefresh).toHaveBeenCalledTimes(1);
  });

  it('fails open when starting the refresh throws', () => {
    const { refreshGitState } = requireFresh();
    const smartOrder = {
      readGitState: () => ({ branch: 'main', dirty: false, uncommittedFiles: 0, timestamp: new Date(Date.now() - 60_000).toISOString() }),
      spawnDetachedRefresh: () => { throw new Error('EAGAIN'); },
    };

    expect(() => refreshGitState({ tool_name: 'Write' }, Date.now(), smartOrder)).not.toThrow();
    expect(refreshGitState({ tool_name: 'Write' }, Date.now(), smartOrder)).toBeNull();
  });

  it('does nothing against a smart-order without the detached refresh (no inline fallback)', () => {
    const { refreshGitState } = requireFresh();
    const smartOrder = { readGitState: vi.fn(() => ({ branch: null, dirty: null, uncommittedFiles: null })) };

    expect(refreshGitState({ tool_name: 'Bash' }, Date.now(), smartOrder)).toBeNull();
    expect(smartOrder.readGitState).not.toHaveBeenCalled();
  });

  it('runs no git inline on the hook path: the real smart-order only spawns a detached child', () => {
    const smartOrderPath = path.resolve(__dirname, '../../lib/smart-order.cjs');
    const stateDir = path.join(tmpDir, 'os');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'git-state.json'), JSON.stringify({
      branch: 'main', dirty: false, uncommittedFiles: 0, timestamp: new Date(Date.now() - 60_000).toISOString(),
    }));
    vi.stubEnv('CLAUDE_PLUGIN_DATA', '');
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    vi.stubEnv('FORGE_OS_STATE_DIR', stateDir);
    // smart-order destructures execFileSync at load, so spy before a fresh require.
    delete require.cache[smartOrderPath];
    const execSpy = vi.spyOn(childProcess, 'execFileSync');
    const spawnSpy = vi.spyOn(childProcess, 'spawn').mockImplementation(() => ({ pid: process.pid, unref() {}, on() {} }));

    try {
      const { refreshGitState } = requireFresh();
      const result = refreshGitState({ tool_name: 'Bash' });

      expect(result).toEqual({ spawned: true, pid: process.pid });
      expect(execSpy).not.toHaveBeenCalled();
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = spawnSpy.mock.calls[0];
      expect(cmd).toBe(process.execPath);
      expect(args.slice(0, 2)).toEqual([smartOrderPath, '--refresh']);
      expect(opts).toMatchObject({ detached: true, stdio: 'ignore' });
    } finally {
      delete require.cache[smartOrderPath];
    }
  });
});

// ── Wave 1: messages-level filter (off / major / all) ────────────────────────
// _messageAllowed / _anomalyMessageAllowed gate the TEXT bubble (signalMessage),
// keyed on companion.messages. zen collapses the level to 'major'. cwd is mocked
// to tmpDir (see top-level beforeEach), so the companion config is read from
// tmpDir/.4ge/config.json.
describe('Wave 1: messages-level filter', () => {
  function setLevel(level, zen) {
    const dir = path.join(tmpDir, '.4ge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ companion: { messages: level, zen: !!zen } }));
    // Bust the companion-config 10s cache so the new level is read.
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const ccPath = path.join(pluginRoot, 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
  }

  it('resolves the effective messages level from config', () => {
    setLevel('major', false);
    const { _messagesLevel } = requireFresh();
    expect(_messagesLevel()).toBe('major');
  });

  it('zen collapses the level to "major" regardless of the messages value', () => {
    setLevel('all', true);
    const { _messagesLevel } = requireFresh();
    expect(_messagesLevel()).toBe('major');
  });

  it('"all" allows every event (MAJOR and minor)', () => {
    setLevel('all', false);
    const { _messageAllowed } = requireFresh();
    expect(_messageAllowed('commit')).toBe(true);
    expect(_messageAllowed('export')).toBe(true);
  });

  it('"major" allows only MAJOR events', () => {
    setLevel('major', false);
    const { _messageAllowed, MAJOR_EVENTS } = requireFresh();
    expect([...MAJOR_EVENTS].sort()).toEqual(
      ['commit', 'push', 'skill-load', 'error-state', 'rate-limit-warn', 'test-fail', 'test-pass'].sort(),
    );
    expect(_messageAllowed('commit')).toBe(true);
    expect(_messageAllowed('test-fail')).toBe(true);
    expect(_messageAllowed('export')).toBe(false);
    expect(_messageAllowed('badge-earned')).toBe(false);
  });

  it('"off" suppresses ALL companion messages (even MAJOR ones)', () => {
    setLevel('off', false);
    const { _messageAllowed } = requireFresh();
    expect(_messageAllowed('commit')).toBe(false);
    expect(_messageAllowed('error-state')).toBe(false);
    expect(_messageAllowed('export')).toBe(false);
  });

  it('anomaly messages under "major" surface only when riding a MAJOR named event', () => {
    setLevel('major', false);
    const { _anomalyMessageAllowed } = requireFresh();
    expect(_anomalyMessageAllowed('commit')).toBe(true);     // MAJOR event
    expect(_anomalyMessageAllowed('export')).toBe(false);    // minor event
    expect(_anomalyMessageAllowed(null)).toBe(false);        // bare tool activity
  });

  it('anomaly messages under "off" never surface', () => {
    setLevel('off', false);
    const { _anomalyMessageAllowed } = requireFresh();
    expect(_anomalyMessageAllowed('commit')).toBe(false);
    expect(_anomalyMessageAllowed(null)).toBe(false);
  });

  it('falls back to "all" when config is unreadable', () => {
    // No .4ge/config.json written → loader returns DEFAULTS (messages:'all').
    const dir = path.join(tmpDir, '.4ge');
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ok */ }
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const ccPath = path.join(pluginRoot, 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
    const { _messagesLevel } = requireFresh();
    expect(_messagesLevel()).toBe('all');
  });
});

describe('S440 persistent anomaly row', () => {
  function setCompanionConfig(companion) {
    const dir = path.join(tmpDir, '.4ge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ companion }));
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const ccPath = path.join(pluginRoot, 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
  }

  function anomalyFilePath() {
    return path.join(tmpDir, '_runs', 'os', 'hud-last-anomaly.json');
  }

  it('keeps current anomaly bubble behavior when anomalyRow is disabled', () => {
    setCompanionConfig({ anomalyRow: false });
    const { _emitAnomalyIfWorthy } = requireFresh();
    const cs = { signalMessage: vi.fn() };
    const extra = [];

    _emitAnomalyIfWorthy({
      anomalies: [
        { type: 'stale-dirty-work', severity: 'signal', reason: '3 dirty files', metrics: { dirty: 3 } },
      ],
    }, null, cs, extra);

    expect(cs.signalMessage).toHaveBeenCalledWith('3 dirty files', { tier: 'signal' });
    expect(extra).toEqual(['anomaly:stale-dirty-work']);
    expect(fs.existsSync(anomalyFilePath())).toBe(false);
  });

  it('writes the persistent anomaly row and suppresses the transient bubble when anomalyRow is enabled', () => {
    setCompanionConfig({ anomalyRow: true });
    const { _emitAnomalyIfWorthy } = requireFresh();
    const cs = { signalMessage: vi.fn() };
    const extra = [];

    _emitAnomalyIfWorthy({
      anomalies: [
        { type: 'stale-dirty-work', severity: 'signal', reason: '3 dirty files', metrics: { dirty: 3 } },
      ],
    }, null, cs, extra);

    const saved = JSON.parse(fs.readFileSync(anomalyFilePath(), 'utf8'));
    expect(saved).toMatchObject({
      type: 'stale-dirty-work',
      severity: 'signal',
      reason: '3 dirty files',
      metrics: { dirty: 3 },
    });
    expect(typeof saved.updatedAt).toBe('string');
    expect(cs.signalMessage).not.toHaveBeenCalled();
    expect(extra).toEqual([]);
  });

  it('persists state-backed anomalies from ordinary no-event tool activity', () => {
    setCompanionConfig({ anomalyRow: true });
    const stateDir = path.join(tmpDir, '_runs', 'os');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'tool-ring.json'),
      JSON.stringify({ tool: 'Read', ts: Date.now(), filePath: 'README.md' }) + '\n',
    );
    const { signalCompanion } = requireFresh();

    signalCompanion(null, { tool_name: 'Read' }, {
      os: {
        vram: { freeMiB: 768, totalMiB: 8192 },
        processes: { totalProcs: 75, mcpProcs: 0, killed: 0 },
      },
    }, []);

    const saved = JSON.parse(fs.readFileSync(anomalyFilePath(), 'utf8'));
    expect(saved).toMatchObject({
      type: 'vram-low',
      severity: 'signal',
      reason: 'GPU VRAM low: 768 MiB free',
      metrics: { freeMiB: 768, thresholdMiB: 1024, totalMiB: 8192 },
    });
  });

  it('persists the highest-severity anomaly when multiple are active', () => {
    setCompanionConfig({ anomalyRow: true });
    const { recordAnomalyResult } = requireFresh();

    recordAnomalyResult({
      anomalies: [
        { type: 'ctx-burn-rate-high', severity: 'signal', reason: 'context burn', metrics: {} },
        { type: 'rate-limit-approaching', severity: 'critical', reason: '5h 88% used', metrics: {} },
      ],
    });

    const saved = JSON.parse(fs.readFileSync(anomalyFilePath(), 'utf8'));
    expect(saved.type).toBe('rate-limit-approaching');
    expect(saved.severity).toBe('critical');
  });

  it('clears the persistent anomaly file when anomalyRow is enabled and no anomalies remain', () => {
    setCompanionConfig({ anomalyRow: true });
    const filePath = anomalyFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ type: 'stale-dirty-work', severity: 'signal', reason: 'old', updatedAt: new Date().toISOString() }));
    const { recordAnomalyResult } = requireFresh();

    recordAnomalyResult({ anomalies: [] });

    expect(fs.existsSync(filePath)).toBe(false);
  });

  // PR #566 review: a quiet session deleted the record another session wrote.
  it('stamps the record with its session and never clears another session\'s record', () => {
    setCompanionConfig({ anomalyRow: true });
    const { recordAnomalyResult } = requireFresh();
    const filePath = anomalyFilePath();
    const loud = {
      anomalies: [{ type: 'rate-limit-approaching', severity: 'critical', reason: '5h 88% used', metrics: {} }],
    };

    recordAnomalyResult(loud, Date.now(), 'sess-A');
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).sessions['sess-A'].sessionId).toBe('sess-A');

    recordAnomalyResult({ anomalies: [] }, Date.now(), 'sess-B');
    recordAnomalyResult({ anomalies: [] });
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).sessions['sess-A'].reason).toBe('5h 88% used');

    recordAnomalyResult({ anomalies: [] }, Date.now(), 'sess-A');
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('passes the hook session id through when the anomaly row records', () => {
    setCompanionConfig({ anomalyRow: true });
    const { _emitAnomalyIfWorthy } = requireFresh();

    _emitAnomalyIfWorthy({
      anomalies: [{ type: 'stale-dirty-work', severity: 'signal', reason: '3 dirty files', metrics: {} }],
    }, null, { signalMessage: vi.fn() }, [], 'sess-A');

    expect(JSON.parse(fs.readFileSync(anomalyFilePath(), 'utf8')).sessions['sess-A'].sessionId).toBe('sess-A');
  });
});

// 2.11.15 fix 4: hud-last-anomaly.json held one record for the whole project, so
// session B's write replaced session A's row. Each session now keeps its own
// entry under `sessions`; an id-less writer keeps the top-level record.
describe('fix 4: one anomaly entry per session', () => {
  const loud = (type = 'rate-limit-approaching', reason = '5h 88% used') => ({
    anomalies: [{ type, severity: 'critical', reason, metrics: {} }],
  });
  const quiet = { anomalies: [] };

  function anomalyRowOn() {
    const dir = path.join(tmpDir, '.4ge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ companion: { anomalyRow: true } }));
    const ccPath = path.join(path.resolve(__dirname, '..', '..'), 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
  }
  const filePath = () => path.join(tmpDir, '_runs', 'os', 'hud-last-anomaly.json');
  const saved = () => (fs.existsSync(filePath()) ? JSON.parse(fs.readFileSync(filePath(), 'utf8')) : null);
  function writeFile(obj) {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true });
    fs.writeFileSync(filePath(), JSON.stringify(obj));
  }

  it("keeps session A's entry when session B writes", () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud('rate-limit-approaching', 'A row'), Date.now(), 'sess-A');
    recordAnomalyResult(loud('rapid-error-cascade', 'B row'), Date.now(), 'sess-B');
    const file = saved();
    expect(file.sessions['sess-A']).toMatchObject({ reason: 'A row', sessionId: 'sess-A' });
    expect(file.sessions['sess-B']).toMatchObject({ reason: 'B row', sessionId: 'sess-B' });
  });

  it("a quiet result removes only the writer's own entry", () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud(), Date.now(), 'sess-A');
    recordAnomalyResult(loud(), Date.now(), 'sess-B');
    recordAnomalyResult(quiet, Date.now(), 'sess-A');
    expect(Object.keys(saved().sessions)).toEqual(['sess-B']);
    recordAnomalyResult(quiet, Date.now(), 'sess-B');
    expect(fs.existsSync(filePath())).toBe(false);
  });

  it('drops entries past the loader TTL on the next write', () => {
    anomalyRowOn();
    const { recordAnomalyResult, ANOMALY_TTL_MS } = requireFresh();
    const now = Date.now();
    writeFile({
      sessions: {
        'sess-old': { updatedAt: new Date(now - ANOMALY_TTL_MS - 1000).toISOString(), type: 'x', severity: 'signal', reason: 'old', sessionId: 'sess-old' },
      },
    });
    recordAnomalyResult(loud(), now, 'sess-A');
    expect(Object.keys(saved().sessions)).toEqual(['sess-A']);
  });

  it('uses the same TTL as the loader', () => {
    const { ANOMALY_TTL_MS } = requireFresh();
    const loader = require(path.resolve(__dirname, '..', '..', 'bin', 'hud-data-loader.cjs'));
    expect(ANOMALY_TTL_MS).toBe(loader.ANOMALY_TTL_MS);
  });

  it('writes the 2.11.14 top-level shape when the writer has no session id', () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud());
    const file = saved();
    expect(file).toMatchObject({ type: 'rate-limit-approaching', reason: '5h 88% used' });
    expect(file).not.toHaveProperty('sessions');
    expect(file).not.toHaveProperty('sessionId');
  });

  it("keeps the id-less record when a session's result is quiet, and the session entry beside it", () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud('vram-low', 'id-less row'));
    recordAnomalyResult(loud('rapid-error-cascade', 'A row'), Date.now(), 'sess-A');
    expect(saved()).toMatchObject({ reason: 'id-less row', sessions: { 'sess-A': { reason: 'A row' } } });
    recordAnomalyResult(quiet, Date.now(), 'sess-A');
    expect(saved()).toMatchObject({ reason: 'id-less row' });
    expect(saved()).not.toHaveProperty('sessions');
  });

  it("reads a 2.11.14 stamped record as that session's entry", () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    writeFile({ updatedAt: new Date().toISOString(), type: 'vram-low', severity: 'signal', reason: 'A legacy', sessionId: 'sess-A' });
    recordAnomalyResult(loud('rapid-error-cascade', 'B row'), Date.now(), 'sess-B');
    const file = saved();
    expect(file).not.toHaveProperty('type');
    expect(file.sessions['sess-A']).toMatchObject({ reason: 'A legacy' });
    expect(file.sessions['sess-B']).toMatchObject({ reason: 'B row' });
  });

  it('never uses __proto__ as a key', () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud(), Date.now(), '__proto__');
    const text = fs.readFileSync(filePath(), 'utf8');
    expect(text).not.toContain('"__proto__":');
    expect(JSON.parse(text).sessions.proto).toMatchObject({ reason: '5h 88% used' });
  });

  it('keeps at most MAX_ANOMALY_SESSIONS entries, dropping the oldest', () => {
    anomalyRowOn();
    const { recordAnomalyResult, MAX_ANOMALY_SESSIONS } = requireFresh();
    const now = Date.now();
    const sessions = {};
    for (let i = 0; i < MAX_ANOMALY_SESSIONS; i++) {
      sessions[`s${i}`] = { updatedAt: new Date(now - 60_000 + i).toISOString(), type: 'x', severity: 'signal', reason: `r${i}` };
    }
    writeFile({ sessions });
    recordAnomalyResult(loud(), now, 'sess-new');
    const keys = Object.keys(saved().sessions);
    expect(keys).toHaveLength(MAX_ANOMALY_SESSIONS);
    expect(keys).toContain('sess-new');
    expect(keys).not.toContain('s0');
  });

  it('the loader and hud-x each read their own session entry from the written file', () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    const A = '0b6e1c2a-1111-4c3d-9e8f-aaaaaaaaaaaa';
    const B = '0b6e1c2a-2222-4c3d-9e8f-bbbbbbbbbbbb';
    recordAnomalyResult(loud('rate-limit-approaching', 'A row'), Date.now(), A);
    recordAnomalyResult(loud('rapid-error-cascade', 'B row'), Date.now(), B);
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const { readFreshAnomalyState } = require(path.join(pluginRoot, 'bin', 'hud-data-loader.cjs'));
    const { readFreshAnomaly } = require(path.join(pluginRoot, 'bin', 'hud-x', 'engine.cjs'));
    const now = Date.now();
    expect(readFreshAnomalyState(filePath(), now, A)).toMatchObject({ reason: 'A row' });
    expect(readFreshAnomalyState(filePath(), now, B)).toMatchObject({ reason: 'B row' });
    expect(readFreshAnomalyState(filePath(), now, 'sess-C')).toBeNull();
    expect(readFreshAnomalyState(filePath(), now)).toBeNull();
    const stateDir = path.dirname(filePath());
    expect(readFreshAnomaly(stateDir, now, A)).toMatchObject({ reason: 'A row' });
    expect(readFreshAnomaly(stateDir, now, B)).toMatchObject({ reason: 'B row' });
    expect(readFreshAnomaly(stateDir, now, 'sess-C')).toBeNull();
  });

  // A UUID passes the [A-Za-z0-9-] cut unchanged, so it cannot show the three
  // copies of the cut drifting apart; an id with other characters can.
  it('the writer and both readers cut a non-UUID session id the same way', () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud('rate-limit-approaching', 'cut row'), Date.now(), 'sess_A.1');
    expect(Object.keys(saved().sessions)).toEqual(['sessA1']);
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const { readFreshAnomalyState } = require(path.join(pluginRoot, 'bin', 'hud-data-loader.cjs'));
    const { readFreshAnomaly } = require(path.join(pluginRoot, 'bin', 'hud-x', 'engine.cjs'));
    const now = Date.now();
    expect(readFreshAnomalyState(filePath(), now, 'sess_A.1')).toMatchObject({ reason: 'cut row' });
    expect(readFreshAnomaly(path.dirname(filePath()), now, 'sess_A.1')).toMatchObject({ reason: 'cut row' });
  });

  // The statusline path: loadHudData must hand its opts.sessionId to the anomaly
  // reader, or every session's own row disappears with no direct-reader test failing.
  it('loadHudData reads the anomaly entry of opts.sessionId', () => {
    anomalyRowOn();
    const { recordAnomalyResult } = requireFresh();
    recordAnomalyResult(loud('rate-limit-approaching', 'A row'), Date.now(), 'sess_A');
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const { loadHudData } = require(path.join(pluginRoot, 'bin', 'hud-data-loader.cjs'));
    const stateDir = path.dirname(filePath());
    expect(loadHudData({ stateDir, cwd: tmpDir, sessionId: 'sess_A' }).anomaly).toMatchObject({ reason: 'A row' });
    expect(loadHudData({ stateDir, cwd: tmpDir, sessionId: 'sess_B' }).anomaly).toBeNull();
  });

  it('readers fall back to the id-less record when the session has no entry', () => {
    const now = Date.now();
    writeFile({
      updatedAt: new Date(now - 1000).toISOString(), type: 'vram-low', severity: 'signal', reason: 'id-less row',
      sessions: { 'sess-A': { updatedAt: new Date(now - 1000).toISOString(), type: 'x', severity: 'critical', reason: 'A row', sessionId: 'sess-A' } },
    });
    const pluginRoot = path.resolve(__dirname, '..', '..');
    const { readFreshAnomalyState } = require(path.join(pluginRoot, 'bin', 'hud-data-loader.cjs'));
    const { readFreshAnomaly } = require(path.join(pluginRoot, 'bin', 'hud-x', 'engine.cjs'));
    expect(readFreshAnomalyState(filePath(), now, 'sess-B')).toMatchObject({ reason: 'id-less row' });
    expect(readFreshAnomalyState(filePath(), now)).toMatchObject({ reason: 'id-less row' });
    expect(readFreshAnomalyState(filePath(), now, 'sess-A')).toMatchObject({ reason: 'A row' });
    expect(readFreshAnomaly(path.dirname(filePath()), now, 'sess-B')).toMatchObject({ reason: 'id-less row' });
  });

  it('throttles an anomaly bubble per session', () => {
    const dir = path.join(tmpDir, '.4ge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ companion: { anomalyRow: false } }));
    const ccPath = path.join(path.resolve(__dirname, '..', '..'), 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
    const { _emitAnomalyIfWorthy, recordRender } = requireFresh();
    const result = { anomalies: [{ type: 'stale-dirty-work', severity: 'signal', reason: '3 dirty files', metrics: {} }] };

    const extraA = [];
    _emitAnomalyIfWorthy(result, null, { signalMessage: vi.fn() }, extraA, 'sess-A');
    expect(extraA).toEqual(['anomaly:stale-dirty-work:sess-A']);
    recordRender(extraA);

    const csA = { signalMessage: vi.fn() };
    _emitAnomalyIfWorthy(result, null, csA, [], 'sess-A');
    expect(csA.signalMessage).not.toHaveBeenCalled();

    const csB = { signalMessage: vi.fn() };
    _emitAnomalyIfWorthy(result, null, csB, [], 'sess-B');
    expect(csB.signalMessage).toHaveBeenCalledWith('3 dirty files', { tier: 'signal', sessionId: 'sess-B' });
  });

  it('recordRender drops anomaly throttle keys past their window and keeps the rest', () => {
    const { recordRender, ANOMALY_THROTTLE_MS } = requireFresh();
    const throttlePath = path.join(tmpDir, '_runs', 'os', 'hud-last-reactive.json');
    fs.mkdirSync(path.dirname(throttlePath), { recursive: true });
    const now = Date.now();
    fs.writeFileSync(throttlePath, JSON.stringify({
      events: {
        'anomaly:x:sess-old': now - ANOMALY_THROTTLE_MS - 1000,
        'anomaly:x:sess-live': now - 1000,
        commit: now - 24 * 60 * 60 * 1000,
      },
    }));
    recordRender(['test-pass']);
    const events = JSON.parse(fs.readFileSync(throttlePath, 'utf8')).events;
    expect(events).not.toHaveProperty('anomaly:x:sess-old');
    expect(events).toHaveProperty('anomaly:x:sess-live');
    expect(events).toHaveProperty('commit');
    expect(events).toHaveProperty('test-pass');
  });
});

// S768: a bubble shows only on the statusline of the session that raised it, so
// every message this hook posts carries the hook input's session_id.
describe('S768 per-session bubble: messages carry the session id', () => {
  it('signalCompanion passes input.session_id with every message it posts', () => {
    const pluginRoot = path.resolve(__dirname, '..', '..');
    vi.stubEnv('CLAUDE_PLUGIN_DATA', '');
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', pluginRoot);
    const cs = require(path.join(pluginRoot, 'bin', 'companion-state.cjs'));
    const spy = vi.spyOn(cs, 'signalMessage').mockImplementation(() => {});
    vi.spyOn(cs, 'signalEvent').mockImplementation(() => {});
    const { signalCompanion } = requireFresh();

    signalCompanion('commit', { tool_name: 'Bash', session_id: 'sess-A', tool_input: { command: 'git commit -m "x"' } }, {});

    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) expect(call[1]).toMatchObject({ sessionId: 'sess-A' });
  });

  it('_emitAnomalyIfWorthy passes the session id it is given', () => {
    setCompanionConfig({ anomalyRow: false });
    const { _emitAnomalyIfWorthy } = requireFresh();
    const cs = { signalMessage: vi.fn() };

    _emitAnomalyIfWorthy({
      anomalies: [{ type: 'stale-dirty-work', severity: 'signal', reason: '3 dirty files', metrics: { dirty: 3 } }],
    }, null, cs, [], 'sess-A');

    expect(cs.signalMessage).toHaveBeenCalledWith('3 dirty files', { tier: 'signal', sessionId: 'sess-A' });
  });

  function setCompanionConfig(companion) {
    const dir = path.join(tmpDir, '.4ge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ companion }));
    const ccPath = path.join(path.resolve(__dirname, '..', '..'), 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
  }
});

// Operator report 2026-10-29: "3 error events in last 2 minutes" on a session that
// had none. Every session in the project appends to one tool ring, so the anomaly
// checks read only the hook session's own entries.
describe('anomalies read only the hook session tool ring entries', () => {
  function writeRing(entries) {
    const stateDir = path.join(tmpDir, '_runs', 'os');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'tool-ring.json'), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  }

  function savedAnomaly() {
    const p = path.join(tmpDir, '_runs', 'os', 'hud-last-anomaly.json');
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
  }

  function anomalyRowOn() {
    const dir = path.join(tmpDir, '.4ge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ companion: { anomalyRow: true } }));
    const ccPath = path.join(path.resolve(__dirname, '..', '..'), 'bin', 'companion-config.cjs');
    delete require.cache[ccPath];
    try { require(ccPath).clearCache(); } catch { /* ok */ }
  }

  const failed = (sessionId, i) => ({ tool: 'Bash', ts: Date.now() - i, command: `step ${i}`, isError: true, sessionId });

  it("another session's failures raise nothing on this session", () => {
    anomalyRowOn();
    writeRing([failed('sess-B', 3), failed('sess-B', 2), failed('sess-B', 1)]);
    const { signalCompanion } = requireFresh();

    signalCompanion(null, { tool_name: 'Read', session_id: 'sess-A' }, {}, []);

    expect(savedAnomaly()).toBeNull();
  });

  it("the session's own failures still raise the cascade", () => {
    anomalyRowOn();
    writeRing([failed('sess-B', 3), failed('sess-B', 2), failed('sess-B', 1)]);
    const { signalCompanion } = requireFresh();

    signalCompanion(null, { tool_name: 'Read', session_id: 'sess-B' }, {}, []);

    expect(savedAnomaly().sessions['sess-B']).toMatchObject({ type: 'rapid-error-cascade', severity: 'critical' });
  });
});
