import { describe, it, expect } from 'vitest';
import { createShadowKernel } from '../hooks/mod/kernel';
import { createOperatorView, registerOperator } from '../hooks/mod/operator';
import { MAX_BYTES, MAX_AGE_MS, evidenceAt } from '../hooks/mod/evidence';
import { makeEvidenceFixture } from './fixtures/mod-evidence';

const node = type => props => ({ type, props });
const flatten = tree => tree && typeof tree === 'object' ? [tree, ...[tree.props?.children ?? []].flat(Infinity).flatMap(flatten)] : [];
function stage(options = {}) {
  const f = options.fixture ?? makeEvidenceFixture();
  const view = createOperatorView(), handlers = new Map(), reads = [], stats = [];
  registerOperator((event, ...args) => { handlers.set(event, args.at(-1)); return {}; }, createShadowKernel(), view);
  const namespaces = {
    session: { surfaces: async () => ['terminal'], root: async () => options.root?.() ?? f.root, id: async () => options.session?.() ?? f.sessionId },
    clock: { now: async () => f.now },
    ui: { open: async () => ({ isPlaced: true }), close: async () => {}, panes: async () => [], invalidate: () => {}, resolve: () => ({ Box: node('Box'), Text: node('Text'), Button: node('Button') }) },
    fs: {
      stat: async (path, opts) => {
        stats.push(path); expect(opts).toEqual({ resolve: true });
        const size = path in f.files ? new TextEncoder().encode(f.files[path]).length : f.reports.includes(path) ? 100 : 0;
        const value = { kind: path === f.root ? 'dir' : 'file', size, mtimeMs: f.now, isLink: false, realPath: path };
        if (options.stat) return options.stat(path, value, stats);
        if (path !== f.root && !(path in f.files) && !f.reports.includes(path)) throw Object.assign(new Error('private missing path'), { code: 'ENOENT' });
        return value;
      },
      read: async path => { reads.push(path); expect(path in f.files).toBe(true); return options.read ? options.read(path, f.files[path]) : f.files[path]; },
    },
  };
  const denyUnexpected = value => new Proxy(value, { get(target, key) { if (!(key in target)) throw new Error(`forbidden capability ${String(key)}`); return target[key]; } });
  const $ = denyUnexpected(Object.fromEntries(Object.entries(namespaces).map(([name, value]) => [name, denyUnexpected(value)])));
  const command = () => handlers.get('command.run')($, { command: '4ge-ops', origin: { kind: 'composer' } });
  const render = () => handlers.get('ui.render')($, { props: { bodyColumns: 80 } }, () => null);
  const buttons = () => flatten(render()).filter(n => n.type === 'Button');
  const refresh = () => buttons().find(b => b.props.key === 'refresh').props.onPress();
  const close = () => handlers.get('ui.close')($, { id: '4ge-ops', origin: { kind: 'person' } }, () => ({}));
  return { f, view, handlers, $, reads, stats, command, refresh, close, render };
}

describe('native source adapter boundary', () => {
  const closeButton = s => flatten(s.render()).find(n => n.props.key === 'close').props.onPress;

  it('a close answered before the observer cancels a pending refresh without losing the label', async () => {
    const s = stage(); await s.command();
    const prior = s.view.evidence, close = closeButton(s);
    let release;
    s.$.session.id = () => new Promise(resolve => { release = resolve; });
    const reading = s.refresh();
    await new Promise(resolve => setImmediate(resolve));
    s.$.ui.panes = async () => [{ id: '4ge-ops', isPlaced: false }];
    await close();
    release(s.f.sessionId); await reading;
    expect(s.view.evidence).toBe(prior);
    expect(s.view.previousSnapshot).toBe(true);
    expect(s.reads).toHaveLength(4);
  });
  it('a close answered before the observer supersedes an older open', async () => {
    const s = stage(); await s.command();
    const close = closeButton(s);
    let release, hosted = true;
    const mutations = [];
    s.$.ui.open = async () => {
      await new Promise(resolve => { release = resolve; });
      mutations.push('open'); hosted = true;
      return { isPlaced: true };
    };
    s.$.ui.close = async () => { mutations.push('close'); hosted = false; };
    s.$.ui.panes = async () => hosted ? [{ id: '4ge-ops', isPlaced: true }] : [];
    const opening = s.command();
    await new Promise(resolve => setImmediate(resolve));
    const closing = close();
    await new Promise(resolve => setImmediate(resolve));
    release();
    const result = await opening; await closing;
    expect(result.text).toMatch(/superseded/);
    expect(mutations).toEqual(['open', 'close']);
    expect(hosted).toBe(false);
    expect(s.view.open).toBe(false);
    expect(s.reads).toHaveLength(4);
  });
  it('a reopen waits for a button close handled before the observer', async () => {
    const s = stage(); await s.command();
    let release, hosted = true;
    const mutations = [];
    s.$.ui.close = async () => {
      await new Promise(resolve => { release = resolve; });
      mutations.push('close'); hosted = false;
    };
    s.$.ui.open = async () => { mutations.push('open'); hosted = true; return { isPlaced: true }; };
    s.$.ui.panes = async () => hosted ? [{ id: '4ge-ops', isPlaced: true }] : [];
    const closing = closeButton(s)();
    await new Promise(resolve => setImmediate(resolve));
    const opening = s.command();
    await new Promise(resolve => setImmediate(resolve));
    release();
    await closing;
    expect((await opening).text).toMatch(/placed/);
    expect(mutations).toEqual(['close', 'open']);
    expect(hosted).toBe(true);
    expect(s.view.open).toBe(true);
    expect(s.reads).toHaveLength(8);
  });
  it('counts a downstream close failure once when invoked by the button', async () => {
    const s = stage(); await s.command();
    s.$.ui.close = e => s.handlers.get('ui.close')(s.$, e, () => { throw new Error('close refused'); });
    await closeButton(s)();
    expect(s.view.uiErrors).toBe(1);
  });
  it('drops a queued button close when an even newer open takes over', async () => {
    const s = stage(); await s.command();
    let release, closes = 0;
    s.$.ui.open = () => new Promise(resolve => { release = resolve; });
    s.$.ui.close = async () => { closes++; };
    const first = s.command();
    await new Promise(resolve => setImmediate(resolve));
    const closing = closeButton(s)();
    s.$.ui.open = async () => ({ isPlaced: true });
    const newest = s.command();
    release({ isPlaced: true });
    expect((await first).text).toMatch(/superseded/);
    await closing;
    expect((await newest).text).toMatch(/placed/);
    expect(closes).toBe(0);
    expect(s.view.open).toBe(true);
    expect(s.reads).toHaveLength(8);
  });
  for (const order of ['open then close', 'close then open']) {
    it(`honors the latest personal request during a delayed button close: ${order}`, async () => {
      const s = stage(); await s.command();
      let release, hosted = true, opens = 0;
      // An earlier hook holds the button request without reaching the observer.
      s.$.ui.close = () => new Promise(resolve => { release = resolve; });
      s.$.ui.open = async () => { opens++; hosted = true; return { isPlaced: true }; };
      s.$.ui.panes = async () => hosted ? [{ id: '4ge-ops', isPlaced: true }] : [];
      const closing = closeButton(s)();
      await new Promise(resolve => setImmediate(resolve));
      const closeLast = order === 'open then close';
      const before = closeLast ? s.command() : null;
      await s.handlers.get('ui.close')(s.$, { id: '4ge-ops', origin: { kind: 'person' } },
        () => { hosted = false; return {}; });
      expect(s.view.open).toBe(false);
      const opening = before ?? s.command();
      release();
      await closing;
      const result = await opening;
      expect(hosted).toBe(!closeLast);
      expect(s.view.open).toBe(!closeLast);
      expect(opens).toBe(closeLast ? 0 : 1);
      expect(result.text).toMatch(closeLast ? /superseded/ : /placed/);
      expect(s.reads).toHaveLength(closeLast ? 4 : 8);
    });
  }
  it('lets the close observer finish and a queued reopen proceed after rejection', async () => {
    const s = stage(); await s.command();
    let release;
    s.$.ui.close = async e => {
      await new Promise(resolve => { release = resolve; });
      return s.handlers.get('ui.close')(s.$, { ...e, origin: { kind: 'plugin' } }, () => { throw new Error('close refused'); });
    };
    const closing = closeButton(s)();
    await new Promise(resolve => setImmediate(resolve));
    const opening = s.command();
    release();
    await closing;
    expect((await opening).text).toMatch(/placed/);
    expect(s.view.open).toBe(true);
    expect(s.view.uiErrors).toBe(1);
    expect(s.reads).toHaveLength(8);
  });
  it('redraws a hosted pane after an indeterminate reopen without a passive read', async () => {
    const s = stage(); await s.command();
    let draws = 0;
    s.$.ui.invalidate = () => { draws++; };
    s.$.ui.open = async () => ({});
    s.$.ui.panes = async () => { throw new Error('unavailable'); };
    await s.command();
    expect(draws).toBeGreaterThan(0);
    expect(JSON.stringify(s.render())).toContain('Previous snapshot');
    await new Promise(resolve => setImmediate(resolve));
    expect(s.reads).toHaveLength(4);
    await s.refresh();
    expect(s.reads).toHaveLength(8);
  });
  it('retains a completed snapshot on invalid clock results and retries', async () => {
    const s = stage(); await s.command();
    const prior = s.view.evidence;
    for (const now of [NaN, Infinity, -1, 1e20]) {
      s.$.clock.now = async () => now;
      await s.refresh();
      expect(s.view.evidence).toBe(prior);
      expect(s.view.capturedAt).toBe(s.f.now);
      expect(s.view.refreshFailed).toBe(true);
    }
    s.$.clock.now = async () => s.f.now;
    await s.refresh();
    expect(s.view.refreshFailed).toBe(false);
    expect(s.reads).toHaveLength(8);
  });
  it('shows the capture timestamp on retained snapshots during retry and reopen', async () => {
    const s = stage(); await s.command();
    const captured = new Date(s.f.now).toISOString();
    s.$.session.id = async () => { throw new Error('unavailable'); };
    await s.refresh();
    expect(JSON.stringify(s.render())).toContain(captured);
    s.$.ui.open = async () => ({ isPlaced: false });
    await s.command();
    expect(JSON.stringify(s.render())).toContain(captured);
  });
  it('inspects all six report stats and keeps the strongest finding and earliest expiry', async () => {
    const f = makeEvidenceFixture();
    const s = stage({ fixture: f, stat: (p, v) => {
      if (p === f.reports[0]) return { ...v, size: 0 };
      if (p === f.reports[1]) return { ...v, mtimeMs: f.now - MAX_AGE_MS - 100 };
      if (p === f.reports[3]) return { ...v, isLink: true };
      if (p === f.reports[5]) return { ...v, mtimeMs: f.now - MAX_AGE_MS - 200 };
      return v;
    } });
    await s.command();
    expect(s.view.evidence[3].state).toBe('unsafe-path');
    expect(s.view.evidence[3].expiresAt).toBe(f.now - 200);
    expect(s.stats.filter(p => f.reports.includes(p))).toHaveLength(6);
    expect(s.reads.some(p => f.reports.includes(p))).toBe(false);
  });
  it('review regression: a failed close and redraw do not request evidence', async () => {
    const s = stage(); await s.command();
    s.$.ui.panes = async () => { throw new Error('PRIVATE metadata failure'); };
    await s.close();
    s.render(); await new Promise(resolve => setImmediate(resolve));
    expect(s.reads).toHaveLength(4);
  });
  it('review regression: a failed retry and later render do not request evidence', async () => {
    const s = stage(); await s.command();
    const { evidence, capturedAt } = s.view;
    s.$.ui.open = async () => { throw new Error('PRIVATE open failure'); };
    s.$.ui.panes = async () => { throw new Error('PRIVATE metadata failure'); };
    expect((await s.command()).text).toContain('could not open');
    expect(s.view.evidence).toBe(evidence);
    expect(s.view.capturedAt).toBe(capturedAt);
    expect(JSON.stringify(s.render())).toContain('Previous snapshot');
    s.render(); await new Promise(resolve => setImmediate(resolve));
    expect(s.reads).toHaveLength(4);
    await s.refresh();
    expect(s.reads).toHaveLength(8);
    expect(s.view.evidence).not.toBe(evidence);
    expect(JSON.stringify(s.render())).not.toContain('Previous snapshot');
  });
  it('drops the prior snapshot if a retry confirms the host removed the pane', async () => {
    const s = stage(); await s.command();
    s.$.session.surfaces = async () => [];
    await s.command();
    expect(s.view.open).toBe(false);
    expect(s.view.evidence).toEqual([]);
    expect(s.view.capturedAt).toBeNull();
    expect(s.reads).toHaveLength(4);
  });
  it('retains a labelled prior snapshot until a pending reopen finishes reading', async () => {
    const s = stage(); await s.command();
    const { evidence } = s.view;
    s.$.ui.open = async () => ({ isPlaced: false });
    await s.command();
    expect(s.view.evidence).toBe(evidence);
    expect(JSON.stringify(s.render())).toContain('Previous snapshot');
    await new Promise(resolve => setImmediate(resolve));
    expect(s.view.evidence).not.toBe(evidence);
    expect(s.reads).toHaveLength(8);
  });
  it('keeps evidence on a surface-less retry if the host still lists the pane', async () => {
    const s = stage(); await s.command();
    const { evidence, capturedAt } = s.view;
    s.$.session.surfaces = async () => [];
    s.$.ui.panes = async () => [{ id: '4ge-ops', isPlaced: true }];
    await s.command();
    expect(s.view.evidence).toBe(evidence);
    expect(s.view.capturedAt).toBe(capturedAt);
    expect(JSON.stringify(s.render())).toContain('Previous snapshot');
    expect(s.reads).toHaveLength(4);
  });
  it('reports a failed session lookup without discarding the last completed snapshot', async () => {
    const s = stage(); await s.command();
    const { evidence, capturedAt } = s.view;
    const root = s.$.session.root;
    s.$.session.root = async () => { throw new Error('PRIVATE'); };
    await s.refresh();
    expect(s.view.evidence).toBe(evidence);
    expect(s.view.capturedAt).toBe(capturedAt);
    expect(JSON.stringify(s.render())).toMatch(/Refresh failed.*previous snapshot/i);
    expect(JSON.stringify(s.render())).not.toContain('PRIVATE');
    s.$.session.root = root;
    await s.refresh();
    expect(s.view.evidence).not.toBe(evidence);
    expect(JSON.stringify(s.render())).not.toMatch(/Refresh failed/);
  });
  it('retains untimed error cards on a failed lookup and replaces them on successful retry', async () => {
    const s = stage();
    const root = s.$.session.root, id = s.$.session.id;
    s.$.session.root = async () => 'relative-root';
    await s.command();
    const prior = s.view.evidence;
    expect(prior.map(card => card.state)).toEqual(Array(4).fill('unsafe-path'));
    expect(s.view.capturedAt).toBeNull();
    s.$.session.root = root;
    s.$.session.id = async () => { throw new Error('PRIVATE lookup'); };
    await s.refresh();
    expect(s.view.evidence).toBe(prior);
    expect(s.view.capturedAt).toBeNull();
    expect(JSON.stringify(s.render())).toMatch(/Refresh failed.*previous snapshot/i);
    expect(s.reads).toHaveLength(0);
    s.$.session.id = id;
    await s.refresh();
    expect(s.view.evidence).not.toBe(prior);
    expect(s.view.capturedAt).toBe(s.f.now);
    expect(s.view.refreshFailed).toBe(false);
    expect(s.reads).toHaveLength(4);
  });
  it('retains no invented evidence on an initial lookup error', async () => {
    const s = stage();
    s.$.session.root = async () => { throw new Error('PRIVATE'); };
    await s.command();
    expect(s.view.evidence.map(card => card.state)).toEqual(Array(4).fill('unreadable'));
    expect(s.view.capturedAt).toBeNull();
  });
  it('review regression: retained, denied and unknown closes preserve the snapshot', async () => {
    for (const mode of ['retain', 'deny', 'unknown']) {
      const s = stage(); await s.command();
      const evidence = s.view.evidence, capturedAt = s.view.capturedAt;
      s.$.ui.panes = async () => { if (mode === 'unknown') throw new Error('metadata'); return [{ id: '4ge-ops', isPlaced: true }]; };
      const closing = s.handlers.get('ui.close')(s.$, { id: '4ge-ops' }, () => { if (mode === 'deny') throw new Error('refused'); return {}; });
      if (mode === 'deny') await expect(closing).rejects.toThrow('refused'); else await closing;
      expect(s.view.evidence).toBe(evidence);
      expect(s.view.capturedAt).toBe(capturedAt);
      expect(s.view.open).toBe(true);
    }
  });
  it('only reads the four canonical JSON sources and stats six report files', async () => {
    const s = stage(); await s.command();
    expect(s.reads).toEqual(Object.keys(s.f.files));
    expect(s.stats.filter(path => s.f.reports.includes(path))).toEqual(s.f.reports);
    expect(s.stats).toHaveLength(15); // root + pre/post stats for four files + six reports
    expect(s.view.evidence.map(c => c.state)).toEqual(['unverified', 'unverified', 'unverified', 'unverified']);
    expect(JSON.stringify(s.view)).not.toMatch(/PRIVATE|private-path/);
  });
  it('a missing source replaces its old projection on refresh without fallback', async () => {
    const s = stage(); await s.command();
    delete s.f.files[`${s.f.root}/_runs/forge-board/latest.json`];
    await s.refresh();
    expect(s.view.evidence[0].state).toBe('missing');
    expect(s.view.evidence[0].facts).toEqual([]);
    expect(s.stats.some(p => /current\/|history\/|transcript/.test(p))).toBe(false);
  });
  it('corrupt JSON stays corrupt and error messages never reach the pane', async () => {
    const f = makeEvidenceFixture();
    f.files[`${f.root}/_runs/os/forge-progress.json`] = '{ PRIVATE';
    const s = stage({ fixture: f, stat: (p, v) => { if (p.endsWith('hud-board.json')) throw new Error('PRIVATE filesystem failure'); return v; } });
    await s.command();
    expect(s.view.evidence[1].state).toBe('corrupt');
    expect(s.view.evidence[2].state).toBe('unreadable');
    expect(JSON.stringify(s.view)).not.toContain('PRIVATE');
  });
  it('refuses symlinked files and redirected ancestor paths before reading bytes', async () => {
    for (const change of [v => ({ ...v, isLink: true }), v => ({ ...v, realPath: '/outside/private.json' }), v => ({ ...v, realPath: undefined })]) {
      const s = stage({ stat: (p, v) => p.endsWith('latest.json') ? change(v) : v });
      await s.command();
      expect(s.view.evidence[0].state).toBe('unsafe-path');
      expect(s.reads.some(p => p.endsWith('latest.json'))).toBe(false);
    }
  });
  it('refuses a redirected project root and network/device roots', async () => {
    const redirected = stage({ stat: (p, v) => v.kind === 'dir' ? { ...v, realPath: '/elsewhere' } : v });
    await redirected.command(); expect(redirected.reads).toEqual([]);
    expect(redirected.view.evidence.every(c => c.state === 'unsafe-path')).toBe(true);
    const network = stage({ root: () => '\\\\server\\project' });
    await network.command(); expect(network.stats).toEqual([]); expect(network.reads).toEqual([]);
  });
  it('bounds bytes both before reading and after a racing growth', async () => {
    const huge = stage({ stat: (p, v) => p.endsWith('latest.json') ? { ...v, size: MAX_BYTES + 1 } : v });
    await huge.command(); expect(huge.view.evidence[0].state).toBe('oversize');
    expect(huge.reads.some(p => p.endsWith('latest.json'))).toBe(false);
    const grown = stage({ read: (p, text) => p.endsWith('latest.json') ? '💡'.repeat(MAX_BYTES / 3) : text });
    await grown.command(); expect(grown.view.evidence[0].state).toBe('oversize');
  });
  it('discards a source whose stat changed across the read', async () => {
    const s = stage({ stat: (p, v, calls) => p.endsWith('latest.json') && calls.filter(x => x === p).length > 1 ? { ...v, mtimeMs: v.mtimeMs + 1 } : v });
    await s.command(); expect(s.view.evidence[0].state).toBe('changed'); expect(s.view.evidence[0].facts).toEqual([]);
  });
  it('rejects an absent, empty, newer, stale or redirected report without reading reports', async () => {
    for (const [change, expected] of [
      [() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, 'missing'],
      [v => ({ ...v, size: 0 }), 'incomplete'],
      [v => ({ ...v, mtimeMs: v.mtimeMs + 1 }), 'incomplete'],
      [v => ({ ...v, mtimeMs: v.mtimeMs - 900000 }), 'stale'],
      [v => ({ ...v, isLink: true }), 'unsafe-path'],
    ]) {
      const s = stage({ stat: (p, v) => p.endsWith('.md') ? change(v) : v });
      await s.command(); expect(s.view.evidence[3].state).toBe(expected);
      expect(s.reads.some(p => p.endsWith('.md'))).toBe(false);
    }
  });
  it('discards the whole snapshot when session or active project changes mid-read', async () => {
    for (const key of ['root', 'session']) {
      const f = makeEvidenceFixture(); let n = 0;
      const s = stage({ fixture: f, [key]: () => ++n === 1 ? (key === 'root' ? f.root : f.sessionId) : 'changed' });
      await s.command(); expect(s.view.evidence.every(c => c.state === 'changed')).toBe(true);
    }
  });
  it('expires a DFE projection at the oldest report boundary, even with a fresh index', async () => {
    const s = stage({ stat: (p, v) => p.endsWith('.md') ? { ...v, mtimeMs: v.mtimeMs - MAX_AGE_MS + 1000 } : v });
    await s.command();
    expect(s.view.evidence[3].state).toBe('unverified');
    expect(s.view.evidence[3].expiresAt).toBe(s.f.now + 1000);
    expect(evidenceAt(s.view.evidence[3], s.f.now + 1001).state).toBe('stale');
    expect(s.view.evidence[0].expiresAt).toBe(s.f.now + MAX_AGE_MS);
  });
  it('serializes double refresh presses and abandons results after close/re-open', async () => {
    let release, entered;
    const waiting = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    let held = false;
    const s = stage({ read: async (p, text) => { if (!held) { held = true; entered(); await waiting; } return text; } });
    const opening = s.command(); await started;
    await s.refresh(); expect(s.reads).toHaveLength(1);
    await s.close(); await s.command(); expect(s.reads).toHaveLength(5);
    release(); await opening;
    expect(s.view.evidence).toHaveLength(4);
    expect(s.view.refreshing).toBe(false);
    await s.refresh(); expect(s.view.evidence).toHaveLength(4);
    await s.close();
    const reads = s.reads.length;
    // No automatic polling or reads after close.
    await Promise.resolve(); expect(s.reads).toHaveLength(reads);
  });
  it('an older refresh finishing cannot unlock the newer generation', async () => {
    let oldRelease, newRelease, oldEntered, newEntered, count = 0;
    const oldWait = new Promise(resolve => { oldRelease = resolve; });
    const newWait = new Promise(resolve => { newRelease = resolve; });
    const oldStart = new Promise(resolve => { oldEntered = resolve; });
    const newStart = new Promise(resolve => { newEntered = resolve; });
    const s = stage({ read: async (p, text) => {
      if (++count === 1) { oldEntered(); await oldWait; }
      else if (count === 2) { newEntered(); await newWait; }
      return text;
    } });
    const older = s.command(); await oldStart;
    await s.close();
    const newer = s.command(); await newStart;
    oldRelease(); await older;
    expect(s.view.refreshing).toBe(true);
    await s.refresh(); expect(s.reads).toHaveLength(2);
    newRelease(); await newer;
    expect(s.view.refreshing).toBe(false);
    expect(s.view.evidence).toHaveLength(4);
    expect(s.reads).toHaveLength(5);
  });
});
