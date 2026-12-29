#!/usr/bin/env node
'use strict';

// Claude runs matching hooks concurrently: array order is not a dependency.
// Complete the source -> data copy before any data-backed startup consumer.
const path = require('node:path');
const { execFile } = require('node:child_process');
const startup = require('./session-start.json');

function readInput() {
  return new Promise(resolve => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = diagnostic => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
      if (process.stdin.unref) process.stdin.unref();
      if (diagnostic) process.stderr.write(`[4ge-startup] ${diagnostic}\n`);
      resolve(Buffer.concat(chunks, bytes));
    };
    const onData = chunk => {
      const remaining = 1024 * 1024 - bytes;
      if (remaining <= 0) { finish('Startup input exceeded 1048576 bytes; continuing with truncated input.'); return; }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        bytes += remaining;
        finish('Startup input exceeded 1048576 bytes; continuing with truncated input.');
      } else {
        chunks.push(chunk);
        bytes += chunk.length;
      }
    };
    const onEnd = () => finish();
    const onError = error => finish(`Startup input failed (${error?.code || 'stream error'}); continuing with bytes received.`);
    const timer = setTimeout(() => finish('Startup input timed out after 5000 ms; continuing with bytes received.'), 5000);
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

function runHook(root, hook, input) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [path.join(root, 'hooks', hook.file), ...(hook.args || [])], {
      timeout: hook.timeout * 1000,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout, stderr) => resolve({ hook, error, stdout, stderr }));
    // A hook that exits without reading stdin may close the pipe immediately.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function diagnostics(result) {
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) process.stderr.write(`[4ge-startup] ${result.hook.file} failed (${result.error.code || result.error.signal || 'spawn error'}).\n`);
}

async function main() {
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  const data = process.env.CLAUDE_PLUGIN_DATA;
  if (!root || !data || !path.isAbsolute(root) || !path.isAbsolute(data)) {
    throw new Error('absolute CLAUDE_PLUGIN_ROOT and CLAUDE_PLUGIN_DATA are required');
  }
  const input = await readInput();
  const sync = await runHook(root, startup.sync, input);
  diagnostics(sync);
  if (sync.error) {
    process.stdout.write(JSON.stringify({ systemMessage: '4ge startup synchronization failed; sonnet-overflow-guard, forge-scope-check, and secret-redact may be stale or missing.' }));
    process.stderr.write('[4ge-startup] Synchronization failed; startup consumers were not launched.\n');
    process.exitCode = 1;
    return;
  }

  // Consumers keep their original independent budgets and receive the same
  // input bytes. They may run concurrently once synchronization has completed.
  const results = await Promise.all(startup.hooks.map(hook => runHook(data, hook, input)));
  const contexts = [];
  const messages = [];
  for (const result of results) {
    diagnostics(result);
    if (result.error) {
      messages.push(`4ge startup: ${result.hook.file} failed; see hook diagnostics.`);
      continue;
    }
    const text = result.stdout.trim();
    if (!text) continue;
    let output;
    try { output = JSON.parse(text); } catch { /* whats-new emits plain context. */ }
    if (output && typeof output === 'object' && !Array.isArray(output)) {
      const context = output.hookSpecificOutput?.additionalContext;
      if (typeof context === 'string') contexts.push(context);
      if (typeof output.systemMessage === 'string') messages.push(output.systemMessage);
    } else contexts.push(text);
  }
  // One valid hook response preserves both os-boot's structured context and
  // whats-new's plain-text context. A child failure must not discard successes.
  const output = {};
  if (contexts.length) output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: contexts.join('\n\n') };
  if (messages.length) output.systemMessage = messages.join('\n');
  if (Object.keys(output).length) process.stdout.write(JSON.stringify(output));
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`[4ge-startup] ${error.message}\n`);
    process.exitCode = 1;
  });
}
