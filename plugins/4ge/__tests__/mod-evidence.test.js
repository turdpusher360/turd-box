import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SOURCES, MAX_AGE_MS, projectEvidence, planDfeReports, localPath, evidenceAt } from '../hooks/mod/evidence';
import { makeEvidenceFixture } from './fixtures/mod-evidence';

const require = createRequire(import.meta.url);
const boardOwner = require('../lib/forge-board.cjs');
const progressOwner = require('../lib/forge-progress-writer.cjs');
const hudOwner = require('../lib/hud-board-store.cjs');
const dfeOwner = require('../../../lib/dfe/diagnostics-index.cjs');
const NOW = Date.parse('2026-10-19T18:00:00Z');
function card(id, edit = () => {}, { age = 0, reportState = 'unverified', contextEdit = () => {} } = {}) {
  const f = makeEvidenceFixture(NOW);
  edit(f.values[id], f);
  contextEdit(f.context);
  return projectEvidence(SOURCES.find(s => s.id === id), { state: 'read', value: f.values[id], mtimeMs: NOW - age }, f.context, reportState);
}

describe('canonical read-only projections', () => {
  it('keeps every unavailable read state explicit for each source', () => {
    for (const source of SOURCES) for (const state of ['missing', 'unreadable', 'corrupt', 'oversize', 'unsafe-path', 'changed']) {
      const result = projectEvidence(source, { state }, makeEvidenceFixture(NOW).context);
      expect(result.state).toBe(state);
      expect(result.facts).toEqual([]);
    }
  });
  it('never upgrades complete reported metadata to verified evidence or leaks raw text', () => {
    for (const source of SOURCES) {
      const result = card(source.id);
      expect(result.state).toBe('unverified');
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
      expect(Object.isFrozen(result)).toBe(true);
      expect(result.notes.join(' ')).toContain('Revision binding is unverified');
    }
  });
  it('recognizes the real producer outputs without importing their repair paths into the Mod', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-projection-contract-'));
    try {
      // The native adapter canonicalizes the session root before projection.
      // Keep the producer inputs in the OS's original path spelling.
      const context = { root: localPath(root), sessionId: 'contract-session', now: NOW, revision: null };
      expect(context.root).not.toBeNull();
      const board = boardOwner.createBoard({ projectRoot: root, sessionId: context.sessionId, now: new Date(NOW).toISOString() });
      board.proof.tests = ['reported-test']; board.decision.verdict = 'ship';
      const stateDir = path.join(root, '_runs/os');
      const progress = progressOwner.writeForgeProgress({ session: context.sessionId, startedAt: new Date(NOW).toISOString(), waves: [] }, { stateDir });
      const hud = hudOwner.writeBoard(stateDir, { lines: [{ text: 'owner fixture', level: 'info' }] }, NOW);
      const reportsDir = path.join(root, '_runs/review');
      fs.mkdirSync(reportsDir, { recursive: true });
      for (const pass of ['existence', 'logic', 'security', 'runtime', 'artifacts', 'adversarial']) fs.writeFileSync(path.join(reportsDir, `dfe-${pass}-fixture.md`), 'Verdict: CLEAN\nP0: 0 P1: 0 P2: 0 P3: 0\n');
      const dfe = dfeOwner.buildDiagnosticsIndex({ reportsDir });
      expect(dfe.generated_at).toBe('1970-01-01T00:00:00.000Z');
      for (const [i, value] of [board, progress, hud, dfe].entries()) {
        expect(projectEvidence(SOURCES[i], { state: 'read', value, mtimeMs: NOW }, context, 'unverified').state).toBe('unverified');
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('distinguishes foreign session/root from unbound Forge frame labels', () => {
    const crossHost = card('forge', b => { b.project.root = 'D:\\Lab'; },
      { contextEdit: c => { c.root = '/mnt/d/Lab'; } });
    expect(crossHost.state).toBe('mismatched');
    expect(crossHost.notes.join(' ')).toContain('Windows and WSL');
    expect(card('hud', () => {}, { age: MAX_AGE_MS + 1 }).notes.join(' ')).toMatch(/legacy/i);
    expect(card('forge', b => { b.session.id = 'another-native-session'; }).state).toBe('mismatched');
    expect(card('progress', p => { p.session = 'another-native-session'; }).state).toBe('mismatched');
    expect(card('forge', b => { b.project.root = '/different/project'; }).state).toBe('mismatched');
    const frame = card('forge', b => { b.session.id = 'S739-OG'; });
    expect(frame.state).toBe('unverified');
    expect(frame.notes.join(' ')).toContain('not bound to the native session');
  });
  it('missing, empty, degraded and malformed Forge evidence stays incomplete', () => {
    expect(card('forge', b => { delete b.proof; }).state).toBe('incomplete');
    expect(card('forge', b => { b.proof.tests = []; b.proof.diff = []; }).state).toBe('incomplete');
    expect(card('forge', b => { b.mode_status = 'degraded'; }).state).toBe('incomplete');
    expect(card('forge', b => { b.status = 'SECRET UNRECOGNIZED STATUS'; }).state).toBe('corrupt');
    expect(JSON.stringify(card('forge', b => { b.mode = '\u001b[31mPRIVATE'; }))).not.toContain('PRIVATE');
  });
  it('uses real freshness bounds and rejects future dates without clamping them fresh', () => {
    for (const id of ['forge', 'progress', 'dfe']) expect(card(id, () => {}, { age: MAX_AGE_MS }).state).toBe('stale');
    expect(card('forge', b => { b.session.updated_at = new Date(NOW - MAX_AGE_MS).toISOString(); }).state).toBe('stale');
    expect(card('forge', b => { b.session.updated_at = new Date(NOW + 1).toISOString(); }).state).toBe('incomplete');
    expect(card('progress', () => {}, { age: -1 }).state).toBe('incomplete');
    expect(card('hud', h => { h.createdAt = NOW + 1; }).state).toBe('incomplete');
    expect(card('hud', h => { h.createdAt = NOW - 900000; }).state).toBe('stale');
    expect(card('hud', h => { h.ttlSec = 86400; h.createdAt = NOW - 3600000; }, { age: 3600000 }).state).toBe('unverified');
    expect(card('hud', h => { h.ttlSec = Infinity; }).state).toBe('incomplete');
  });
  it('does not normalize missing progress data or trust contradictory totals', () => {
    expect(card('progress', p => { p.totals.shipped = 9; }).state).toBe('incomplete');
    expect(card('progress', p => { delete p.waves[0].agents; }).state).toBe('incomplete');
    expect(card('progress', p => { p.waves.push(p.waves[0]); }).state).toBe('incomplete');
    expect(card('progress', p => { p.waves[0].agents[0].status = 'failed'; }).state).toBe('incomplete');
    expect(card('progress', p => { p.waves = Array(257).fill(p.waves[0]); }).state).toBe('incomplete');
    expect(card('progress').facts.join(' ')).toContain('shipped 1');
    expect(card('progress').notes.join(' ')).toContain('installation and deployment are unverified');
  });
  it('treats HUD ok as author styling and invalid lines as corrupt', () => {
    expect(card('hud').state).toBe('unverified');
    expect(card('hud', h => { h.lines[0].level = 'alert'; }).state).toBe('incomplete');
    expect(card('hud', h => { h.lines[0].level = 'verified'; }).state).toBe('corrupt');
    expect(card('hud', h => { h.lines[0].text = 'x'.repeat(201); }).state).toBe('corrupt');
    expect(card('hud', h => { h.lines = []; }).state).toBe('incomplete');
  });
  it('requires all six distinct nonblocked DFE passes and consistent coverage', () => {
    expect(card('dfe', d => { d.reports.pop(); d.coverage.found = 5; }).state).toBe('incomplete');
    expect(card('dfe', d => { d.reports[1] = d.reports[0]; }).state).toBe('incomplete');
    expect(card('dfe', d => { d.reports[0].path = d.reports[0].path.replace('.md', '.BLOCKED.md'); }).state).toBe('incomplete');
    expect(card('dfe', d => { d.reports[0].parse_status = 'invalid'; }).state).toBe('incomplete');
    expect(card('dfe', d => { d.coverage.missing = ['private-report']; }).state).toBe('incomplete');
    expect(card('dfe', d => { d.reports[0].severity_counts.p1 = 1; }).state).toBe('incomplete');
    expect(card('dfe', () => {}, { reportState: 'missing' }).state).toBe('missing');
    expect(card('dfe', () => {}, { reportState: 'stale' }).state).toBe('stale');
  });
  it('does not accept a CLEAN index that includes a real owner-parsed BLOCKED file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-blocked-contract-'));
    try {
      const reportsDir = path.join(root, '_runs/review'); fs.mkdirSync(reportsDir, { recursive: true });
      for (const pass of ['existence', 'logic', 'security', 'runtime', 'artifacts', 'adversarial']) fs.writeFileSync(path.join(reportsDir, `dfe-${pass}-fixture${pass === 'security' ? '.BLOCKED' : ''}.md`), 'Verdict: CLEAN\nP0: 0 P1: 0 P2: 0 P3: 0\n');
      const dfe = dfeOwner.buildDiagnosticsIndex({ reportsDir });
      expect(dfe.overall_verdict).toBe('CLEAN');
      expect(planDfeReports(dfe, root).paths).toEqual([]);
      expect(projectEvidence(SOURCES[3], { state: 'read', value: dfe, mtimeMs: NOW }, { root, sessionId: 's', now: NOW, revision: null }, 'unverified').state).toBe('incomplete');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('checks optional revision mismatches only with an independently supplied comparison and never authenticates claims', () => {
    const wrong = card('dfe', d => { d.revision = 'a'.repeat(40); }, { contextEdit: c => { c.revision = 'b'.repeat(40); } });
    expect(wrong.state).toBe('mismatched');
    expect(card('dfe', d => { d.revision = 'a'.repeat(40); d.servedModel = { verdict: 'PASS' }; }).state).toBe('unverified');
    expect(card('dfe').notes.join(' ')).toContain('Served model, exact revision');
  });
  it('rejects traversal, network/device paths, symlink spellings and foreign report directories before planning reads', () => {
    for (const path of ['../relative', 'C:relative', '\\\\server\\share', '//server/share', '/a/../b', '/a/./b', '/a//b', '/a/file:stream', '/a/\u0000b']) expect(localPath(path)).toBeNull();
    expect(localPath('o:\\Example_Workspace')).toBe('O:/Example_Workspace');
    const portableAbsolute = path.resolve(import.meta.dirname, 'fixture-root');
    expect(localPath(portableAbsolute)).toBe(portableAbsolute.replaceAll('\\', '/'));
    for (const path of ['/etc/private.md', '/fixture/project/_runs/review/../private.md', '/fixture/project/_runs/review/sub/dfe-existence.md', '\\\\server\\dfe-existence.md']) {
      const f = makeEvidenceFixture(NOW); f.values.dfe.reports[0].path = path;
      expect(planDfeReports(f.values.dfe, f.root).paths).toEqual([]);
    }
    expect(card('dfe', d => { d.reports_dir = '/different/reports'; }).state).toBe('incomplete');
  });
  it('ages an existing snapshot when redrawn and marks backwards clocks unknown', () => {
    const snapshot = card('progress');
    expect(evidenceAt(snapshot, NOW + MAX_AGE_MS).state).toBe('stale');
    expect(evidenceAt(snapshot, NOW - 1).state).toBe('incomplete');
    expect(snapshot.state).toBe('unverified');
  });
});
