import type { On } from 'claude-code'
import type { ShadowKernel } from './kernel'
import { OPERATOR_COMMAND } from './operator'
import type { OperatorView } from './operator'

// Each literal registration is visible to Claude's static analyzer. The only
// continuation is outside metadata collection: a downstream rejection is never
// caught, converted to success, or retried. The original event/result passes on.
export function registerShadow(on: On, kernel: ShadowKernel, view?: OperatorView) {
  on('session.start', async ($, e, next) => {
    kernel.record('session.start', e, next.origin)
    // Claude permits one unfiltered registration per event. Startup observes
    // and registers the read-only command in this same continuation.
    if (view !== undefined) {
      try {
        await $.command.register({
          name: OPERATOR_COMMAND,
          description: 'Inspect 4ge activity and evidence, or type /4ge-ops suggest resume for a command suggestion',
          immediate: true,
        })
      } catch {
        view.uiErrors = Math.min(Number.MAX_SAFE_INTEGER, view.uiErrors + 1)
        kernel.noteError()
      }
    }
    try { if (view?.open) $.ui.invalidate('ui.render') } catch { kernel.noteError() }
    return next(e)
  })
  on('tool.call', async ($, e, next) => {
    kernel.record('tool.call', e, next.origin)
    try { if (view?.open) $.ui.invalidate('ui.render') } catch { kernel.noteError() }
    return next(e)
  })
  on('agent.spawn', async ($, e, next) => {
    kernel.record('agent.spawn', e, next.origin)
    try { if (view?.open) $.ui.invalidate('ui.render') } catch { kernel.noteError() }
    return next(e)
  })
  on('turn.complete', async ($, e, next) => {
    kernel.record('turn.complete', e, next.origin)
    try { if (view?.open) $.ui.invalidate('ui.render') } catch { kernel.noteError() }
    return next(e)
  })
  on('session.measure', async ($, e, next) => {
    kernel.record('session.measure', e, next.origin)
    try { if (view?.open) $.ui.invalidate('ui.render') } catch { kernel.noteError() }
    return next(e)
  })
}
