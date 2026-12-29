// Observe-only metadata. No event, argument, result, prompt, or model is retained.
export type ObservationKind = 'session.start' | 'tool.call' | 'agent.spawn' | 'turn.complete' | 'session.measure'
export type Origin = 'engine' | 'plugin' | 'unknown'
export const EVENT_LIMIT = 128
export const IDENTITY_LIMIT = 256

type Row = Readonly<{
  sequence: number
  kind: ObservationKind
  origin: Origin
  at: number | null
  tool: string | null
  subagent: boolean | null
  background: boolean | null
  durationMs: number | null
  reason: string | null
}>
type Measurement = Readonly<{ percent: number | null; tokens: number | null; window: number | null }>
export type KernelSnapshot = Readonly<{
  scope: 'since-module-load'
  counts: Readonly<Record<ObservationKind, number>>
  recent: readonly Row[]
  measurement: Measurement | null
  duplicates: number
  discarded: number
  observerErrors: number
  untrusted: number
  coverage: 'unobserved' | 'observed' | 'incomplete'
}>

const TOOL_NAMES = new Set(['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Grep', 'Glob', 'Agent', 'Task', 'Skill', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookEdit'])
const REASONS = new Set(['answer', 'aborted', 'refusal', 'error'])
const increment = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, n + 1)
const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
const number = (v: unknown, max = Number.MAX_SAFE_INTEGER) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null
const boolean = (v: unknown) => typeof v === 'boolean' ? v : null
const identity = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : null
const dedupeKey = (kind: ObservationKind, e: Record<string, unknown>) => {
  if (kind === 'agent.spawn') {
    const workflow = object(e.workflow)
    const runId = identity(workflow?.runId)
    const agentIndex = number(workflow?.agentIndex)
    if (runId !== null && agentIndex !== null && Number.isInteger(agentIndex) && agentIndex >= 1) {
      return `${kind}:workflow:${runId}:${agentIndex}`
    }
    const toolUseId = identity(e.tool_use_id)
    if (toolUseId === null) return null
    const parentAgentId = identity(e.parentAgentId)
    return `${kind}:${parentAgentId === null ? 'root' : `sub:${parentAgentId}`}:${toolUseId}`
  }
  const id = identity(kind === 'turn.complete' ? e.turnId : kind === 'tool.call' ? e.tool_use_id : null)
  if (id === null) return null
  const agentId = identity(e.agentId)
  return `${kind}:${agentId === null ? 'root' : `sub:${agentId}`}:${id}`
}

export function createShadowKernel(clock: () => number = Date.now) {
  const counts: Record<ObservationKind, number> = { 'session.start': 0, 'tool.call': 0, 'agent.spawn': 0, 'turn.complete': 0, 'session.measure': 0 }
  const recent: Row[] = []
  // Identity keys never leave this bounded in-memory dedupe window.
  const seen = new Set<string>()
  let measurement: Measurement | null = null
  let contextPending = false
  let sequence = 0
  let duplicates = 0
  let discarded = 0
  let observerErrors = 0
  let untrusted = 0

  function noteError() {
    observerErrors = increment(observerErrors)
    measurement = null
  }

  function record(kind: ObservationKind, input: unknown, provenance: unknown) {
    try {
      const e = object(input)
      if (e === null) { noteError(); return }
      const p = object(provenance)
      const origin: Origin = p?.plugin === 'engine' && p.tier === 'core' ? 'engine' : typeof p?.plugin === 'string' ? 'plugin' : 'unknown'
      const key = dedupeKey(kind, e)
      if (key !== null && origin === 'engine') {
        if (seen.has(key)) { duplicates = increment(duplicates); return }
        seen.add(key)
        if (seen.size > IDENTITY_LIMIT) seen.delete(seen.values().next().value!)
      }
      const at = number(clock())
      if (at === null) noteError()
      const tool = kind === 'tool.call' && typeof e.tool === 'string'
        ? TOOL_NAMES.has(e.tool) ? e.tool : e.tool.startsWith('mcp__') ? 'MCP' : 'Other'
        : null
      if (kind === 'session.measure') {
        const context = object(e.context)
        measurement = null
        contextPending = true
        if (origin === 'engine' && context !== null && number(context.window) !== null && context.window !== 0 &&
          (context.percent === undefined || number(context.percent, 100) !== null) &&
          (context.tokens === undefined || number(context.tokens) !== null)) {
          // Tokens/percent may legally be absent before the first response or
          // just after compaction. Pending data is unknown, not an observer error.
          if (context.percent !== undefined) {
            measurement = Object.freeze({ percent: number(context.percent, 100), tokens: number(context.tokens), window: number(context.window) })
            contextPending = false
          }
        } else noteError()
      }
      if (origin === 'engine') counts[kind] = increment(counts[kind])
      else untrusted = increment(untrusted)
      sequence = increment(sequence)
      recent.push(Object.freeze({
        sequence, kind, origin, at, tool,
        subagent: kind === 'tool.call' || kind === 'turn.complete' ? typeof e.agentId === 'string' : null,
        background: kind === 'agent.spawn' ? boolean(e.background) : null,
        durationMs: kind === 'turn.complete' ? number(e.durationMs) : null,
        reason: kind === 'turn.complete' && typeof e.reason === 'string' && REASONS.has(e.reason) ? e.reason : null,
      }))
      if (recent.length > EVENT_LIMIT) { recent.shift(); discarded = increment(discarded) }
    } catch {
      // An observer failure records a fixed diagnostic, never the exception text.
      noteError()
    }
  }

  function snapshot(): KernelSnapshot {
    return Object.freeze({
      scope: 'since-module-load', counts: Object.freeze({ ...counts }), recent: Object.freeze([...recent]), measurement,
      duplicates, discarded, observerErrors, untrusted,
      coverage: observerErrors > 0 || untrusted > 0 || contextPending ? 'incomplete' : sequence === 0 ? 'unobserved' : 'observed',
    })
  }
  return Object.freeze({ record, noteError, snapshot })
}

export type ShadowKernel = ReturnType<typeof createShadowKernel>
