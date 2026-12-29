#!/usr/bin/env node
/**
 * Blocking UserPromptSubmit credential guard for the public 4ge plugin.
 *
 * Fail-closed: stdin has an internal 1.5-second deadline below the manifest's
 * 5-second timeout. Only Node built-ins load at startup; plugin siblings load
 * inside evaluate(), where a missing or broken dependency becomes a block.
 *
 * Installation residual: hooks.json runs this copy from CLAUDE_PLUGIN_DATA.
 * Before the first successful SessionStart data sync, the file itself is absent
 * and therefore cannot block. Once present, dependency and pattern failures
 * block rather than exiting 1.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STDIN_DEADLINE_MS = 1500;
const STDIN_CAP_BYTES = 4 * 1024 * 1024;

const DEFAULT_PATTERNS_PATH = path.resolve(
  __dirname,
  '../vendor/lib/aisle/data/secret-patterns.json',
);

function loadPatterns(patternsPath = DEFAULT_PATTERNS_PATH) {
  const document = JSON.parse(fs.readFileSync(patternsPath, 'utf8'));
  if (!document || !Array.isArray(document.patterns)) {
    throw new Error('credential pattern set is invalid');
  }

  const compiled = [];
  let skipped = 0;
  for (const pattern of document.patterns) {
    try {
      if (!pattern || typeof pattern.regex !== 'string' || pattern.regex.length > 200) {
        skipped++;
        continue;
      }
      if (/[+*]\)[+*]/.test(pattern.regex)) {
        skipped++;
        continue;
      }
      if (typeof pattern.label !== 'string' || pattern.label.trim() === '') {
        skipped++;
        continue;
      }
      compiled.push({ regex: new RegExp(pattern.regex), label: pattern.label.trim() });
    } catch {
      // Rig parity: one malformed pattern does not disable the valid set.
      skipped++;
    }
  }

  if (skipped > 0) {
    const noun = skipped === 1 ? 'pattern' : 'patterns';
    process.stderr.write(`[aisle-prompt-guard] Skipped ${skipped} invalid credential ${noun}.\n`);
  }

  if (compiled.length === 0) {
    throw new Error('credential pattern set has zero valid patterns');
  }
  return compiled;
}

function evaluate(input, patterns, capturePredicate) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { block: true, error: 'invalid hook input' };
  }

  const prompt = input.prompt || input.content || input.message;
  if (typeof prompt !== 'string' || prompt === '') {
    return { block: true, error: 'missing prompt text' };
  }

  const isSecretCapturePrompt = capturePredicate
    || require('./secret-capture-match.cjs').isSecretCapturePrompt;
  if (typeof input.prompt === 'string' && isSecretCapturePrompt(input.prompt)) {
    return { block: false };
  }

  const activePatterns = patterns || loadPatterns();
  for (const pattern of activePatterns) {
    if (pattern.regex.test(prompt)) return { block: true, label: pattern.label };
  }
  return { block: false };
}

function readRawStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const finish = ({ complete = false, timedOut = false, oversize = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      process.stdin.pause();
      resolve({
        text: Buffer.concat(chunks).toString('utf8'),
        complete,
        timedOut,
        oversize,
      });
    };

    const timer = setTimeout(() => finish({ timedOut: true }), STDIN_DEADLINE_MS);
    process.stdin.on('data', (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = STDIN_CAP_BYTES - size;
      if (bytes.length > room) {
        if (room > 0) chunks.push(bytes.subarray(0, room));
        size += Math.max(room, 0);
        finish({ oversize: true });
        return;
      }
      chunks.push(bytes);
      size += bytes.length;
    });
    process.stdin.on('end', () => finish({ complete: true }));
    process.stdin.on('error', () => finish());
  });
}

// Exactly these fields. With `continue: false` Claude Code keeps the blocked
// prompt in the conversation and the model gets the credential with the next
// message; without suppressOriginalPrompt the notice repeats the prompt on
// screen and in the session file (measured on 2.1.356 to 2.1.358).
function block(reason) {
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: `${reason}\nThe model does not get this prompt. Claude Code keeps a copy of what you typed in its own files on this computer (prompt history, paste cache or session file).`,
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
  }) + '\n');
}

function failClosed(detail) {
  block(
    `[aisle-prompt-guard] Credential scan unavailable: ${detail}. Prompt blocked.`,
  );
}

module.exports = {
  DEFAULT_PATTERNS_PATH,
  STDIN_CAP_BYTES,
  STDIN_DEADLINE_MS,
  evaluate,
  loadPatterns,
  readRawStdin,
};

if (require.main === module) {
  (async () => {
    const raw = await readRawStdin();
    if (raw.timedOut) return failClosed('input timed out');
    if (raw.oversize) return failClosed('input exceeded the size cap');
    if (!raw.complete) return failClosed('input read failed');

    let input;
    try {
      input = JSON.parse(raw.text);
    } catch {
      return failClosed('input is not valid JSON');
    }

    try {
      const result = evaluate(input);
      if (!result.block) return;
      if (result.error) return failClosed(result.error);
      block(
        `[aisle-prompt-guard] Potential ${result.label} detected. Remove credentials before submitting.`,
      );
    } catch {
      return failClosed('internal guard error');
    }
  })().catch(() => failClosed('internal guard error'));
}
