'use strict';

const fs = require('fs');
const path = require('path');

const WINDOW_MS = 5 * 60 * 1000; // 5 minutes

// The two handlers can run in either order. Decide ownership from the
// matching event, not by guessing whether the last log line is this call.
function trackerWired(cwd, tool) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'settings.json'), 'utf8'));
    if (settings.disableAllHooks) return false;
    const groups = settings.hooks?.PostToolUseFailure || [];
    return groups.some(({ matcher, hooks }) =>
      (!matcher || matcher === '*' || matcher.split('|').includes(tool)) &&
      hooks?.some(hook => hook.type === 'command' &&
        /(?:^|[/\\\s"'])hooks[/\\]post-tool-failure-tracker\.cjs(?:$|[\s"'])/.test(hook.command))
    );
  } catch {
    return false;
  }
}

// The log is append-only. Read backwards by whole lines until the first
// expired row, rather than parsing the project's entire failure history.
function readRecentFailures(file, nowMs) {
  const recent = [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let end = fs.fstatSync(fd).size;
    let partial = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - 64 * 1024);
      const block = Buffer.alloc(end - start);
      const length = fs.readSync(fd, block, 0, block.length, start);
      const bytes = Buffer.concat([block.subarray(0, length), partial]);
      end = start;
      // Carry the incomplete first line as bytes, not decoded text: a
      // multibyte character can straddle the block boundary.
      const split = start === 0 ? 0 : bytes.indexOf(10) + 1 || bytes.length;
      partial = bytes.subarray(0, split);
      const lines = bytes.subarray(split).toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        let row;
        try { row = JSON.parse(lines[i]); } catch { continue; }
        if (typeof row?.error !== 'string') continue;
        const time = Date.parse(row.ts ?? row.timestamp);
        if (time < nowMs - WINDOW_MS) return recent.reverse();
        if (Number.isFinite(time)) recent.push(row);
      }
    }
  } catch { /* missing or unreadable log — best effort */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return recent.reverse();
}

/**
 * Normalizes an error message by removing volatile parts (paths, line numbers, timestamps).
 *
 * @param {string} msg
 * @returns {string}
 */
function normalizeError(msg) {
  return (msg || '')
    .replace(/\/[\w/.-]+:\d+:\d+/g, '<path>') // Unix file paths with line:col
    .replace(/[A-Z]:\\[\w\\.-]+:\d+:\d+/g, '<path>') // Windows paths with line:col
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.\d]*Z?/g, '<timestamp>')
    .replace(/\d{10,13}/g, '<epoch>')
    .trim();
}

/**
 * Detects 3+ consecutive failures with the same normalized error within the window.
 *
 * Scans from the most-recent entry backwards; stops counting as soon as the
 * normalized error differs.
 *
 * @param {Array<{ts?: string, timestamp?: string, error: string, tool: string}>} failures
 * @param {number} nowMs - Current time in ms (injectable for testing)
 * @returns {{ triggered: boolean, count: number, normalizedError: string }}
 */
function detectConsecutiveFailures(failures, nowMs) {
  const windowStart = nowMs - WINDOW_MS;
  const recent = failures.filter(f => Date.parse(f.ts ?? f.timestamp) >= windowStart);

  if (recent.length < 3) return { triggered: false, count: 0, normalizedError: '' };

  // Count consecutive same-error from the end of the window-filtered list
  const lastNorm = normalizeError(recent[recent.length - 1].error);
  let count = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    if (normalizeError(recent[i].error) === lastNorm) {
      count++;
    } else {
      break;
    }
  }

  return {
    triggered: count >= 3,
    count,
    normalizedError: lastNorm,
  };
}

/**
 * Generates a Socratic prompt to help break out of a failure loop.
 *
 * @param {string} error - Normalized error message
 * @param {number} count - Number of times the error has been seen
 * @returns {string}
 */
function generateSocraticPrompt(error, count) {
  return [
    `[rubber-duck] You have hit the same error ${count} times in 5 minutes.`,
    `Error: ${error.slice(0, 200)}`,
    '',
    'Before retrying, pause and evaluate:',
    '1. What assumptions are you making about the cause?',
    '2. Is there a different root cause you have not checked?',
    '3. Have you verified the inputs to the failing operation?',
    '4. Would a different approach bypass this error entirely?',
    '',
    'Consider: step back, read the relevant source, and verify your mental model.',
  ].join('\n');
}

// Hook entry point — PostToolUseFailure event
if (require.main === module) {
  (async () => {
    const { readStdinJson } = require('./hook-utils.cjs');
    const data = await readStdinJson();

    if (typeof data?.error !== 'string' || !data.error) return;
    const cwd = process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();
    const failurePath = path.join(cwd, '_runs', 'tool-failures.jsonl');
    const now = Date.now();
    const failures = readRecentFailures(failurePath, now);
    const tracked = trackerWired(cwd, data.tool_name);
    if (!tracked) {
      const entry = { timestamp: new Date(now).toISOString(), error: data.error, tool: data.tool_name || '' };
      try {
        fs.mkdirSync(path.dirname(failurePath), { recursive: true });
        fs.appendFileSync(failurePath, JSON.stringify(entry) + '\n');
        failures.push(entry);
      } catch { /* best effort */ }
    }

    const result = detectConsecutiveFailures(failures, now);
    const currentError = tracked ? data.error.slice(0, 500) : data.error;
    if (result.triggered && result.normalizedError === normalizeError(currentError)) {
      const prompt = generateSocraticPrompt(result.normalizedError, result.count);
      process.stdout.write(prompt + '\n');
    }

    process.exit(0); // PostToolUseFailure — always exit 0
  })().catch(() => process.exit(0));
}

module.exports = { normalizeError, detectConsecutiveFailures, generateSocraticPrompt, WINDOW_MS };
