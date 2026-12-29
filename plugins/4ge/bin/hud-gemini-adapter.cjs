#!/usr/bin/env node
'use strict';

/**
 * hud-gemini-adapter.cjs
 *
 * Antigravity CLI (`agy`) statusLine adapter for the 4ge HUD engine.
 * Wire via `agy --settings` or ~/.gemini/antigravity-cli/settings.json:
 *   "statusLine": { "type": "command", "command": "node /absolute/path/to/plugins/4ge/bin/hud-gemini-adapter.cjs", "enabled": true }
 *
 * Antigravity pipes a 16-key JSON payload to stdin on agent state changes
 * (verified live on agy 1.5.14 in og-2f4ba48f):
 *   agent_state, context_window, conversation_id, cwd, cycle_mode,
 *   exceeds_200k_tokens, model, product, quota, sandbox, session_id,
 *   terminal_width, transcript_path, vcs, version, workspace.
 *
 * Legacy fields (`context_usage`, string `model`, `git_branch`, string
 * `workspace`) remain supported for backward compatibility.
 *
 * Security / Isolation guarantees:
 *   - Recursively scrubs account email & plan/subscription tier keys at all
 *     depths before constructing HUD state.
 *   - Calls `loadSurfaceState()` WITHOUT `options.harnessStdin`, guaranteeing
 *     `hud-data-loader.cjs` (`mergeHarnessStdin`) NEVER mutates Claude's
 *     `_runs/os/session-meta.json`.
 *   - Fail-safe: any error -> single-line plain fallback -> exit 0.
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadSurfaceState, renderSurface, defaultProjectRoot } = require('./hud-surface-host.cjs');

const PROJECT_ROOT = defaultProjectRoot();

const PII_KEY_RE = /^(?:user_?|account_?)?email$|^plan(?:[\s_-]?tier)?$|^subscription(?:[\s_-]?tier)?$|email|plan[\s_-]?tier|subscription[\s_-]?tier/i;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CIRCULAR_SENTINEL = Symbol('circular');

const QUOTA_BUCKET_KEYS = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'];
const VALID_AGENT_STATES = new Set(['authenticating', 'idle', 'working', 'thinking', 'running']);
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const THIRD_PARTY_MODEL_RE = /^(?:claude|gpt|o1|o3|o4)(?:[-._\s]|$)/i;
const CANONICAL_SLUG_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const GEMINI_4_BASE_RE = /^gemini-4-(?:neon|carbon|hydrogen|argon)$/;

const KNOWN_AGY_DISPLAY_TO_SLUG = Object.freeze({
  'gemini 4 neon (low)': 'gemini-4-neon-low',
  'gemini 4 neon (medium)': 'gemini-4-neon-medium',
  'gemini 4 neon (high)': 'gemini-4-neon-high',
  'gemini 4 neon (xhigh)': 'gemini-4-neon-xhigh',
  'gemini 4 carbon (low)': 'gemini-4-carbon-low',
  'gemini 4 carbon (medium)': 'gemini-4-carbon-medium',
  'gemini 4 carbon (high)': 'gemini-4-carbon-high',
  'gemini 4 hydrogen (low)': 'gemini-4-hydrogen-low',
  'gemini 4 hydrogen (medium)': 'gemini-4-hydrogen-medium',
  'gemini 4 hydrogen (high)': 'gemini-4-hydrogen-high',
  'gemini 4 hydrogen (xhigh)': 'gemini-4-hydrogen-xhigh',
  'gemini 4 argon (low)': 'gemini-4-argon-low',
  'gemini 4 argon (medium)': 'gemini-4-argon-medium',
  'gemini 4 argon (high)': 'gemini-4-argon-high',
  'gemini 3.8 flash (low)': 'gemini-3.8-flash-low',
  'gemini 3.8 flash (medium)': 'gemini-3.8-flash-medium',
  'gemini 3.8 flash (high)': 'gemini-3.8-flash-high',
  'orchestrator (neon)': 'gemini-pro-orchestrator-neon',
  'gemini pro orchestrator (neon)': 'gemini-pro-orchestrator-neon',
  'gemini pro orchestrator neon': 'gemini-pro-orchestrator-neon',
  'orchestrator (carbon)': 'gemini-pro-orchestrator',
  'gemini pro orchestrator (carbon)': 'gemini-pro-orchestrator',
  'gemini pro orchestrator': 'gemini-pro-orchestrator',
  'orchestrator (argon)': 'gemini-pro-orchestrator-argon',
  'gemini pro orchestrator (argon)': 'gemini-pro-orchestrator-argon',
  'gemini pro orchestrator argon': 'gemini-pro-orchestrator-argon',
  'claude opus 5.5': 'claude-opus-5-5',
  'claude opus 5.5 (low)': 'claude-opus-5-5-low',
  'claude opus 5.5 (medium)': 'claude-opus-5-5-medium',
  'claude opus 5.5 (high)': 'claude-opus-5-5-high',
  'claude opus 5.5 (xhigh)': 'claude-opus-5-5-xhigh',
  'claude opus 5.5 (max)': 'claude-opus-5-5-max',
  'claude sonnet 5.5': 'claude-sonnet-5-5',
  'claude sonnet 5.5 (low)': 'claude-sonnet-5-5-low',
  'claude sonnet 5.5 (medium)': 'claude-sonnet-5-5-medium',
  'claude sonnet 5.5 (high)': 'claude-sonnet-5-5-high',
  'claude sonnet 5.5 (xhigh)': 'claude-sonnet-5-5-xhigh',
  'claude sonnet 5.5 (max)': 'claude-sonnet-5-5-max',
  'claude haiku 5.5': 'claude-haiku-5-5',
  'claude mythos 5.2': 'claude-mythos-5-2',
  'claude fable 5.2': 'claude-fable-5-2',
  'gpt-6.3-astra': 'gpt-6.3-astra',
  'gpt 6.3 astra': 'gpt-6.3-astra',
  'gpt-6.2-sol': 'gpt-6.2-sol',
  'gpt 6.2 sol': 'gpt-6.2-sol',
  'gpt-6.2-astra': 'gpt-6.2-astra',
  'gpt 6.2 astra': 'gpt-6.2-astra',
  'gpt-6.1-sol': 'gpt-6.1-sol',
  'gpt 6.1 sol': 'gpt-6.1-sol',
  'gpt-6.1-terra': 'gpt-6.1-terra',
  'gpt 6.1 terra': 'gpt-6.1-terra',
  'gpt-6-sol': 'gpt-6-sol',
  'gpt 6 sol': 'gpt-6-sol',
  'gpt-6-astra': 'gpt-6-astra',
  'gpt 6 astra': 'gpt-6-astra',
  'gpt-6-luna': 'gpt-6-luna',
  'gpt 6 luna': 'gpt-6-luna',
  'gpt-oss-120b (medium)': 'gpt-oss-120b-medium',
  'gpt oss 120b (medium)': 'gpt-oss-120b-medium',
});

let _modelNamesMod;
function loadModelNames() {
  if (_modelNamesMod !== undefined) return _modelNamesMod;
  try {
    _modelNamesMod = require(path.resolve(__dirname, '..', '..', '..', 'lib', 'model-names.cjs'));
  } catch {
    _modelNamesMod = null;
  }
  return _modelNamesMod;
}

function cleanSingleLine(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

// ── Recursive PII / account scrubbing ────────────────────────────────────────
function scrubValue(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return CIRCULAR_SENTINEL;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i++) {
        const cleaned = scrubValue(value[i], seen);
        if (cleaned !== CIRCULAR_SENTINEL) out.push(cleaned);
      }
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      if (PII_KEY_RE.test(key.trim())) continue;
      const cleaned = scrubValue(value[key], seen);
      if (cleaned !== CIRCULAR_SENTINEL) out[key] = cleaned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeAgyPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const scrubbed = scrubValue(payload, new WeakSet());
  return (scrubbed && typeof scrubbed === 'object' && !Array.isArray(scrubbed)) ? scrubbed : {};
}

// ── Model & effort normalization ─────────────────────────────────────────────
function inferModelFamily(modelId, rawLabel) {
  const slug = cleanSingleLine(modelId).toLowerCase();
  if (/^gemini(?:[-._]|$)/.test(slug)) return 'google';
  if (/^claude(?:[-._]|$)/.test(slug)) return 'claude';
  if (/^(?:gpt|o1|o3|o4)(?:[-._]|$)/.test(slug)) return 'openai';
  const mod = loadModelNames();
  if (mod && typeof mod.familiesIn === 'function') {
    const hits = mod.familiesIn(cleanSingleLine(rawLabel) || slug);
    if (Array.isArray(hits) && hits.length > 0 && hits[0] && typeof hits[0].key === 'string') {
      return hits[0].key;
    }
  }
  return '';
}

function familyToProvider(family) {
  if (family === 'google') return 'google';
  if (family === 'claude') return 'anthropic';
  if (family === 'openai') return 'openai';
  return '';
}

function isThirdPartyModel(modelSlug, rawLabel) {
  const slug = cleanSingleLine(modelSlug).toLowerCase();
  if (slug && THIRD_PARTY_MODEL_RE.test(slug)) return true;
  const label = cleanSingleLine(rawLabel);
  if (label && THIRD_PARTY_MODEL_RE.test(label)) return true;
  const family = inferModelFamily(slug, label);
  return family === 'claude' || family === 'openai';
}

function slugifyModelLabel(raw, effort) {
  const trimmed = cleanSingleLine(raw);
  if (!trimmed) return '';
  const collapsed = trimmed.replace(/\s+/g, ' ').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KNOWN_AGY_DISPLAY_TO_SLUG, collapsed)) {
    return KNOWN_AGY_DISPLAY_TO_SLUG[collapsed];
  }
  if (CANONICAL_SLUG_RE.test(collapsed)) {
    let direct = collapsed;
    if (direct.startsWith('claude-')) {
      direct = direct.replace(/(\d)\.(\d)/g, '$1-$2');
    }
    if (GEMINI_4_BASE_RE.test(direct) && effort && VALID_EFFORTS.has(effort)) {
      return `${direct}-${effort}`;
    }
    return direct;
  }

  let normalized = collapsed.replace(/[()[\]]+/g, ' ');
  if (/^claude\b/.test(normalized)) {
    normalized = normalized.replace(/(\d)\.(\d)/g, '$1-$2');
  }
  let slug = normalized
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');

  if (GEMINI_4_BASE_RE.test(slug) && effort && VALID_EFFORTS.has(effort)) {
    slug = `${slug}-${effort}`;
  }
  return slug;
}

function normalizeAgyModel(modelField) {
  if (typeof modelField === 'string') {
    const raw = cleanSingleLine(modelField);
    if (!raw) {
      return { displayName: '', modelId: '', effort: '', family: '', provider: '', is3p: false };
    }
    const modelId = slugifyModelLabel(raw, '');
    const family = inferModelFamily(modelId, raw);
    return {
      displayName: raw,
      modelId,
      effort: '',
      family,
      provider: familyToProvider(family),
      is3p: isThirdPartyModel(modelId, raw),
    };
  }

  if (!modelField || typeof modelField !== 'object' || Array.isArray(modelField)) {
    return { displayName: '', modelId: '', effort: '', family: '', provider: '', is3p: false };
  }

  const rawId = cleanSingleLine(modelField.id);
  const rawDisplay = cleanSingleLine(modelField.display_name || modelField.displayName);
  const effort = cleanSingleLine(modelField.effort).toLowerCase();
  const displayName = rawDisplay || rawId;

  const modelId = (rawId && CANONICAL_SLUG_RE.test(rawId.toLowerCase()) && !rawId.includes(' '))
    ? slugifyModelLabel(rawId, effort)
    : slugifyModelLabel(rawId || rawDisplay, effort);

  const family = inferModelFamily(modelId, displayName);
  const explicitProvider = cleanSingleLine(modelField.provider).toLowerCase();

  return {
    displayName,
    modelId,
    effort,
    family,
    provider: explicitProvider || familyToProvider(family),
    is3p: isThirdPartyModel(modelId, displayName),
  };
}

// ── Quota -> hud-engine session.rateLimits ───────────────────────────────────
function parseAgyQuota(quota) {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return null;
  const parsed = {};
  let validCount = 0;

  for (const bucketKey of QUOTA_BUCKET_KEYS) {
    const bucket = quota[bucketKey];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const rem = bucket.remaining_fraction;
    if (typeof rem !== 'number' || !Number.isFinite(rem)) continue;

    const usedPct = clampPct(100 * (1 - rem));
    const resetTime = cleanSingleLine(bucket.reset_time) || null;
    const resetInSeconds = finiteNonNegative(bucket.reset_in_seconds);

    parsed[bucketKey] = {
      usedPct,
      remainingFraction: rem,
      resetTime,
      resetInSeconds,
    };
    validCount += 1;
  }

  return validCount > 0 ? parsed : null;
}

function mapAgyQuotaToRateLimits(quota, modelOrSlug) {
  const parsed = parseAgyQuota(quota);
  if (!parsed) return null;

  const is3p = (modelOrSlug && typeof modelOrSlug === 'object' && !Array.isArray(modelOrSlug))
    ? (typeof modelOrSlug.is3p === 'boolean'
        ? modelOrSlug.is3p
        : isThirdPartyModel(
            modelOrSlug.modelId || modelOrSlug.id,
            modelOrSlug.displayName || modelOrSlug.display_name,
          ))
    : isThirdPartyModel(modelOrSlug);
  const fiveBucket = parsed[is3p ? '3p-5h' : 'gemini-5h'] || null;
  const weekBucket = parsed[is3p ? '3p-weekly' : 'gemini-weekly'] || null;
  if (!fiveBucket && !weekBucket) return null;

  return {
    fiveHour: fiveBucket ? fiveBucket.usedPct : null,
    sevenDay: weekBucket ? weekBucket.usedPct : null,
    fiveHourResetsAt: fiveBucket ? fiveBucket.resetTime : null,
    sevenDayResetsAt: weekBucket ? weekBucket.resetTime : null,
  };
}

// ── Workspace & context-window helpers ───────────────────────────────────────
function resolveWorkspaceDir(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  if (p.workspace && typeof p.workspace === 'object' && !Array.isArray(p.workspace)) {
    const currentDir = cleanSingleLine(p.workspace.current_dir);
    if (currentDir) return currentDir;
    const projectDir = cleanSingleLine(p.workspace.project_dir);
    if (projectDir) return projectDir;
  }
  if (typeof p.workspace === 'string') {
    const ws = cleanSingleLine(p.workspace);
    if (ws) return ws;
  }
  if (typeof p.cwd === 'string') {
    const cwd = cleanSingleLine(p.cwd);
    if (cwd) return cwd;
  }
  return PROJECT_ROOT;
}

function formatContextWindowLabel(windowSize) {
  const size = finiteNonNegative(windowSize);
  if (size === null || size <= 0) return '';
  if (size >= 900000) return `of ${Math.max(1, Math.round(size / 1000000))}M`;
  if (size >= 1000) return `of ${Math.round(size / 1000)}K`;
  return `of ${Math.round(size)}`;
}

// ── stdin read (Windows-safe synchronous) ────────────────────────────────────
function readStdinSync() {
  try {
    if (process.stdin.isTTY) return {};
    const buf = fs.readFileSync(0); // fd 0 = stdin
    if (!buf || !buf.length) return {};
    const parsed = JSON.parse(buf.toString('utf8').trim());
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch {
    return {};
  }
}

// ── Antigravity payload -> hud-engine rawState ───────────────────────────────
function buildRawState(payload) {
  const clean = sanitizeAgyPayload(payload);
  const workspaceDir = resolveWorkspaceDir(clean);

  // CRITICAL: Do NOT pass `options.harnessStdin` to `loadSurfaceState`.
  // Passing `harnessStdin` triggers `mergeHarnessStdin` (`hud-data-loader.cjs:1137-1148`),
  // which writes back `_runs/os/session-meta.json` whenever the model differs from Claude's.
  const rawState = loadSurfaceState({
    projectRoot: workspaceDir,
    context: { trigger: 'gemini', event: null, zone: null },
  });

  // Terminal width (clamped inside buildCanonicalState to MAX_BASH_COLS=79 in strip mode).
  const termWidth = finiteNonNegative(clean.terminal_width);
  if (termWidth !== null && termWidth > 0) {
    rawState.terminal = Object.assign({}, rawState.terminal, { cols: termWidth });
  }

  rawState.session = Object.assign({}, rawState.session);

  // Agent CLI identity: 'gemini' only when product === 'gemini', else 'agy'.
  const product = cleanSingleLine(clean.product);
  const agentCli = product.toLowerCase() === 'gemini' ? 'gemini' : 'agy';
  rawState.session.agentCli = agentCli;
  if (product) rawState.session.product = product;

  // Model & effort mapping (live object { id, display_name, effort } or legacy string).
  const normalizedModel = normalizeAgyModel(clean.model);
  if (normalizedModel.displayName || normalizedModel.modelId) {
    rawState.session.model = normalizedModel.displayName || normalizedModel.modelId;
    rawState.session.modelId = normalizedModel.modelId;
    rawState.session.agentModel = normalizedModel.modelId || normalizedModel.displayName;
    if (normalizedModel.provider) rawState.session.modelProvider = normalizedModel.provider;
  }
  if (normalizedModel.effort) {
    rawState.session.effortLevel = normalizedModel.effort;
  }

  // Context window mapping (live `context_window` or legacy `context_usage` fallback).
  if (clean.context_window && typeof clean.context_window === 'object' && !Array.isArray(clean.context_window)) {
    const cw = clean.context_window;
    const windowSize = finiteNonNegative(cw.context_window_size) ?? finiteNonNegative(cw.total_tokens);
    const usedPctRaw = finiteNonNegative(cw.used_percentage);
    const remainingPctRaw = finiteNonNegative(cw.remaining_percentage);
    const totalInputTokens = finiteNonNegative(cw.total_input_tokens);
    const totalOutputTokens = finiteNonNegative(cw.total_output_tokens);
    const usage = (cw.current_usage && typeof cw.current_usage === 'object' && !Array.isArray(cw.current_usage))
      ? cw.current_usage
      : null;
    const usageInput = usage ? finiteNonNegative(usage.input_tokens) : null;
    const usageOutput = usage ? finiteNonNegative(usage.output_tokens) : null;
    const usageCacheCreate = usage ? finiteNonNegative(usage.cache_creation_input_tokens) : null;
    const usageCacheRead = usage ? finiteNonNegative(usage.cache_read_input_tokens) : null;
    const hasUsageTokens = [usageInput, usageCacheCreate, usageCacheRead].some((n) => n !== null);
    const residentTokens = hasUsageTokens
      ? (usageInput || 0) + (usageCacheCreate || 0) + (usageCacheRead || 0)
      : null;

    let derivedPct = null;
    if (usedPctRaw !== null) {
      derivedPct = clampPct(usedPctRaw);
    } else if (remainingPctRaw !== null && remainingPctRaw <= 100) {
      derivedPct = clampPct(100 - remainingPctRaw);
    } else if (residentTokens !== null && windowSize !== null && windowSize > 0) {
      derivedPct = clampPct((residentTokens / windowSize) * 100);
    }

    if (derivedPct !== null) {
      rawState.session.contextPct = derivedPct;
      rawState.session.contextLabel = '';
    }

    if (totalInputTokens !== null) rawState.session.inputTokens = totalInputTokens;
    else if (usageInput !== null) rawState.session.inputTokens = usageInput;

    if (totalOutputTokens !== null) rawState.session.outputTokens = totalOutputTokens;
    else if (usageOutput !== null) rawState.session.outputTokens = usageOutput;

    if (usageCacheCreate !== null) rawState.session.cacheCreationTokens = usageCacheCreate;
    if (usageCacheRead !== null) rawState.session.cacheReadTokens = usageCacheRead;

    if (residentTokens !== null) {
      rawState.session.contextTokens = residentTokens;
      rawState.session.contextTokensApprox = false;
    } else if (usedPctRaw !== null && windowSize !== null && windowSize > 0) {
      rawState.session.contextTokens = Math.round((usedPctRaw * windowSize) / 100);
      rawState.session.contextTokensApprox = true;
    }

    if (windowSize !== null && windowSize > 0) {
      rawState.session.contextWindowSize = windowSize;
      rawState.session.contextLabel = formatContextWindowLabel(windowSize);
    }

    const explicitRemaining = (typeof cw.remaining_tokens === 'number' && Number.isFinite(cw.remaining_tokens))
      ? Math.max(0, cw.remaining_tokens)
      : null;
    if (explicitRemaining !== null) {
      rawState.session.remainingTokens = explicitRemaining;
    } else if (windowSize !== null && windowSize > 0) {
      if (remainingPctRaw !== null && remainingPctRaw <= 100) {
        rawState.session.remainingTokens = Math.max(0, Math.round((windowSize * remainingPctRaw) / 100));
      } else if (usedPctRaw !== null && usedPctRaw <= 100) {
        rawState.session.remainingTokens = Math.max(0, Math.round((windowSize * (100 - usedPctRaw)) / 100));
      } else if (residentTokens !== null) {
        rawState.session.remainingTokens = Math.max(0, windowSize - residentTokens);
      }
    }
  } else if (typeof clean.context_usage === 'number' && Number.isFinite(clean.context_usage) && clean.context_usage >= 0) {
    // Legacy fraction (0.42 -> 42%) or percent (12 -> 12%) fallback.
    const rawUsage = clean.context_usage;
    rawState.session.contextPct = clampPct(rawUsage <= 1 ? rawUsage * 100 : rawUsage);
    rawState.session.contextLabel = '';
  }

  rawState.session.exceeds200k = clean.exceeds_200k_tokens === true;

  // Quota -> rawState.session.rateLimits + rawState.session.agyQuota.
  // Absent quota (startup ticks 1-3) leaves rateLimits untouched (never invents fake 0%).
  const parsedQuota = parseAgyQuota(clean.quota);
  if (parsedQuota) {
    rawState.session.agyQuota = parsedQuota;
    const rateLimits = mapAgyQuotaToRateLimits(clean.quota, normalizedModel);
    if (rateLimits) {
      rawState.session.rateLimits = rateLimits;
    }
  }

  // Session / conversation IDs & runtime metadata.
  const sessionId = cleanSingleLine(clean.session_id) || cleanSingleLine(clean.conversation_id);
  if (sessionId) rawState.session.id = sessionId;
  const conversationId = cleanSingleLine(clean.conversation_id);
  if (conversationId) rawState.session.conversationId = conversationId;

  const version = cleanSingleLine(clean.version);
  if (version) rawState.session.harnessVersion = version;

  const cycleMode = cleanSingleLine(clean.cycle_mode);
  if (cycleMode) rawState.session.cycleMode = cycleMode;

  if (clean.sandbox && typeof clean.sandbox === 'object' && typeof clean.sandbox.enabled === 'boolean') {
    rawState.session.sandboxEnabled = clean.sandbox.enabled;
  }

  if (clean.workspace && typeof clean.workspace === 'object' && typeof clean.workspace.name === 'string') {
    const wsName = cleanSingleLine(clean.workspace.name);
    if (wsName) rawState.session.workspace = wsName;
  }

  // VCS / git branch: renderStrip reads state.git.branch (not session.branch).
  const vcsObj = (clean.vcs && typeof clean.vcs === 'object' && !Array.isArray(clean.vcs)) ? clean.vcs : null;
  const branch = cleanSingleLine(vcsObj && vcsObj.branch) || cleanSingleLine(clean.git_branch);
  const vcsType = cleanSingleLine(vcsObj && vcsObj.type);
  if (branch || vcsType) {
    rawState.git = Object.assign({}, rawState.git || {});
    if (branch) {
      rawState.git.branch = branch;
      rawState.session.branch = branch;
    }
    if (vcsType) {
      rawState.git.vcsType = vcsType;
      rawState.session.vcsType = vcsType;
    }
  }

  // Agent state & HUD context zone trigger.
  const rawAgentState = cleanSingleLine(clean.agent_state).toLowerCase();
  const agentState = VALID_AGENT_STATES.has(rawAgentState) ? rawAgentState : '';
  if (agentState) {
    rawState.session.agentState = agentState;
  }
  rawState.context = Object.assign({}, rawState.context, {
    trigger: 'gemini-statusline',
    event: null,
  });
  if (agentState) {
    rawState.context.agentState = agentState;
  }

  return rawState;
}

// ── Main render ───────────────────────────────────────────────────────────────
function adaptAndRender(payload) {
  const rawState = buildRawState(payload);
  const rendered = renderSurface({ rawState, mode: 'strip' }).output;
  return String(rendered || '').replace(/[\r\n]+/g, ' ');
}

// ── Entry point ───────────────────────────────────────────────────────────────
if (require.main === module) {
  try {
    const payload = readStdinSync();
    const line = adaptAndRender(payload);
    process.stdout.write(line + '\n');
    process.exit(0);
  } catch {
    // Fail-safe: never break the operator's statusline.
    const ts = new Date().toISOString().slice(11, 19);
    process.stdout.write(`[▅ ▄] agy · hud err ${ts}\n`);
    process.exit(0);
  }
}

module.exports = {
  KNOWN_AGY_DISPLAY_TO_SLUG,
  adaptAndRender,
  buildRawState,
  readStdinSync,
  sanitizeAgyPayload,
  normalizeAgyModel,
  parseAgyQuota,
  mapAgyQuotaToRateLimits,
  isThirdPartyModel,
  resolveWorkspaceDir,
  formatContextWindowLabel,
  usesSurfaceHost: true,
};
