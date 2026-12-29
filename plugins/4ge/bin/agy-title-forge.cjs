#!/usr/bin/env node
'use strict';

/**
 * agy-title-forge.cjs
 *
 * Standalone Antigravity CLI (`agy`) window/tmux title renderer.
 * Shares `agy-ux-core.cjs` state & lane normalization with `agy-statusline-forge.cjs`
 * and emits ONLY `[STATE] <lane>` (plain 1-line text, <= 32 cells) so tab titles
 * stay crisp in narrow tmux/Termius tabs and never duplicate or contradict
 * footer model/context/quota signals.
 */

const fs = require('node:fs');
const {
  scrubPayload,
  resolveWorkspaceDir,
  extractLaneIdentity,
  formatLaneIdentity,
  resolveAgentState,
} = require('./agy-ux-core.cjs');

function renderTitle(payload, env = process.env) {
  const clean = scrubPayload(payload && typeof payload === 'object' ? payload : {});
  const st = resolveAgentState(clean, true);
  const wsDir = resolveWorkspaceDir(clean);
  const laneInfo = extractLaneIdentity(wsDir, clean, env);
  const lane = formatLaneIdentity(laneInfo, 22, true);
  return `${st.titleTag} ${lane}`;
}

if (require.main === module) {
  try {
    const raw = process.stdin.isTTY ? '{}' : fs.readFileSync(0, 'utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    process.stdout.write(renderTitle(payload) + '\n');
    process.exit(0);
  } catch {
    process.stdout.write('[ERR] agy\n');
    process.exit(0);
  }
}

module.exports = { renderTitle };
