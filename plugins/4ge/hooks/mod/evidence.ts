// Read-only projections of existing producer contracts. No repair, persistence,
// report discovery, transcript parsing, or acceptance of a producer's verdict as
// proof. Only fixed labels, enums and numeric metadata leave these functions.
export const SOURCES = [
  { id: 'forge', label: 'Forge board', path: '_runs/forge-board/latest.json' },
  { id: 'progress', label: 'Forge progress', path: '_runs/os/forge-progress.json' },
  { id: 'hud', label: 'HUD board', path: '_runs/os/hud-board.json' },
  { id: 'dfe', label: 'DFE diagnostics', path: '_runs/review/index.json' },
] as const
export type Source = typeof SOURCES[number]
export type EvidenceState = 'missing' | 'unreadable' | 'corrupt' | 'oversize' | 'unsafe-path' | 'changed' | 'stale' | 'mismatched' | 'incomplete' | 'unverified'
export const MAX_BYTES = 256 * 1024
export const MAX_AGE_MS = 15 * 60 * 1000
export const DFE_PASSES = ['existence', 'logic', 'security', 'runtime', 'artifacts', 'adversarial'] as const
export type ReadResult = { state: 'read'; value: unknown; mtimeMs: number } | { state: Exclude<EvidenceState, 'unverified'> }
export type ReportInspection = { state: EvidenceState; expiresAt: number | null }
export type EvidenceContext = {
  root: string; sessionId: string | null; now: number
  // The native caller has no verified HEAD API and supplies null. A caller with
  // an independently established revision may compare an optional declaration.
  revision: string | null
}
export type EvidenceCard = Readonly<{
  id: Source['id']; label: string; path: string; state: EvidenceState
  facts: readonly string[]; notes: readonly string[]; capturedAt: number; expiresAt: number | null
}>
type RecordValue = Record<string, unknown>
export const record = (v: unknown): RecordValue | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as RecordValue : null
const integer = (v: unknown, max = 1_000_000): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max
const text = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
const list = (v: unknown, max = 256): v is unknown[] => Array.isArray(v) && v.length <= max
const member = (v: unknown, values: readonly string[]): v is string => typeof v === 'string' && values.includes(v)
const timestamp = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN
  return Number.isFinite(n) && n >= 0 && n <= 8.64e15 ? n : null
}

// Absolute local paths only. Do not guess Windows <-> WSL mappings, resolve '..',
// follow network/device paths, or accept Windows alternate data streams.
export function localPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return null
  let path = value.replace(/\\/g, '/')
  if (path.startsWith('//')) return null
  const drive = /^[A-Za-z]:\//.test(path)
  if (!drive && !path.startsWith('/')) return null
  if (drive) path = path.charAt(0).toUpperCase() + path.slice(1)
  const tail = path.slice(drive ? 3 : 1)
  if (tail.includes(':')) return null
  const parts = tail.replace(/\/$/, '').split('/')
  if (parts.some(part => part === '.' || part === '..' || (part === '' && tail !== ''))) return null
  return path.length > (drive ? 3 : 1) ? path.replace(/\/$/, '') : path
}
export const childPath = (root: string, relative: string) => `${root.replace(/\/$/, '')}/${relative}`

const rank: Record<EvidenceState, number> = {
  unverified: 0, incomplete: 1, stale: 2, mismatched: 3, changed: 4,
  missing: 5, unreadable: 5, corrupt: 5, oversize: 5, 'unsafe-path': 6,
}
export const strongerState = (current: EvidenceState, next: EvidenceState): EvidenceState =>
  rank[next] > rank[current] ? next : current
export function projectEvidence(source: Source, read: ReadResult, context: EvidenceContext, reportState: EvidenceState = 'incomplete', reportExpiresAt: number | null = null): EvidenceCard {
  let state: EvidenceState = read.state === 'read' ? 'unverified' : read.state
  const facts: string[] = []
  const notes: string[] = []
  let expiresAt: number | null = null
  const flag = (next: EvidenceState, note: string) => { state = strongerState(state, next); if (!notes.includes(note)) notes.push(note) }
  const checkTime = (at: unknown, ttl = MAX_AGE_MS) => {
    const parsed = timestamp(at)
    if (parsed === null || parsed > context.now) { flag('incomplete', 'Timestamp missing, invalid, or in the future.'); return }
    const expiry = parsed + ttl
    expiresAt = expiresAt === null ? expiry : Math.min(expiresAt, expiry)
    if (context.now >= expiry) flag('stale', 'Outside this projection\'s freshness window.')
  }
  const correlate = (session: unknown, root?: unknown) => {
    if (root !== undefined && localPath(root) !== context.root) {
      const producer = localPath(root) ?? ''
      const mixed = (/^[A-Z]:\//.test(producer) && context.root.startsWith('/mnt/')) ||
        (/^[A-Z]:\//.test(context.root) && producer.startsWith('/mnt/'))
      flag('mismatched', mixed
        ? 'Windows and WSL project paths differ. No cross-host identity was confirmed.'
        : 'Project root does not match the active project.')
    }
    if (!text(session, 128) || context.sessionId === null) flag('incomplete', 'Session correlation is unavailable.')
    else if (session !== context.sessionId) {
      if (/^S\d+(?:[-_].*)?$/i.test(session) || /^session-/.test(session)) flag('unverified', 'Producer session label is not bound to the native session.')
      else flag('mismatched', 'Session identity differs from the active session.')
    }
  }
  const finish = (): EvidenceCard => Object.freeze({
    ...source, state, facts: Object.freeze(facts), notes: Object.freeze(notes), capturedAt: context.now, expiresAt,
  })
  if (source.id === 'hud') notes.push('Legacy HUD file. Its freshness does not describe the current terminal display.')
  if (source.id === 'dfe' && read.state === 'missing') notes.push('No local review index was found. Review status is unknown.')
  if (read.state !== 'read') { notes.push('No accepted source snapshot.'); return finish() }
  const data = record(read.value)
  if (data === null) { flag('corrupt', 'Expected a JSON object.'); return finish() }
  if (!Number.isFinite(context.now) || context.now < 0) flag('incomplete', 'Observation clock is invalid.')
  checkTime(read.mtimeMs, source.id === 'hud' && integer(data.ttlSec, 86400) && data.ttlSec > 0 ? data.ttlSec * 1000 : MAX_AGE_MS)
  notes.push('File metadata is advisory; source provenance is not authenticated.')
  // This is an optional self-declaration, not a canonical producer binding.
  if (data.revision !== undefined && context.revision !== null && data.revision !== context.revision) flag('mismatched', 'Declared revision differs from the independently supplied revision.')
  else notes.push('Revision binding is unverified.')

  if (source.id === 'forge') {
    const project = record(data.project), session = record(data.session), proof = record(data.proof), decision = record(data.decision)
    if (data.schema_version !== 1 || !project || !session || !proof || !decision) flag('incomplete', 'Forge schema or required sections are missing.')
    else {
      correlate(session.id, project.root)
      if (project.root === undefined) flag('incomplete', 'Project root is missing.')
      checkTime(session.updated_at)
      if (!member(data.mode, ['code', 'review', 'ship', 'maintain']) || !member(data.mode_status, ['active', 'blocked', 'needs-owner', 'complete', 'stale', 'degraded']) || !member(data.status, ['ready', 'blocked', 'needs-owner', 'stale', 'insufficient-evidence'])) flag('corrupt', 'Unknown Forge status.')
      else {
        facts.push(`Reported mode: ${data.mode}/${data.mode_status}; status: ${data.status}.`)
        if (data.mode_status === 'stale' || data.status === 'stale') flag('stale', 'Producer reports stale state.')
        if (['blocked', 'needs-owner', 'degraded'].includes(data.mode_status) || ['blocked', 'needs-owner', 'insufficient-evidence'].includes(data.status)) flag('incomplete', 'Producer reports a blocked, degraded, or incomplete state.')
      }
      if (member(decision.verdict, ['ship', 'hold', 'fix-first', 'needs-owner', 'needs-review', 'not-applicable'])) facts.push(`Reported decision: ${decision.verdict}.`)
      else flag('incomplete', 'Decision is missing or unrecognized.')
      if (member(decision.verdict, ['hold', 'fix-first', 'needs-owner', 'needs-review'])) flag('incomplete', 'Decision requires further review, fixes, or owner input.')
      if (!list(proof.tests) || !list(proof.diff) || !list(proof.ci) || !list(proof.proof_planes)) flag('incomplete', 'Proof collections are missing or outside bounds.')
      else {
        facts.push(`Proof references: tests ${proof.tests.length}, diffs ${proof.diff.length}, CI ${proof.ci.length}.`)
        if (proof.tests.length + proof.diff.length + proof.ci.length === 0) flag('incomplete', 'Proof collections are empty.')
      }
      if (list(proof.blockers) && proof.blockers.length > 0) flag('incomplete', 'Proof has unresolved blockers.')
      if (list(proof.unverified_claims) && proof.unverified_claims.length > 0) flag('incomplete', 'Proof contains unverified claims.')
      notes.push('Project latest board; no current-session or history fallback is synthesized.')
    }
  } else if (source.id === 'progress') {
    correlate(data.session)
    const totals = record(data.totals)
    if (!list(data.waves) || !totals || timestamp(data.startedAt) === null || timestamp(data.startedAt)! > context.now) flag('incomplete', 'Progress fields are missing or outside bounds.')
    else {
      const derived = { shipped: 0, running: 0, queued: 0, packages: 0 }
      const ids = new Set<string>()
      let failed = 0, activeAgents = 0
      for (const raw of data.waves) {
        const wave = record(raw)
        if (!wave || !text(wave.id, 128) || ids.has(wave.id) || !member(wave.status, ['shipped', 'running', 'queued', 'deferred', 'failed']) || !integer(wave.commits) || !list(wave.packages, 512) || !wave.packages.every(p => text(p, 256)) || !list(wave.agents, 128)) { flag('incomplete', 'A wave is incomplete, duplicated, or invalid.'); continue }
        ids.add(wave.id)
        if (wave.status === 'shipped' || wave.status === 'running' || wave.status === 'queued') derived[wave.status]++
        if (wave.status === 'failed') failed++
        derived.packages += wave.packages.length
        const agents = new Set<string>()
        for (const rawAgent of wave.agents) {
          const agent = record(rawAgent)
          if (!agent || !text(agent.name, 128) || agents.has(agent.name) || !member(agent.status, ['running', 'done', 'failed']) || timestamp(agent.startedAt) === null) { flag('incomplete', 'An agent record is incomplete, duplicated, or invalid.'); continue }
          agents.add(agent.name)
          if (agent.status === 'running') activeAgents++
          if (agent.status === 'failed') flag('incomplete', 'Progress reports a failed agent.')
        }
      }
      if (Object.entries(derived).some(([key, value]) => totals[key] !== value)) flag('incomplete', 'Stored totals disagree with the wave records.')
      if (failed > 0) flag('incomplete', 'Progress reports failed waves.')
      facts.push(`Reported waves: shipped ${derived.shipped}, running ${derived.running}, queued ${derived.queued}, failed ${failed}.`)
      facts.push(`Reported packages: ${derived.packages}; active agents: ${activeAgents}.`)
      notes.push('Shipped is the producer\'s wave status; installation and deployment are unverified.')
    }
  } else if (source.id === 'hud') {
    if (data.v !== 1 || !list(data.lines, 12) || data.lines.length === 0 || !integer(data.ttlSec, 86400) || data.ttlSec === 0) flag('incomplete', 'HUD fields are missing or outside canonical limits.')
    else {
      checkTime(data.createdAt, data.ttlSec * 1000)
      let alerts = 0, warnings = 0
      for (const raw of data.lines) {
        const line = record(raw)
        if (!line || !text(line.text, 200) || !member(line.level, ['info', 'ok', 'warn', 'alert', 'accent'])) flag('corrupt', 'Invalid HUD line.')
        else { if (line.level === 'alert') alerts++; if (line.level === 'warn') warnings++ }
      }
      facts.push(`Reported HUD lines: ${data.lines.length}; warnings ${warnings}; alerts ${alerts}; TTL ${data.ttlSec}s.`)
      notes.push('HUD levels are author styling, not evidence verification. Session binding is absent.')
      if (alerts > 0) flag('incomplete', 'HUD reports an alert.')
    }
  } else {
    // The newest index must not outlive the oldest inspected report in this
    // snapshot. Retain the bound so a later redraw can show report expiry.
    if (reportExpiresAt !== null) {
      if (!Number.isFinite(reportExpiresAt) || reportExpiresAt < 0) flag('incomplete', 'Report expiry is invalid.')
      else {
        expiresAt = expiresAt === null ? reportExpiresAt : Math.min(expiresAt, reportExpiresAt)
        if (context.now >= reportExpiresAt) flag('stale', 'An inspected DFE report has expired.')
      }
    }
    const plan = planDfeReports(data, context.root)
    for (const note of plan.notes) flag('incomplete', note)
    if (reportState !== 'unverified') flag(reportState, 'Referenced report metadata did not pass the bounded read checks.')
    const coverage = record(data.coverage), totals = record(data.severity_totals)
    if (member(data.overall_verdict, ['CLEAN', 'SMELLS', 'FUCKED', 'INCOMPLETE'])) facts.push(`Reported verdict: ${data.overall_verdict}; reports accepted for inspection: ${plan.paths.length}/6.`)
    else flag('corrupt', 'DFE verdict is unrecognized.')
    if (!coverage || !integer(coverage.found, 6) || coverage.found !== 6 || !integer(coverage.requested, 6) || (coverage.declared === true && coverage.requested !== 6) || typeof coverage.declared !== 'boolean' || !['missing', 'invalid', 'duplicate'].every(key => list(coverage[key]) && (coverage[key] as unknown[]).length === 0)) flag('incomplete', 'DFE coverage is incomplete or inconsistent.')
    if (!totals || !['p0', 'p1', 'p2', 'p3'].every(key => integer(totals[key]))) flag('incomplete', 'DFE severity totals are missing or invalid.')
    else {
      const sums = { p0: 0, p1: 0, p2: 0, p3: 0 }
      let worst = 0
      if (list(data.reports, 6)) for (const raw of data.reports) {
        const report = record(raw), counts = record(report?.severity_counts)
        if (!counts || !Object.keys(sums).every(key => integer(counts[key]))) flag('incomplete', 'DFE report severity counts are missing or invalid.')
        else for (const key of ['p0', 'p1', 'p2', 'p3'] as const) sums[key] += counts[key] as number
        if (report?.verdict === 'SMELLS') worst = Math.max(worst, 1)
        if (report?.verdict === 'FUCKED') worst = 2
      }
      if (Object.entries(sums).some(([key, n]) => totals[key] !== n)) flag('incomplete', 'DFE totals disagree with individual reports.')
      facts.push(`Reported findings: P0 ${totals.p0}, P1 ${totals.p1}, P2 ${totals.p2}, P3 ${totals.p3}.`)
      const expected = sums.p0 > 0 || worst === 2 ? 'FUCKED' : sums.p1 > 0 || worst === 1 ? 'SMELLS' : 'CLEAN'
      if (data.overall_verdict !== expected || expected !== 'CLEAN') flag('incomplete', 'DFE has findings or an inconsistent aggregate verdict.')
    }
    if (!Array.isArray(data.proof_planes) || data.proof_planes.length !== 1 || data.proof_planes[0] !== 'source') flag('incomplete', 'Canonical diagnostics only establishes reported source-plane data.')
    notes.push('Six filenames do not establish six valid reviews. Served model, exact revision, refusals and report contents remain unverified.')
    notes.push('The canonical epoch generated_at is not a freshness signal; file mtime is advisory only.')
  }
  return finish()
}

export function planDfeReports(value: unknown, root: string): { paths: string[]; notes: string[] } {
  const data = record(value), notes: string[] = [], paths: string[] = []
  if (!data || data.schema !== 'forge.dfe.diagnostics-index.v1' || !list(data.reports, 6)) return { paths, notes: ['DFE schema or report list is missing or invalid.'] }
  if (localPath(data.reports_dir) !== childPath(root, '_runs/review')) notes.push('DFE reports directory does not match the canonical project directory.')
  const passes = new Set<string>()
  for (const raw of data.reports) {
    const report = record(raw)
    if (!report || !member(report.pass, DFE_PASSES) || passes.has(report.pass) || report.parse_status !== 'ok' || !member(report.verdict, ['CLEAN', 'SMELLS', 'FUCKED'])) { notes.push('DFE pass is duplicated, unrecognized, or not parsed.'); continue }
    passes.add(report.pass)
    const path = localPath(report.path)
    const prefix = childPath(root, '_runs/review/')
    const name = path?.startsWith(prefix) ? path.slice(prefix.length) : ''
    if (!path || !name || name.includes('/') || name.length > 220 || !new RegExp(`^dfe-${report.pass}(?:[.-][A-Za-z0-9_.-]+)?\\.md$`, 'i').test(name) || /(?:[._-])blocked(?:[._-]|$)/i.test(name)) { notes.push('DFE report path is blocked or outside the allowed local report set.'); continue }
    paths.push(path)
  }
  if (passes.size !== 6 || paths.length !== 6) notes.push('All six distinct DFE passes are required for a complete reported set.')
  return { paths: notes.length === 0 ? paths : [], notes: [...new Set(notes)] }
}

export function evidenceAt(card: EvidenceCard, now: number): EvidenceCard {
  if (!Number.isFinite(now) || now < card.capturedAt) return Object.freeze({ ...card, state: 'incomplete', notes: [...card.notes, 'Display clock is unavailable or moved backwards.'] })
  if (card.expiresAt !== null && now >= card.expiresAt && rank[card.state] < rank.stale) return Object.freeze({ ...card, state: 'stale' })
  return card
}
