import { describe, it, expect } from 'vitest';
import { createShadowKernel, EVENT_LIMIT, IDENTITY_LIMIT } from '../hooks/mod/kernel';
import { registerShadow } from '../hooks/mod/shadow';
import { createOperatorView } from '../hooks/mod/operator';

const ENGINE = Object.freeze({ plugin: 'engine', tier: 'core' });
const EVENTS = ['session.start', 'tool.call', 'agent.spawn', 'turn.complete', 'session.measure'];
const deepFreeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};
function stage(kernel = createShadowKernel(() => 1234)) {
  const handlers = new Map();
  registerShadow((event, handler) => { handlers.set(event, handler); return { catch() {} }; }, kernel);
  return { handlers, kernel };
}
const forbiddenApi = new Proxy({}, { get() { throw new Error('observer used the host API'); } });

// The optional local profile compares per-trace means, never live CLI latency.
// Retain the same order, payloads, clock and downstream function in every arm.
it('preserves a mixed trace with observation disabled, standalone and pane registered', async () => {
  const trace = Array.from({ length: 512 }, (_, i) => [
    EVENTS[1 + i % 4],
    deepFreeze({ tool: 'Read', tool_use_id: 't-' + i, turnId: 'r-' + i,
      context: { window: 100, percent: 20 }, reason: 'answer' }),
  ]);
  const arms = ['disabled', 'observer', 'paneClosed'];
  const profile = process.env.FOUR_GE_PROFILE_FIXTURE === '1';
  const samples = [];
  const repetitions = profile ? 30 : 1;
  for (let round = profile ? -1 : 0; round < repetitions; round++) {
    const offset = Math.max(0, round) % arms.length;
    const order = [...arms.slice(offset), ...arms.slice(0, offset)];
    if (round % 2) order.reverse();
    const row = {};
    for (const arm of order) {
      const kernel = createShadowKernel(() => 1234), handlers = new Map();
      if (arm !== 'disabled') {
        registerShadow((event, fn) => handlers.set(event, fn), kernel,
          arm === 'paneClosed' ? createOperatorView() : undefined);
      }
      const passthrough = async (_, event, next) => next(event);
      let calls = 0;
      const next = input => {
        if (input !== trace[calls++]?.[1]) throw new Error('trace changed');
        return Promise.resolve(input);
      };
      next.origin = ENGINE;
      const start = performance.now();
      for (const [kind, event] of trace) {
        const result = await (handlers.get(kind) ?? passthrough)(forbiddenApi, event, next);
        if (result !== event) throw new Error('downstream result replaced');
      }
      row[arm] = (performance.now() - start) * 1000 / trace.length;
      expect(calls).toBe(trace.length);
      const snapshot = kernel.snapshot();
      expect(snapshot.observerErrors).toBe(0);
      expect(snapshot.recent).toHaveLength(arm === 'disabled' ? 0 : EVENT_LIMIT);
      expect(snapshot.discarded).toBe(arm === 'disabled' ? 0 : trace.length - EVENT_LIMIT);
      for (const kind of EVENTS.slice(1)) {
        expect(snapshot.counts[kind]).toBe(arm === 'disabled' ? 0 : trace.length / 4);
      }
    }
    if (round >= 0) samples.push(row);
  }
  if (profile) console.log('4ge trace means us/event ' + JSON.stringify(samples));
});

describe('native shadow kernel execution boundary', () => {
  it('registers only the five authorized observation events', () => {
    expect([...stage().handlers.keys()]).toEqual(EVENTS);
  });
  for (const kind of EVENTS) {
    it(`${kind}: forwards exactly once with unchanged event and downstream result`, async () => {
      const { handlers } = stage();
      const e = deepFreeze({ tool: 'Bash', tool_use_id: 'tool-1', prompt: 'private prompt', model: 'private model', command: 'secret command', context: { window: 100, percent: 20 }, permissionMode: 'ask' });
      const result = deepFreeze({ result: { text: 'private output' }, decision: 'deny', model: 'original' });
      let calls = 0;
      const next = input => { calls++; expect(input).toBe(e); return Promise.resolve(result); };
      next.origin = ENGINE;
      expect(await handlers.get(kind)(forbiddenApi, e, next)).toBe(result);
      expect(calls).toBe(1);
    });
    it(`${kind}: preserves downstream failure without a second dispatch`, async () => {
      const { handlers } = stage();
      const error = new Error('downstream failed');
      let calls = 0;
      const next = () => { calls++; return Promise.reject(error); };
      next.origin = ENGINE;
      await expect(handlers.get(kind)(forbiddenApi, Object.freeze({}), next)).rejects.toBe(error);
      expect(calls).toBe(1);
    });
  }
  it('metadata failures are visible and never block or retry a tool', async () => {
    const { kernel, handlers } = stage(createShadowKernel(() => { throw new Error('sensitive error'); }));
    const e = Object.freeze({ tool: 'Read' });
    let calls = 0;
    const next = input => { calls++; expect(input).toBe(e); return { result: 'original' }; };
    next.origin = ENGINE;
    expect(await handlers.get('tool.call')(forbiddenApi, e, next)).toEqual({ result: 'original' });
    expect(calls).toBe(1);
    expect(kernel.snapshot().observerErrors).toBe(1);
    expect(kernel.snapshot().coverage).toBe('incomplete');
    expect(JSON.stringify(kernel.snapshot())).not.toContain('sensitive error');
  });
  it('never retains arbitrary event text, prompts, models, IDs, arguments, or results', () => {
    const { kernel } = stage();
    for (const kind of EVENTS) kernel.record(kind, {
      tool: 'unknown-secret-tool', tool_use_id: 'private-id', agentId: 'private-agent',
      prompt: 'PROMPT-SECRET', answer: 'ANSWER-SECRET', description: 'DESCRIPTION-SECRET',
      command: 'COMMAND-SECRET', model: 'MODEL-SECRET', result: 'RESULT-SECRET',
      reason: '\u001b[31mSECRET', context: { window: 100, percent: 20 },
    }, ENGINE);
    const text = JSON.stringify(kernel.snapshot());
    for (const secret of ['SECRET', 'private-id', 'private-agent', 'unknown-secret-tool']) expect(text).not.toContain(secret);
    expect(kernel.snapshot().recent.find(r => r.kind === 'tool.call').tool).toBe('Other');
  });
  it('separates plugin and unknown origins from engine observations', () => {
    const { kernel } = stage();
    kernel.record('tool.call', { tool: 'Write' }, { plugin: 'injected', tier: 'user' });
    kernel.record('tool.call', { tool: 'Write' }, null);
    expect(kernel.snapshot().counts['tool.call']).toBe(0);
    expect(kernel.snapshot().untrusted).toBe(2);
    expect(kernel.snapshot().coverage).toBe('incomplete');
  });
  it('deduplicates within its bounded identity window and bounds retained rows', () => {
    const { kernel } = stage();
    for (let i = 0; i < IDENTITY_LIMIT * 4; i++) {
      const e = { tool: 'Read', tool_use_id: `call-${i}` };
      kernel.record('tool.call', e, ENGINE);
      kernel.record('tool.call', e, ENGINE);
    }
    const snapshot = kernel.snapshot();
    expect(snapshot.counts['tool.call']).toBe(IDENTITY_LIMIT * 4);
    expect(snapshot.duplicates).toBe(IDENTITY_LIMIT * 4);
    expect(snapshot.recent).toHaveLength(EVENT_LIMIT);
    expect(snapshot.discarded).toBe(IDENTITY_LIMIT * 4 - EVENT_LIMIT);
    // An evicted ID may be observed again; the dedupe claim is window-bounded.
    kernel.record('tool.call', { tool: 'Read', tool_use_id: 'call-0' }, ENGINE);
    expect(kernel.snapshot().counts['tool.call']).toBe(IDENTITY_LIMIT * 4 + 1);
  });
  it('does not conflate different event kinds or agent identities', () => {
    const { kernel } = stage();
    kernel.record('tool.call', { tool: 'Agent', tool_use_id: 'a' }, ENGINE);
    kernel.record('agent.spawn', { tool_use_id: 'a' }, ENGINE);
    kernel.record('tool.call', { tool: 'Read', tool_use_id: 'a', agentId: 'child' }, ENGINE);
    expect(kernel.snapshot().counts['tool.call']).toBe(2);
    expect(kernel.snapshot().counts['agent.spawn']).toBe(1);
  });
  it('does not conflate workflow agents that share one tool id', () => {
    const { kernel } = stage();
    kernel.record('agent.spawn', { tool_use_id: 'shared', workflow: { runId: 'wf_run', agentIndex: 1 } }, ENGINE);
    kernel.record('agent.spawn', { tool_use_id: 'shared', workflow: { runId: 'wf_run', agentIndex: 2 } }, ENGINE);
    expect(kernel.snapshot().counts['agent.spawn']).toBe(2);
    expect(kernel.snapshot().duplicates).toBe(0);
  });
  it('deduplicates the same workflow agent even when its tool id changes', () => {
    const { kernel } = stage();
    kernel.record('agent.spawn', { tool_use_id: 'first', workflow: { runId: 'wf_run', agentIndex: 2 } }, ENGINE);
    kernel.record('agent.spawn', { tool_use_id: 'retry', workflow: { runId: 'wf_run', agentIndex: 2 } }, ENGINE);
    expect(kernel.snapshot().counts['agent.spawn']).toBe(1);
    expect(kernel.snapshot().duplicates).toBe(1);
  });
  it('missing and invalid measurements clear earlier known data', () => {
    const { kernel } = stage();
    kernel.record('session.measure', { context: { window: 100, tokens: 20, percent: 20 } }, ENGINE);
    expect(kernel.snapshot().measurement.percent).toBe(20);
    kernel.record('session.measure', { context: { window: 100 } }, ENGINE);
    expect(kernel.snapshot().measurement).toBeNull();
    kernel.record('session.measure', { context: { window: 100, percent: Infinity } }, ENGINE);
    expect(kernel.snapshot().measurement).toBeNull();
    expect(kernel.snapshot().coverage).toBe('incomplete');
  });
  it('legal cold and compacted measurements recover without inventing observer errors', () => {
    const { kernel } = stage();
    for (let i = 0; i < 2; i++) {
      kernel.record('session.measure', { context: { window: 200000 } }, ENGINE);
      expect(kernel.snapshot().measurement).toBeNull();
      expect(kernel.snapshot().observerErrors).toBe(0);
      expect(kernel.snapshot().coverage).toBe('incomplete');
      kernel.record('session.measure', { context: { window: 200000, tokens: 10000, percent: 5 } }, ENGINE);
      expect(kernel.snapshot().measurement.percent).toBe(5);
      expect(kernel.snapshot().observerErrors).toBe(0);
      expect(kernel.snapshot().coverage).toBe('observed');
    }
    kernel.record('session.measure', { context: { window: 200000, percent: -1 } }, ENGINE);
    kernel.record('session.measure', { context: { window: 200000, percent: 5 } }, ENGINE);
    expect(kernel.snapshot().observerErrors).toBe(1);
    expect(kernel.snapshot().coverage).toBe('incomplete');
  });
  it('starts unobserved and exposes immutable copies', () => {
    const { kernel } = stage();
    expect(kernel.snapshot().coverage).toBe('unobserved');
    expect(() => { kernel.snapshot().counts['tool.call'] = 42; }).toThrow();
    expect(() => { kernel.snapshot().recent.push({}); }).toThrow();
    expect(kernel.snapshot().counts['tool.call']).toBe(0);
  });
});
