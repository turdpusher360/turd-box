import type { EngineInterface, FsStat, On } from 'claude-code'
import type { ShadowKernel } from './kernel'
import { SOURCES, MAX_BYTES, MAX_AGE_MS, childPath, localPath, record, planDfeReports, projectEvidence, evidenceAt, strongerState } from './evidence'
import type { EvidenceCard, EvidenceContext, ReportInspection, ReadResult } from './evidence'

export const OPERATOR_COMMAND = '4ge-ops'

export function createOperatorView() {
  return { open: false, placement: 'closed' as 'closed' | 'opening' | 'closing' | 'pending' | 'placed' | 'unknown',
    uiErrors: 0, closeStatus: null as 'retained' | 'unknown' | null, refreshing: false,
    refreshGeneration: null as number | null, awaitingFirstDraw: null as number | null, pendingUi: null as Promise<void> | null,
    pendingButtonClose: null as Promise<void> | null, lastPersonalClose: 0,
    generation: 0, evidence: [] as EvidenceCard[], capturedAt: null as number | null, previousSnapshot: false, refreshFailed: false }
}
export type OperatorView = ReturnType<typeof createOperatorView>

function beginOperation(view: OperatorView, placement: 'opening' | 'closing') {
  view.generation++
  view.placement = placement
  view.refreshing = false
  view.refreshGeneration = null
  view.awaitingFirstDraw = null
  // A retained close preserves the label already set by a pending read.
  // An ordinary refused close leaves a current snapshot current.
  if (placement === 'opening') view.previousSnapshot = view.evidence.length > 0
  return view.generation
}

function clearClosedPane(view: OperatorView) {
  view.open = false
  view.placement = 'closed'
  view.closeStatus = null
  view.evidence = []
  view.capturedAt = null
  view.previousSnapshot = false
  view.refreshFailed = false
  view.awaitingFirstDraw = null
  view.refreshing = false
  view.refreshGeneration = null
}

// Order host mutations, not just their local results. Evidence I/O never holds
// this queue, so a slow file read cannot block a later close or reopen.
function queueUi<T>(view: OperatorView, action: () => Promise<T>): Promise<T> {
  const result = view.pendingUi === null ? action() : view.pendingUi.then(action, action)
  const settled = result.then(() => {}, () => {})
  view.pendingUi = settled
  void settled.then(() => { if (view.pendingUi === settled) view.pendingUi = null })
  return result
}

// All helpers that receive $ stay in this file, as the native analyzer requires.
function redraw($: EngineInterface, view: OperatorView) {
  try { $.ui.invalidate('ui.render') }
  catch { view.uiErrors = Math.min(Number.MAX_SAFE_INTEGER, view.uiErrors + 1) }
}

async function close($: EngineInterface, view: OperatorView) {
  while (view.pendingButtonClose !== null) await view.pendingButtonClose
  // Invalidate any in-flight read even if an earlier observer handles close.
  const generation = beginOperation(view, 'closing')
  // Finish an earlier host open before dispatch. A newer request can still
  // supersede this button while it waits for the host.
  if (view.pendingUi !== null) {
    await view.pendingUi
    if (generation !== view.generation) return
  }
  try {
    // Later button presses and opens wait here. Keep pendingUi free for the
    // close observer, which can run inside this call or be skipped entirely.
    const closing = $.ui.close({ id: OPERATOR_COMMAND })
    view.pendingButtonClose = closing.then(() => {}, () => {})
    await closing
  } catch {
    if (generation !== view.generation) return
    view.uiErrors = Math.min(Number.MAX_SAFE_INTEGER, view.uiErrors + 1)
    view.closeStatus = 'unknown'
  } finally {
    view.pendingButtonClose = null
  }
  // The observer owns its own generation and records its own errors.
  if (generation === view.generation) await queueUi(view, () => reconcileClose($, view, generation))
}

async function reconcileClose($: EngineInterface, view: OperatorView, generation: number) {
  if (generation !== view.generation) return
  try {
    const panes = await $.ui.panes()
    if (generation !== view.generation) return
    if (!Array.isArray(panes) || panes.length > 64 || panes.some(pane => typeof record(pane)?.id !== 'string')) throw new Error('invalid pane metadata')
    const pane = panes.find(pane => pane.id === OPERATOR_COMMAND)
    if (pane) {
      view.open = true
      view.placement = pane.isPlaced === true ? 'placed' : pane.isPlaced === false ? 'pending' : 'unknown'
      view.closeStatus = 'retained'
    } else clearClosedPane(view)
  } catch {
    if (generation === view.generation) {
      view.closeStatus = 'unknown'
      view.placement = 'unknown'
      view.uiErrors = Math.min(Number.MAX_SAFE_INTEGER, view.uiErrors + 1)
    }
  }
  if (view.open) redraw($, view)
}

async function reconcileOpen($: EngineInterface, view: OperatorView, generation: number) {
  if (generation !== view.generation) return
  view.placement = 'unknown'
  try {
    const panes = await $.ui.panes()
    if (generation !== view.generation) return
    if (!Array.isArray(panes) || panes.length > 64 || panes.some(pane => typeof record(pane)?.id !== 'string')) return
    const pane = panes.find(pane => pane.id === OPERATOR_COMMAND)
    if (!pane) return clearClosedPane(view)
    view.open = true
    view.placement = pane.isPlaced === true ? 'placed' : pane.isPlaced === false ? 'pending' : 'unknown'
  } catch { /* Keep prior hosted content, but never claim placement on failure. */ }
}

const placedFile = (stat: FsStat, path: string) => stat.kind === 'file' && stat.isLink === false &&
  localPath(stat.realPath) === path && Number.isSafeInteger(stat.size) && stat.size >= 0 &&
  Number.isFinite(stat.mtimeMs) && stat.mtimeMs >= 0
const readFailure = (error: unknown): 'missing' | 'unreadable' =>
  record(error)?.code === 'ENOENT' || (error instanceof Error && /^ENOENT\b/.test(error.message)) ? 'missing' : 'unreadable'

// $ must not cross an imported helper boundary. These adapters therefore stay
// alongside the native command handler; parsing/projection lives in evidence.ts.
async function readSource($: EngineInterface, path: string, current: () => boolean): Promise<ReadResult> {
  try {
    const before = await $.fs.stat(path, { resolve: true })
    if (!current()) return { state: 'changed' }
    if (!placedFile(before, path)) return { state: 'unsafe-path' }
    if (before.size > MAX_BYTES) return { state: 'oversize' }
    const content = await $.fs.read(path)
    if (!current()) return { state: 'changed' }
    if (typeof content !== 'string' || content.length > MAX_BYTES) return { state: 'oversize' }
    const bytes = new TextEncoder().encode(content).length
    if (bytes > MAX_BYTES) return { state: 'oversize' }
    const after = await $.fs.stat(path, { resolve: true })
    if (!current() || !placedFile(after, path) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes !== after.size) return { state: 'changed' }
    try { return { state: 'read', value: JSON.parse(content), mtimeMs: after.mtimeMs } }
    catch { return { state: 'corrupt' } }
  } catch (error) { return { state: readFailure(error) } }
}

async function inspectReports($: EngineInterface, paths: readonly string[], indexMtime: number, context: EvidenceContext, current: () => boolean): Promise<ReportInspection> {
  let expiresAt: number | null = null
  let state: ReportInspection['state'] = 'unverified'
  if (paths.length !== 6) return { state: 'incomplete', expiresAt }
  for (const path of paths) {
    if (!current()) return { state: 'changed', expiresAt }
    try {
      // Metadata only: never read a DFE report, model trace, or transcript.
      const stat = await $.fs.stat(path, { resolve: true })
      if (!current()) return { state: 'changed', expiresAt }
      if (!placedFile(stat, path)) state = strongerState(state, 'unsafe-path')
      else if (stat.size > MAX_BYTES) state = strongerState(state, 'oversize')
      else if (stat.size === 0 || stat.mtimeMs > indexMtime || stat.mtimeMs > context.now) state = strongerState(state, 'incomplete')
      else {
        expiresAt = Math.min(expiresAt ?? Infinity, stat.mtimeMs + MAX_AGE_MS)
        if (context.now - stat.mtimeMs >= MAX_AGE_MS) state = strongerState(state, 'stale')
      }
    } catch (error) { state = strongerState(state, readFailure(error)) }
  }
  return { state, expiresAt }
}

async function refresh($: EngineInterface, view: OperatorView) {
  // A double press shares no writers and starts no second read. Close/re-open
  // invalidates the generation, so an older read cannot populate a new pane.
  if (!view.open || view.placement !== 'placed' || view.refreshing) return
  view.refreshing = true
  view.refreshFailed = false
  view.previousSnapshot = view.evidence.length > 0
  const generation = view.generation
  view.refreshGeneration = generation
  const current = () => view.open && view.placement === 'placed' && generation === view.generation
  redraw($, view)
  let context: EvidenceContext = { root: '', sessionId: null, revision: null, now: Date.now() }
  try {
    const root = localPath(await $.session.root())
    const sessionId = await $.session.id()
    const now = await $.clock.now()
    if (!Number.isFinite(now) || now < 0 || now > 8.64e15) throw new Error('Invalid observation time')
    context = { root: root ?? '', sessionId: typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 128 ? sessionId : null, revision: null, now }
    if (!current()) return
    if (root === null) {
      view.capturedAt = null
      view.evidence = SOURCES.map(source => projectEvidence(source, { state: 'unsafe-path' }, context))
      return
    }
    const rootStat = await $.fs.stat(root, { resolve: true })
    if (!current()) return
    if (rootStat.kind !== 'dir' || rootStat.isLink !== false || localPath(rootStat.realPath) !== root) {
      view.capturedAt = null
      view.evidence = SOURCES.map(source => projectEvidence(source, { state: 'unsafe-path' }, context))
      return
    }
    const cards: EvidenceCard[] = []
    for (const source of SOURCES) {
      if (!current()) return
      const read = await readSource($, childPath(root, source.path), current)
      if (!current()) return
      const reportInspection = source.id === 'dfe' && read.state === 'read'
        ? await inspectReports($, planDfeReports(read.value, root).paths, read.mtimeMs, context, current)
        : { state: 'incomplete' as const, expiresAt: null }
      cards.push(projectEvidence(source, read, context, reportInspection.state, reportInspection.expiresAt))
    }
    // Native project roots and sessions can change without reloading this Mod.
    const endRoot = localPath(await $.session.root())
    const endSession = await $.session.id()
    if (!current()) return
    view.evidence = endRoot !== root || endSession !== sessionId
      ? SOURCES.map(source => projectEvidence(source, { state: 'changed' }, context)) : cards
    view.capturedAt = now
  } catch {
    // A completed error projection can have cards without a capture time.
    if (current() && view.evidence.length > 0) {
      view.refreshFailed = true
    } else if (current()) {
      view.capturedAt = null
      view.evidence = SOURCES.map(source => projectEvidence(source, { state: 'unreadable' }, context))
    }
  } finally {
    if (view.refreshGeneration === generation) {
      view.previousSnapshot = view.refreshFailed
      view.refreshing = false
      view.refreshGeneration = null
      if (view.open) redraw($, view)
    }
  }
}

export function registerOperator(on: On, kernel: ShadowKernel, view: OperatorView) {
  on('command.run', { command: OPERATOR_COMMAND }, async ($, e) => {
    // The engine stamps origin. A plugin/SDK/peer request cannot open this UI.
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') {
      return { text: '/4ge-ops opens only from a person\'s own prompt.' }
    }
    // Route only an explicit request. Return fixed text without opening a pane
    // or passing operator input to another command.
    const args = (e.args ?? '').trim().toLowerCase()
    if (/^suggest(?:\s|$)/.test(args)) {
      return { text: /^suggest\s+resume$/.test(args)
        ? 'To recover prior work, run /4ge:recall.'
        : 'Available suggestion: /4ge-ops suggest resume.' }
    }
    // A delayed plugin observer belongs to the earlier button press. A new
    // close from the person supersedes an open still waiting for that press.
    const requestedAt = view.generation
    const superseded = { text: '4ge operator request was superseded by a newer pane operation.' }
    while (view.pendingButtonClose !== null) await view.pendingButtonClose
    if (view.lastPersonalClose > requestedAt) return superseded
    const generation = beginOperation(view, 'opening')
    view.closeStatus = null
    const outcome = await queueUi(view, async () => {
      if (generation !== view.generation) return superseded
      try {
        const surfaces = await $.session.surfaces()
        if (generation !== view.generation) return superseded
        if (surfaces.length === 0) {
          await reconcileOpen($, view, generation)
          return { text: '4ge operator is unavailable: this session has no UI surface.' }
        }
        const result = await $.ui.open({ id: OPERATOR_COMMAND, title: '4ge Operator', focus: true, closeOnEscape: true })
        if (generation !== view.generation) return superseded
        // In 2.1.303 false means hosted but not drawn, not a rejected open.
        // Do not retain or display the host's free-text reason.
        if (record(result)?.isPlaced === true || record(result)?.isPlaced === false) {
          view.open = true
          view.placement = result.isPlaced ? 'placed' : 'pending'
        } else await reconcileOpen($, view, generation)
        if (generation === view.generation && view.open && view.placement === 'pending') view.awaitingFirstDraw = generation
        return null
      } catch {
        if (generation !== view.generation) return superseded
        view.uiErrors = Math.min(Number.MAX_SAFE_INTEGER, view.uiErrors + 1)
        await reconcileOpen($, view, generation)
        return { text: '4ge operator could not open. Runtime UI status is unverified.' }
      }
    })
    if (generation !== view.generation) return superseded
    if (outcome) {
      if (view.open) redraw($, view)
      return outcome
    }
    if (view.placement === 'placed') await refresh($, view)
    else if (view.open) redraw($, view)
    if (generation !== view.generation) return superseded
    return { text: view.placement === 'placed' ? '4ge operator pane is placed.' :
      view.placement === 'pending' ? '4ge operator pane is pending: waiting for a UI surface or placement.' :
        '4ge operator pane placement is unverified.' }
  })

  on('ui.close', { id: OPERATOR_COMMAND }, async ($, e, next) => {
    const generation = beginOperation(view, 'closing')
    if (e.origin?.kind === 'person') view.lastPersonalClose = generation
    return queueUi(view, async () => {
      let result
      try { result = await next(e) }
      catch (error) {
        view.uiErrors = Math.min(Number.MAX_SAFE_INTEGER, view.uiErrors + 1)
        await reconcileClose($, view, generation)
        throw error
      }
      // A successful-looking short circuit can still leave the pane hosted.
      await reconcileClose($, view, generation)
      return result
    })
  })

  on('ui.render', { component: 'Pane', requestId: OPERATOR_COMMAND }, ($, e, next) => {
    if (!view.open) return next(e)
    // The host's first actual render proves that a formerly pending pane is
    // drawn. This completes the person's earlier open; it is not background polling.
    if (view.placement === 'pending' || view.placement === 'unknown') {
      view.placement = 'placed'
      const requested = view.awaitingFirstDraw === view.generation
      view.awaitingFirstDraw = null
      if (requested) void refresh($, view)
    }
    const { Box, Text, Button } = $.ui.resolve(e)
    const snapshot = kernel.snapshot()
    const narrow = e.props.bodyColumns < 56
    const measurement = snapshot.measurement
    const context = measurement === null ? 'Context: unknown' :
      `Context: ${measurement.percent}%${measurement.tokens === null ? '' : ` (${measurement.tokens} tokens)`}; window ${measurement.window}`
    const recent = snapshot.recent.slice(-8).reverse()
    const now = Date.now()
    const cards = view.evidence.map(card => evidenceAt(card, now))

    // Callable native constructors make the same typed tree as JSX, without an
    // extra renderer or transcript subscription. The pane owns no timers.
    return Box({ key: '4ge-ops-root', flexDirection: 'column', gap: 1, children: [
      Text({ bold: true, children: '4ge Operator — observe only' }),
      Text({ wrap: 'wrap', children: 'Counts since Mod load; tool and agent entries are observations, not successful executions.' }),
      Text({ wrap: 'wrap', children: `Coverage: ${snapshot.coverage}; observer errors ${snapshot.observerErrors}; UI errors ${view.uiErrors}` }),
      ...(view.closeStatus === null ? [] : [Text({ wrap: 'wrap', children: view.closeStatus === 'retained' ? 'Close was not confirmed: the runtime still hosts this pane.' : 'Pane close status is unknown; the operator view is retained.' })]),
      Text({ wrap: 'wrap', children: `Tool calls observed: ${snapshot.counts['tool.call']} | Agent spawn attempts: ${snapshot.counts['agent.spawn']} | Turns completed: ${snapshot.counts['turn.complete']}` }),
      Text({ wrap: 'wrap', children: context }),
      Text({ wrap: 'wrap', dimColor: true, children: `Recent buffer ${snapshot.recent.length}/128; evicted ${snapshot.discarded}; duplicate IDs ${snapshot.duplicates}; untrusted origins ${snapshot.untrusted}` }),
      Text({ bold: true, children: 'Recent safe metadata' }),
      ...recent.map(row => Text({ wrap: 'wrap', children:
        `#${row.sequence} ${row.kind}${row.tool === null ? '' : ` ${row.tool}`}${row.durationMs === null ? '' : ` ${row.durationMs}ms`}${row.reason === null ? '' : ` ${row.reason}`} [${row.origin}]`,
      })),
      ...(recent.length === 0 ? [Text({ dimColor: true, children: 'No observations since this Mod loaded.' })] : []),
      Text({ bold: true, children: 'Canonical evidence — read-only projection' }),
      Text({ wrap: 'wrap', children: view.refreshFailed
        ? 'Refresh failed. Showing the previous snapshot. Press r to retry.'
        : view.previousSnapshot
        ? (view.refreshing ? 'Previous snapshot. Reading new evidence…' : 'Previous snapshot. Press r to check the current session.')
        : view.refreshing ? 'Reading a bounded snapshot; evidence is pending.' :
        view.capturedAt === null ? 'No completed evidence snapshot.' : `Snapshot captured ${new Date(view.capturedAt).toISOString()}; press r to read again.` }),
      ...(view.previousSnapshot && view.capturedAt !== null ? [
        Text({ wrap: 'wrap', children: 'Previous snapshot captured ' + new Date(view.capturedAt).toISOString() }),
      ] : []),
      ...cards.map(card => Box({ key: `evidence-${card.id}`, flexDirection: 'column', children: [
        Text({ bold: true, children: `${card.label}: ${card.state}` }),
        Text({ dimColor: true, wrap: 'wrap', children: card.path }),
        ...card.facts.map(fact => Text({ wrap: 'wrap', children: fact })),
        ...card.notes.map(note => Text({ wrap: 'wrap', dimColor: true, children: note })),
      ] })),
      Box({ flexDirection: narrow ? 'column' : 'row', flexWrap: 'wrap', gap: 1, children: [
        Button({ key: 'refresh', hotkey: 'r', label: view.refreshing ? 'Reading evidence…' : 'Refresh evidence', onPress: () => refresh($, view) }),
        Button({ key: 'close', hotkey: 'q', label: 'Close', onPress: () => close($, view) }),
      ] }),
      Text({ wrap: 'wrap', dimColor: true, children: 'Tab selects controls; r refreshes; q or Escape closes. The engine owns focus and scrolling.' }),
    ] })
  })
}
