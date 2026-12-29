import { describe, it, expect } from 'vitest';
import { createShadowKernel } from '../hooks/mod/kernel';
import { registerShadow } from '../hooks/mod/shadow';
import { createOperatorView, registerOperator } from '../hooks/mod/operator';

const origin = { plugin: 'engine', tier: 'core' };
function stage(overrides = {}) {
  const handlers = new Map();
  const kernel = createShadowKernel(() => 1234);
  const view = createOperatorView();
  registerShadow((event, handler) => { handlers.set(event, handler); return {}; }, kernel, view);
  registerOperator((event, ...args) => { handlers.set(event, args.at(-1)); return { catch() {} }; }, kernel, view);
  const calls = [];
  const element = type => props => ({ type, props });
  const allowed = {
    command: { register: async e => { calls.push(['register', e]); } },
    session: { surfaces: async () => ['terminal'] },
    ui: {
      open: async e => { calls.push(['open', e]); return { isPlaced: true }; },
      close: async e => { calls.push(['close', e]); },
      panes: async () => [],
      invalidate: e => { calls.push(['invalidate', e]); },
      resolve: () => ({ Box: element('Box'), Text: element('Text'), Button: element('Button') }),
    },
    ...overrides,
  };
  const $ = new Proxy(allowed, { get(target, key) { if (!(key in target)) throw new Error(`forbidden host namespace ${String(key)}`); return target[key]; } });
  const command = (kind, args = '') => handlers.get('command.run')($, { command: '4ge-ops', origin: { kind }, args, presentation: { columns: 80, isFullscreen: false } });
  return { handlers, kernel, view, calls, $, command };
}
const flatten = node => node && typeof node === 'object'
  ? [node, ...[node.props?.children ?? []].flat(Infinity).flatMap(flatten)] : [];

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('placement regression', () => {
  it('distinguishes suggest from suggestion and preserves an outstanding open', async () => {
    const s = stage(), opening = deferred();
    s.$.ui.open = () => opening.promise;
    const pending = s.command('composer', 'suggestion');
    const generation = s.view.generation;
    expect(generation).toBe(1);
    expect((await s.command('composer', 'suggest resume')).text).toContain('/4ge:recall');
    expect(s.view.generation).toBe(generation);
    opening.resolve({ isPlaced: false });
    expect((await pending).text).toContain('pending');
    expect(s.view.awaitingFirstDraw).toBe(generation);
  });
  it('keeps an unplaced pane pending without reading canonical evidence', async () => {
    const s = stage(); let reads = 0;
    s.$.session.root = async () => { reads++; return '/project'; };
    s.$.ui.open = async () => ({ isPlaced: false, reason: 'no-surface: PRIVATE\u001b[31m' });
    const answer = await s.command('composer');
    expect(s.view.open).toBe(true);
    expect(s.view.placement).toBe('pending');
    expect(answer.text).toMatch(/waiting|pending/i);
    expect(answer.text).not.toMatch(/PRIVATE|\u001b/);
    expect(reads).toBe(0);
    expect(s.view.evidence).toEqual([]);
  });
  it('reports placement only after the host confirms it', async () => {
    const s = stage(); const opening = deferred();
    s.$.ui.open = () => opening.promise;
    const result = s.command('composer');
    await Promise.resolve();
    expect(s.view.open).toBe(false);
    opening.resolve({ isPlaced: true });
    expect((await result).text).toMatch(/placed/);
    expect(s.view.placement).toBe('placed');
  });
  it('rejects an open without leaking its error or reading evidence', async () => {
    const s = stage(); let reads = 0;
    s.$.session.root = async () => { reads++; return '/project'; };
    s.$.ui.open = async () => { throw new Error('PRIVATE refusal'); };
    expect((await s.command('composer')).text).toMatch(/could not open/);
    expect(s.view.open).toBe(false);
    expect(s.view.uiErrors).toBe(1);
    expect(reads).toBe(0);
    expect(JSON.stringify(s.view)).not.toContain('PRIVATE');
  });
  it('reconciles an indeterminate open with hosted placement metadata', async () => {
    for (const placed of [true, false]) {
      const s = stage();
      s.$.ui.open = async () => undefined;
      s.$.ui.panes = async () => [{ id: '4ge-ops', isPlaced: placed }];
      const answer = await s.command('composer');
      expect(s.view.open).toBe(true);
      expect(s.view.placement).toBe(placed ? 'placed' : 'pending');
      expect(answer.text).toMatch(placed ? /placed/ : /waiting|pending/i);
    }
  });
  it('does not claim placement for missing or malformed pane metadata', async () => {
    for (const panes of [[], undefined, [{ id: '4ge-ops' }]]) {
      const s = stage(); let reads = 0;
      s.$.ui.open = async () => undefined;
      s.$.ui.panes = async () => panes;
      s.$.session.root = async () => { reads++; return '/project'; };
      expect((await s.command('composer')).text).toMatch(/unverified/);
      expect(s.view.placement).not.toBe('placed');
      expect(reads).toBe(0);
    }
  });
  it('retains a previously hosted pane when a retry and metadata query fail', async () => {
    const s = stage(); s.$.ui.open = async () => ({ isPlaced: true });
    await s.command('composer');
    s.$.ui.open = async () => { throw new Error('PRIVATE failure'); };
    s.$.ui.panes = async () => { throw new Error('PRIVATE metadata'); };
    await s.command('composer');
    expect(s.view.open).toBe(true);
    expect(s.view.placement).toBe('unknown');
  });
  it('accepts a later render as placement evidence for a pending pane', async () => {
    const s = stage(); let reads = 0;
    s.$.ui.open = async () => ({ isPlaced: false, reason: 'no-surface' });
    s.$.session.root = async () => { reads++; return '/project'; };
    await s.command('composer');
    expect(reads).toBe(0);
    const tree = s.handlers.get('ui.render')(s.$, { props: { bodyColumns: 80 } }, () => null);
    expect(tree).not.toBeNull();
    expect(s.view.placement).toBe('placed');
    expect(reads).toBe(1);
  });
  it('orders rapid opens so a late rejection cannot clear the newer pane', async () => {
    const s = stage(); const first = deferred(), started = deferred(); let opens = 0;
    s.$.ui.open = () => { opens++; if (opens === 1) { started.resolve(); return first.promise; } return Promise.resolve({ isPlaced: true }); };
    const older = s.command('composer'); await started.promise;
    const newer = s.command('composer');
    await Promise.resolve(); expect(opens).toBe(1);
    first.reject(new Error('PRIVATE old failure'));
    expect((await older).text).toMatch(/superseded/);
    expect((await newer).text).toMatch(/placed/);
    expect(s.view.open).toBe(true);
    expect(s.view.placement).toBe('placed');
  });
  it('closes after a pending host open settles, without a ghost pane', async () => {
    const s = stage(); const first = deferred(), started = deferred(); let hosted = false, closes = 0;
    s.$.ui.open = async () => { started.resolve(); await first.promise; hosted = true; return { isPlaced: true }; };
    s.$.ui.panes = async () => hosted ? [{ id: '4ge-ops', isPlaced: true }] : [];
    const opening = s.command('composer'); await started.promise;
    const closing = s.handlers.get('ui.close')(s.$, {}, () => { closes++; hosted = false; return { original: true }; });
    await Promise.resolve(); expect(closes).toBe(0);
    first.resolve(); await opening;
    expect(await closing).toEqual({ original: true });
    expect(closes).toBe(1);
    expect(hosted).toBe(false);
    expect(s.view.open).toBe(false);
  });
  it('reopens after an overlapping close, preserving the latest command', async () => {
    const s = stage(); const closing = deferred(); let hosted = true;
    s.$.ui.open = async () => { hosted = true; return { isPlaced: true }; };
    s.$.ui.panes = async () => hosted ? [{ id: '4ge-ops', isPlaced: true }] : [];
    await s.command('composer');
    const close = s.handlers.get('ui.close')(s.$, {}, async () => { await closing.promise; hosted = false; return {}; });
    const reopen = s.command('composer');
    closing.resolve(); await close;
    expect((await reopen).text).toMatch(/placed/);
    expect(hosted).toBe(true);
    expect(s.view.open).toBe(true);
  });
});

describe('read-only native operator', () => {
  it('registers only its immediate command and preserves the startup continuation', async () => {
    const s = stage();
    const e = Object.freeze({ cwd: '/project', isInteractive: true, surface: 'terminal' });
    const result = Object.freeze({ original: true });
    let passed = 0;
    expect(await s.handlers.get('session.start')(s.$, e, value => { passed++; expect(value).toBe(e); return result; })).toBe(result);
    expect(passed).toBe(1);
    expect(s.calls).toEqual([['register', { name: '4ge-ops', description: 'Inspect 4ge activity and evidence, or type /4ge-ops suggest resume for a command suggestion', immediate: true }]]);
    expect(s.view.open).toBe(false);
  });
  it('registration failure remains visible without breaking startup', async () => {
    const s = stage({ command: { register: async () => { throw new Error('private error'); } } });
    const result = {};
    expect(await s.handlers.get('session.start')(s.$, {}, () => result)).toBe(result);
    expect(s.view.uiErrors).toBe(1);
    expect(s.kernel.snapshot().coverage).toBe('incomplete');
  });
  it('SDK, peer and plugin commands cannot open or read anything', async () => {
    const s = stage();
    for (const kind of ['sdk', 'peer', 'plugin']) expect((await s.command(kind)).text).toMatch(/person/);
    expect(s.calls).toEqual([]);
    expect(s.view.open).toBe(false);
  });
  it('a human command opens a focused pane after confirmed placement', async () => {
    const s = stage();
    for (const kind of ['composer', 'bridge']) expect((await s.command(kind)).text).toBe('4ge operator pane is placed.');
    expect(s.calls.filter(([name]) => name === 'open')).toEqual(Array(2).fill(['open', { id: '4ge-ops', title: '4ge Operator', focus: true, closeOnEscape: true }]));
    expect(s.view.open).toBe(true);
  });
  it('headless and failed UI reads do not claim an open pane', async () => {
    const headless = stage({ session: { surfaces: async () => [] } });
    expect((await headless.command('composer')).text).toMatch(/no UI surface/);
    expect(headless.calls).toEqual([]);
    const broken = stage({ session: { surfaces: async () => { throw new Error('secret'); } } });
    expect((await broken.command('composer')).text).toMatch(/unverified/);
    expect(broken.view.open).toBe(false);
    expect(broken.view.uiErrors).toBe(1);
  });
  it('renders a bounded, content-free activity view at narrow and wide sizes', async () => {
    const s = stage();
    await s.command('composer');
    for (let i = 0; i < 150; i++) s.kernel.record('tool.call', { tool: 'Bash', command: 'never-display-me', tool_use_id: `call-${i}` }, origin);
    for (const width of [24, 100]) {
      const tree = s.handlers.get('ui.render')(s.$, { props: { bodyColumns: width } }, () => { throw new Error('unexpected fallthrough'); });
      const nodes = flatten(tree);
      expect(nodes.filter(n => n.type === 'Button').map(n => n.props.key)).toEqual(['refresh', 'close']);
      const text = JSON.stringify(tree);
      expect(text).toContain('Tool calls observed: 150');
      expect(text).toContain('Context: unknown');
      expect(text).not.toContain('never-display-me');
      expect(nodes.filter(n => n.type === 'Text' && /^#\d/.test(n.props.children))).toHaveLength(8);
      expect(nodes.find(n => n.type === 'Box' && n.props.children?.[0]?.type === 'Button').props.flexDirection).toBe(width < 56 ? 'column' : 'row');
      nodes.find(n => n.type === 'Button' && n.props.key === 'refresh').props.onPress();
    }
    expect(s.calls.every(([kind]) => ['open', 'invalidate'].includes(kind))).toBe(true);
  });
  it('closed render and close events preserve their original continuations', async () => {
    const s = stage();
    const e = Object.freeze({ id: '4ge-ops', origin: { kind: 'person' } });
    const result = {};
    expect(s.handlers.get('ui.render')(s.$, e, input => { expect(input).toBe(e); return result; })).toBe(result);
    s.view.open = true;
    expect(await s.handlers.get('ui.close')(s.$, e, input => { expect(input).toBe(e); return result; })).toBe(result);
    expect(s.view.open).toBe(false);
  });
  it('preserves a denied or short-circuited close and a still-hosted pane', async () => {
    const s = stage();
    await s.command('composer');
    s.$.ui.panes = async () => [{ id: '4ge-ops', isShown: false, isPlaced: false }];
    const e = Object.freeze({ id: '4ge-ops', origin: { kind: 'person' } });
    for (const result of [Object.freeze({ deny: 'runtime refusal' }), Object.freeze({ value: undefined })]) {
      let calls = 0;
      expect(await s.handlers.get('ui.close')(s.$, e, value => { calls++; expect(value).toBe(e); return result; })).toBe(result);
      expect(calls).toBe(1);
      expect(s.view.open).toBe(true);
      expect(s.view.closeStatus).toBe('retained');
    }
    s.$.ui.panes = async () => { throw new Error('PRIVATE query failure'); };
    await s.handlers.get('ui.close')(s.$, e, () => ({ value: undefined }));
    expect(s.view.open).toBe(true);
    expect(s.view.closeStatus).toBe('unknown');
    expect(JSON.stringify(s.view)).not.toContain('PRIVATE');
    const failure = new Error('downstream failure'); let calls = 0;
    await expect(s.handlers.get('ui.close')(s.$, e, () => { calls++; throw failure; })).rejects.toBe(failure);
    expect(calls).toBe(1);
  });
  it('live redraw failure cannot change or retry an execution event', async () => {
    const handlers = new Map();
    const kernel = createShadowKernel(() => 1234);
    registerShadow((event, handler) => { handlers.set(event, handler); return {}; }, kernel, { open: true, uiErrors: 0 });
    const $ = { ui: { invalidate() { throw new Error('private UI error'); } } };
    const input = Object.freeze({ tool: 'Read' });
    const result = Object.freeze({ deny: 'canonical denial' });
    let calls = 0;
    const next = e => { calls++; expect(e).toBe(input); return result; };
    next.origin = origin;
    expect(await handlers.get('tool.call')($, input, next)).toBe(result);
    expect(calls).toBe(1);
    expect(kernel.snapshot().coverage).toBe('incomplete');
  });
});
