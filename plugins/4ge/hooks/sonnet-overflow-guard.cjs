#!/usr/bin/env node
// sonnet-overflow-guard.cjs — PreToolUse hook on Agent + Workflow.
//
// Advises on the old "Prompt is too long" / invalid_request overflow class: a Sonnet agent
// tasked with output-heavy research (web/memory fetches, multi-source comb) WITHOUT
// disk-first/bounded discipline accumulates raw fetched content in its window.
// Failure class: feedback_agent-output-overflow, seen on the 200K Sonnet tier.
//
// WARN ONLY, as the project copy has been since 2026-11-26. The deny rested on a 200K
// Sonnet window; Sonnet 5.5 has a 1M window, the same as the Opus tier the old fix text
// sent work to. Disk-first discipline still keeps the window lean, so the guard keeps
// naming it.
//
// Surfaces covered:
//   - Agent tool: tool_input.model === 'sonnet' + tool_input.prompt
//   - Workflow tool: a model:'sonnet' literal inside tool_input.script (where it bit us in
//     agent(..., {model:'sonnet'}) probes doing WebFetch/comb). A hook cannot see a
//     workflow's internal per-agent spawns, but scanning the submitted script text is enough.
//
// Tiered: ADVISE on the clear combo (sonnet + heavy + no discipline); NOTE the soft combo
// (sonnet + heavy + discipline present). Neither blocks. ALLOW_SONNET_HEAVY=1 swaps the
// advisory for a one-line bypass note.
//
// Dual-use: pure check(input) + standalone stdin entry (mirrors agent-mode-required.cjs).
// Fail-open on bad JSON / timeout. No deps. <100ms.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isProjectManaged } = require('./os-guard.cjs');

const HEAVY = /\bWebFetch\b|\bWebSearch\b|web[-\s]?research|\bcomb(?:ing|s|ed)?\b|multi[-\s]?source|research[\s\S]{0,80}\b(?:all|every|comprehensive|exhaustive|deep|full|each)\b|\bfetch(?:es|ing)?\b[\s\S]{0,60}\bpages?\b|memory[_-]?search[\s\S]{0,40}\b(?:all|every|many|comb)\b/i;
const DISCIPLINE_A = /disk[-\s]?first|do(?:n['’]?t| not)\s+(?:paste|hoard|dump|carry|accumulate)|_runs\//i;
const DISCIPLINE_B = /\bbounded\b|summari[sz]e[\s\S]{0,40}discard|\bdistilled\b|reportPath|\blimit\b\s*[<:=]|cap(?:ped)?\s+(?:web)?fetch|<=\s*\d+\s+sources|return only/i;
const SONNET_LITERAL = /model\s*[:=]\s*['"]sonnet['"]/i;

function isDisciplined(text) {
  return DISCIPLINE_A.test(text) || DISCIPLINE_B.test(text);
}

function readEnvFlag() {
  // Read the override flag without an enumeration primitive.
  return (process.env && process.env.ALLOW_SONNET_HEAVY) === '1';
}

function audit(entry) {
  try {
    const dir = path.join(process.cwd(), '_runs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'sonnet-overflow-guard.jsonl'), JSON.stringify(entry) + '\n');
  } catch (_) { /* fail-safe: never block on an audit error */ }
}

function advisoryMsg(tool) {
  return [
    '[sonnet-overflow-guard] ADVISORY (allowed): Sonnet + output-heavy research without disk-first/bounded discipline.',
    '',
    'Detected in this ' + tool + " dispatch: model 'sonnet' + heavy-research markers, no disk-first/bounded discipline.",
    'Sonnet 5.5 has a 1M window, so this no longer blocks; raw fetched content still fills it.',
    'Keep it lean: write detail to _runs/, return only distilled findings, cap fetches',
    '(e.g. "<=6 sources, summarize then discard").',
    '',
  ].join('\n');
}

function warnMsg(tool) {
  return '[sonnet-overflow-guard] NOTE (' + tool + '): sonnet + output-heavy markers detected; '
    + 'discipline present so allowed. Verify the disk-first/bounded discipline actually caps context, '
    + 'or use opus for headroom.\n';
}

/**
 * Pure check. Returns { deny, warn?, advisory?, stderrWarn? }; deny is always false.
 * warn=true -> allow + stderr note (exit 0). advisory=true marks the undisciplined combo
 * (audited as 'advise'; it was the deny before the warn-only change).
 */
function check(input) {
  if (!input) return { deny: false };
  const tool = input.tool_name;
  if (tool !== 'Agent' && tool !== 'Workflow') return { deny: false };
  const ti = input.tool_input || {};

  let targetSonnet;
  let text;
  if (tool === 'Agent') {
    targetSonnet = ti.model === 'sonnet';
    text = String(ti.prompt || '');
  } else {
    text = String(ti.script || '');
    targetSonnet = SONNET_LITERAL.test(text);
  }

  if (!targetSonnet || !HEAVY.test(text)) return { deny: false };

  if (isDisciplined(text)) {
    return { deny: false, warn: true, stderrWarn: warnMsg(tool) };
  }
  if (readEnvFlag()) {
    return { deny: false, warn: true, stderrWarn: '[sonnet-overflow-guard] ALLOW_SONNET_HEAVY=1 - overflow guard bypassed for this ' + tool + ' dispatch.\n' };
  }
  return { deny: false, warn: true, advisory: true, stderrWarn: advisoryMsg(tool) };
}

module.exports = { check };

if (require.main === module) {
  const chunks = [];
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    let input;
    try { input = JSON.parse(chunks.join('')); }
    catch (_e) { process.exit(0); }
    // Precedence guard (os-guard.cjs): when the project wires its own
    // sonnet-overflow-guard via .claude/settings.json, that copy is
    // authoritative — exit so the two copies never both write a note or an
    // audit line for one spawn. stdin is fully drained here ('end' fired),
    // so no pipe-hold zombie.
    if (input && isProjectManaged(input.cwd, 'sonnet-overflow-guard')) process.exit(0);
    const v = check(input);
    if (v && v.warn) {
      audit({ ts: new Date().toISOString(), tool: input.tool_name, decision: v.advisory ? 'advise' : 'warn' });
      if (v.stderrWarn) process.stderr.write(v.stderrWarn);
    }
    process.exit(0);
  });
  setTimeout(() => { process.stderr.write('sonnet-overflow-guard: stdin timeout\n'); process.exit(0); }, 5000);
}
