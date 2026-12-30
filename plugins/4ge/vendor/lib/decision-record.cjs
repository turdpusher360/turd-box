'use strict';

/**
 * decision-record.cjs — one reader shape for _runs/.decisions.jsonl.
 *
 * The log carries two writer schemas, and readers must accept both:
 *   legacy   {ts, decision, chose, over, reason}
 *            /decide still writes this (plugins/4ge/commands/decide.md);
 *            some archived rows spell `chose` as `chosen`.
 *   current  {ts, session, sn, type, topic, decision, why}
 *            written by leads; variants carry `rationale` instead of `why`,
 *            plus `evidence` or `id`.
 *
 * normalizeDecision() maps either schema to one internal shape so every reader
 * renders the same row the same way. A row is a decision record when it has a
 * truthy `ts` and a truthy `decision`. Rows typed `constraint` qualify too: they
 * sit in the decision log with decision text and a rationale, so they count as
 * decisions, keep `type: 'constraint'`, and readers label them. Any other type
 * value (absent, `decision`, `operator_handoff`) normalizes to `decision`.
 *
 * Copies: readers that cannot require this file (the Blueprint os-boot mirror,
 * whose installed target has no lib/, and the operator-companion plugin, whose
 * installed cache has no repo) carry the function between the markers below
 * verbatim. lib/__tests__/decision-record.test.js fails if any copy drifts.
 */

// >>> decision-record:normalizeDecision
function normalizeDecision(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!raw.ts || !raw.decision) return null;
  const text = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
  return {
    ts: text(raw.ts),
    decision: text(raw.decision),
    chose: text(raw.chose || raw.chosen),
    over: text(raw.over),
    reason: text(raw.reason),
    why: text(raw.why || raw.rationale || raw.reason),
    topic: text(raw.topic),
    type: raw.type === 'constraint' ? 'constraint' : 'decision',
    session: text(raw.session || raw.sn),
  };
}
// <<< decision-record:normalizeDecision

module.exports = { normalizeDecision };
