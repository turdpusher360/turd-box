import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const _require = createRequire(import.meta.url);
const ADAPTER_PATH = path.resolve(__dirname, '../hud-gemini-adapter.cjs');
const { stripAnsi, resolvePalette } = _require(path.resolve(__dirname, '../hud-palette.cjs'));
const { buildCanonicalState } = _require(path.resolve(__dirname, '../hud-state.cjs'));
const { renderContextZone, renderContextCompact } = _require(path.resolve(__dirname, '../hud-zone-context.cjs'));

function requireFresh() {
  for (const key of Object.keys(_require.cache)) {
    if (key.includes('hud-gemini-adapter') || key.includes('hud-surface-host') || key.includes('hud-engine') || key.includes('hud-data-loader')) {
      delete _require.cache[key];
    }
  }
  return _require(ADAPTER_PATH);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeOgSampleTick1(workspaceDir) {
  return {
    cwd: workspaceDir,
    session_id: '',
    conversation_id: '',
    transcript_path: path.join(workspaceDir, 'brain', '.system_generated', 'logs', 'transcript.jsonl'),
    model: {
      id: 'Gemini 4 Carbon (High)',
      display_name: 'Gemini 4 Carbon (High)',
    },
    workspace: {
      current_dir: workspaceDir,
      project_dir: workspaceDir,
    },
    version: '1.5.14',
    context_window: {
      total_input_tokens: 0,
      total_output_tokens: 0,
      context_window_size: 0,
      used_percentage: 0,
      remaining_percentage: 0,
      current_usage: null,
    },
    exceeds_200k_tokens: null,
    product: 'antigravity',
    agent_state: 'authenticating',
    sandbox: { enabled: false },
    terminal_width: 80,
  };
}

function makeOgSampleTick5Working(workspaceDir) {
  return {
    cwd: workspaceDir,
    session_id: '00000000-0000-4000-8000-000000000001',
    conversation_id: '00000000-0000-4000-8000-000000000001',
    transcript_path: path.join(workspaceDir, 'brain', '00000000-0000-4000-8000-000000000001', 'transcript.jsonl'),
    model: {
      id: 'Gemini 4 Neon (XHigh)',
      display_name: 'Gemini 4 Neon (XHigh)',
      effort: 'xhigh',
    },
    workspace: {
      current_dir: workspaceDir,
      project_dir: workspaceDir,
    },
    version: '1.5.14',
    context_window: {
      total_input_tokens: 0,
      total_output_tokens: 0,
      context_window_size: 1048576,
      used_percentage: 0,
      remaining_percentage: 100,
      current_usage: null,
    },
    exceeds_200k_tokens: null,
    product: 'antigravity',
    quota: {
      '3p-5h': { remaining_fraction: 1, reset_time: '2026-11-22T21:20:59Z', reset_in_seconds: 17998 },
      '3p-weekly': { remaining_fraction: 1, reset_time: '2026-11-29T16:20:59Z', reset_in_seconds: 604798 },
      'gemini-5h': { remaining_fraction: 0.8554992, reset_time: '2026-11-22T19:45:39Z', reset_in_seconds: 12278 },
      'gemini-weekly': { remaining_fraction: 0.6131005, reset_time: '2026-11-28T09:43:27Z', reset_in_seconds: 494546 },
    },
    agent_state: 'working',
    vcs: { type: 'git' },
    cycle_mode: 'plan',
    sandbox: { enabled: false },
    terminal_width: 180,
  };
}

function makeOgSampleTick10Complete(workspaceDir) {
  return {
    cwd: workspaceDir,
    session_id: '00000000-0000-4000-8000-000000000001',
    conversation_id: '00000000-0000-4000-8000-000000000001',
    transcript_path: path.join(workspaceDir, 'brain', '00000000-0000-4000-8000-000000000001', 'transcript.jsonl'),
    model: {
      id: 'Gemini 4 Neon (XHigh)',
      display_name: 'Gemini 4 Neon (XHigh)',
      effort: 'xhigh',
    },
    workspace: {
      current_dir: workspaceDir,
      project_dir: workspaceDir,
    },
    version: '1.5.14',
    context_window: {
      total_input_tokens: 28015,
      total_output_tokens: 38,
      context_window_size: 1048576,
      used_percentage: 2.6717185974121094,
      remaining_percentage: 97.32828140258789,
      current_usage: {
        input_tokens: 20343,
        output_tokens: 38,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
    exceeds_200k_tokens: false,
    product: 'antigravity',
    quota: {
      '3p-5h': { remaining_fraction: 1, reset_time: '2026-11-22T21:21:00Z', reset_in_seconds: 17996 },
      '3p-weekly': { remaining_fraction: 1, reset_time: '2026-11-29T16:21:00Z', reset_in_seconds: 604796 },
      'gemini-5h': { remaining_fraction: 0.8554992, reset_time: '2026-11-22T19:45:39Z', reset_in_seconds: 12275 },
      'gemini-weekly': { remaining_fraction: 0.6131005, reset_time: '2026-11-28T09:43:27Z', reset_in_seconds: 494543 },
    },
    agent_state: 'idle',
    vcs: { type: 'git', branch: 'agy/hud-adapter' },
    cycle_mode: 'plan',
    sandbox: { enabled: false },
    terminal_width: 180,
  };
}

describe('hud-gemini-adapter', () => {
  let tmpRoot;
  let stateDir;
  let savedCompanionPath;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-gemini-adapter-'));
    stateDir = path.join(tmpRoot, '_runs', 'os');
    fs.mkdirSync(stateDir, { recursive: true });
    savedCompanionPath = process.env.COMPANION_STATE_PATH;
    process.env.COMPANION_STATE_PATH = path.join(stateDir, '.companion-state.json');
    fs.writeFileSync(
      path.join(stateDir, 'session-meta.json'),
      JSON.stringify({
        session_id: 'gemini-test',
        model: 'claude-opus-4-6',
        est_context_pct: 11,
        tool_count_running: 3,
      }),
    );
  });

  afterEach(() => {
    if (savedCompanionPath === undefined) delete process.env.COMPANION_STATE_PATH;
    else process.env.COMPANION_STATE_PATH = savedCompanionPath;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('buildRawState uses the shared surface host for workspace-backed HUD state', () => {
    const adapter = requireFresh();
    expect(adapter.usesSurfaceHost).toBe(true);

    const state = adapter.buildRawState({
      workspace: tmpRoot,
      context_usage: 0.42,
      terminal_width: 120,
      git_branch: 'gemini/main',
      model: 'gemini-3-pro',
    });

    expect(state.projectRoot).toBe(tmpRoot);
    expect(state.session.id).toBe('gemini-test');
    expect(state.session.contextPct).toBe(42);
    expect(state.terminal.cols).toBe(120);
    expect(state.git.branch).toBe('gemini/main');
    expect(state.context.trigger).toBe('gemini-statusline');
    expect(state.session.agentCli).toBe('agy');
    expect(state.session.modelId).toBe('gemini-3-pro');
    expect(state.session.agentModel).toBe('gemini-3-pro');
  });

  it('renders a strip line for Antigravity payloads', () => {
    const adapter = requireFresh();
    const output = stripAnsi(adapter.adaptAndRender({
      workspace: { current_dir: tmpRoot },
      context_usage: 12,
      git_branch: 'gemini/branch',
      terminal_width: 100,
    }));

    expect(output).toContain('ctx 12%');
    expect(output).toContain('gemini/branch');
  });

  describe('live 16-key og-2f4ba48f agy ticks', () => {
    it('handles startup tick 1 (authenticating, default Carbon model, no quota, 0 tokens)', () => {
      const adapter = requireFresh();
      const tick1 = makeOgSampleTick1(tmpRoot);
      const state = adapter.buildRawState(tick1);

      expect(state.projectRoot).toBe(tmpRoot);
      expect(state.session.model).toBe('Gemini 4 Carbon (High)');
      expect(state.session.modelId).toBe('gemini-4-carbon-high');
      expect(state.session.agentCli).toBe('agy');
      expect(state.session.agentModel).toBe('gemini-4-carbon-high');
      expect(state.session.effortLevel).toBeUndefined();
      expect(state.session.agentState).toBe('authenticating');
      expect(state.session.contextPct).toBe(0);
      expect(state.session.contextLabel).toBe('');
      expect(state.session.inputTokens).toBe(0);
      expect(state.session.outputTokens).toBe(0);
      expect(state.session.exceeds200k).toBe(false);
      expect(state.session.sandboxEnabled).toBe(false);
      expect(state.session.harnessVersion).toBe('1.5.14');
      expect(state.terminal.cols).toBe(80);
      // Empty session_id/conversation_id on startup must not clobber session.id
      expect(state.session.id).toBe('gemini-test');
      // Absent quota on startup ticks 1-3 MUST NOT invent fake 0% rateLimits
      expect(state.session.rateLimits).toBe('N/A');
      expect(state.session.agyQuota).toBeUndefined();
      expect(state.rateLimits).toBeUndefined();

      const rendered = stripAnsi(adapter.adaptAndRender(tick1));
      expect(rendered).toContain('ctx 0%');
      expect(rendered).not.toContain('5h:');
      expect(rendered).not.toContain('7d:');
    });

    it('handles mid-turn working tick 5 (Neon XHigh, 1M window, active quota, working state)', () => {
      const adapter = requireFresh();
      const tick5 = makeOgSampleTick5Working(tmpRoot);
      const state = adapter.buildRawState(tick5);

      expect(state.session.model).toBe('Gemini 4 Neon (XHigh)');
      expect(state.session.modelId).toBe('gemini-4-neon-xhigh');
      expect(state.session.effortLevel).toBe('xhigh');
      expect(state.session.agentCli).toBe('agy');
      expect(state.session.agentState).toBe('working');
      expect(state.session.id).toBe('00000000-0000-4000-8000-000000000001');
      expect(state.session.conversationId).toBe('00000000-0000-4000-8000-000000000001');
      expect(state.session.cycleMode).toBe('plan');
      expect(state.session.sandboxEnabled).toBe(false);
      expect(state.session.contextPct).toBe(0);
      expect(state.session.contextWindowSize).toBe(1048576);
      expect(state.session.contextLabel).toBe('of 1M');
      expect(state.session.contextWindowLabel).toBeUndefined();
      expect(state.session.remainingTokens).toBe(1048576);
      expect(state.git.vcsType).toBe('git');
      expect(state.terminal.cols).toBe(180);
      expect(state.session.rateLimits).toEqual({
        fiveHour: 14,
        sevenDay: 39,
        fiveHourResetsAt: '2026-11-22T19:45:39Z',
        sevenDayResetsAt: '2026-11-28T09:43:27Z',
      });
      expect(state.rateLimits).toBeUndefined();
    });

    it('handles completed Neon XHigh turn tick 10 (28015 in, 38 out, 2.67%, all 4 quota buckets)', () => {
      const adapter = requireFresh();
      const tick10 = makeOgSampleTick10Complete(tmpRoot);
      const state = adapter.buildRawState(tick10);

      expect(state.session.model).toBe('Gemini 4 Neon (XHigh)');
      expect(state.session.modelId).toBe('gemini-4-neon-xhigh');
      expect(state.session.effortLevel).toBe('xhigh');
      expect(state.session.agentCli).toBe('agy');
      expect(state.session.agentModel).toBe('gemini-4-neon-xhigh');
      expect(state.session.agentState).toBe('idle');
      expect(state.session.contextPct).toBe(3);
      expect(state.session.contextLabel).toBe('of 1M');
      expect(state.session.inputTokens).toBe(28015);
      expect(state.session.outputTokens).toBe(38);
      expect(state.session.contextWindowSize).toBe(1048576);
      expect(state.session.contextWindowLabel).toBeUndefined();
      expect(state.session.remainingTokens).toBe(Math.round((1048576 * 97.32828140258789) / 100));
      expect(state.session.exceeds200k).toBe(false);
      expect(state.git.branch).toBe('agy/hud-adapter');
      expect(state.git.vcsType).toBe('git');
      expect(state.session.rateLimits).toEqual({
        fiveHour: 14,
        sevenDay: 39,
        fiveHourResetsAt: '2026-11-22T19:45:39Z',
        sevenDayResetsAt: '2026-11-28T09:43:27Z',
      });
      expect(Object.keys(state.session.agyQuota).sort()).toEqual([
        '3p-5h',
        '3p-weekly',
        'gemini-5h',
        'gemini-weekly',
      ]);
      expect(state.session.agyQuota['gemini-5h'].usedPct).toBe(14);
      expect(state.session.agyQuota['gemini-weekly'].usedPct).toBe(39);
      expect(state.session.agyQuota['3p-5h'].usedPct).toBe(0);
      expect(state.session.agyQuota['3p-weekly'].usedPct).toBe(0);
      expect(state.rateLimits).toBeUndefined();

      const rendered = stripAnsi(adapter.adaptAndRender(tick10));
      expect(rendered).toContain('ctx 3%');
      expect(rendered).toContain('agy/hud-adapter');
      expect(rendered).toContain('5h:14%');
      expect(rendered).toContain('7d:39%');
      // Must NOT falsely render Claude's opus chip from session-meta.json
      expect(rendered).not.toContain('opus');
    });
  });

  describe('agent_state, vcs, and sandbox mapping', () => {
    it('maps live and legacy agent_state values, vcs.branch over git_branch, and sandbox.enabled', () => {
      const adapter = requireFresh();
      for (const agentState of ['authenticating', 'idle', 'working', 'thinking', 'running']) {
        const state = adapter.buildRawState({
          workspace: tmpRoot,
          agent_state: agentState,
          vcs: { type: 'git', branch: 'vcs/preferred' },
          git_branch: 'legacy/fallback',
          sandbox: { enabled: true },
          cycle_mode: 'accept-edits',
        });
        expect(state.session.agentState).toBe(agentState);
        expect(state.context.agentState).toBe(agentState);
        expect(state.git.branch).toBe('vcs/preferred');
        expect(state.git.vcsType).toBe('git');
        expect(state.session.branch).toBe('vcs/preferred');
        expect(state.session.sandboxEnabled).toBe(true);
        expect(state.session.cycleMode).toBe('accept-edits');
      }

      // Falls back to legacy git_branch when vcs only carries type
      const fallbackState = adapter.buildRawState({
        workspace: tmpRoot,
        vcs: { type: 'git' },
        git_branch: 'legacy/branch-only',
        agent_state: 'unknown-bogus-state',
      });
      expect(fallbackState.git.branch).toBe('legacy/branch-only');
      expect(fallbackState.git.vcsType).toBe('git');
      expect(fallbackState.session.agentState).toBeUndefined();
    });
  });

  describe('normalizeAgyModel and agentCli resolution', () => {
    it('maps known agy display names, CLI slugs, 3P names, and generic fallback names', () => {
      const adapter = requireFresh();

      expect(adapter.normalizeAgyModel({
        id: 'Gemini 4 Neon (XHigh)',
        display_name: 'Gemini 4 Neon (XHigh)',
        effort: 'xhigh',
      })).toMatchObject({
        displayName: 'Gemini 4 Neon (XHigh)',
        modelId: 'gemini-4-neon-xhigh',
        effort: 'xhigh',
        is3p: false,
      });

      expect(adapter.normalizeAgyModel({
        id: 'Gemini 4 Carbon (High)',
        display_name: 'Gemini 4 Carbon (High)',
      })).toMatchObject({
        displayName: 'Gemini 4 Carbon (High)',
        modelId: 'gemini-4-carbon-high',
        effort: '',
        is3p: false,
      });

      expect(adapter.normalizeAgyModel({
        id: 'Gemini 4 Hydrogen (XHigh)',
        display_name: 'Gemini 4 Hydrogen (XHigh)',
        effort: 'xhigh',
      })).toMatchObject({
        displayName: 'Gemini 4 Hydrogen (XHigh)',
        modelId: 'gemini-4-hydrogen-xhigh',
        effort: 'xhigh',
        is3p: false,
      });

      expect(adapter.normalizeAgyModel({
        id: 'Orchestrator (Neon)',
        display_name: 'Orchestrator (Neon)',
      })).toMatchObject({
        modelId: 'gemini-pro-orchestrator-neon',
        is3p: false,
      });

      expect(adapter.normalizeAgyModel({
        id: 'Claude Sonnet 5.5 (High)',
        display_name: 'Claude Sonnet 5.5 (High)',
        effort: 'high',
      })).toMatchObject({
        displayName: 'Claude Sonnet 5.5 (High)',
        modelId: 'claude-sonnet-5-5-high',
        effort: 'high',
        is3p: true,
      });

      expect(adapter.normalizeAgyModel({
        id: 'Claude Sonnet 5.5',
        display_name: 'Claude Sonnet 5.5',
      })).toMatchObject({
        modelId: 'claude-sonnet-5-5',
        is3p: true,
      });

      expect(adapter.normalizeAgyModel({
        id: 'GPT-6.2-Sol',
        display_name: 'GPT-6.2-Sol',
        effort: 'xhigh',
      })).toMatchObject({
        modelId: 'gpt-6.2-sol',
        effort: 'xhigh',
        is3p: true,
      });

      expect(adapter.KNOWN_AGY_DISPLAY_TO_SLUG).toMatchObject({
        'gpt-6.3-astra': 'gpt-6.3-astra',
        'gpt 6.3 astra': 'gpt-6.3-astra',
      });
      expect(adapter.normalizeAgyModel({
        id: 'GPT-6.3-Astra',
        display_name: 'GPT 6.3 Astra',
        effort: 'xhigh',
      })).toMatchObject({
        modelId: 'gpt-6.3-astra',
        effort: 'xhigh',
        is3p: true,
      });

      expect(adapter.normalizeAgyModel({
        id: 'Gemini 5 Nova (Ultra)',
        display_name: 'Gemini 5 Nova (Ultra)',
        effort: 'ultra',
      })).toMatchObject({
        displayName: 'Gemini 5 Nova (Ultra)',
        modelId: 'gemini-5-nova-ultra',
        effort: 'ultra',
        is3p: false,
      });

      expect(adapter.normalizeAgyModel('gemini-3-pro')).toMatchObject({
        displayName: 'gemini-3-pro',
        modelId: 'gemini-3-pro',
        effort: '',
        is3p: false,
      });
    });

    it('sets agentCli to gemini only when payload.product === "gemini", else agy', () => {
      const adapter = requireFresh();
      const geminiState = adapter.buildRawState({
        workspace: tmpRoot,
        product: 'gemini',
        model: 'gemini-3-pro',
      });
      expect(geminiState.session.agentCli).toBe('gemini');

      const agyState = adapter.buildRawState({
        workspace: tmpRoot,
        product: 'antigravity',
        model: { id: 'Gemini 4 Neon (XHigh)', display_name: 'Gemini 4 Neon (XHigh)', effort: 'xhigh' },
      });
      expect(agyState.session.agentCli).toBe('agy');

      const defaultState = adapter.buildRawState({
        workspace: tmpRoot,
        model: 'gemini-4-carbon-high',
      });
      expect(defaultState.session.agentCli).toBe('agy');
    });
  });

  describe('mapAgyQuotaToRateLimits pool selection and clamping', () => {
    const sampleQuota = {
      'gemini-5h': { remaining_fraction: 0.8554992, reset_time: '2026-11-22T19:45:39Z', reset_in_seconds: 12275 },
      'gemini-weekly': { remaining_fraction: 0.6131005, reset_time: '2026-11-28T09:43:27Z', reset_in_seconds: 494543 },
      '3p-5h': { remaining_fraction: 0.624, reset_time: '2026-11-22T21:21:00Z', reset_in_seconds: 17996 },
      '3p-weekly': { remaining_fraction: 0.25, reset_time: '2026-11-29T16:21:00Z', reset_in_seconds: 604796 },
    };

    it('selects gemini-5h/gemini-weekly for Gemini models and 3p-5h/3p-weekly for Claude/GPT/O-series models', () => {
      const adapter = requireFresh();

      expect(adapter.mapAgyQuotaToRateLimits(sampleQuota, 'gemini-4-neon-xhigh')).toEqual({
        fiveHour: 14,
        sevenDay: 39,
        fiveHourResetsAt: '2026-11-22T19:45:39Z',
        sevenDayResetsAt: '2026-11-28T09:43:27Z',
      });

      for (const slug of ['claude-sonnet-5-5', 'claude-opus-5-5-high', 'gpt-6.2-sol', 'o1-preview', 'o3-mini', 'o4-mini']) {
        expect(adapter.mapAgyQuotaToRateLimits(sampleQuota, slug)).toEqual({
          fiveHour: 38,
          sevenDay: 75,
          fiveHourResetsAt: '2026-11-22T21:21:00Z',
          sevenDayResetsAt: '2026-11-29T16:21:00Z',
        });
      }

      // End-to-end buildRawState with Claude Sonnet 5.5 display name routes to 3P pool
      const claudeState = adapter.buildRawState({
        workspace: { current_dir: tmpRoot },
        product: 'antigravity',
        model: { id: 'Claude Sonnet 5.5', display_name: 'Claude Sonnet 5.5', effort: 'high' },
        quota: sampleQuota,
      });
      expect(claudeState.session.modelId).toBe('claude-sonnet-5-5');
      expect(claudeState.session.rateLimits).toEqual({
        fiveHour: 38,
        sevenDay: 75,
        fiveHourResetsAt: '2026-11-22T21:21:00Z',
        sevenDayResetsAt: '2026-11-29T16:21:00Z',
      });
    });

    it('honors single 3P classification for opaque model IDs and normalized model objects', () => {
      const adapter = requireFresh();
      const splitQuota = {
        'gemini-5h': { remaining_fraction: 0.80, reset_time: '2026-12-11T23:00:00Z', reset_in_seconds: 3600 },
        'gemini-weekly': { remaining_fraction: 0.70, reset_time: '2026-12-18T00:00:00Z', reset_in_seconds: 604800 },
        '3p-5h': { remaining_fraction: 0.10, reset_time: '2026-12-11T23:30:00Z', reset_in_seconds: 5400 },
        '3p-weekly': { remaining_fraction: 0.25, reset_time: '2026-12-18T12:00:00Z', reset_in_seconds: 648000 },
      };

      // Opaque placeholder ID with 3P display_name must route to 3P pool (90%), not Gemini pool (20%)
      const opaqueOpus = adapter.buildRawState({
        workspace: { current_dir: tmpRoot },
        product: 'antigravity',
        model: { id: 'MODEL_PLACEHOLDER_M26', display_name: 'Claude Opus 5.5' },
        quota: splitQuota,
      });
      expect(opaqueOpus.session.model).toBe('Claude Opus 5.5');
      expect(opaqueOpus.session.modelId).toBe('model_placeholder_m26');
      expect(opaqueOpus.session.rateLimits).toEqual({
        fiveHour: 90,
        sevenDay: 75,
        fiveHourResetsAt: '2026-12-11T23:30:00Z',
        sevenDayResetsAt: '2026-12-18T12:00:00Z',
      });

      // Direct normalized model object honors explicit boolean is3p without re-classifying
      expect(adapter.mapAgyQuotaToRateLimits(splitQuota, {
        is3p: true,
        modelId: 'MODEL_PLACEHOLDER_M26',
        displayName: 'Claude Opus 5.5',
      })).toMatchObject({ fiveHour: 90, sevenDay: 75 });
      expect(adapter.mapAgyQuotaToRateLimits(splitQuota, {
        is3p: false,
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
      })).toMatchObject({ fiveHour: 20, sevenDay: 30 });
      // Object without explicit is3p still classifies from (modelId, displayName)
      expect(adapter.mapAgyQuotaToRateLimits(splitQuota, {
        modelId: 'opaque-123',
        displayName: 'Claude Sonnet 5.5',
      })).toMatchObject({ fiveHour: 90, sevenDay: 75 });
    });

    it('clamps remaining_fraction boundaries (1 -> 0%, 0 -> 100%, 0.624 -> 38%, out-of-range, non-finite)', () => {
      const adapter = requireFresh();

      expect(adapter.mapAgyQuotaToRateLimits({
        'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-22T21:00:00Z' },
        'gemini-weekly': { remaining_fraction: 0, reset_time: '2026-11-29T00:00:00Z' },
      }, 'gemini-4-neon-xhigh')).toEqual({
        fiveHour: 0,
        sevenDay: 100,
        fiveHourResetsAt: '2026-11-22T21:00:00Z',
        sevenDayResetsAt: '2026-11-29T00:00:00Z',
      });

      expect(adapter.mapAgyQuotaToRateLimits({
        'gemini-5h': { remaining_fraction: 0.624, reset_time: null },
        'gemini-weekly': { remaining_fraction: 1.5, reset_time: null },
      }, 'gemini-4-carbon-high')).toEqual({
        fiveHour: 38,
        sevenDay: 0,
        fiveHourResetsAt: null,
        sevenDayResetsAt: null,
      });

      expect(adapter.mapAgyQuotaToRateLimits({
        'gemini-5h': { remaining_fraction: -0.25, reset_time: null },
        'gemini-weekly': { remaining_fraction: Number.NaN, reset_time: '2026-11-29T00:00:00Z' },
      }, 'gemini-4-carbon-high')).toEqual({
        fiveHour: 100,
        sevenDay: null,
        fiveHourResetsAt: null,
        sevenDayResetsAt: null,
      });

      // Absent / empty / invalid quota never invents fake 0%
      expect(adapter.mapAgyQuotaToRateLimits(undefined, 'gemini-4-neon-xhigh')).toBeNull();
      expect(adapter.mapAgyQuotaToRateLimits(null, 'gemini-4-neon-xhigh')).toBeNull();
      expect(adapter.mapAgyQuotaToRateLimits({}, 'gemini-4-neon-xhigh')).toBeNull();
      expect(adapter.mapAgyQuotaToRateLimits({
        'gemini-5h': { remaining_fraction: '0.5' },
        'gemini-weekly': { remaining_fraction: Number.POSITIVE_INFINITY },
      }, 'gemini-4-neon-xhigh')).toBeNull();
    });
  });

  describe('context_window fallback and edge cases', () => {
    it('derives contextPct from current_usage / context_window_size and handles <900k windows + exceeds200k', () => {
      const adapter = requireFresh();
      const state = adapter.buildRawState({
        workspace: { project_dir: tmpRoot },
        context_window: {
          context_window_size: 200000,
          current_usage: {
            input_tokens: 45000,
            output_tokens: 500,
            cache_creation_input_tokens: 5000,
            cache_read_input_tokens: 10000,
          },
        },
        exceeds_200k_tokens: true,
      });

      expect(state.projectRoot).toBe(tmpRoot);
      expect(state.session.contextPct).toBe(30); // (45000 + 5000 + 10000) / 200000 = 30%
      expect(state.session.contextLabel).toBe('of 200K');
      expect(state.session.contextWindowSize).toBe(200000);
      expect(state.session.contextWindowLabel).toBeUndefined();
      expect(state.session.remainingTokens).toBe(200000 - 60000);
      expect(state.session.inputTokens).toBe(45000);
      expect(state.session.outputTokens).toBe(500);
      expect(state.session.cacheCreationTokens).toBe(5000);
      expect(state.session.cacheReadTokens).toBe(10000);
      expect(state.session.exceeds200k).toBe(true);
    });

    it('formats canonical contextLabel consistently across M, K, small, and invalid window sizes', () => {
      const adapter = requireFresh();
      expect(adapter.formatContextWindowLabel(1048576)).toBe('of 1M');
      expect(adapter.formatContextWindowLabel(200000)).toBe('of 200K');
      expect(adapter.formatContextWindowLabel(512)).toBe('of 512');
      expect(adapter.formatContextWindowLabel(0)).toBe('');
      expect(adapter.formatContextWindowLabel(-100)).toBe('');
      expect(adapter.formatContextWindowLabel(null)).toBe('');
      expect(adapter.formatContextWindowLabel(Number.NaN)).toBe('');
    });

    it('enforces present-window remainingTokens precedence (remaining_tokens > percent > current_usage; never cumulative total_input_tokens)', () => {
      const adapter = requireFresh();

      // (a) explicit remaining_tokens wins and clamps negative finite values to 0
      const explicitState = adapter.buildRawState({
        workspace: tmpRoot,
        context_window: {
          context_window_size: 1048576,
          remaining_tokens: 777777,
          remaining_percentage: 82,
          total_input_tokens: 1400000,
          current_usage: { input_tokens: 188743, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      });
      expect(explicitState.session.remainingTokens).toBe(777777);

      const clampedNegExplicit = adapter.buildRawState({
        workspace: tmpRoot,
        context_window: {
          context_window_size: 1048576,
          remaining_tokens: -50,
          remaining_percentage: 82,
        },
      });
      expect(clampedNegExplicit.session.remainingTokens).toBe(0);

      // (b) remaining_percentage beats residentTokens and cumulative total_input_tokens
      const pctBeatsResidentState = adapter.buildRawState({
        workspace: tmpRoot,
        context_window: {
          context_window_size: 1048576,
          used_percentage: 18,
          remaining_percentage: 82,
          total_input_tokens: 1400000,
          total_output_tokens: 45000,
          current_usage: {
            input_tokens: 188743,
            output_tokens: 1200,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      expect(pctBeatsResidentState.session.remainingTokens).toBe(Math.round((1048576 * 82) / 100));
      expect(pctBeatsResidentState.session.inputTokens).toBe(1400000);
      expect(pctBeatsResidentState.session.outputTokens).toBe(45000);

      // (c) used_percentage derives remaining when remaining_percentage and current_usage are absent (never cumulative input)
      const usedPctOnlyState = adapter.buildRawState({
        workspace: tmpRoot,
        context_window: {
          context_window_size: 1048576,
          used_percentage: 18,
          total_input_tokens: 1400000,
          total_output_tokens: 45000,
          current_usage: null,
        },
      });
      expect(usedPctOnlyState.session.contextPct).toBe(18);
      expect(usedPctOnlyState.session.remainingTokens).toBe(Math.round((1048576 * (100 - 18)) / 100));
      expect(usedPctOnlyState.session.remainingTokens).toBe(859832);
      expect(usedPctOnlyState.session.inputTokens).toBe(1400000);

      // (d) residentTokens (current_usage) is used when explicit remaining and percentages are absent
      const residentFallbackState = adapter.buildRawState({
        workspace: tmpRoot,
        context_window: {
          context_window_size: 1048576,
          total_input_tokens: 1400000,
          current_usage: {
            input_tokens: 188743,
            output_tokens: 1200,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      expect(residentFallbackState.session.contextPct).toBe(18);
      expect(residentFallbackState.session.remainingTokens).toBe(1048576 - 188743);

      // (e) cumulative total_input_tokens alone NEVER fabricates remainingTokens or contextPct
      const cumulativeOnlyState = adapter.buildRawState({
        workspace: tmpRoot,
        context_window: {
          context_window_size: 1048576,
          total_input_tokens: 1400000,
          current_usage: null,
        },
      });
      expect(cumulativeOnlyState.session.remainingTokens).toBeUndefined();
      expect(cumulativeOnlyState.session.contextPct).not.toBe(100);
      expect(cumulativeOnlyState.session.inputTokens).toBe(1400000);
    });

    it('renders canonical contextLabel, 860k left budget, cumulative usage, and 3P rate end-to-end via hud-state + hud-zone-context', () => {
      const adapter = requireFresh();
      const raw = adapter.buildRawState({
        cwd: tmpRoot,
        product: 'antigravity',
        model: { id: 'MODEL_PLACEHOLDER_M26', display_name: 'Claude Opus 5.5' },
        context_window: {
          context_window_size: 1048576,
          used_percentage: 18,
          remaining_percentage: 82,
          total_input_tokens: 1400000,
          total_output_tokens: 45000,
          current_usage: {
            input_tokens: 188743,
            output_tokens: 1200,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
        quota: {
          'gemini-5h': { remaining_fraction: 0.80, reset_time: '2026-12-11T23:00:00Z' },
          '3p-5h': { remaining_fraction: 0.10, reset_time: '2026-12-11T23:30:00Z' },
        },
      });

      expect('contextWindowLabel' in raw.session).toBe(false);
      expect(raw.session.contextLabel).toBe('of 1M');

      const canonical = buildCanonicalState(raw);
      expect('contextWindowLabel' in canonical.session).toBe(false);
      expect(canonical.session.contextLabel).toBe('of 1M');
      expect(canonical.session.contextPct).toBe(18);
      expect(canonical.session.remainingTokens).toBe(859832);
      expect(canonical.session.inputTokens).toBe(1400000);
      expect(canonical.session.outputTokens).toBe(45000);
      expect(canonical.session.rateLimits.fiveHour).toBe(90);

      const pal = resolvePalette({});
      const zoneLines = renderContextZone(canonical, pal).map(stripAnsi);
      expect(zoneLines[0]).toContain('ctx: 18% of 1M');
      expect(zoneLines[0]).toContain('860k left');
      expect(zoneLines[0]).toContain('rate: 90%');
      expect(zoneLines[1]).toContain('in:1.4M');
      expect(zoneLines[1]).toContain('out:45k');

      const compact = renderContextCompact(canonical, pal).map(stripAnsi).join('\n');
      expect(compact).toContain('ctx budget 860k left');
      expect(compact).toContain('in:1.4M');
      expect(compact).toContain('out:45k');
      expect(compact).not.toContain('0 left');

      // Also verify <900K canonical rendering ("of 200K")
      const raw200k = adapter.buildRawState({
        cwd: tmpRoot,
        product: 'antigravity',
        model: { id: 'Gemini 4 Carbon (High)', display_name: 'Gemini 4 Carbon (High)' },
        context_window: {
          context_window_size: 200000,
          current_usage: { input_tokens: 60000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      });
      const canon200k = buildCanonicalState(raw200k);
      expect(canon200k.session.contextLabel).toBe('of 200K');
      expect(stripAnsi(renderContextZone(canon200k, pal)[0])).toContain('ctx: 30% of 200K 140k left');
    });

    it('resolves workspace priority: current_dir -> project_dir -> string workspace -> cwd', () => {
      const adapter = requireFresh();
      const altA = path.join(tmpRoot, 'a');
      const altB = path.join(tmpRoot, 'b');
      const altC = path.join(tmpRoot, 'c');

      expect(adapter.resolveWorkspaceDir({
        workspace: { current_dir: altA, project_dir: altB },
        cwd: altC,
      })).toBe(altA);

      expect(adapter.resolveWorkspaceDir({
        workspace: { current_dir: '', project_dir: altB },
        cwd: altC,
      })).toBe(altB);

      expect(adapter.resolveWorkspaceDir({
        workspace: altA,
        cwd: altC,
      })).toBe(altA);

      expect(adapter.resolveWorkspaceDir({
        cwd: altC,
      })).toBe(altC);
    });
  });

  describe('recursive PII / account scrubbing', () => {
    it('strips email, user_email, account_email, plan, plan_tier, subscription_tier at all depths', () => {
      const adapter = requireFresh();
      const dirty = Object.assign(makeOgSampleTick10Complete(tmpRoot), {
        email: 'top@secret.example',
        user_email: 'user@secret.example',
        account_email: 'acct@secret.example',
        plan: 'ultra-secret-plan',
        plan_tier: 'enterprise-tier-9',
        subscription: 'sub-secret',
        subscription_tier: 'max-sub-tier',
        account: {
          accountEmail: 'nested@secret.example',
          planTier: 'nested-plan-tier',
          subscriptionTier: 'nested-sub-tier',
          profile: {
            contact_email: 'deep@secret.example',
            billing_plan_tier: 'deep-plan-tier',
          },
          entries: [
            { email: 'array@secret.example', keep: 'safe-value' },
            { user_email: 'array2@secret.example', plan_tier: 'array-tier' },
          ],
        },
      });
      dirty.model.email = 'model-leak@secret.example';
      dirty.model.plan_tier = 'model-tier-leak';
      dirty.quota['gemini-5h'].account_email = 'quota-leak@secret.example';

      const sanitized = adapter.sanitizeAgyPayload(dirty);
      const sanitizedJson = JSON.stringify(sanitized);

      expect(sanitizedJson).not.toContain('@');
      expect(sanitizedJson).not.toContain('secret.example');
      expect(sanitizedJson).not.toContain('ultra-secret-plan');
      expect(sanitizedJson).not.toContain('enterprise-tier-9');
      expect(sanitizedJson).not.toContain('max-sub-tier');
      expect(sanitizedJson).not.toContain('nested-plan-tier');
      expect(sanitizedJson).not.toContain('deep-plan-tier');
      expect(sanitizedJson).not.toContain('model-tier-leak');
      // Legitimate cycle_mode: 'plan' and nested safe array field survive scrubbing
      expect(sanitized.cycle_mode).toBe('plan');
      expect(sanitized.account.entries[0].keep).toBe('safe-value');
      // Original payload is not mutated
      expect(dirty.email).toBe('top@secret.example');

      const state = adapter.buildRawState(dirty);
      const stateJson = JSON.stringify(state);
      expect(stateJson).not.toContain('@');
      expect(stateJson).not.toContain('secret.example');
      expect(stateJson).not.toContain('enterprise-tier-9');
      expect(stateJson).not.toContain('ultra-secret-plan');

      const output = stripAnsi(adapter.adaptAndRender(dirty));
      expect(output).not.toContain('@');
      expect(output).not.toContain('secret.example');
      expect(output).not.toContain('enterprise-tier-9');
    });

    it('handles circular references and non-object inputs in sanitizeAgyPayload without throwing', () => {
      const adapter = requireFresh();
      const cyclic = { ok: true, email: 'leak@example.com' };
      cyclic.self = cyclic;

      const sanitized = adapter.sanitizeAgyPayload(cyclic);
      expect(sanitized.ok).toBe(true);
      expect(sanitized.email).toBeUndefined();
      expect(adapter.sanitizeAgyPayload(null)).toEqual({});
      expect(adapter.sanitizeAgyPayload(undefined)).toEqual({});
      expect(adapter.sanitizeAgyPayload('raw-string')).toEqual({});
    });
  });

  describe('zero session-meta.json mutation guarantee', () => {
    it('leaves canary _runs/os/session-meta.json byte-for-byte SHA-256 identical across adaptAndRender calls', () => {
      const adapter = requireFresh();
      const canaryPath = path.join(stateDir, 'session-meta.json');
      const canaryBytes = '{"model":"claude-opus-5-5"}';
      fs.writeFileSync(canaryPath, canaryBytes, 'utf8');
      const beforeHash = sha256File(canaryPath);

      // Render across multiple distinct agy models (Carbon, Neon, Claude Sonnet 5.5)
      adapter.adaptAndRender(makeOgSampleTick1(tmpRoot));
      adapter.adaptAndRender(makeOgSampleTick5Working(tmpRoot));
      adapter.adaptAndRender(makeOgSampleTick10Complete(tmpRoot));
      adapter.adaptAndRender({
        workspace: { current_dir: tmpRoot, project_dir: tmpRoot },
        model: { id: 'Claude Sonnet 5.5', display_name: 'Claude Sonnet 5.5', effort: 'high' },
        context_window: { used_percentage: 42, context_window_size: 1048576 },
      });

      const afterHash = sha256File(canaryPath);
      expect(afterHash).toBe(beforeHash);
      expect(fs.readFileSync(canaryPath, 'utf8')).toBe(canaryBytes);
    });
  });

  describe('CLI subprocess execution', () => {
    function runAdapterCli(stdinText) {
      const childEnv = Object.assign({}, process.env, {
        COMPANION_STATE_PATH: path.join(stateDir, '.companion-state.json'),
      });
      delete childEnv.CLAUDE_PROJECT_DIR;
      return spawnSync(process.execPath, [ADAPTER_PATH], {
        input: stdinText,
        env: childEnv,
        encoding: 'utf8',
        timeout: 15000,
      });
    }

    it('returns exit 0 single-line output on valid 16-key JSON without mutating canary session-meta.json', () => {
      const canaryPath = path.join(stateDir, 'session-meta.json');
      fs.writeFileSync(canaryPath, '{"model":"claude-opus-5-5"}', 'utf8');
      const beforeHash = sha256File(canaryPath);

      const res = runAdapterCli(JSON.stringify(makeOgSampleTick10Complete(tmpRoot)));
      expect(res.status).toBe(0);
      expect(res.error).toBeUndefined();
      const lines = res.stdout.trimEnd().split('\n');
      expect(lines).toHaveLength(1);
      const plain = stripAnsi(lines[0]);
      expect(plain).toContain('ctx 3%');
      expect(plain).toContain('agy/hud-adapter');
      expect(plain).toContain('5h:14%');
      expect(plain).toContain('7d:39%');
      expect(sha256File(canaryPath)).toBe(beforeHash);
    });

    it('returns exit 0 single-line output on empty stdin and malformed JSON', () => {
      for (const badInput of ['', '   ', '{not-valid-json', 'null', '[]', '123']) {
        const res = runAdapterCli(badInput);
        expect(res.status).toBe(0);
        expect(res.error).toBeUndefined();
        const trimmed = res.stdout.trimEnd();
        expect(trimmed.length).toBeGreaterThan(0);
        expect(trimmed.split('\n')).toHaveLength(1);
      }
    });
  });
});
