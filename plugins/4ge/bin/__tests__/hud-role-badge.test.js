// Role badge (operator ask: lead, og feed and og personal each load with their own color,
// like the gold "opus 5.5" label). The role comes from GO_CLAUDE_ROLE (session_name
// fallback); the og seat comes from the og's own READY receipt header; the colors come from
// project config (.4ge/config.json hud.roleBadge).
// Synthetic fixtures only: every root, receipt, config, palette and session id here is made
// up. The checked-in project palette is pinned by scripts/__tests__/repo-config-role-badge.test.js.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const _require = createRequire(import.meta.url);
const BIN = path.resolve(__dirname, '..');
const ENGINE_PATH = path.join(BIN, 'hud-engine.cjs');
const BADGE_PATH = path.join(BIN, 'role-badge.cjs');
const MOCK_HEALTHY = path.join(BIN, 'mocks', 'healthy.json');
const { stripAnsi, displayWidth } = _require(path.join(BIN, 'hud-palette.cjs'));

const SID_PERSONAL = '0000000a-0000-4000-8000-000000000001';
const SID_PERSONAL_2 = 'ffffffff-0000-4000-8000-000000000003';
const SID_FEED = '00000003-0000-4000-8000-000000000002';
const ESC = '\x1b';

const CONFIG = {
  enabled: true,
  seatReceiptDir: '_runs/launch/og-ready',
  roles: {
    lead: { text: 'lead', ramp: [201, 165, 129, 93] },
    'og-feed': { text: 'feed', ramp: [51, 45, 39, 33] },
    'og-personal': { text: 'og', ramp: [80, 37] },
    og: { text: 'og', solid: 102 },
    lane: { solid: 146 },
    other: { solid: 250 },
  },
};

// Row 1 joins its segments on '  ·  '; the badge is the segment right after ◈'s.
const SEG = '  ·  ';
function segAfterCtx(row) {
  const segs = stripAnsi(row).split(SEG).map((s) => s.trim());
  const at = segs.findIndex((s) => s.startsWith('◈'));
  return at < 0 ? undefined : segs[at + 1];
}

function requireFresh(file) {
  for (const key of Object.keys(_require.cache)) {
    if (key.startsWith(BIN + path.sep) && !key.includes(`${path.sep}__tests__${path.sep}`)) {
      delete _require.cache[key];
    }
  }
  return _require(file);
}

function tmpRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `role-badge-${label}-`));
}

function writeConfig(root, roleBadge) {
  fs.mkdirSync(path.join(root, '.4ge'), { recursive: true });
  const body = roleBadge === undefined ? { version: '2.0.0' } : { version: '2.0.0', hud: { roleBadge } };
  fs.writeFileSync(path.join(root, '.4ge', 'config.json'), JSON.stringify(body));
}

function writeReceipt(root, seat, sid, header) {
  const dir = path.join(root, '_runs', 'launch', 'og-ready');
  fs.mkdirSync(dir, { recursive: true });
  const sid8 = sid.slice(0, 8);
  const line = header !== undefined ? header : `# og READY: ${seat.toUpperCase()}, session ${sid8}`;
  fs.writeFileSync(path.join(dir, `${seat}-${sid8}.md`), `${line}\n\n- body line\n`);
}

describe('role-badge: launcher role', () => {
  it('takes GO_CLAUDE_ROLE first and falls back to the session_name', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    expect(deriveLauncherRole('lead', 'og-S42')).toBe('lead');
    expect(deriveLauncherRole('lane-9', '')).toBe('lane-9');
    expect(deriveLauncherRole(undefined, 'og-S42')).toBe('og');
    expect(deriveLauncherRole('', 'lane-5-S42')).toBe('lane-5');
  });

  it('reads the names go-claude emits outside a known frame', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    // shared-advisor keeps its bare name in every frame; any role is bare when the frame is unknown.
    expect(deriveLauncherRole(undefined, 'shared-advisor')).toBe('shared-advisor');
    expect(deriveLauncherRole(undefined, 'lead')).toBe('lead');
    // go-claude shows the lead's name in capitals, LEAD-S<N>: it still carries the role lead.
    const fixtureFrame = 'S905';
    expect(deriveLauncherRole(undefined, `LEAD-${fixtureFrame}`)).toBe('lead');
    expect(deriveLauncherRole(undefined, 'LEAD')).toBe('lead');
    expect(deriveLauncherRole(undefined, `Lead-${fixtureFrame}`)).toBe('');
    expect(deriveLauncherRole(undefined, `LEAD-${fixtureFrame.toLowerCase()}`)).toBe('');
    expect(deriveLauncherRole(undefined, `LANE-3-${fixtureFrame}`)).toBe('');
    expect(deriveLauncherRole('og', `LEAD-${fixtureFrame}`)).toBe('og');
    expect(deriveLauncherRole(undefined, 'lane-3')).toBe('lane-3');
    // scratch sessions are named scratch-<first 8 of the session id>.
    expect(deriveLauncherRole(undefined, 'scratch-0a1b2c3d')).toBe('scratch');
  });

  it('ignores a malformed role value and a renamed session outside the profile shape', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    expect(deriveLauncherRole('lead; rm', 'lead-S42')).toBe('lead');
    expect(deriveLauncherRole('lane-0', '')).toBe('');
    expect(deriveLauncherRole(undefined, 'my fun session')).toBe('');
    expect(deriveLauncherRole(undefined, 'og-pecan-do-it')).toBe('');
    expect(deriveLauncherRole(undefined, 'scratch-notahex!')).toBe('');
    expect(deriveLauncherRole(undefined, 'lead-S42-extra')).toBe('');
    expect(deriveLauncherRole(undefined, undefined)).toBe('');
  });
});

// The profile configurator launches a profile as GO_CLAUDE_ROLE=<name> and -n <name>, never
// framed (scripts/launch/go-claude-profile.sh:279, :362-369, :382). A name fits the configurator §8.2
// shape and is not reserved (twins of go-claude-profile-core.cjs NAME_RE and RESERVED_RE;
// the repo-level scripts/__tests__/role-badge-profile-twin.test.js holds them equal).
describe('role-badge: profile-name roles', () => {
  it('takes a profile name from GO_CLAUDE_ROLE and from the unframed session_name', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    expect(deriveLauncherRole('seat-lite', '')).toBe('seat-lite');
    expect(deriveLauncherRole(undefined, 'seat-lite')).toBe('seat-lite');
    expect(deriveLauncherRole('leadx', undefined)).toBe('leadx');
    expect(deriveLauncherRole('scratchpad', undefined)).toBe('scratchpad');
    expect(deriveLauncherRole('a', undefined)).toBe('a');
    expect(deriveLauncherRole('a'.repeat(32), undefined)).toBe('a'.repeat(32));
  });

  it('keeps the built-in roles first and GO_CLAUDE_ROLE before the session_name', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    expect(deriveLauncherRole('lead', 'seat-lite')).toBe('lead');
    expect(deriveLauncherRole('specs-lead', '')).toBe('specs-lead');
    expect(deriveLauncherRole(undefined, 'scratch-0a1b2c3d')).toBe('scratch');
    expect(deriveLauncherRole(undefined, 'lane-5-S42')).toBe('lane-5');
    expect(deriveLauncherRole('seat-lite', 'lead-S42')).toBe('seat-lite');
    expect(deriveLauncherRole('Bad Role', 'seat-lite')).toBe('seat-lite');
  });

  it('refuses a reserved name from either source', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    const reserved = [
      'lane-x', 'lane-0', 'lead2', 'lead-x', 'og-foo', 'og-pecan-do-it', 'resume-1', 'profile-a',
      'specs', 'specs-x', 'product-y', 'shared-advisor-2', 'seat-s3', 'scratch-0a1b2c3d',
    ];
    for (const name of reserved) {
      expect(deriveLauncherRole(name, undefined), `env ${name}`).toBe('');
      if (name !== 'scratch-0a1b2c3d') expect(deriveLauncherRole(undefined, name), `name ${name}`).toBe('');
    }
  });

  it('refuses a name outside the profile shape', () => {
    const { deriveLauncherRole } = requireFresh(BADGE_PATH);
    const bad = ['Seat-Lite', 'a'.repeat(33), '1seat', '-seat', 'seat_lite', 'seat lite', 'seat-lite\n', '', 'seät'];
    for (const name of bad) {
      expect(deriveLauncherRole(name, undefined), `env ${JSON.stringify(name)}`).toBe('');
      expect(deriveLauncherRole(undefined, name), `name ${JSON.stringify(name)}`).toBe('');
    }
  });
});

describe('role-badge: og seat from the READY receipt', () => {
  let root;
  beforeEach(() => { root = tmpRoot('seat'); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const seatDir = () => path.join(root, '_runs', 'launch', 'og-ready');

  it('reads the seat from a valid header', () => {
    const { readOgSeat } = requireFresh(BADGE_PATH);
    writeReceipt(root, 'personal', SID_PERSONAL);
    writeReceipt(root, 'feed', SID_FEED);
    expect(readOgSeat(seatDir(), SID_PERSONAL)).toBe('personal');
    expect(readOgSeat(seatDir(), SID_FEED)).toBe('feed');
  });

  it('accepts the "sid" header variant seen on disk', () => {
    const { readOgSeat } = requireFresh(BADGE_PATH);
    writeReceipt(root, 'personal', SID_PERSONAL, `# og READY: PERSONAL, sid ${SID_PERSONAL.slice(0, 8)}`);
    expect(readOgSeat(seatDir(), SID_PERSONAL)).toBe('personal');
  });

  it('drops a superseded receipt and keeps the valid one', () => {
    const { readOgSeat } = requireFresh(BADGE_PATH);
    writeReceipt(root, 'feed', SID_PERSONAL, `# SUPERSEDED: session ${SID_PERSONAL.slice(0, 8)} is the PERSONAL og, not the feed`);
    writeReceipt(root, 'personal', SID_PERSONAL);
    expect(readOgSeat(seatDir(), SID_PERSONAL)).toBe('personal');
  });

  it('rejects a header whose seat disagrees with the file name', () => {
    const { readOgSeat } = requireFresh(BADGE_PATH);
    writeReceipt(root, 'feed', SID_FEED, `# og READY: PERSONAL, session ${SID_FEED.slice(0, 8)}`);
    expect(readOgSeat(seatDir(), SID_FEED)).toBe('');
  });

  it('returns no seat with no receipt, two valid receipts, or a bad session id', () => {
    const { readOgSeat } = requireFresh(BADGE_PATH);
    expect(readOgSeat(seatDir(), SID_PERSONAL)).toBe('');
    writeReceipt(root, 'feed', SID_PERSONAL);
    writeReceipt(root, 'personal', SID_PERSONAL);
    expect(readOgSeat(seatDir(), SID_PERSONAL)).toBe('');
    expect(readOgSeat(seatDir(), '../../etc')).toBe('');
    expect(readOgSeat(seatDir(), '')).toBe('');
  });
});

describe('role-badge: config', () => {
  let root;
  beforeEach(() => { root = tmpRoot('config'); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('returns null with no config file, no hud block, or enabled false', () => {
    const { loadRoleBadgeConfig } = requireFresh(BADGE_PATH);
    expect(loadRoleBadgeConfig(root)).toBeNull();
    writeConfig(root, undefined);
    expect(loadRoleBadgeConfig(root)).toBeNull();
    writeConfig(root, { ...CONFIG, enabled: false });
    expect(loadRoleBadgeConfig(root)).toBeNull();
  });

  it('keeps valid entries and drops bad ramps, colors and texts', () => {
    const { loadRoleBadgeConfig } = requireFresh(BADGE_PATH);
    writeConfig(root, {
      ...CONFIG,
      roles: {
        ...CONFIG.roles,
        lead: { text: 'lead', ramp: [201, 300, 'x'] },
        lane: { text: `lane${ESC}[2J`, solid: 146 },
        other: { solid: 999 },
      },
    });
    const cfg = loadRoleBadgeConfig(root);
    expect(cfg.roles.lead).toBeUndefined();
    expect(cfg.roles.lane).toBeUndefined();
    expect(cfg.roles.other).toBeUndefined();
    expect(cfg.roles['og-feed'].ramp).toEqual(CONFIG.roles['og-feed'].ramp);
    expect(cfg.roles['og-personal']).toEqual(CONFIG.roles['og-personal']);
  });

  it('drops a pool-only og personal entry: the sid-picked pool is gone (operator, S788)', () => {
    const { loadRoleBadgeConfig } = requireFresh(BADGE_PATH);
    writeConfig(root, {
      ...CONFIG,
      roles: { ...CONFIG.roles, 'og-personal': { text: 'og', pool: ['red', 'blue'] } },
      ramps: { red: [196, 160], blue: [27, 26] },
    });
    const cfg = loadRoleBadgeConfig(root);
    expect(cfg.roles['og-personal']).toBeUndefined();
    expect(cfg).not.toHaveProperty('ramps');
  });

  it('refuses a seat directory outside the project root', () => {
    const { loadRoleBadgeConfig } = requireFresh(BADGE_PATH);
    writeConfig(root, { ...CONFIG, seatReceiptDir: '../elsewhere' });
    expect(loadRoleBadgeConfig(root).seatDir).toBe('');
    writeConfig(root, { ...CONFIG, seatReceiptDir: '/tmp' });
    expect(loadRoleBadgeConfig(root).seatDir).toBe('');
    writeConfig(root, CONFIG);
    expect(loadRoleBadgeConfig(root).seatDir).toBe(path.join(root, '_runs', 'launch', 'og-ready'));
  });
});

describe('role-badge: resolve', () => {
  let root;
  let cfg;
  beforeEach(() => {
    root = tmpRoot('resolve');
    writeConfig(root, CONFIG);
    cfg = requireFresh(BADGE_PATH).loadRoleBadgeConfig(root);
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('gives the lead its ramp', () => {
    const { resolveRoleBadge } = requireFresh(BADGE_PATH);
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'lead', config: cfg }))
      .toEqual({ role: 'lead', text: 'lead', ramp: CONFIG.roles.lead.ramp });
  });

  it('gives the og feed its ramp and every og personal the same fixed ramp', () => {
    const { resolveRoleBadge } = requireFresh(BADGE_PATH);
    writeReceipt(root, 'feed', SID_FEED);
    writeReceipt(root, 'personal', SID_PERSONAL);
    writeReceipt(root, 'personal', SID_PERSONAL_2);
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'og', sessionId: SID_FEED, config: cfg }))
      .toEqual({ role: 'og-feed', text: 'feed', ramp: CONFIG.roles['og-feed'].ramp });
    const personal = { role: 'og-personal', text: 'og', ramp: CONFIG.roles['og-personal'].ramp };
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'og', sessionId: SID_PERSONAL, config: cfg }))
      .toEqual(personal);
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'og', sessionId: SID_PERSONAL_2, config: cfg }))
      .toEqual(personal);
  });

  it('shows the plain og badge until the og writes its receipt', () => {
    const { resolveRoleBadge } = requireFresh(BADGE_PATH);
    expect(resolveRoleBadge({ projectRoot: root, sessionName: 'og-S42', sessionId: SID_PERSONAL, config: cfg }))
      .toEqual({ role: 'og', text: 'og', solid: CONFIG.roles.og.solid });
  });

  it('gives lanes and other roles a solid badge with their own name', () => {
    const { resolveRoleBadge } = requireFresh(BADGE_PATH);
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'lane-9', config: cfg }))
      .toEqual({ role: 'lane', text: 'lane-9', solid: CONFIG.roles.lane.solid });
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'seat', config: cfg }))
      .toEqual({ role: 'other', text: 'seat', solid: CONFIG.roles.other.solid });
    expect(resolveRoleBadge({ projectRoot: root, sessionName: 'shared-advisor', config: cfg }))
      .toEqual({ role: 'other', text: 'shared-advisor', solid: CONFIG.roles.other.solid });
  });

  it('gives a profile session the other badge with its profile name', () => {
    const { resolveRoleBadge } = requireFresh(BADGE_PATH);
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'seat-lite', config: cfg }))
      .toEqual({ role: 'other', text: 'seat-lite', solid: CONFIG.roles.other.solid });
    expect(resolveRoleBadge({ projectRoot: root, sessionName: 'seat-lite', config: cfg }))
      .toEqual({ role: 'other', text: 'seat-lite', solid: CONFIG.roles.other.solid });
    // A renamed session in the profile shape reads as a profile too (lead ruling, Q1 a).
    expect(resolveRoleBadge({ projectRoot: root, sessionName: 'renamed', config: cfg }))
      .toEqual({ role: 'other', text: 'renamed', solid: CONFIG.roles.other.solid });
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'lane-x', config: cfg })).toBeNull();
  });

  it('cuts a long profile name to the badge text limit, and only a derived text', () => {
    const { resolveRoleBadge, coerceRoleBadge } = requireFresh(BADGE_PATH);
    const name = 'abcdefghijklmnopqrstuvwxyz-12345'; // 32 chars, the NAME_RE maximum
    const spec = resolveRoleBadge({ projectRoot: root, envRole: name, config: cfg });
    expect(spec).toEqual({ role: 'other', text: name.slice(0, 24), solid: CONFIG.roles.other.solid });
    expect(coerceRoleBadge(spec)).toEqual(spec);
    const named = { ...cfg, roles: { ...cfg.roles, other: { text: 'prof', solid: 250 } } };
    expect(resolveRoleBadge({ projectRoot: root, envRole: name, config: named }))
      .toEqual({ role: 'other', text: 'prof', solid: 250 });
  });

  it('draws no badge with no role or no config', () => {
    const { resolveRoleBadge } = requireFresh(BADGE_PATH);
    expect(resolveRoleBadge({ projectRoot: root, sessionName: 'Renamed Session', config: cfg })).toBeNull();
    expect(resolveRoleBadge({ projectRoot: root, envRole: 'lead', config: null })).toBeNull();
    const bare = tmpRoot('bare');
    try {
      expect(resolveRoleBadge({ projectRoot: bare, envRole: 'lead' })).toBeNull();
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('role badge through the canonical state and the loader', () => {
  it('carries sessionName and a valid roleBadge, and drops a bad one', () => {
    const { buildCanonicalState } = requireFresh(path.join(BIN, 'hud-state.cjs'));
    const good = { role: 'lead', text: 'lead', ramp: [201, 165] };
    const state = buildCanonicalState({ session: { sessionName: 'lead-S42', roleBadge: good } });
    expect(state.session.sessionName).toBe('lead-S42');
    expect(state.session.roleBadge).toEqual(good);
    const bad = buildCanonicalState({ session: { roleBadge: { role: 'lead', text: `x${ESC}[2J`, ramp: [1] } } });
    expect(bad.session.roleBadge).toBeNull();
    expect(buildCanonicalState({}).session.roleBadge).toBeNull();
  });

  it('maps stdin session_name onto the session', () => {
    const { mergeHarnessStdin } = requireFresh(path.join(BIN, 'hud-data-loader.cjs'));
    const state = { session: {} };
    mergeHarnessStdin(state, { session_id: SID_FEED, session_name: 'og-S42' });
    expect(state.session.sessionName).toBe('og-S42');
  });
});

describe('role badge on statusline row 1', () => {
  let root;
  let savedCompanion;
  let savedTheme;
  beforeEach(() => {
    root = tmpRoot('render');
    savedCompanion = process.env.COMPANION_STATE_PATH;
    savedTheme = process.env.FORGE_HUD_THEME_FILE;
    process.env.COMPANION_STATE_PATH = path.join(root, '_runs', 'os', '.companion-state.json');
    process.env.FORGE_HUD_THEME_FILE = path.join(root, '.data', 'theme.json');
    vi.spyOn(os, 'homedir').mockReturnValue(root);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (savedCompanion === undefined) delete process.env.COMPANION_STATE_PATH;
    else process.env.COMPANION_STATE_PATH = savedCompanion;
    if (savedTheme === undefined) delete process.env.FORGE_HUD_THEME_FILE;
    else process.env.FORGE_HUD_THEME_FILE = savedTheme;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function render(roleBadge) {
    const mod = requireFresh(ENGINE_PATH);
    const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
    state.projectRoot = root;
    state.terminal = { cols: 160, rows: 24 };
    if (roleBadge !== undefined) state.session.roleBadge = roleBadge;
    return mod.renderStatusLine(state, 3).split('\n')[0];
  }

  // Operator ask S788 (row S788.lead-ddd6144f.7 item 4): the badge sits after the context
  // metric, not before the repo label.
  it('draws a ramp badge right after ◈, one hue per glyph, and leaves the repo label first', () => {
    const ramp = CONFIG.roles.lead.ramp;
    const row = render({ role: 'lead', text: 'lead', ramp });
    const glyphs = [...'lead'].map((ch, i) => `${ESC}[38;5;${ramp[i % ramp.length]}m${ch}`).join('');
    expect(row).toContain(glyphs);
    expect(segAfterCtx(row)).toBe('lead');
    expect(stripAnsi(row)).not.toContain(`lead · ${path.basename(root)}`);
    const plain = stripAnsi(row);
    expect(plain.indexOf(path.basename(root))).toBeLessThan(plain.indexOf('◈'));
  });

  it('draws a solid badge for a lane', () => {
    const solid = CONFIG.roles.lane.solid;
    const row = render({ role: 'lane', text: 'lane-9', solid });
    expect(row).toContain(`${ESC}[38;5;${solid}mlane-9${ESC}[0m`);
    expect(segAfterCtx(row)).toBe('lane-9');
  });

  it('renders the same badge bytes as the clock moves', () => {
    const badge = { role: 'og-feed', text: 'feed', ramp: CONFIG.roles['og-feed'].ramp };
    const bytes = [...'feed'].map((ch, i) => `${ESC}[38;5;${badge.ramp[i]}m${ch}`).join('') + `${ESC}[0m`;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const a = render(badge);
    vi.setSystemTime(new Date('2026-01-01T00:07:13Z'));
    const b = render(badge);
    expect(a).toContain(bytes);
    expect(b).toContain(bytes);
    expect(segAfterCtx(a)).toBe('feed');
    expect(segAfterCtx(b)).toBe('feed');
  });

  it('draws nothing extra with no badge', () => {
    const row = render(undefined);
    expect(stripAnsi(row)).toContain(path.basename(root));
    expect(stripAnsi(row)).not.toMatch(/(lead|feed|og) · /);
    expect(['lead', 'feed', 'og']).not.toContain(segAfterCtx(row));
  });

  describe('a long badge gives ground before ◈ (Codex P2 4504632896, kept after the move)', () => {
    // The badge is the segment right after ◈, so fitSegments (which drops from the right)
    // gives it up before ◈ by construction. Where the whole badge does not fit, it is cut
    // with … to the room left, at least one glyph and …; with no such room it is dropped.
    // ◈ is the row's one context readout (HUD-STANDARDS §2) and is never lost to the badge.
    const LONG = 'abcdefghijklmnopqrstuvwx'; // MAX_TEXT glyphs: a profile name at the cut
    const JOIN = SEG.length; // '  ·  ' between ◈'s segment and the badge
    const other = (text) => ({ role: 'other', text, solid: CONFIG.roles.other.solid });
    let sbd;
    beforeEach(() => {
      sbd = path.join(root, 'Sand_Box_Dev');
      fs.mkdirSync(sbd);
    });

    function rawRowAt(roleBadge, cols, session = {}) {
      const mod = requireFresh(ENGINE_PATH);
      const state = JSON.parse(fs.readFileSync(MOCK_HEALTHY, 'utf8'));
      state.projectRoot = sbd;
      state.terminal = { cols, rows: 24 };
      Object.assign(state.session, session);
      if (roleBadge !== undefined) state.session.roleBadge = roleBadge;
      return mod.renderStatusLine(state, 3).split('\n')[0];
    }
    const rowAt = (...args) => stripAnsi(rawRowAt(...args));
    // Cells from the row start to the end of the ◈ segment (row segments join on '  ·  ').
    function cellsThroughCtx(row) {
      const at = row.indexOf('◈');
      expect(at).toBeGreaterThan(-1);
      const end = row.indexOf(SEG, at);
      return displayWidth(end < 0 ? row : row.slice(0, end));
    }

    it('cuts the badge with … to the room left at 71 columns and keeps ◈', () => {
      const base = cellsThroughCtx(rowAt(undefined, 160));
      // The case Codex named: the whole badge does not fit beside ◈, a cut one does.
      expect(base + JOIN + LONG.length).toBeGreaterThan(71);
      expect(base + JOIN + 2).toBeLessThanOrEqual(71);
      const row = rowAt(other(LONG), 71);
      const cut = segAfterCtx(row);
      expect(cut).toMatch(/^[a-x]+…$/);
      expect(LONG.startsWith(cut.slice(0, -1))).toBe(true);
      // The cut takes all the room left: the row is exactly 71 cells and ◈ sits where it did.
      expect(cellsThroughCtx(row)).toBe(base);
      expect(displayWidth(row)).toBe(71);
    });

    it('keeps the whole badge where the row fits', () => {
      expect(segAfterCtx(rowAt(other(LONG), 160))).toBe(LONG);
    });

    it('cuts to one glyph and … at the least room, then drops the badge, never ◈', () => {
      const ramp = CONFIG.roles.lead.ramp;
      const lead = { role: 'lead', text: LONG, ramp };
      const base = cellsThroughCtx(rowAt(undefined, 160));
      const tight = rawRowAt(lead, base + JOIN + 2);
      // A ramp still runs one hue per glyph, … included.
      expect(tight).toContain(`${ESC}[38;5;${ramp[0]}ma${ESC}[38;5;${ramp[1]}m…${ESC}[0m`);
      expect(segAfterCtx(tight)).toBe('a…');
      expect(displayWidth(stripAnsi(tight))).toBe(base + JOIN + 2);
      const none = rowAt(lead, base + JOIN + 1);
      expect(none).toContain('◈');
      expect(none).toContain('Sand_Box_Dev');
      expect(segAfterCtx(none)).toBeUndefined();
      expect(none).not.toContain('a…');
      expect(displayWidth(none)).toBeLessThanOrEqual(base + JOIN + 1);
    });

    it('never leaves a space before … when the cut lands on a space', () => {
      // 'ab cdef' at four cells of badge room: 'ab c…' needs five, so the cut lands on the
      // space. Trimmed, it is 'ab…' (three cells). Untrimmed, 'ab …' would fill the four
      // cells and win as the longer cut, so this fails if the trim is lost.
      const base = cellsThroughCtx(rowAt(undefined, 160));
      const cols = base + JOIN + 4;
      const row = rowAt(other('ab cdef'), cols);
      expect(segAfterCtx(row)).toBe('ab…');
      expect(row).not.toContain('ab …');
      expect(cellsThroughCtx(row)).toBe(base);
      expect(displayWidth(row)).toBeLessThanOrEqual(cols);
    });

    it('keeps the compact word ahead of the badge and gives the badge the room ◈ leaves', () => {
      const over = { contextTokens: 325000, contextWindowSize: 1000000 };
      const badge = other('shared-advisor');
      const wide = rowAt(badge, 160, over);
      expect(wide).toContain('◈ 325k/320k compact');
      expect(segAfterCtx(wide)).toBe('shared-advisor');
      const ctxEnd = cellsThroughCtx(wide);
      // One cell short of the whole badge: cut, the word kept.
      const cut = rowAt(badge, ctxEnd + JOIN + 'shared-advisor'.length - 1, over);
      expect(cut).toContain('◈ 325k/320k compact');
      expect(segAfterCtx(cut)).toBe('shared-advis…');
      // Exactly through ◈ with its word: no room for a badge, the word kept.
      const noBadge = rowAt(badge, ctxEnd, over);
      expect(noBadge).toContain('◈ 325k/320k compact');
      expect(segAfterCtx(noBadge)).toBeUndefined();
      // One cell less: ◈ keeps its figure without the word, and the badge takes what is left.
      const wordGone = rowAt(badge, ctxEnd - 1, over);
      expect(wordGone).toContain('◈ 325k/320k');
      expect(wordGone).not.toContain('compact');
      expect(segAfterCtx(wordGone)).toBe('s…');
      expect(displayWidth(wordGone)).toBeLessThanOrEqual(ctxEnd - 1);
    });

    it('drops the badge with ◈ when ◈ cannot fit even without it', () => {
      const base = cellsThroughCtx(rowAt(undefined, 160));
      const row = rowAt(other(LONG), base - 1);
      expect(row).not.toContain('◈');
      expect(row).not.toContain(LONG.slice(0, 1) + '…');
      expect(row).not.toContain(LONG);
    });
  });
});

describe('role badge through the statusline CLI', () => {
  function childVarsFor(root, role) {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const childVars = { ...process.env };
    for (const key of ['COLUMNS', 'LINES', 'FORGE_OS_STATE_DIR', 'FORGE_HUD_STATUSLINE_CACHE_DIR', 'GO_CLAUDE_ROLE']) delete childVars[key];
    childVars.CLAUDE_PROJECT_DIR = root;
    childVars.HOME = home;
    if (role !== undefined) childVars.GO_CLAUDE_ROLE = role;
    childVars.COMPANION_STATE_PATH = path.join(root, '_runs', 'os', '.companion-state.json');
    childVars.FORGE_HUD_THEME_FILE = path.join(root, '.data', 'theme.json');
    return childVars;
  }

  function cliRow(root, childVars, sessionId, sessionName = 'og-S42') {
    const stdin = JSON.stringify({
      session_id: sessionId,
      session_name: sessionName,
      cwd: root,
      workspace: { project_dir: root },
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    });
    const out = execFileSync('node', [ENGINE_PATH, '--mode=statusline', '--max-rows=3'], {
      input: stdin, encoding: 'utf8', timeout: 15000, cwd: root, env: childVars,
    });
    return out.split('\n')[0];
  }

  it('resolves GO_CLAUDE_ROLE, the receipt and the config on the live path', { timeout: 20000 }, () => {
    const root = tmpRoot('cli');
    try {
      writeConfig(root, CONFIG);
      writeReceipt(root, 'feed', SID_FEED);
      const row = cliRow(root, childVarsFor(root, 'og'), SID_FEED);
      const ramp = CONFIG.roles['og-feed'].ramp;
      expect(row).toContain(`${ESC}[38;5;${ramp[0]}mf`);
      expect(segAfterCtx(row)).toBe('feed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to the stdin session_name when GO_CLAUDE_ROLE is absent', { timeout: 20000 }, () => {
    const root = tmpRoot('cli-noenv');
    try {
      writeConfig(root, CONFIG);
      const row = cliRow(root, childVarsFor(root, undefined), SID_FEED, 'lead-S42');
      expect(row).toContain(`${ESC}[38;5;${CONFIG.roles.lead.ramp[0]}ml`);
      expect(segAfterCtx(row)).toBe('lead');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('draws the other badge for a profile launch on the live path', { timeout: 20000 }, () => {
    const root = tmpRoot('cli-profile');
    try {
      writeConfig(root, CONFIG);
      const row = cliRow(root, childVarsFor(root, 'seat-lite'), SID_FEED, 'seat-lite');
      expect(row).toContain(`${ESC}[38;5;${CONFIG.roles.other.solid}mseat-lite${ESC}[0m`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a held statusline frame never carries another role\'s badge', { timeout: 40000 }, () => {
    const root = tmpRoot('cli-cache');
    try {
      writeConfig(root, CONFIG);
      const cacheDir = path.join(root, 'statusline-cache');
      const asLane = childVarsFor(root, 'lane-9');
      asLane.FORGE_HUD_STATUSLINE_CACHE_DIR = cacheDir;
      const asLead = childVarsFor(root, 'lead');
      asLead.FORGE_HUD_STATUSLINE_CACHE_DIR = cacheDir;
      // Same session id twice inside the cache hold window: the role variable must
      // be part of the frame fingerprint, or the second render serves the first badge.
      expect(cliRow(root, asLane, SID_FEED)).toContain(`${ESC}[38;5;${CONFIG.roles.lane.solid}mlane-9${ESC}[0m`);
      expect(segAfterCtx(cliRow(root, asLead, SID_FEED))).toBe('lead');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe('at 71 columns (Codex P2 4504632896)', () => {
    // Live path, root basename Sand_Box_Dev. Measured at da74eb8e: the row through ◈ is
    // 51 cells, 58 beside `· S788`; the badge now follows ◈ and takes what is left.
    function narrowRow(role, sessionNumber) {
      const base = tmpRoot('cli-narrow');
      const root = path.join(base, 'Sand_Box_Dev');
      try {
        fs.mkdirSync(root);
        writeConfig(root, CONFIG);
        if (sessionNumber) {
          const metaDir = path.join(root, '_runs', 'os');
          fs.mkdirSync(metaDir, { recursive: true });
          fs.writeFileSync(path.join(metaDir, 'session-meta.json'),
            JSON.stringify({ session_number: sessionNumber, session_id: SID_FEED }));
        }
        const childVars = childVarsFor(root, role);
        childVars.COLUMNS = '71';
        childVars.FORGE_HUD_STATUSLINE_CACHE_DIR = path.join(base, 'cache');
        return stripAnsi(cliRow(root, childVars, SID_FEED, role));
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    }

    it('cuts a 24-glyph profile badge after ◈ and keeps ◈', { timeout: 20000 }, () => {
      const row = narrowRow('abcdefghijklmnopqrstuvwx');
      expect(row).toContain('◈');
      expect(segAfterCtx(row)).toMatch(/^[a-x]+…$/);
      expect(row).not.toMatch(/… · Sand_Box_Dev/);
      expect(displayWidth(row)).toBeLessThanOrEqual(71);
    });

    it('keeps ◈ for a built-in badge beside an S label', { timeout: 20000 }, () => {
      const row = narrowRow('shared-advisor', 788);
      expect(row).toContain('· S788');
      expect(row).toContain('◈');
      const cut = segAfterCtx(row);
      expect(cut).toMatch(/…$/);
      expect('shared-advisor'.startsWith(cut.slice(0, -1))).toBe(true);
      expect(displayWidth(row)).toBeLessThanOrEqual(71);
    });
  });
});
