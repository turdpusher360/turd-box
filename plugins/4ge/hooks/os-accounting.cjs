#!/usr/bin/env node
/**
 * PostToolUse Hook: os-accounting — Plugin Hook (4ge) [D3 port]
 *
 * Three-tier accounting for the Agentic OS cost-tracking capability.
 * - Tier 1: Heuristic token estimation for all tools
 * - Tier 2: Real data extraction for completed Agent tool calls
 * - Heartbeat per-agent file writes
 * - Leak pattern detection (redundant_read, failed_tool, scatter_search, wrong_tool, oversized_result)
 *
 * Writes to: _runs/os/resource-ledger.jsonl, _runs/os/heartbeats/{aid}.json,
 *            _runs/os/agent-state-{aid}.json, _runs/os/agent-summary-{aid}.json
 *
 * Gate: cost-tracking (lib/os/config/gates.json)
 * Exit: 0 always (PostToolUse is warn-only)
 *
 * PERF: Gate check runs once per process; the redactor loads only when needed.
 *       Target: <100ms per invocation.
 */
'use strict';

// --- Module-scope requires (P0 #3: hoisted for performance) ---
const fs = require('fs');
const path = require('path');
const { readStdinJson, deriveNextHandoffNumber } = require('./hook-utils.cjs');
// [D3] Plugin-managed OS resolution + collision guard.
const { isProjectManaged, resolveOsRoot } = require('./os-guard.cjs');

// --- Utility functions (exported for testing via require) ---

function safeNum(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : -1;
}

function sanitizeAgentId(aid) {
  const id = typeof aid === 'string' ? aid : '';
  return (id || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function classifyCaller(input) {
  const id = input.agent_id;
  if (id == null || id === '') {
    return { type: 'main', id: 'main', name: 'lead' };
  }
  if (typeof id !== 'string') return null;
  const agentType = typeof input.agent_type === 'string' ? input.agent_type : '';
  if (agentType === 'in_process_teammate') {
    return { type: 'teammate', id, name: id };
  }
  return { type: 'subagent', id, name: agentType || 'unknown' };
}

function stringLength(value) {
  return typeof value === 'string' ? value.length : 0;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function serverToolCounters(value) {
  if (!isRecord(value)) return null;
  const counters = Object.entries(value)
    .filter(([name, count]) => /^[a-z0-9_]{1,64}$/i.test(name)
      && (count === null || Number.isFinite(count))
      && storedText(name, 64) === name);
  return Object.fromEntries(counters);
}

function estimateTokens(toolName, toolInput, toolResponse) {
  if (toolName === 'Read') {
    if (typeof toolResponse === 'string') {
      if (toolResponse.includes('This exact Read was already made earlier')) {
        return { est_tokens: 0, cache_hit: true };
      }
      return { est_tokens: Math.ceil(toolResponse.length / 4), cache_hit: false };
    }
    return { est_tokens: 500, cache_hit: false };
  }
  if (toolName === 'Edit') {
    const oldLen = stringLength(toolInput && toolInput.old_string);
    const newLen = stringLength(toolInput && toolInput.new_string);
    return { est_tokens: Math.ceil((oldLen + newLen) / 4), cache_hit: false };
  }
  if (toolName === 'Write') {
    return { est_tokens: Math.ceil(stringLength(toolInput && toolInput.content) / 4), cache_hit: false };
  }
  if (toolName === 'Bash') {
    const cmdLen = stringLength(toolInput && toolInput.command);
    const resLen = typeof toolResponse === 'string' ? Math.min(toolResponse.length, 50000) : 0;
    return { est_tokens: Math.ceil((cmdLen + resLen) / 4), cache_hit: false };
  }
  if (toolName === 'Grep' || toolName === 'Glob') {
    return { est_tokens: 500, cache_hit: false };
  }
  if (toolName === 'Agent') {
    return { est_tokens: 15000, cache_hit: false };
  }
  return { est_tokens: 200, cache_hit: false };
}

function detectWrongTool(command) {
  if (!command) return null;
  const segments = command.split(/\s*[|;&]+\s*/);
  const WRONG_TOOLS = /^(cat|grep|head|tail|sed|awk|echo)$/;
  for (const seg of segments) {
    const firstToken = seg.trim().split(/\s+/)[0];
    if (WRONG_TOOLS.test(firstToken)) return firstToken;
  }
  return null;
}

// Export utilities for unit testing (must be before gate check which may return early)
if (typeof module !== 'undefined') {
  module.exports = { classifyCaller, safeNum, sanitizeAgentId, estimateTokens, detectWrongTool };
}

// --- Module-scope gate check (evaluated once per process) ---
// Precedence guard: when the project wires its own os-accounting, the
// project-managed hook is authoritative — exit to avoid double-counted
// ledger entries (collision design).
const _osRoot = isProjectManaged(process.cwd(), 'os-accounting') ? null : resolveOsRoot(process.cwd());
let costEnabled = false;
try {
  if (_osRoot) {
    const _osLib = path.join(_osRoot.root, 'lib', 'os');
    const { createFeatureGates } = require(path.join(_osLib, 'kernel', 'feature-gates.cjs'));
    const gates = createFeatureGates(path.join(_osLib, 'config', 'gates.json'));
    costEnabled = gates.isEnabled('cost-tracking');
  }
} catch { /* gates unavailable — disabled */ }

if (!costEnabled) {
  // Drain stdin before exiting to prevent pipe-hold zombie processes on Windows
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
  return;
}

// --- JSONL rotation ---
const { appendJsonl } = require(require('path').join(_osRoot.root, 'lib', 'os', 'jsonl-rotate.cjs'));
// Upstream fix carried over: LEDGER_OPTS was referenced at the appendJsonl call
// sites below but never defined -> every ledger append threw ReferenceError
// (swallowed by best-effort try/catch), so resource-ledger.jsonl silently stopped
// recording tool events. Restored with jsonl-rotate's defaults (10k entries / 5 MB / 3 rotated).
const LEDGER_OPTS = { maxEntries: 10000, maxBytes: 5 * 1024 * 1024, maxRotated: 3 };

// --- Stored text redaction ---
// Redact before cutting text for the state, ledger, or Agent summary. The
// plugin's lib/ folder is beside hooks/ in source and in plugin data.
// If redaction fails, return a marker instead of the raw value.
const REDACTOR_UNAVAILABLE = '[redactor-unavailable]';
// Redact past the tracking limit so distinct long paths don't share a clipped key.
const PATH_REDACTION_LIMIT = 4096;
const MAX_TRACKED_PATH_LENGTH = 200;
let redactBounded;

function storedText(value, max) {
  if (redactBounded === undefined) {
    try {
      ({ redactBounded = null } = require(path.join(__dirname, '..', 'lib', 'redact-text.cjs')));
    } catch {
      redactBounded = null;
    }
  }
  if (typeof redactBounded !== 'function') return REDACTOR_UNAVAILABLE;
  try { return redactBounded(value, max); } catch { return REDACTOR_UNAVAILABLE; }
}

function pathForTracking(value) {
  // Reject oversized input before the redactor can shorten it to a shared prefix.
  if (value.length > PATH_REDACTION_LIMIT) return null;
  const redacted = storedText(value, PATH_REDACTION_LIMIT);
  if (redacted && redacted !== REDACTOR_UNAVAILABLE && redacted.length <= MAX_TRACKED_PATH_LENGTH) {
    return redacted;
  }
  return null;
}

// --- Main hook logic ---

async function main() {
  const payload = await readStdinJson();
  const input = isRecord(payload) ? payload : {};

  const toolName = typeof input.tool_name === 'string' ? input.tool_name : '';
  const toolInput = input.tool_input || {};
  const toolResponse = input.tool_response;
  const durationMs = safeNum(input.duration_ms);
  const caller = classifyCaller(input);
  if (!caller) return;
  const aid = sanitizeAgentId(caller.id);
  const sid = typeof input.session_id === 'string' ? input.session_id : '';
  // One timestamp per invocation — every write site below shares it.
  const nowIso = new Date().toISOString();

  const stateDir = path.join(process.cwd(), '_runs', 'os');
  const ledgerPath = path.join(stateDir, 'resource-ledger.jsonl');
  const heartbeatDir = path.join(stateDir, 'heartbeats');
  const agentStatePath = path.join(stateDir, `agent-state-${aid}.json`);

  try { fs.mkdirSync(heartbeatDir, { recursive: true }); } catch { /* exists */ }

  // --- Tier 1: Heuristic accounting ---
  const isSuccess = input.isError !== true && input.success !== false &&
    !(typeof toolResponse === 'string' && /^(Error:|TypeError:|ReferenceError:|SyntaxError:|AssertionError:)/m.test(toolResponse));
  const isFileOp = ['Read', 'Edit', 'Write'].includes(toolName);
  const tokenEst = estimateTokens(toolName, toolInput, toolResponse);
  const leaks = [];

  // --- Leak detection ---
  let agentState = { reads: {}, recent_searches: [], failed_count: 0 };
  try {
    const saved = JSON.parse(fs.readFileSync(agentStatePath, 'utf8'));
    if (isRecord(saved)) {
      agentState = { reads: saved.reads, recent_searches: saved.recent_searches, failed_count: saved.failed_count };
    }
  } catch { /* first call or missing */ }

  // (P0 #5) Cap agentState.reads to prevent unbounded growth + re-serialization cost
  if (!isRecord(agentState.reads) || Object.keys(agentState.reads).length > 200
    || !Object.values(agentState.reads).every(Number.isFinite)) {
    agentState.reads = {};
  }
  agentState.recent_searches = Array.isArray(agentState.recent_searches)
    ? agentState.recent_searches
      .filter(s => isRecord(s) && typeof s.ts === 'string' && typeof s.tool === 'string'
        && typeof s.dir === 'string' && typeof s.pattern === 'string')
      .map(({ pattern, tool, ts, dir }) => ({ pattern, tool, ts, dir }))
    : [];
  if (!Number.isFinite(agentState.failed_count)) agentState.failed_count = 0;

  // redundant_read
  if (toolName === 'Read' && typeof toolInput.file_path === 'string' && toolInput.file_path) {
    const fp = pathForTracking(toolInput.file_path);
    if (fp !== null) {
      agentState.reads[fp] = (agentState.reads[fp] || 0) + 1;
      if (agentState.reads[fp] >= 2) {
        leaks.push({ pattern: 'redundant_read', detail: `${fp} read ${agentState.reads[fp]}x` });
      }
    }
  }

  // failed_tool (P1 #9: threshold >= 3 to reduce noise)
  if (!isSuccess) {
    agentState.failed_count = (agentState.failed_count || 0) + 1;
    if (agentState.failed_count >= 3) {
      const snippet = typeof toolResponse === 'string' ? storedText(toolResponse, 100) : '';
      leaks.push({ pattern: 'failed_tool', detail: `${toolName}: ${snippet}` });
    }
  } else {
    agentState.failed_count = 0;
  }

  // scatter_search
  if (toolName === 'Grep' || toolName === 'Glob') {
    const now = Date.now();
    agentState.recent_searches = agentState.recent_searches.filter(
      s => now - new Date(s.ts).getTime() < 30000
    );

    // A path or directory that is not a string reads as absent, so no conversion can throw here.
    const searchPath = (typeof toolInput.path === 'string' && toolInput.path)
      || (typeof toolInput.directory === 'string' && toolInput.directory) || '.';
    const searchDir = pathForTracking(searchPath);
    if (searchDir !== null) {
      const pattern = typeof toolInput.pattern === 'string' ? toolInput.pattern : '';
      agentState.recent_searches.push({ pattern: storedText(pattern, 200), tool: toolName, ts: nowIso, dir: searchDir });
      const sameDirSearches = agentState.recent_searches.filter(s => s.dir === searchDir);
      if (sameDirSearches.length >= 3) {
        leaks.push({ pattern: 'scatter_search', detail: `${sameDirSearches.length} searches in ${searchDir} within 30s` });
      }
    }
  }

  // wrong_tool
  if (toolName === 'Bash') {
    const wrongCmd = detectWrongTool(typeof toolInput.command === 'string' ? toolInput.command : '');
    if (wrongCmd) {
      leaks.push({ pattern: 'wrong_tool', detail: `Used Bash(${wrongCmd}) instead of dedicated tool` });
    }
  }

  // oversized_result
  if (typeof toolResponse === 'string' && toolResponse.length > 50000) {
    leaks.push({ pattern: 'oversized_result', detail: `${toolResponse.length} chars` });
  }

  // Write agent state
  try { fs.writeFileSync(agentStatePath, JSON.stringify(agentState)); } catch { /* best-effort */ }

  // --- Write tool event to ledger ---
  const toolEvent = {
    ts: nowIso, sid, aid: caller.id, caller: caller.type, name: caller.name,
    event: 'tool', tool: toolName, success: isSuccess, file_op: isFileOp,
    est_tokens: tokenEst.est_tokens, leaks: leaks.map(l => l.pattern),
  };
  if (tokenEst.cache_hit) toolEvent.cache_hit = true;
  if (durationMs >= 0) toolEvent.duration_ms = durationMs;

  try { appendJsonl(ledgerPath, toolEvent, LEDGER_OPTS); } catch { /* best-effort */ }

  // Write standalone leak events
  for (const leak of leaks) {
    try {
      appendJsonl(ledgerPath, {
        ts: toolEvent.ts, sid, aid: caller.id, caller: caller.type, name: caller.name,
        event: 'leak', tool: toolName, pattern: leak.pattern, detail: leak.detail,
      }, LEDGER_OPTS);
    } catch { /* best-effort */ }
  }

  // --- Tier 2: Agent tool extraction ---
  if (toolName === 'Agent' && toolResponse && typeof toolResponse === 'object' && toolResponse.status === 'completed') {
    const model = toolInput.model;
    const serviceTier = toolResponse.usage && toolResponse.usage.service_tier;
    const agentSummary = {
      ts: nowIso, sid, aid: caller.id, caller: caller.type, name: caller.name,
      event: 'agent_summary',
      totalTokens: safeNum(toolResponse.totalTokens),
      totalToolUseCount: safeNum(toolResponse.totalToolUseCount),
      totalDurationMs: safeNum(toolResponse.totalDurationMs),
      model: typeof model === 'string' && model ? storedText(model, 64) : 'unknown',
      usage: {
        input_tokens: safeNum(toolResponse.usage && toolResponse.usage.input_tokens),
        output_tokens: safeNum(toolResponse.usage && toolResponse.usage.output_tokens),
        cache_creation_input_tokens: safeNum(toolResponse.usage && toolResponse.usage.cache_creation_input_tokens),
        cache_read_input_tokens: safeNum(toolResponse.usage && toolResponse.usage.cache_read_input_tokens),
        server_tool_use: serverToolCounters(toolResponse.usage && toolResponse.usage.server_tool_use),
        service_tier: typeof serviceTier === 'string' && serviceTier ? storedText(serviceTier, 64) : null,
      },
    };

    try { appendJsonl(ledgerPath, agentSummary, LEDGER_OPTS); } catch { /* best-effort */ }

    // Write per-agent summary file for O(1) lookup by os-agent-cleanup
    const responseId = typeof toolResponse.agentId === 'string' ? toolResponse.agentId : '';
    const agentId = sanitizeAgentId(responseId || caller.id);
    const summaryPath = path.join(stateDir, `agent-summary-${agentId}.json`);
    try { fs.writeFileSync(summaryPath, JSON.stringify(agentSummary)); } catch { /* best-effort */ }
  }

  // --- Heartbeat update ---
  const heartbeatPath = path.join(heartbeatDir, `${aid}.json`);
  const hbData = { caller: caller.type, name: caller.name, last_seen: nowIso, tool_count: 0, leak_count: 0 };
  try {
    const saved = JSON.parse(fs.readFileSync(heartbeatPath, 'utf8'));
    if (isRecord(saved)) {
      if (typeof saved.caller === 'string') hbData.caller = saved.caller;
      if (typeof saved.name === 'string') hbData.name = saved.name;
      if (Number.isFinite(saved.tool_count)) hbData.tool_count = saved.tool_count;
      if (Number.isFinite(saved.leak_count)) hbData.leak_count = saved.leak_count;
    }
  } catch { /* first write or missing */ }
  hbData.tool_count += 1;
  hbData.leak_count += leaks.length;
  try { fs.writeFileSync(heartbeatPath, JSON.stringify(hbData)); } catch { /* best-effort */ }

  // --- Session-level heartbeat for session-reaper.cjs ---
  try {
    // No existsSync pre-check: the read throws ENOENT when absent, which the
    // catch treats as "no registry" — one fewer stat on every call.
    const sessionRegPath = path.join(stateDir, 'session-processes.json');
    const reg = JSON.parse(fs.readFileSync(sessionRegPath, 'utf8'));
    if (isRecord(reg)) {
      reg.last_heartbeat = nowIso;
      fs.writeFileSync(sessionRegPath, JSON.stringify(reg, null, 2));
    }
  } catch { /* absent or unreadable — best-effort */ }

  // --- ZOM-PRV-002 T9: Bridge heartbeat to kernel process-registry JSONL ---
  try {
    const processTablePath = path.join(stateDir, 'kernel', 'process-table.jsonl');
    if (fs.existsSync(processTablePath)) {
      const heartbeatEvent = JSON.stringify({
        event: 'heartbeat',
        osPid: process.pid,
        ts: nowIso,
        sid,
        aid,
        callerType: caller.type,
        tool: toolName,
      });
      fs.appendFileSync(processTablePath, heartbeatEvent + '\n');
    }
  } catch { /* best-effort — never block PostToolUse */ }

  // --- HUD context writer (T19) ---
  // Main-caller gate hoisted ABOVE the workflow-file stats: only main ever
  // writes hud-context.json, so subagent/teammate calls skip the 1-3
  // existsSync probes entirely (they dominate call volume during fan-out).
  if (caller.type === 'main') {
    try {
      const ctxPath = path.join(stateDir, 'hud-context.json');
      const cwd = (typeof input.cwd === 'string' && input.cwd) || process.cwd();
      let workflow = null, phase = '', progress = '', label = 'idle';

      if (fs.existsSync(path.join(cwd, '.forge-session.json'))) {
        try {
          const forge = JSON.parse(fs.readFileSync(path.join(cwd, '.forge-session.json'), 'utf8'));
          workflow = 'forge';
          if (typeof forge.phase === 'string') phase = forge.phase;
          else if (Number.isFinite(forge.phase)) phase = String(forge.phase);
          const done = Array.isArray(forge.completed_tasks) ? forge.completed_tasks.length : 0;
          const current = Array.isArray(forge.current_phase_tasks) ? forge.current_phase_tasks.length : 0;
          const blocked = Array.isArray(forge.blocked_tasks) ? forge.blocked_tasks.length : 0;
          const total = current + done + blocked;
          progress = total ? `${done}/${total}` : '';
          label = `forge:${phase}`;
        } catch { workflow = 'forge'; label = 'forge'; }
      } else if (fs.existsSync(path.join(cwd, '.maintain-session.json'))) {
        workflow = 'maintain'; label = 'maintain';
      } else if (fs.existsSync(path.join(cwd, '.dfe-session.json'))) {
        workflow = 'dfe'; label = 'dfe';
      }

      if (workflow) {
        fs.writeFileSync(ctxPath, JSON.stringify({
          workflow, phase, progress, label,
          updated_at: nowIso
        }));
      }
    } catch { /* non-fatal */ }
  }

  // --- HUD live data layer: running counters + gated cheap health refresh ---
  try {
    const metaPath = path.join(stateDir, 'session-meta.json');
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : null;
    if (isRecord(meta)) {

      // Self-heal next_handoff_number from _runs/HANDOFF-S*.md every refresh.
      // This value is a closeout candidate, not proof that the current runtime
      // session should mint a new durable S-number.
      try {
        const derived = deriveNextHandoffNumber(process.cwd());
        if (derived > 0) {
          meta.next_handoff_number = derived;
          meta.session_number = derived; // legacy alias for HUD/readers during migration
          meta.session_number_note = 'legacy alias for next_handoff_number; compact/resume does not mint a durable S-number';
        }
      } catch { /* keep existing handoff metadata */ }

      // Running counter updates (O(1) per hook invocation)
      const estDelta = Number.isFinite(tokenEst.est_tokens) ? tokenEst.est_tokens : 0;
      meta.est_tokens_running_total = (Number.isFinite(meta.est_tokens_running_total) ? meta.est_tokens_running_total : 0) + estDelta;
      meta.tool_count_running = (Number.isFinite(meta.tool_count_running) ? meta.tool_count_running : 0) + 1;
      if (Object.hasOwn(meta, 'total_tool_ms') && !Number.isFinite(meta.total_tool_ms)) meta.total_tool_ms = 0;
      if (durationMs >= 0) meta.total_tool_ms = (meta.total_tool_ms || 0) + durationMs;
      if (meta.context_window != null && !Number.isFinite(meta.context_window)) delete meta.context_window;
      if (meta.model != null && typeof meta.model !== 'string') delete meta.model;
      const ctxWindow = meta.context_window || (/opus|fable|sonnet-5|^sonnet$/i.test(meta.model || '') ? 1000000 : 200000);
      meta.est_context_pct = Math.min(100, Math.round(
        (meta.est_tokens_running_total / ctxWindow) * 100
      ));

      // Adaptive cooldown based on current health
      if (meta.last_refresh_ms != null && !Number.isFinite(meta.last_refresh_ms)) meta.last_refresh_ms = 0;
      if (meta.consecutive_healthy != null && !Number.isFinite(meta.consecutive_healthy)) meta.consecutive_healthy = 0;
      let cooldown = 60_000; // default: all healthy (single pass)
      let anyDegraded = false;
      try {
        const healthPath = path.join(stateDir, 'health.json');
        if (fs.existsSync(healthPath)) {
          const health = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
          // Flat map -- iterate values directly, no .capabilities key
          for (const v of Object.values(health)) {
            if (v && v.ok === false) { anyDegraded = true; break; }
          }
        }
      } catch { /* treat as degraded */ anyDegraded = true; }

      if (anyDegraded) cooldown = 30_000;
      else if ((meta.consecutive_healthy || 0) >= 5) cooldown = 120_000;

      const now = Date.now();
      const lastRefresh = meta.last_refresh_ms || 0;
      if (now - lastRefresh >= cooldown) {
        meta.last_refresh_ms = now;
        // Inline (bounded) refresh. The previous setImmediate detach NEVER ran:
        // main() ends in process.exit(0), and Node does not drain the immediate
        // queue on exit — while last_refresh_ms above kept re-arming the
        // schedule. Running it inline is gated to once per cooldown (>=30s),
        // and folding the outcome into `meta` here means ONE atomic meta write
        // below instead of a second read+write+rename racing this one.
        try {
          const { refreshCheap } = require(path.join(_osRoot.root, 'lib', 'os', 'health-refresh.cjs'));
          const capDir = path.join(_osRoot.root, 'lib', 'os', 'capabilities');
          const newHealth = refreshCheap(capDir, stateDir);
          const stillDegraded = Object.values(newHealth).some(v => v && v.ok === false);
          meta.consecutive_healthy = stillDegraded ? 0 : (meta.consecutive_healthy || 0) + 1;
        } catch { /* best-effort — counters still written below */ }
      }

      // Atomic write session-meta.json
      const metaTmp = `${metaPath}.${process.pid}.tmp`;
      fs.writeFileSync(metaTmp, JSON.stringify(meta, null, 2), 'utf8');
      fs.renameSync(metaTmp, metaPath);
    }
  } catch { /* non-fatal */ }

  process.exit(0);
}

main().catch(() => process.exit(0));

