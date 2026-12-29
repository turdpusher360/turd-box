#!/usr/bin/env node
/**
 * Optional PreToolUse Agent/Task gate for the public 4ge plugin.
 *
 * Default: OFF. Enable per project with:
 *   <project>/.4ge/config.json → { "enforceApprovedAgents": true }
 *
 * When enabled, the gate permits Claude's built-ins, regular agent Markdown
 * files shipped by 4ge (bare or `4ge:`-prefixed), and regular agent Markdown
 * files owned by the user under the project or home `.claude/agents` directory.
 * README.md is documentation, not an agent; directories and broken symlinks
 * are excluded. Symlinks count only when their targets are regular files. File
 * basenames with a colon are excluded so a user file cannot admit another
 * plugin's namespace.
 *
 * Stdin has an internal 1.5-second deadline below the manifest's 5-second
 * timeout. A timeout or partial payload fails closed only when the project has
 * explicitly enabled enforcement; default-off projects remain silent.
 * An absolute CLAUDE_PROJECT_DIR is authoritative; payload cwd is only a
 * fallback when that harness value is absent or not absolute.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AGENTS_DIR = path.resolve(__dirname, '..', 'agents');
const BUILTIN_AGENTS = Object.freeze([
  'general-purpose',
  'Explore',
  'Plan',
  'claude-code-guide',
  'statusline-setup',
]);
const STDIN_DEADLINE_MS = 1500;
const STDIN_CAP_BYTES = 16 * 1024 * 1024;
const MAX_LISTED_AGENTS = 50;

function getAgentBasenames(agentsDir) {
  try {
    return fs.readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => {
        const name = path.basename(entry.name, '.md');
        if (!entry.name.endsWith('.md') || name.toLowerCase() === 'readme' || name.includes(':')) {
          return false;
        }
        if (entry.isFile()) return true;
        if (!entry.isSymbolicLink()) return false;
        try {
          return fs.statSync(path.join(agentsDir, entry.name)).isFile();
        } catch {
          return false;
        }
      })
      .map(entry => path.basename(entry.name, '.md'))
      .sort();
  } catch {
    return [];
  }
}

function resolveProjectRoot(data, env = process.env) {
  const envRoot = typeof env.CLAUDE_PROJECT_DIR === 'string'
    ? env.CLAUDE_PROJECT_DIR.trim()
    : '';
  if (envRoot && path.isAbsolute(envRoot)) return path.resolve(envRoot);

  const inputRoot = data && typeof data.cwd === 'string' ? data.cwd.trim() : '';
  return inputRoot ? path.resolve(inputRoot) : '';
}

function resolveHomeRoot(env = process.env) {
  const candidate = env.HOME || env.USERPROFILE;
  if (typeof candidate === 'string' && candidate.trim()) return path.resolve(candidate.trim());
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function isEnforcementEnabled(projectRoot, loadConfigFn) {
  if (!projectRoot) return false;
  try {
    const loadConfig = loadConfigFn || require('../lib/config-loader.cjs').loadConfig;
    const result = loadConfig(projectRoot);
    return Boolean(
      result
      && result.loaded === true
      && result.config
      && result.config.enforceApprovedAgents === true,
    );
  } catch {
    return false;
  }
}

function buildAllowedAgents({
  pluginAgentsDir = AGENTS_DIR,
  projectRoot = '',
  homeRoot = '',
} = {}) {
  const allowed = new Set(BUILTIN_AGENTS);
  for (const name of getAgentBasenames(pluginAgentsDir)) {
    allowed.add(name);
    allowed.add(`4ge:${name}`);
  }
  if (projectRoot) {
    for (const name of getAgentBasenames(path.join(projectRoot, '.claude', 'agents'))) {
      allowed.add(name);
    }
  }
  if (homeRoot) {
    for (const name of getAgentBasenames(path.join(homeRoot, '.claude', 'agents'))) {
      allowed.add(name);
    }
  }
  return [...allowed].sort((left, right) => left.localeCompare(right));
}

function stringifyForStderr(value) {
  return JSON.stringify(String(value)).replace(/[\u0080-\u009f\u2028\u2029]/g, character => (
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  ));
}

function deny(reason, allowedAgents = BUILTIN_AGENTS) {
  const allowed = [...allowedAgents].sort((left, right) => left.localeCompare(right));
  const listed = allowed.slice(0, MAX_LISTED_AGENTS);
  const remaining = allowed.length - listed.length;
  const list = listed.length > 0
    ? listed.map(name => `  ${stringifyForStderr(name)}`).join('\n') + '\n'
      + (remaining > 0 ? `  ... and ${remaining} more\n` : '')
    : '  (none available)\n';

  return {
    deny: true,
    exitCode: 2,
    stderr:
      `[enforce-approved-agents] BLOCKED: ${reason}\n` +
      `Allowed agent types:\n${list}` +
      'Enable or disable this optional gate with enforceApprovedAgents in <project>/.4ge/config.json.\n',
  };
}

function check(data, { enabled = false, allowedAgents = BUILTIN_AGENTS } = {}) {
  if (!enabled) return { deny: false };

  if (
    !data
    || typeof data !== 'object'
    || Array.isArray(data)
    || typeof data.tool_name !== 'string'
    || !data.tool_name
  ) {
    return deny('invalid hook input.', allowedAgents);
  }

  const tool = data.tool_name;
  if (tool !== 'Agent' && tool !== 'Task') return { deny: false };

  if (!data.tool_input || typeof data.tool_input !== 'object' || Array.isArray(data.tool_input)) {
    return deny(`invalid ${tool} tool input.`, allowedAgents);
  }

  if (!Object.prototype.hasOwnProperty.call(data.tool_input, 'subagent_type')) {
    return { deny: false };
  }

  const subagentType = data.tool_input.subagent_type;
  if (typeof subagentType !== 'string' || subagentType.trim() === '') {
    return deny('subagent_type must be a non-empty string.', allowedAgents);
  }

  const allowed = allowedAgents instanceof Set ? allowedAgents : new Set(allowedAgents);
  if (allowed.has(subagentType)) return { deny: false };

  const display = stringifyForStderr(subagentType.slice(0, 200));
  return deny(`${display} is not allowed (tool: ${tool}).`, allowedAgents);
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

function emit(verdict) {
  if (!verdict || !verdict.deny) return;
  if (verdict.stderr) process.stderr.write(verdict.stderr);
  process.exit(verdict.exitCode || 2);
}

module.exports = {
  AGENTS_DIR,
  BUILTIN_AGENTS,
  MAX_LISTED_AGENTS,
  STDIN_CAP_BYTES,
  STDIN_DEADLINE_MS,
  buildAllowedAgents,
  check,
  getAgentBasenames,
  isEnforcementEnabled,
  readRawStdin,
  resolveHomeRoot,
  resolveProjectRoot,
  stringifyForStderr,
};

if (require.main === module) {
  (async () => {
    const raw = await readRawStdin();
    let data = null;
    if (raw.complete) {
      try {
        data = JSON.parse(raw.text);
      } catch {
        data = null;
      }
    }

    const projectRoot = resolveProjectRoot(data, process.env);
    const enabled = isEnforcementEnabled(projectRoot);
    if (!enabled) return;

    const allowedAgents = buildAllowedAgents({
      projectRoot,
      homeRoot: resolveHomeRoot(process.env),
    });
    if (raw.timedOut) return emit(deny('input timed out.', allowedAgents));
    if (raw.oversize) return emit(deny('input exceeded the size cap.', allowedAgents));
    if (!raw.complete) return emit(deny('input read failed.', allowedAgents));
    if (data === null) return emit(deny('input is not valid JSON.', allowedAgents));

    emit(check(data, { enabled: true, allowedAgents }));
  })().catch(() => {
    const projectRoot = resolveProjectRoot(null, process.env);
    if (!isEnforcementEnabled(projectRoot)) return;
    emit(deny('agent enforcement failed closed.'));
  });
}
