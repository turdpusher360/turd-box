import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const _require = createRequire(import.meta.url);
const BIN_DIR = path.resolve(__dirname, '..');
const CORE_PATH = path.join(BIN_DIR, 'agy-ux-core.cjs');
const STATUSLINE_BIN = path.join(BIN_DIR, 'agy-statusline-forge.cjs');
const TITLE_BIN = path.join(BIN_DIR, 'agy-title-forge.cjs');

const core = _require(CORE_PATH);
const { renderStatusLine } = _require(STATUSLINE_BIN);
const { renderTitle } = _require(TITLE_BIN);

// Independent ANSI stripping & terminal-cell measurement (never imports renderer's cellWidth/stripAnsi)
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const ZERO_WIDTH_RE = /[\p{Mn}\p{Me}\p{Cf}\u1160-\u11FF\u200B-\u200F\uFE00-\uFE0F]/u;
const PICTO_RE = /\p{Extended_Pictographic}/u;
const SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

function independentStripAnsi(str) {
  return String(str || '').replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '');
}

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115F) ||
    cp === 0x2329 || cp === 0x232A ||
    (cp >= 0x2E80 && cp <= 0x303E) ||
    (cp >= 0x3040 && cp <= 0xA4CF) ||
    (cp >= 0xAC00 && cp <= 0xD7A3) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0xFE10 && cp <= 0xFE19) ||
    (cp >= 0xFE30 && cp <= 0xFE6F) ||
    (cp >= 0xFF00 && cp <= 0xFF60) ||
    (cp >= 0xFFE0 && cp <= 0xFFE6) ||
    (cp >= 0x20000 && cp <= 0x3FFFD)
  );
}

function independentCellWidth(str) {
  const plain = independentStripAnsi(str);
  let width = 0;
  for (const { segment } of SEGMENTER.segment(plain)) {
    const cp = segment.codePointAt(0);
    if (cp <= 0x1F || (cp >= 0x7F && cp <= 0x9F)) continue;
    if (segment.length === 1 && ZERO_WIDTH_RE.test(segment)) continue;
    if (segment.includes('\uFE0F') || segment.includes('\u200D')) {
      width += 2;
      continue;
    }
    if (cp >= 0x1F000 && PICTO_RE.test(segment)) {
      width += 2;
      continue;
    }
    if (isWideCodePoint(cp)) {
      width += 2;
      continue;
    }
    let hasSpacing = false;
    for (const ch of segment) {
      if (!ZERO_WIDTH_RE.test(ch)) {
        hasSpacing = true;
        break;
      }
    }
    if (hasSpacing) width += 1;
  }
  return width;
}

const TEST_TZ = 'America/Los_Angeles';
const RESET_5H = '2026-12-16T21:45:00Z';     // 13:45 PST
const RESET_5H_3P = '2026-12-16T22:00:00Z';  // 14:00 PST
const RESET_7D = '2026-12-22T20:00:00Z';     // Dec 22 PST

const ASCII_ENV = {
  TZ: TEST_TZ,
  TERM: 'dumb',
  NO_COLOR: '1',
  COLORTERM: '',
  CLICOLOR_FORCE: '',
  FORGE_HUD_ASCII: '',
  GO_AGY_ROLE: '',
  FORGE_LANE_ID: '',
};

const COLOR_ENV = {
  TZ: TEST_TZ,
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  NO_COLOR: '',
  CLICOLOR: '',
  CLICOLOR_FORCE: '',
  FORGE_HUD_ASCII: '',
  GO_AGY_ROLE: '',
  FORGE_LANE_ID: '',
};

function makeWorkingPayload(overrides = {}) {
  return {
    product: 'antigravity',
    version: '1.5.32',
    agent_state: 'working',
    tool_confirmation_pending: false,
    cycle_mode: 'accept-edits',
    sandbox: { enabled: false },
    workspace: {
      current_dir: '/synthetic/repo/.worktrees/agy-785-cli-ux',
      project_dir: '/synthetic/repo',
    },
    vcs: { type: 'git', branch: 'agy-785/feat-cli-ux' },
    model: {
      id: 'gemini-4-neon-xhigh',
      display_name: 'Gemini 4 Neon (XHigh)',
      effort: 'xhigh',
    },
    context_window: {
      used_percentage: 42,
      remaining_percentage: 58,
      context_window_size: 1048576,
      current_usage: {
        input_tokens: 180000,
        cache_creation_input_tokens: 10000,
        cache_read_input_tokens: 100000,
      },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.78, reset_time: RESET_5H },
      'gemini-weekly': { remaining_fraction: 0.64, reset_time: RESET_7D },
      '3p-5h': { remaining_fraction: 0.92, reset_time: RESET_5H_3P },
      '3p-weekly': { remaining_fraction: 0.85, reset_time: RESET_7D },
    },
    subagents: [
      { id: 'sub-1', status: 'running' },
      { id: 'sub-2', status: 'running' },
    ],
    task_count: 1,
    pending_input_count: 0,
    terminal_width: 80,
    ...overrides,
  };
}

function makeAcceptPendingPayload(overrides = {}) {
  return makeWorkingPayload({
    agent_state: 'reviewing',
    tool_confirmation_pending: true,
    cycle_mode: 'accept-edits',
    sandbox: { enabled: false },
    context_window: {
      used_percentage: 56,
      remaining_percentage: 44,
      context_window_size: 1048576,
      current_usage: { input_tokens: 340000 },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.72, reset_time: RESET_5H },
      'gemini-weekly': { remaining_fraction: 0.61, reset_time: RESET_7D },
    },
    subagents: [{ id: 'sub-1', status: 'running' }],
    task_count: 0,
    pending_input_count: 1,
    ...overrides,
  });
}

function runCli(scriptPath, args, payload, envOverrides = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      ...COLOR_ENV,
      ...envOverrides,
    },
    timeout: 10000,
  });
  return res;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const tempDirs = [];
function makeTempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe('independent test width helper sanity', () => {
  it('measures ASCII, CJK, combining marks, emoji, and strips ANSI independently', () => {
    expect(independentCellWidth('abc')).toBe(3);
    expect(independentCellWidth('東京')).toBe(4);
    expect(independentCellWidth('Cafe\u0301')).toBe(4);
    expect(independentCellWidth('🔥')).toBe(2);
    expect(independentCellWidth('● RUN · agy-785')).toBe(15);
    expect(independentCellWidth('\x1b[1;38;2;224;175;104m▲ WAIT\x1b[0m')).toBe(6);
  });
});

describe('Requirement 1: resize priority and monotonic widening (40..120 cols)', () => {
  const killerPayload = makeAcceptPendingPayload({
    cycle_mode: 'auto',
    sandbox: { enabled: true },
    quota: {
      'gemini-5h': { remaining_fraction: 0.72, reset_time: RESET_5H },
      'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
    },
  });

  function extractPresence(plain) {
    return {
      wait: plain.includes('WAIT'),
      lane: plain.includes('agy-785'),
      mode: plain.includes('auto+SBX'),
      critQuota: plain.includes('4%w!'),
      queued: /(?:^|[\s|·])q:?1(?:$|[\s|·])/.test(plain),
      model: /(?:N|Neon)[-·]xh\*/.test(plain),
      quotaDual: plain.includes('72%L/4%w!'),
      quotaReset: plain.includes('Dec22'),
      activity: /(?:^|[\s|·])1(?:s|sub)(?:$|[\s|·])/.test(plain),
    };
  }

  for (const [label, env] of [['ASCII (TERM=dumb, NO_COLOR=1)', ASCII_ENV], ['Unicode truecolor', COLOR_ENV]]) {
    it(`preserves WAIT, auto+SBX, critical quota, queued input, and lane monotonically across 40..120 cols (${label})`, () => {
      let prev = null;
      for (let w = 40; w <= 120; w++) {
        const raw = renderStatusLine({ ...killerPayload, terminal_width: w }, { layout: 'hybrid', env, tz: TEST_TZ });
        expect(raw).not.toContain('\n');
        if (env === ASCII_ENV) {
          expect(raw).not.toContain('\x1b');
          expect(/^[\x20-\x7e]+$/.test(raw)).toBe(true);
        }
        const plain = independentStripAnsi(raw);
        const cells = independentCellWidth(raw);
        expect(cells, `width=${w} rendered="${plain}"`).toBeLessThanOrEqual(w - 1);

        const cur = extractPresence(plain);
        // Critical signals MUST survive at every width 40..120 (including 40 and 51!)
        expect(cur.wait, `width=${w} missing WAIT: "${plain}"`).toBe(true);
        expect(cur.lane, `width=${w} missing lane: "${plain}"`).toBe(true);
        expect(cur.mode, `width=${w} evicted auto+SBX: "${plain}"`).toBe(true);
        expect(cur.critQuota, `width=${w} missing 4%w!: "${plain}"`).toBe(true);
        expect(cur.queued, `width=${w} evicted q1/q:1: "${plain}"`).toBe(true);

        if (prev) {
          for (const key of Object.keys(cur)) {
            if (prev[key]) {
              expect(cur[key], `widening ${w - 1}->${w} evicted signal "${key}": "${plain}"`).toBe(true);
            }
          }
        }
        prev = cur;
      }
    });
  }

  it('explicitly checks the 40, 51, and 80 column killer snapshots without evicting auto+SBX or q1', () => {
    const r40 = independentStripAnsi(renderStatusLine({ ...killerPayload, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    const r51 = independentStripAnsi(renderStatusLine({ ...killerPayload, terminal_width: 51 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    const r80 = independentStripAnsi(renderStatusLine({ ...killerPayload, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));

    expect(r40).toBe('[WAIT] agy-785 auto+SBX G 4%w! q1');
    expect(r51).toBe('[WAIT] | agy-785 | auto+SBX | N-xh* | G 4%w! | q:1');
    expect(r80).toBe('[WAIT] | agy-785 | Neon-xh* | G 72%L/4%w! w@Dec22 | q:1 | 1sub | auto+SBX');
  });

  it('keeps working, CJK/combining/emoji, and Sonnet payloads monotonic and within width across 40..120 cols', () => {
    const cases = [
      {
        name: 'working',
        payload: makeWorkingPayload(),
        signals: (p) => ({
          run: p.includes('RUN'),
          lane: p.includes('agy-785'),
          mode: /\b(?:acc|accept)\b/.test(p),
          quota: p.includes('78%'),
          model: /(?:N|Neon)[-·]xh\*/.test(p),
          quotaDual: p.includes('78%L/64%w'),
          activity: /2(?:s|sub) \+1t/.test(p),
          reset: p.includes('@13:45'),
          branch: p.includes('(feat-cli-ux)'),
          rawCtx: p.includes('290k/1M'),
        }),
      },
      {
        name: 'wide_combining_long',
        payload: makeWorkingPayload({
          workspace: { current_dir: '/synthetic/.worktrees/東京-Cafe\u0301-🔥-long-worktree' },
          cycle_mode: 'auto',
          sandbox: { enabled: true },
          quota: {
            'gemini-5h': { remaining_fraction: 0.78, reset_time: RESET_5H },
            'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
          },
        }),
        signals: (p) => ({
          run: p.includes('RUN'),
          lane: p.includes('東京'),
          mode: p.includes('auto+SBX'),
          critQuota: p.includes('4%w!'),
          model: /(?:N|Neon)[-·]xh\*/.test(p),
          quotaDual: p.includes('78%L/4%w!'),
          reset: p.includes('w@Dec22'),
        }),
      },
      {
        name: 'sonnet_short_display',
        payload: makeWorkingPayload({
          model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet', effort: 'xhigh' },
        }),
        signals: (p) => ({
          run: p.includes('RUN'),
          lane: p.includes('agy-785'),
          mode: /\b(?:acc|accept)\b/.test(p),
          quota: p.includes('3P 92%'),
          model: /(?:S|Sonnet)[-·]xh\*/.test(p),
          quotaDual: p.includes('3P 92%L/85%w'),
          reset: p.includes('@14:00'),
        }),
      },
    ];

    for (const c of cases) {
      for (const env of [ASCII_ENV, COLOR_ENV]) {
        let prev = null;
        for (let w = 40; w <= 120; w++) {
          const raw = renderStatusLine({ ...c.payload, terminal_width: w }, { layout: 'hybrid', env, tz: TEST_TZ });
          const plain = independentStripAnsi(raw);
          expect(independentCellWidth(raw), `${c.name} w=${w} raw="${plain}"`).toBeLessThanOrEqual(w - 1);
          if (env === ASCII_ENV) {
            expect(raw).not.toContain('\x1b');
          }
          const cur = c.signals(plain);
          if (prev) {
            for (const key of Object.keys(cur)) {
              if (prev[key]) {
                expect(cur[key], `${c.name} widening ${w - 1}->${w} evicted "${key}": "${plain}"`).toBe(true);
              }
            }
          }
          prev = cur;
        }
      }
    }
  });

  it('stays within width and grapheme-safe at extreme 24 columns with CJK, combining marks, and emoji', () => {
    const payload = makeWorkingPayload({
      workspace: { current_dir: '/synthetic/.worktrees/東京-Cafe\u0301-🔥-long-worktree' },
      cycle_mode: 'auto',
      sandbox: { enabled: true },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
      },
      terminal_width: 24,
    });
    const raw = renderStatusLine(payload, { layout: 'hybrid', env: COLOR_ENV, tz: TEST_TZ });
    const plain = independentStripAnsi(raw);
    expect(independentCellWidth(raw)).toBeLessThanOrEqual(23);
    expect(plain).toContain('RUN');
    expect(plain).toContain('auto+SBX');
    expect(plain).toContain('4%w!');
  });
});

describe('Requirement 2: quota and reset agreement across pools, unlike units, missing fields, and zero', () => {
  it('shows the limiting weekly reset (not 5h @13:45) when 5h=12% and weekly=4% at 80 cols', () => {
    const payload = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.12, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
      },
      terminal_width: 80,
    });
    const plain80 = independentStripAnsi(renderStatusLine(payload, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain80).toContain('G 12%L!/4%w!');
    expect(plain80).toContain('Dec22');
    expect(plain80).not.toContain('@13:45');

    const plain40 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain40).toContain('G 4%w!');
    expect(plain40).not.toContain('12%');
  });

  it('shows the limiting 5h reset (explicitly labeled) for reversed windows 5h=4% and weekly=12%', () => {
    const payload = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.04, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.12, reset_time: RESET_7D },
      },
      terminal_width: 80,
    });
    const plain80 = independentStripAnsi(renderStatusLine(payload, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain80).toContain('G 4%L!/12%w!');
    expect(plain80).toContain('5h@13:45');
    expect(plain80).not.toContain('Dec22');

    const plain40 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain40).toContain('G 4%5h!');
  });

  it('never compares unlike units or hides weekly 4% behind 5h remaining_amount=500 at 40 or 80 cols', () => {
    const payload = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_amount: 500, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
      },
    });
    const plain40 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain40).toContain('G 4%w!');
    expect(plain40).not.toContain('500rem');

    const plain80 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain80).toContain('G 500rem/4%w!');
    expect(plain80).toContain('w@Dec22');
    expect(plain80).not.toContain('@13:45');
  });

  it('handles reversed unlike units (5h=4% pct, weekly=500 remaining_amount)', () => {
    const payload = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.04, reset_time: RESET_5H },
        'gemini-weekly': { remaining_amount: 500, reset_time: RESET_7D },
      },
    });
    const plain40 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain40).toContain('G 4%5h!');

    const plain80 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain80).toContain('G 4%L!/500rem');
    expect(plain80).toContain('5h@13:45');
    expect(plain80).not.toContain('Dec22');
  });

  it('treats exact remaining_amount=0 (5h or weekly) as exhausted and never hides it behind healthy percentages', () => {
    const payload = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_amount: 0, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.64, reset_time: RESET_7D },
      },
    });
    const plain40 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain40).toContain('G 0rem!');

    const plain80 = independentStripAnsi(renderStatusLine({ ...payload, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain80).toContain('G 0rem!/64%w');
    expect(plain80).toContain('5h@13:45');

    const weeklyZeroCount = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, reset_time: RESET_5H },
        'gemini-weekly': { remaining_amount: 0, reset_time: RESET_7D },
      },
    });
    const w40 = independentStripAnsi(renderStatusLine({ ...weeklyZeroCount, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(w40).toContain('G 0rem-w!');
    const w80 = independentStripAnsi(renderStatusLine({ ...weeklyZeroCount, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(w80).toContain('G 78%L/0rem! w@Dec22');
  });

  it('handles exact 0% exhaustion (5h-only, weekly-only, and tied 0%/0%) unambiguously', () => {
    const bothZero = makeWorkingPayload({
      agent_state: 'idle',
      cycle_mode: '',
      quota: {
        'gemini-5h': { remaining_fraction: 0, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0, reset_time: RESET_7D },
      },
    });
    const p40 = independentStripAnsi(renderStatusLine({ ...bothZero, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(p40).toContain('G 0%L!/0%w!');
    expect(independentCellWidth(p40)).toBeLessThanOrEqual(39);

    const p40Tight = independentStripAnsi(renderStatusLine({
      ...bothZero,
      cycle_mode: 'auto',
      sandbox: { enabled: true },
      terminal_width: 40,
    }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(p40Tight).toContain('auto+SBX');
    expect(p40Tight).toContain('G 0%L/w!');
    expect(independentCellWidth(p40Tight)).toBeLessThanOrEqual(39);

    const p80 = independentStripAnsi(renderStatusLine({ ...bothZero, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(p80).toContain('G 0%L!/0%w!');
    expect(p80).toContain('5h@13:45/w@Dec22');

    const only5hZero = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.55, reset_time: RESET_7D },
      },
    });
    expect(independentStripAnsi(renderStatusLine({ ...only5hZero, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }))).toContain('G 0%5h!');

    const onlyWeeklyZero = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.55, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0, reset_time: RESET_7D },
      },
    });
    expect(independentStripAnsi(renderStatusLine({ ...onlyWeeklyZero, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }))).toContain('G 0%w!');
  });

  it('omits reset anchor rather than borrowing the non-limiting window reset when limiting reset_time is missing', () => {
    const missingWeeklyReset = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.12, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.04 },
      },
      terminal_width: 80,
    });
    const plain = independentStripAnsi(renderStatusLine(missingWeeklyReset, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plain).toContain('G 12%L!/4%w!');
    expect(plain).not.toContain('@13:45');
    expect(plain).not.toContain('@');

    const missing5hReset = makeWorkingPayload({
      quota: {
        'gemini-5h': { remaining_fraction: 0.04 },
        'gemini-weekly': { remaining_fraction: 0.12, reset_time: RESET_7D },
      },
      terminal_width: 80,
    });
    const plainRev = independentStripAnsi(renderStatusLine(missing5hReset, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plainRev).toContain('G 4%L!/12%w!');
    expect(plainRev).not.toContain('Dec22');
    expect(plainRev).not.toContain('@');
  });

  it('handles 3P pool classification across id and display_name and never leaks Gemini quota onto 3P models', () => {
    const sonnet3p = makeWorkingPayload({
      model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet', effort: 'xhigh' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.10, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
        '3p-5h': { remaining_fraction: 0.12, reset_time: RESET_5H_3P },
        '3p-weekly': { remaining_fraction: 0.05, reset_time: RESET_7D },
      },
      terminal_width: 80,
    });
    const footer = independentStripAnsi(renderStatusLine(sonnet3p, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    const title = renderTitle(sonnet3p, ASCII_ENV);
    expect(title).toBe('[RUN] agy-785');
    expect(footer).toContain('Sonnet-xh*');
    expect(footer).toContain('3P 12%L!/5%w! w@Dec22');
    expect(footer).not.toContain('G ');

    // Missing 3p buckets -> omit quota completely (no Gemini bleed, no invented 0%)
    const sonnetNo3p = makeWorkingPayload({
      model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet', effort: 'xhigh' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.64, reset_time: RESET_7D },
      },
      terminal_width: 80,
    });
    const footerNo3p = independentStripAnsi(renderStatusLine(sonnetNo3p, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(footerNo3p).not.toContain('3P ');
    expect(footerNo3p).not.toContain('G ');
    expect(footerNo3p).not.toContain('0%');
  });

  it('handles missing buckets, disabled buckets, and absent quota cleanly', () => {
    const weeklyOnly = makeWorkingPayload({
      quota: { 'gemini-weekly': { remaining_fraction: 0.64, reset_time: RESET_7D } },
      terminal_width: 80,
    });
    expect(independentStripAnsi(renderStatusLine(weeklyOnly, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }))).toContain('G 64%w w@Dec22');

    const fiveHourOnly = makeWorkingPayload({
      quota: { 'gemini-5h': { remaining_fraction: 0.78, reset_time: RESET_5H } },
      terminal_width: 80,
    });
    expect(independentStripAnsi(renderStatusLine(fiveHourOnly, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }))).toContain('G 78%L @13:45');

    const disabledBoth = makeWorkingPayload({
      quota: {
        'gemini-5h': { disabled: true, remaining_fraction: 0.1 },
        'gemini-weekly': { disabled: true, remaining_fraction: 0.04 },
      },
      terminal_width: 80,
    });
    const plainDisabled = independentStripAnsi(renderStatusLine(disabledBoth, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plainDisabled).not.toContain('G ');
    expect(plainDisabled).not.toContain('0%');

    const absentQuota = makeWorkingPayload({ quota: undefined, terminal_width: 80 });
    const plainAbsent = independentStripAnsi(renderStatusLine(absentQuota, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(plainAbsent).not.toContain('G ');
    expect(plainAbsent).not.toContain('0%');
  });
});

describe('Requirement 3: state taxonomy, R12 honesty, stdin CLI entry points, reproducibility & isolation', () => {
  it('agrees between title and footer across all 7 states, keeps neutral IDLE and R12 selected-only markers', () => {
    const states = [
      { name: 'error', patch: { agent_state: 'error', tool_confirmation_pending: true }, titleTag: '[ERR]', uniTag: '✖ ERR', ascTag: '[ERR]' },
      { name: 'wait', patch: { agent_state: 'working', tool_confirmation_pending: true }, titleTag: '[WAIT]', uniTag: '▲ WAIT', ascTag: '[WAIT]' },
      { name: 'reviewing', patch: { agent_state: 'reviewing', tool_confirmation_pending: false }, titleTag: '[REV]', uniTag: '◈ REV', ascTag: '[REV]' },
      { name: 'working', patch: { agent_state: 'working', tool_confirmation_pending: false }, titleTag: '[RUN]', uniTag: '● RUN', ascTag: '[RUN]' },
      { name: 'init', patch: { agent_state: 'authenticating', tool_confirmation_pending: false, quota: undefined }, titleTag: '[INIT]', uniTag: '◌ INIT', ascTag: '[INIT]' },
      { name: 'idle', patch: { agent_state: 'idle', tool_confirmation_pending: false }, titleTag: '[IDLE]', uniTag: '○ IDLE', ascTag: '[IDLE]' },
      { name: 'unknown', patch: { agent_state: '', tool_confirmation_pending: false }, titleTag: '[?]', uniTag: '? UNK', ascTag: '[?]' },
    ];

    for (const s of states) {
      const payload = makeWorkingPayload({ ...s.patch, terminal_width: 80 });
      const title = renderTitle(payload, COLOR_ENV);
      const footerUni = independentStripAnsi(renderStatusLine(payload, { layout: 'hybrid', env: COLOR_ENV, tz: TEST_TZ }));
      const footerAsc = independentStripAnsi(renderStatusLine(payload, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));

      expect(title).toBe(`${s.titleTag} agy-785`);
      expect(independentCellWidth(title)).toBeLessThanOrEqual(32);
      expect(title).not.toContain('\x1b');
      expect(footerUni.startsWith(s.uniTag)).toBe(true);
      expect(footerAsc.startsWith(s.ascTag)).toBe(true);

      if (s.name === 'idle') {
        expect(title).not.toContain('[OK]');
        expect(footerUni).not.toContain('✓');
        expect(footerAsc).not.toContain('[OK]');
      }
      if (s.name === 'init') {
        expect(footerUni).toContain('Neon·xh?');
      } else {
        expect(footerUni).toContain('Neon·xh*');
      }
    }
  });

  it('exercises actual stdin CLI entry points, NO_COLOR, explicit branch at 120c, PII scrubbing, and malformed JSON fail-safe', () => {
    const payload = makeWorkingPayload({
      terminal_width: 120,
      user_email: 'secret-operator@example.com',
      account_email: 'account@example.com',
      plan_tier: 'enterprise-secret',
      subscription_tier: 'ultra-secret',
    });

    const stRes = runCli(STATUSLINE_BIN, ['--layout=hybrid'], payload, ASCII_ENV);
    expect(stRes.status).toBe(0);
    const stOut = stRes.stdout.trimEnd();
    expect(stOut).not.toContain('\x1b');
    expect(stOut).toContain('agy-785 (feat-cli-ux)');
    expect(stOut).toContain('290k/1M');
    expect(stOut).not.toContain('secret-operator');
    expect(stOut).not.toContain('enterprise-secret');
    expect(stOut).not.toContain('ultra-secret');
    expect(independentCellWidth(stOut)).toBeLessThanOrEqual(119);

    const tiRes = runCli(TITLE_BIN, [], payload, ASCII_ENV);
    expect(tiRes.status).toBe(0);
    expect(tiRes.stdout.trimEnd()).toBe('[RUN] agy-785');

    // Forge layout includes ctx %; hybrid layout leaves ctx % to native prompt divider
    const forgeRes = runCli(STATUSLINE_BIN, ['--layout=forge'], makeWorkingPayload({ terminal_width: 80 }), ASCII_ENV);
    expect(forgeRes.status).toBe(0);
    expect(forgeRes.stdout).toContain('ctx 42%');
    expect(stOut).not.toContain('ctx 42%');

    // Malformed JSON fails safely with exit 0
    const badSt = runCli(STATUSLINE_BIN, ['--layout=hybrid'], '{not-json', ASCII_ENV);
    expect(badSt.status).toBe(0);
    expect(badSt.stdout.trimEnd()).toBe('[ERR] agy-hud');

    const badTi = runCli(TITLE_BIN, [], '{not-json', ASCII_ENV);
    expect(badTi.status).toBe(0);
    expect(badTi.stdout.trimEnd()).toBe('[ERR] agy');

    // Empty object reports honest unknown, never IDLE
    const emptySt = runCli(STATUSLINE_BIN, ['--layout=hybrid'], '{}', ASCII_ENV);
    expect(emptySt.status).toBe(0);
    expect(emptySt.stdout.trimEnd()).toContain('[?]');
    expect(emptySt.stdout).not.toContain('IDLE');
  });

  it('resolves branch from a temporary linked worktree .git/HEAD without spawning git or touching canaries', () => {
    const tmp = makeTempDir('agy-ux-linked-wt-');
    const fakeGitCommon = path.join(tmp, 'repo-git', 'worktrees', 'wt-lane');
    const wtDir = path.join(tmp, 'repo', '.worktrees', 'agy-785-linked');
    const nestedDir = path.join(wtDir, 'packages', 'sub');
    fs.mkdirSync(fakeGitCommon, { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(fakeGitCommon, 'HEAD'), 'ref: refs/heads/agy-785/linked-branch\n', 'utf8');
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${fakeGitCommon}\n`, 'utf8');

    // Poisoned `git` shim prepended to PATH to prove zero git subprocesses are spawned
    const poisonBin = path.join(tmp, 'poison-bin');
    const gitCalledMarker = path.join(tmp, 'git-was-spawned');
    fs.mkdirSync(poisonBin, { recursive: true });
    const gitShim = path.join(poisonBin, 'git');
    fs.writeFileSync(gitShim, `#!/bin/sh\necho spawned > "${gitCalledMarker}"\nexit 99\n`, { mode: 0o755 });

    // Canary files for Claude companion/session state
    const companionFile = path.join(tmp, '.companion-state.json');
    const sessionMetaFile = path.join(tmp, 'session-meta.json');
    fs.writeFileSync(companionFile, JSON.stringify({ lastSessionId: 'claude-orig-sid', totalOutputTokens: 99999 }) + '\n', 'utf8');
    fs.writeFileSync(sessionMetaFile, JSON.stringify({ sessionId: 'claude-orig-sid', cwd: '/orig' }) + '\n', 'utf8');
    const companionShaBefore = sha256File(companionFile);
    const sessionShaBefore = sha256File(sessionMetaFile);

    const payload = makeWorkingPayload({
      workspace: { current_dir: nestedDir, project_dir: wtDir },
      vcs: undefined,
      git_branch: undefined,
      terminal_width: 120,
    });

    const isolatedEnv = {
      ...ASCII_ENV,
      PATH: `${poisonBin}:${process.env.PATH || ''}`,
      COMPANION_STATE_PATH: companionFile,
      FORGE_SESSION_META_PATH: sessionMetaFile,
    };

    const stRes = runCli(STATUSLINE_BIN, ['--layout=hybrid'], payload, isolatedEnv);
    expect(stRes.status).toBe(0);
    expect(stRes.stdout.trimEnd()).toContain('agy-785 (linked-branch)');

    const tiRes = runCli(TITLE_BIN, [], payload, isolatedEnv);
    expect(tiRes.status).toBe(0);
    expect(tiRes.stdout.trimEnd()).toBe('[RUN] agy-785');

    // Detached HEAD in linked worktree
    fs.writeFileSync(path.join(fakeGitCommon, 'HEAD'), 'abcdef1234567890abcdef1234567890abcdef12\n', 'utf8');
    expect(core.readGitBranchFast(nestedDir)).toBe('abcdef1');

    // Relative gitdir link inside linked worktree `.git` file
    const relGitDir = path.relative(wtDir, fakeGitCommon);
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${relGitDir}\n`, 'utf8');
    fs.writeFileSync(path.join(fakeGitCommon, 'HEAD'), 'ref: refs/heads/feat/rel-gitdir\n', 'utf8');
    expect(core.readGitBranchFast(nestedDir)).toBe('feat/rel-gitdir');

    // Title truncates long CJK/combining/emoji lane safely within <= 32 cells
    const wideTitle = renderTitle({
      agent_state: 'working',
      workspace: { current_dir: '/synthetic/.worktrees/東京-Cafe\u0301-🔥-very-long-worktree-name' },
    }, COLOR_ENV);
    expect(independentCellWidth(wideTitle)).toBeLessThanOrEqual(32);
    expect(wideTitle.startsWith('[RUN] 東京')).toBe(true);

    // Verify ZERO git subprocesses and ZERO canary mutations
    expect(fs.existsSync(gitCalledMarker)).toBe(false);
    expect(sha256File(companionFile)).toBe(companionShaBefore);
    expect(sha256File(sessionMetaFile)).toBe(sessionShaBefore);
  });

  it('reproduces all explicit-branch 120-column fixtures with zero dependency on any host checkout or /tmp worktree', () => {
    const explicit120Cases = [
      { name: 'working', patch: { vcs: { type: 'git', branch: 'agy-785/feat-cli-ux' } }, expectBranch: '(feat-cli-ux)' },
      { name: 'waiting', patch: makeAcceptPendingPayload({ vcs: { type: 'git', branch: 'agy-785/review-gate' } }), expectBranch: '(review-gate)' },
      { name: 'error', patch: { agent_state: 'error', vcs: { type: 'git', branch: 'agy-785/hotfix-crash' } }, expectBranch: '(hotfix-crash)' },
      { name: 'idle', patch: { agent_state: 'idle', vcs: { type: 'git', branch: 'main' } }, expectBranch: '(main)' },
      { name: 'sonnet', patch: { model: { id: 'claude-sonnet-5-5', display_name: 'Sonnet', effort: 'xhigh' }, vcs: { type: 'git', branch: 'agy-785/3p-check' } }, expectBranch: '(3p-check)' },
      { name: 'auto_sbx', patch: { cycle_mode: 'auto', sandbox: { enabled: true }, vcs: { type: 'git', branch: 'agy-785/sandbox-lane' } }, expectBranch: '(sandbox-lane)' },
    ];

    for (const c of explicit120Cases) {
      const payload = makeWorkingPayload({ ...c.patch, terminal_width: 120 });
      const raw = renderStatusLine(payload, { layout: 'hybrid', env: COLOR_ENV, tz: TEST_TZ });
      const plain = independentStripAnsi(raw);
      expect(independentCellWidth(raw), `${c.name} 120c: "${plain}"`).toBeLessThanOrEqual(119);
      expect(plain, `${c.name} missing explicit branch`).toContain(c.expectBranch);
    }
  });
});

describe('Requirement 4: shared-workspace session identity (disambiguating concurrent sessions)', () => {
  function makeSharedRootPayload(overrides = {}) {
    return makeWorkingPayload({
      cwd: '/synthetic/Sand_Box_Dev',
      workspace: {
        current_dir: '/synthetic/Sand_Box_Dev',
        project_dir: '/synthetic/Sand_Box_Dev',
      },
      vcs: { type: 'git' },
      conversation_id: '',
      session_id: '',
      ...overrides,
    });
  }

  it('distinguishes two concurrent conversations sharing the same ordinary workspace in title and 40/80c footers via stdin CLI', () => {
    const convA = '11111111-aaaa-4000-8000-00000000000a';
    const convB = '22222222-bbbb-4000-8000-00000000000b';
    const sessA = makeSharedRootPayload({ conversation_id: convA, session_id: convA });
    const sessB = makeSharedRootPayload({ conversation_id: convB, session_id: convB });

    const titleA = runCli(TITLE_BIN, [], sessA, ASCII_ENV).stdout.trimEnd();
    const titleB = runCli(TITLE_BIN, [], sessB, ASCII_ENV).stdout.trimEnd();
    const hud40A = runCli(STATUSLINE_BIN, ['--layout=hybrid'], { ...sessA, terminal_width: 40 }, ASCII_ENV).stdout.trimEnd();
    const hud40B = runCli(STATUSLINE_BIN, ['--layout=hybrid'], { ...sessB, terminal_width: 40 }, ASCII_ENV).stdout.trimEnd();
    const hud80A = runCli(STATUSLINE_BIN, ['--layout=hybrid'], { ...sessA, terminal_width: 80 }, ASCII_ENV).stdout.trimEnd();
    const hud80B = runCli(STATUSLINE_BIN, ['--layout=hybrid'], { ...sessB, terminal_width: 80 }, ASCII_ENV).stdout.trimEnd();

    expect(titleA).not.toBe(titleB);
    expect(hud40A).not.toBe(hud40B);
    expect(hud80A).not.toBe(hud80B);

    // Title and footer share the exact same compact session identity label (e.g. SBD-<4hex>)
    const labelA = titleA.replace(/^\[RUN\]\s+/, '');
    const labelB = titleB.replace(/^\[RUN\]\s+/, '');
    expect(labelA).toMatch(/^SBD-[0-9a-f]{4}$/);
    expect(labelB).toMatch(/^SBD-[0-9a-f]{4}$/);
    expect(hud40A).toContain(labelA);
    expect(hud40B).toContain(labelB);
    expect(hud80A).toContain(labelA);
    expect(hud80B).toContain(labelB);

    // Never expose raw full conversation/session IDs
    for (const out of [titleA, titleB, hud40A, hud40B, hud80A, hud80B]) {
      expect(out).not.toContain(convA);
      expect(out).not.toContain(convB);
    }
    expect(independentCellWidth(hud40A)).toBeLessThanOrEqual(39);
    expect(independentCellWidth(hud40B)).toBeLessThanOrEqual(39);
    expect(independentCellWidth(hud80A)).toBeLessThanOrEqual(79);
    expect(independentCellWidth(hud80B)).toBeLessThanOrEqual(79);
  });

  it('keeps the exact same tag stable across redraws, session_id fallback, and full 40..120 resize sweep', () => {
    const convId = '33333333-cccc-4000-8000-00000000000c';
    const byConv = makeSharedRootPayload({ conversation_id: convId, session_id: 'other-session-ignored' });
    const bySessFallback = makeSharedRootPayload({ conversation_id: '', session_id: convId });

    const title1 = renderTitle(byConv, ASCII_ENV);
    const title2 = renderTitle(byConv, ASCII_ENV);
    const titleFallback = renderTitle(bySessFallback, ASCII_ENV);
    expect(title1).toBe(title2);
    expect(titleFallback).toBe(title1);

    const tag = title1.split('-').pop();
    expect(tag).toMatch(/^[0-9a-f]{4}$/);

    // Tag stays visible and never gets truncated away at every width 40..120 (ASCII and Unicode)
    for (const env of [ASCII_ENV, COLOR_ENV]) {
      for (let w = 40; w <= 120; w++) {
        const raw = renderStatusLine({ ...byConv, terminal_width: w }, { layout: 'hybrid', env, tz: TEST_TZ });
        const plain = independentStripAnsi(raw);
        expect(independentCellWidth(raw), `w=${w} "${plain}"`).toBeLessThanOrEqual(w - 1);
        expect(plain, `w=${w} truncated tag ${tag}: "${plain}"`).toContain(tag);
      }
    }
  });

  it('uses neutral workspace fallback without inventing a lane number when no ID exists at startup', () => {
    const startup = makeSharedRootPayload({
      agent_state: 'authenticating',
      conversation_id: '',
      session_id: '',
      quota: undefined,
    });
    const title = renderTitle(startup, ASCII_ENV);
    const hud40 = independentStripAnsi(renderStatusLine({ ...startup, terminal_width: 40 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    const hud80 = independentStripAnsi(renderStatusLine({ ...startup, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));

    expect(title).toBe('[INIT] Sand_Box_Dev');
    expect(hud80).toContain('Sand_Box_Dev');
    expect(hud40).not.toMatch(/agy-\d+|SBD-[0-9a-f]{4}/);
    expect(hud80).not.toMatch(/agy-\d+|SBD-[0-9a-f]{4}/);
  });

  it('prefers explicit seat env and unambiguous worktree lane names over conversation tags', () => {
    const convId = '44444444-dddd-4000-8000-00000000000d';
    const wtPayload = makeWorkingPayload({ conversation_id: convId, session_id: convId });
    expect(renderTitle(wtPayload, ASCII_ENV)).toBe('[RUN] agy-785');
    const wtHud = independentStripAnsi(renderStatusLine({ ...wtPayload, terminal_width: 80 }, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
    expect(wtHud).toContain('| agy-785 |');
    expect(wtHud).not.toMatch(/agy-785-[0-9a-f]{4}/);

    const envRole = { ...ASCII_ENV, GO_AGY_ROLE: 'lead-main' };
    const sharedWithEnv = makeSharedRootPayload({ conversation_id: convId });
    expect(renderTitle(sharedWithEnv, envRole)).toBe('[RUN] lead-main');
    const envHud = independentStripAnsi(renderStatusLine({ ...sharedWithEnv, terminal_width: 80 }, { layout: 'hybrid', env: envRole, tz: TEST_TZ }));
    expect(envHud).toContain('| lead-main |');
  });

  it('preserves WAIT, session tag, auto+SBX, critical quota, and q1 monotonically across 40..120 cols on a shared root', () => {
    const convId = '55555555-eeee-4000-8000-00000000000e';
    const sharedKiller = makeAcceptPendingPayload({
      cwd: '/synthetic/Sand_Box_Dev',
      workspace: {
        current_dir: '/synthetic/Sand_Box_Dev',
        project_dir: '/synthetic/Sand_Box_Dev',
      },
      vcs: { type: 'git' },
      conversation_id: convId,
      session_id: convId,
      cycle_mode: 'auto',
      sandbox: { enabled: true },
      quota: {
        'gemini-5h': { remaining_fraction: 0.72, reset_time: RESET_5H },
        'gemini-weekly': { remaining_fraction: 0.04, reset_time: RESET_7D },
      },
    });
    const title = renderTitle(sharedKiller, ASCII_ENV);
    const label = title.replace(/^\[WAIT\]\s+/, '');
    expect(label).toMatch(/^SBD-[0-9a-f]{4}$/);

    for (const env of [ASCII_ENV, COLOR_ENV]) {
      for (let w = 40; w <= 120; w++) {
        const raw = renderStatusLine({ ...sharedKiller, terminal_width: w }, { layout: 'hybrid', env, tz: TEST_TZ });
        const plain = independentStripAnsi(raw);
        expect(independentCellWidth(raw), `w=${w} "${plain}"`).toBeLessThanOrEqual(w - 1);
        expect(plain, `w=${w} missing WAIT`).toContain('WAIT');
        expect(plain, `w=${w} missing label ${label}`).toContain(label);
        expect(plain, `w=${w} missing auto+SBX`).toContain('auto+SBX');
        expect(plain, `w=${w} missing 4%w!`).toContain('4%w!');
        expect(plain, `w=${w} missing q1/q:1`).toMatch(/(?:^|[\s|·])q:?1(?:$|[\s|·])/);
      }
    }
  });

  it('never truncates away the session tag on long single-word or Unicode workspace names at 40 cols', () => {
    const convId = '66666666-ffff-4000-8000-00000000000f';
    for (const dir of ['/synthetic/woodworks', '/synthetic/東京-Cafe\u0301-🔥-long-worktree']) {
      const pay = makeSharedRootPayload({
        cwd: dir,
        workspace: { current_dir: dir, project_dir: dir },
        conversation_id: convId,
        session_id: convId,
        terminal_width: 40,
      });
      const title = renderTitle(pay, ASCII_ENV);
      const tag = title.split('-').pop();
      expect(tag).toMatch(/^[0-9a-f]{4}$/);
      const hud40Asc = independentStripAnsi(renderStatusLine(pay, { layout: 'hybrid', env: ASCII_ENV, tz: TEST_TZ }));
      const hud40Uni = independentStripAnsi(renderStatusLine(pay, { layout: 'hybrid', env: COLOR_ENV, tz: TEST_TZ }));
      expect(independentCellWidth(hud40Asc)).toBeLessThanOrEqual(39);
      expect(independentCellWidth(hud40Uni)).toBeLessThanOrEqual(39);
      expect(hud40Asc).toContain(tag);
      expect(hud40Uni).toContain(tag);
    }
  });
});
