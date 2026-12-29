// Synthetic canonical-schema fixtures shared by unit and native harness tests.
// No filesystem or runtime calls; these are never imported by production code.
export function makeEvidenceFixture(now = Date.now(), root = '/fixture/project', sessionId = 'native-fixture-id') {
  const at = new Date(now).toISOString()
  const zero = () => ({ p0: 0, p1: 0, p2: 0, p3: 0 })
  const passes = ['existence', 'logic', 'security', 'runtime', 'artifacts', 'adversarial']
  const forge = {
    schema_version: 1, project: { root }, session: { id: sessionId, started_at: at, updated_at: at },
    mode: 'code', mode_status: 'complete', status: 'ready', summary: 'PRIVATE BOARD TEXT',
    proof: { diff: ['private-diff'], tests: ['private-test'], ci: [], proof_planes: ['source'], blockers: [], unverified_claims: [] },
    decision: { verdict: 'ship', findings: [], owner_gates: [] }, quality_signal: { verdict: 'stable' },
  }
  const progress = {
    session: sessionId, task: 'PRIVATE TASK TEXT', startedAt: at,
    waves: [{ id: 'w1', label: 'PRIVATE WAVE', status: 'shipped', commits: 1, agents: [{ name: 'PRIVATE AGENT', type: 'worker', status: 'done', startedAt: at }], packages: ['PRIVATE PACKAGE'] }],
    totals: { shipped: 1, running: 0, queued: 0, packages: 1 },
  }
  const hud = { v: 1, title: 'PRIVATE HUD TITLE', lines: [{ text: 'PRIVATE HUD TEXT \u001b[31m', level: 'ok' }], ttlSec: 900, createdAt: now, priority: 0 }
  const dfe = {
    schema: 'forge.dfe.diagnostics-index.v1', generated_at: new Date(0).toISOString(), reports_dir: `${root}/_runs/review`,
    overall_verdict: 'CLEAN', coverage: { declared: true, requested: 6, found: 6, missing: [] as string[], invalid: [] as string[], duplicate: [] as string[] },
    severity_totals: zero(), reports: passes.map(pass => ({ pass, path: `${root}/_runs/review/dfe-${pass}-fixture.md`, verdict: 'CLEAN', severity_counts: zero(), parse_status: 'ok' })),
    findings: [], proof_planes: ['source'],
  }
  const values = { forge, progress, hud, dfe }
  const files: Record<string, string> = {
    [`${root}/_runs/forge-board/latest.json`]: JSON.stringify(forge),
    [`${root}/_runs/os/forge-progress.json`]: JSON.stringify(progress),
    [`${root}/_runs/os/hud-board.json`]: JSON.stringify(hud),
    [`${root}/_runs/review/index.json`]: JSON.stringify(dfe),
  }
  return { root, sessionId, now, values, files, reports: dfe.reports.map(report => report.path), context: { root, sessionId, now, revision: null as string | null } }
}
