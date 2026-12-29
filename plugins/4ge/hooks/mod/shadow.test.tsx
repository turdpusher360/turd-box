// Native Claude Code test-kit integration; intentionally excluded by root Vitest.
import { describe, expect, test } from 'claude-code/testing'
import { createShadowKernel, EVENT_LIMIT } from './kernel'

describe('4ge native shadow', () => {
  test('passes tool arguments and downstream results through the actual Mod chain', async ($, on) => {
    const calls: string[] = []
    on('tool.call', ($, e) => {
      calls.push(e.tool)
      if (e.tool === 'Bash') expect(e.command).toBe('do-not-execute: opaque fixture')
      return { result: 'original downstream result' }
    })
    const result = await $.tool.call({ tool: 'Bash', command: 'do-not-execute: opaque fixture' })
    expect(result).toEqual({ result: 'original downstream result' })
    expect(calls).toEqual(['Bash'])
  })

  test('keeps a downstream denial unchanged', async ($, on) => {
    on('tool.call', () => ({ deny: 'canonical permission refusal' }))
    expect(await $.tool.call({ tool: 'Read', file_path: 'never-read.txt' })).toEqual({ deny: 'canonical permission refusal' })
  })

  test('passes measurement events without inventing a measurement', async ($, on) => {
    on('session.measure', ($, e) => ({ changed: [...e.changed] }))
    expect(await $.session.measure({ context: { window: 100 }, rateLimits: [], changed: ['context'] })).toEqual({ changed: ['context'] })
  })

  test('uses bounded normalized state inside the native module environment', () => {
    const kernel = createShadowKernel(() => 1234)
    const origin = { plugin: 'engine', tier: 'core' }
    for (let i = 0; i < 1024; i++) kernel.record('tool.call', { tool: 'Read', tool_use_id: `id-${i}`, prompt: 'do not retain' }, origin)
    expect(kernel.snapshot().recent.length).toBe(EVENT_LIMIT)
    expect(kernel.snapshot().counts['tool.call']).toBe(1024)
    expect(JSON.stringify(kernel.snapshot()).includes('do not retain')).toBe(false)
    kernel.record('session.measure', { context: null }, origin)
    expect(kernel.snapshot().measurement).toBe(null)
    expect(kernel.snapshot().coverage).toBe('incomplete')
  })
})
