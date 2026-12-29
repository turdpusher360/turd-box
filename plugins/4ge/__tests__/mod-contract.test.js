import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('typescript');

const plugin = path.resolve(import.meta.dirname, '..');
const mod = path.join(plugin, 'hooks/mod');
const production = fs.readdirSync(mod).filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)).map(name =>
  ts.createSourceFile(name, fs.readFileSync(path.join(mod, name), 'utf8'), ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
const visit = (node, fn) => { fn(node); ts.forEachChild(node, child => visit(child, fn)); };

describe('native Mod source contract', () => {
  it('preserves the native module, classic hook behavior inventory, and command manifest', () => {
    const hooks = fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8');
    const classic = JSON.parse(hooks);
    expect(classic.modules).toEqual(['./mod/register.tsx']);
    expect(classic.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.cjs"', timeout: 35 }] }]);
    const otherEvents = { ...classic.hooks };
    delete otherEvents.SessionStart;
    // Advance this checked-in baseline only when a non-SessionStart classic hook changes intentionally.
    const baseline = JSON.parse(fs.readFileSync(path.join(plugin, '__tests__/fixtures/classic-hooks-baseline.json'), 'utf8'));
    expect(otherEvents).toEqual(baseline);
    // R4 changes only startup scheduling. Expanding the registry must recover
    // every recorded base consumer, argument and timeout in the same order.
    const startup = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/session-start.json'), 'utf8'));
    const expanded = [{ hooks: [startup.sync, ...startup.hooks].map((hook, index) => ({
      type: 'command',
      command: `node "\${${index === 0 ? 'CLAUDE_PLUGIN_ROOT' : 'CLAUDE_PLUGIN_DATA'}}/hooks/${hook.file}"${hook.args ? ' ' + hook.args.join(' ') : ''}`,
      timeout: hook.timeout,
    })) }];
    expect(expanded).toEqual([
      { hooks: [
        { type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/sync-to-data.cjs"', timeout: 10 },
        { type: 'command', command: 'node "${CLAUDE_PLUGIN_DATA}/hooks/os-boot.cjs"', timeout: 15 },
        { type: 'command', command: 'node "${CLAUDE_PLUGIN_DATA}/hooks/file-integrity-guard.cjs" boot', timeout: 15 },
        { type: 'command', command: 'node "${CLAUDE_PLUGIN_DATA}/hooks/whats-new.cjs"', timeout: 5 },
        { type: 'command', command: 'node "${CLAUDE_PLUGIN_DATA}/hooks/telemetry-session.cjs"', timeout: 3 },
        { type: 'command', command: 'node "${CLAUDE_PLUGIN_DATA}/hooks/license-refresh.cjs"', timeout: 5 },
      ] },
    ]);
    const pluginManifest = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8'));
    expect(pluginManifest).not.toHaveProperty('hooks');
    expect(pluginManifest).not.toHaveProperty('modules');
  });
  it('limits every native capability call to the explicit read-only UI/metadata allowlist', () => {
    const calls = new Set();
    for (const file of production) visit(file, node => {
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText(file);
        if (name.startsWith('$.')) calls.add(name);
        expect(['require', 'eval', 'setTimeout', 'setInterval']).not.toContain(name);
        expect(node.expression.kind).not.toBe(ts.SyntaxKind.ImportKeyword);
      }
      if (ts.isNewExpression(node)) expect(node.expression.getText(file)).not.toBe('Function');
      if (ts.isImportDeclaration(node)) {
        const name = node.moduleSpecifier.text;
        expect(name.startsWith('./') || (name === 'claude-code' && node.importClause?.isTypeOnly === true)).toBe(true);
      }
    });
    expect([...calls].sort()).toEqual([
      '$.clock.now', '$.command.register', '$.fs.read', '$.fs.stat', '$.session.id', '$.session.root',
      '$.session.surfaces', '$.ui.close', '$.ui.invalidate', '$.ui.open', '$.ui.panes', '$.ui.resolve',
    ]);
  });
  it('registers a fixed event surface and ends every observed execution handler with one original continuation', () => {
    const events = [];
    const observed = ['session.start', 'tool.call', 'agent.spawn', 'turn.complete', 'session.measure'];
    for (const file of production) visit(file, node => {
      if (!ts.isCallExpression(node) || node.expression.getText(file) !== 'on') return;
      expect(ts.isStringLiteral(node.arguments[0])).toBe(true);
      const event = node.arguments[0].text;
      events.push(event);
      if (!observed.includes(event)) return;
      const handler = node.arguments.at(-1), continuations = [];
      visit(handler, child => { if (ts.isCallExpression(child) && child.expression.getText(file) === 'next') continuations.push(child); });
      expect(continuations).toHaveLength(1);
      expect(continuations[0].arguments.map(arg => arg.getText(file))).toEqual(['e']);
      expect(handler.body.statements.at(-1).getText(file)).toBe('return next(e)');
    });
    expect(events.sort()).toEqual([...observed, 'command.run', 'ui.close', 'ui.render'].sort());
  });
});
