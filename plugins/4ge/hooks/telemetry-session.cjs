#!/usr/bin/env node
'use strict';

/**
 * Telemetry session hook — wired to both SessionStart and Stop events.
 *
 * Stop fires after every turn. The first interval starts at SessionStart;
 * subsequent intervals begin at the preceding Stop, not at session origin.
 */

if (require.main === module) {
  (async () => {
    const { readStdinJson } = require('./hook-utils.cjs');
    const path = require('path');
    const fs = require('fs');
    const os = require('os');

    // Resolve plugin lib/ via CLAUDE_PLUGIN_ROOT so requires survive PLUGIN_DATA migration
    const _pluginRoot = process.env.CLAUDE_PLUGIN_DATA || process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..');
    const { createSessionEntry, finalizeSession } = require(path.join(_pluginRoot, 'lib', 'telemetry-collector.cjs'));

    const data = await readStdinJson();
    const cwd = data?.cwd || process.cwd();
    const sessionId = data?.session_id;
    if (typeof sessionId !== 'string' || !sessionId || /[/\\]/.test(sessionId)) return;
    const tmpPath = path.join(os.tmpdir(), `4ge-telemetry-${sessionId}.json`);
    const event = data.hook_event_name;
    if (event === 'SessionStart' || (!event && !fs.existsSync(tmpPath))) {
      fs.writeFileSync(tmpPath, JSON.stringify(createSessionEntry(sessionId, cwd)));
      return;
    }
    if (event && event !== 'Stop') return;

    const marker = JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
    if (marker.session_id !== sessionId) return;
    const entry = createSessionEntry(sessionId, marker.cwd || cwd);
    entry.started_at = marker.ended_at || marker.started_at;
    const start = Date.parse(entry.started_at);
    const end = Date.now();
    if (!Number.isFinite(start) || start > end) return;

    // Only parse candidate lines and never carry totals across intervals.
    function* intervalRows(file) {
      try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line.includes(sessionId)) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          const ts = Date.parse(row?.ts);
          if (ts >= start && ts <= end) yield row;
        }
      } catch { /* missing or unreadable source — best effort */ }
    }
    const runs = path.join(entry.cwd, '_runs');
    const agents = new Set();
    for (const row of intervalRows(path.join(runs, 'subagent-spawns.jsonl'))) {
      if (row.session === sessionId && row.agent) agents.add(row.agent);
    }
    entry.agents_spawned = [...agents];
    for (const row of intervalRows(path.join(runs, 'os', 'resource-ledger.jsonl'))) {
      if (row.sid !== sessionId || row.event !== 'tool') continue;
      const tool = row.tool || '(unknown)';
      entry.tools_used[tool] = (entry.tools_used[tool] || 0) + 1;
    }

    finalizeSession(entry);
    fs.writeFileSync(tmpPath, JSON.stringify(entry));
    process.exit(0);
  })().catch(() => process.exit(0));
}
