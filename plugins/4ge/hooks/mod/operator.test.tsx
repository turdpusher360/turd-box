import { describe, expect, test } from 'claude-code/testing'
import type { CommandRunInput, On, RenderPropsOf, UiOpenResult } from 'claude-code'
import { makeEvidenceFixture } from '../../__tests__/fixtures/mod-evidence'

const props: RenderPropsOf['Pane'] = {
  title: '4ge Operator', isFocused: true, bodyColumns: 80, placement: 'inline',
  scroll: { offset: 0, bodyRows: 24 }, view: {},
}
const command = (origin: CommandRunInput['origin']): CommandRunInput => ({
  command: '4ge-ops', args: '', origin, presentation: { isFullscreen: false, columns: 80 },
})
function stage(on: On, surfaces: readonly ('terminal' | 'desktop' | 'mobile' | 'vscode')[] = ['terminal'], fixture = makeEvidenceFixture(), closeMode: 'close' | 'deny' | 'retain' | 'query-error' = 'close', open: () => UiOpenResult | Promise<UiOpenResult> = () => ({ isPlaced: true })) {
  const opened: string[] = []
  let hosted = false
  let placed = false
  const reads: string[] = [], stats: string[] = [], registered: string[] = []
  on('session.surfaces', () => ({ value: surfaces }))
  on('session.root', () => ({ value: fixture.root }))
  on('session.id', () => ({ value: fixture.sessionId }))
  on('clock.now', () => ({ value: fixture.now }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => { registered.push(e.name); return { value: { command: e.name } } })
  on('ui.open', async ($, e) => { opened.push(e.id); const value = await open(); hosted = true; placed = value.isPlaced; return { value } })
  on('ui.close', () => {
    if (closeMode === 'deny') return { deny: 'fixture runtime refusal' }
    if (closeMode === 'close') hosted = false
    return { value: undefined }
  })
  on('ui.panes', () => closeMode === 'query-error' ? { deny: 'fixture pane metadata unavailable' } :
    { value: hosted ? [{ id: '4ge-ops', title: '4ge Operator', isShown: placed, isFocused: placed, isPlaced: placed }] : [] })
  on('fs.stat', ($, e) => {
    stats.push(e.path)
    const content = fixture.files[e.path]
    if (e.path !== fixture.root && content === undefined && !fixture.reports.includes(e.path)) return { deny: 'fixture source unavailable' }
    return { value: { kind: e.path === fixture.root ? 'dir' as const : 'file' as const, size: content === undefined ? 100 : new TextEncoder().encode(content).length, mtimeMs: fixture.now, isLink: false, realPath: e.path } }
  })
  on('fs.read', ($, e) => {
    reads.push(e.path)
    const content = fixture.files[e.path]
    return content === undefined ? { deny: 'only four fixture JSON files may be read' } : { value: content }
  })
  return { opened, reads, stats, registered, fixture, place: () => { placed = true }, hosted: () => hosted }
}

describe('4ge native operator', () => {
  test('suggests the existing recall command only on a personal request', async ($, on) => {
    const s = stage(on)
    const ask = (origin: CommandRunInput['origin'], args: string) =>
      $.command.run({ ...command(origin), args })
    expect((await ask({ kind: 'composer' }, 'suggest resume')).text).toBe('To recover prior work, run /4ge:recall.')
    expect((await ask({ kind: 'bridge' }, ' SUGGEST  resume ')).text).toContain('/4ge:recall')
    expect((await ask({ kind: 'composer' }, 'suggest private-free-text')).text).toBe('Available suggestion: /4ge-ops suggest resume.')
    expect((await ask({ kind: 'sdk' }, 'suggest resume')).text).toContain("person's own prompt")
    expect(s.opened).toHaveLength(0)
    expect(s.reads).toHaveLength(0)
  })

  test('an unplaced open waits without reads until a later native render', async ($, on) => {
    const s = stage(on, ['terminal'], makeEvidenceFixture(), 'close', () => ({ isPlaced: false, reason: 'no-surface: PRIVATE' }))
    expect((await $.command.run(command({ kind: 'composer' }))).text).toContain('pending')
    expect(s.hosted()).toBe(true)
    expect(s.reads).toEqual([])
    s.place()
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    expect(await ui.find({ text: '4ge Operator — observe only' })).not.toBeUndefined()
    expect(await ui.find({ text: /Snapshot captured/ })).not.toBeUndefined()
    expect(s.reads).toHaveLength(4)
    expect(await ui.find({ text: /PRIVATE/ })).toBeUndefined()
    await ui.unmount()
  })

  test('a denied native open neither hosts a pane nor reads evidence', async ($, on) => {
    const s = stage(on, ['terminal'], makeEvidenceFixture(), 'close', () => { throw new Error('PRIVATE refusal') })
    const result = await $.command.run(command({ kind: 'composer' }))
    expect(result.text).toContain('could not open')
    expect(result.text).not.toContain('PRIVATE')
    expect(s.hosted()).toBe(false)
    expect(s.reads).toEqual([])
  })

  test('a refused retry leaves the previous cards until a person refreshes', async ($, on) => {
    let attempts = 0
    const s = stage(on, ['terminal'], makeEvidenceFixture(), 'query-error', () => {
      if (attempts++ > 0) throw new Error('PRIVATE refusal')
      return { isPlaced: true }
    })
    await $.command.run(command({ kind: 'composer' }))
    const retry = await $.command.run(command({ kind: 'composer' }))
    expect(retry.text).toContain('could not open')
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    expect(await ui.find({ text: /Previous snapshot/ })).not.toBeUndefined()
    expect(await ui.find({ text: 'Forge board: unverified' })).not.toBeUndefined()
    expect(await ui.find({ text: /PRIVATE/ })).toBeUndefined()
    expect(s.reads).toHaveLength(4)
    await ui.press({ key: 'refresh' })
    expect(s.reads).toHaveLength(8)
    expect(await ui.find({ text: /Snapshot captured/ })).not.toBeUndefined()
    await ui.unmount()
  })

  test('the real close button leaves no hosted pane after an overlapping reopen', async ($, on) => {
    let release!: () => void, entered!: () => void, count = 0
    const waiting = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const s = stage(on, ['terminal'], makeEvidenceFixture(), 'close', async () => {
      if (++count > 1) { entered(); await waiting }
      return { isPlaced: true }
    })
    await $.command.run(command({ kind: 'composer' }))
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    const opening = $.command.run(command({ kind: 'composer' }))
    await started
    const closing = ui.press({ key: 'close' })
    release()
    // Native button delivery can begin after open settles. Exact interleaving
    // is tested in mod-operator.test.js; here assert the real callback's end state.
    expect((await opening).text).not.toContain('could not open')
    await closing
    expect(s.hosted()).toBe(false)
    expect([4, 8]).toContain(s.reads.length)
    await ui.unmount()
  })

  test('the latest native open survives an older rejected open', async ($, on) => {
    let reject!: (error: Error) => void, entered!: () => void, count = 0
    const first = new Promise<UiOpenResult>((resolve, no) => { reject = no })
    const started = new Promise<void>(resolve => { entered = resolve })
    const s = stage(on, ['terminal'], makeEvidenceFixture(), 'close', () => {
      count++
      if (count === 1) { entered(); return first }
      return { isPlaced: true }
    })
    const older = $.command.run(command({ kind: 'composer' }))
    await started
    const newer = $.command.run(command({ kind: 'bridge' }))
    reject(new Error('PRIVATE old failure'))
    expect((await older).text).toContain('superseded')
    expect((await newer).text).toContain('is placed')
    expect(s.hosted()).toBe(true)
    expect(s.reads).toHaveLength(4)
  })

  test('only human command origins request the pane', async ($, on) => {
    const { opened, reads } = stage(on)
    for (const origin of [{ kind: 'sdk' }, { kind: 'peer' }, { kind: 'plugin', name: 'other' }] as const) {
      expect((await $.command.run(command(origin))).text).toBe('/4ge-ops opens only from a person\'s own prompt.')
    }
    expect(opened).toEqual([])
    expect(reads).toEqual([])
    expect((await $.command.run(command({ kind: 'composer' }))).text).toBe('4ge operator pane is placed.')
    expect(opened).toEqual(['4ge-ops'])
  })

  test('headless human commands do not request UI', async ($, on) => {
    const { opened, reads } = stage(on, [])
    expect((await $.command.run(command({ kind: 'composer' }))).text).toContain('no UI surface')
    expect(opened).toEqual([])
    expect(reads).toEqual([])
  })

  test('mounts the typed pane, refreshes and shows live safe metadata at two widths', async ($, on) => {
    stage(on)
    on('tool.call', () => ({ result: 'private result is never drawn' }))
    await $.command.run(command({ kind: 'composer' }))
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    expect(await ui.find({ text: '4ge Operator — observe only' })).not.toBeUndefined()
    expect(await ui.find({ text: 'Context: unknown' })).not.toBeUndefined()
    await $.tool.call({ tool: 'Read', file_path: 'private-path-never-read' })
    expect(await ui.find({ text: /Tool calls observed: 1/ })).not.toBeUndefined()
    expect(await ui.find({ text: /private-path|private result/ })).toBeUndefined()
    await ui.redraw({ ...props, bodyColumns: 28 })
    await ui.press({ key: 'refresh' })
    expect(await ui.find({ key: 'close' })).not.toBeUndefined()
    await ui.press({ key: 'close' })
    await ui.unmount()
  })

  test('registers the unique command during startup without changing cwd', async ($, on) => {
    const { registered, reads } = stage(on)
    expect(await $.session.start({ cwd: '/offline-start', surface: 'terminal', isInteractive: true })).toEqual({ cwd: '/offline-start' })
    expect(registered).toEqual(['4ge-ops'])
    expect(reads).toEqual([])
  })

  test('projects four canonical sources and only stats the six DFE reports', async ($, on) => {
    const s = stage(on)
    await $.command.run(command({ kind: 'composer' }))
    expect(s.reads).toEqual(Object.keys(s.fixture.files))
    expect(s.stats.filter(path => s.fixture.reports.includes(path))).toEqual(s.fixture.reports)
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    for (const label of ['Forge board', 'Forge progress', 'HUD board', 'DFE diagnostics']) expect(await ui.find({ text: `${label}: unverified` })).not.toBeUndefined()
    expect(await ui.find({ text: /Reported verdict: CLEAN/ })).not.toBeUndefined()
    expect(await ui.find({ text: /PRIVATE/ })).toBeUndefined()
    await ui.press({ key: 'refresh' })
    expect(s.reads).toHaveLength(8)
    await ui.unmount()
  })

  test('renders mismatched, corrupt, stale and blocked evidence explicitly', async ($, on) => {
    const f = makeEvidenceFixture()
    f.values.forge.project.root = '/foreign-project'
    f.values.hud.createdAt -= 900001
    const report = f.values.dfe.reports[0]
    if (!report) throw new Error('missing fixture report')
    report.path = report.path.replace('.md', '.BLOCKED.md')
    f.files[`${f.root}/_runs/forge-board/latest.json`] = JSON.stringify(f.values.forge)
    f.files[`${f.root}/_runs/os/forge-progress.json`] = '{broken fixture'
    f.files[`${f.root}/_runs/os/hud-board.json`] = JSON.stringify(f.values.hud)
    f.files[`${f.root}/_runs/review/index.json`] = JSON.stringify(f.values.dfe)
    const s = stage(on, ['terminal'], f)
    await $.command.run(command({ kind: 'composer' }))
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    for (const label of ['Forge board: mismatched', 'Forge progress: corrupt', 'HUD board: stale', 'DFE diagnostics: incomplete']) expect(await ui.find({ text: label })).not.toBeUndefined()
    expect(s.stats.some(path => path.endsWith('.md'))).toBe(false)
    await ui.unmount()
  })

  test('a legal cold context recovers without a permanent observer error', async ($, on) => {
    stage(on)
    on('session.measure', ($, e) => ({ changed: [...e.changed] }))
    await $.command.run(command({ kind: 'composer' }))
    await $.session.measure({ context: { window: 200000 }, rateLimits: [], changed: ['context'] })
    const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
    expect(await ui.find({ text: /Coverage: incomplete; observer errors 0/ })).not.toBeUndefined()
    await $.session.measure({ context: { window: 200000, tokens: 10000, percent: 5 }, rateLimits: [], changed: ['context'] })
    expect(await ui.find({ text: /Coverage: observed; observer errors 0/ })).not.toBeUndefined()
    expect(await ui.find({ text: /Context: 5%/ })).not.toBeUndefined()
    await ui.unmount()
  })

  for (const mode of ['deny', 'retain', 'query-error'] as const) {
    test(`keeps a hosted operator available after close outcome: ${mode}`, async ($, on) => {
      const s = stage(on, ['terminal'], makeEvidenceFixture(), mode)
      on('ui.render', { component: 'Pane' }, () => ({ type: 'Text', props: {}, children: ['downstream placeholder'] }))
      await $.command.run(command({ kind: 'composer' }))
      const ui = await $.ui.mount({ plugin: '4ge', surface: 'terminal', component: 'Pane', requestId: '4ge-ops', props })
      await ui.press({ key: 'close' })
      expect(await ui.find({ text: '4ge Operator — observe only' })).not.toBeUndefined()
      expect(await ui.find({ text: mode === 'query-error' ? /close status is unknown/ : /Close was not confirmed/ })).not.toBeUndefined()
      expect(await ui.find({ text: 'Forge board: unverified' })).not.toBeUndefined()
      expect(await ui.find({ text: /Snapshot captured/ })).not.toBeUndefined()
      expect(s.reads).toHaveLength(4)
      await ui.unmount()
    })
  }
})
