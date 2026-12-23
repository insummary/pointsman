// P2: cost per finished task and finished rate, treatment against control, with a resampled range.
// The unit is the session chain (doc 17 section 6.1): a /clear or a fresh start stays in its chain, so the
// chains are resampled whole (cluster bootstrap), because tasks in one chain are not independent.
import { MOD_VERSION, type Arm, type SessionRecord } from './ledger.ts'

export const RESAMPLES = 2000
/** Chains per group before any range is shown: a percentile bootstrap of a ratio is too narrow below this. */
export const MIN_CHAINS = 20
export const QUALITY_MARGIN_PTS = 3
export const ROLLBACK_MIN_CHAINS = 20
/** Share of resamples that must give a usable ratio (both groups with a finished task), else no range is claimed. */
export const MIN_USABLE = 0.95
/**
 * Closes no action can bring about: a commit, or the person's own /pointsman done.
 * A helper on another model may run more or fewer tests, which moves the ordinary finished rate. This one it cannot.
 */
const STRICT_REASONS = new Set(['commit', 'marked done by the user'])

/** A seeded generator (mulberry32), so the same files give the same report. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type ChainTotals = { tasks: number; finished: number; strict: number; cost: number }

/** One session's closed tasks. A handed-off task's cost counts, but its outcome lands in the next session of the chain. */
export function totals(s: SessionRecord): ChainTotals {
  let tasks = 0
  let finished = 0
  let strict = 0
  let cost = 0
  for (const t of s.tasks) {
    if (t.status === 'open') continue
    cost += t.cost
    if (t.status === 'handed-off') continue
    tasks += 1
    if (t.status === 'finished') {
      finished += 1
      if (STRICT_REASONS.has(t.closeReason ?? '')) strict += 1
    }
  }
  return { tasks, finished, strict, cost }
}

/** Records a report may compare: this version's, actions on, not rolled back. */
export function comparable(s: SessionRecord): boolean {
  return s.modVersion === MOD_VERSION && s.mode === 'on' && !s.rolledBack
}

/** Sums the sessions of each chain, under the label the chain's sessions share. */
export function chains(sessions: readonly SessionRecord[], label: (s: SessionRecord) => Arm | undefined): Record<Arm, ChainTotals[]> {
  const by = new Map<string, { arm: Arm; t: ChainTotals }>()
  for (const s of sessions) {
    const arm = label(s)
    if (arm === undefined) continue
    const t = totals(s)
    const key = `${arm}:${s.chain}`
    const c = by.get(key)
    if (c === undefined) by.set(key, { arm, t })
    else {
      c.t.tasks += t.tasks
      c.t.finished += t.finished
      c.t.strict += t.strict
      c.t.cost += t.cost
    }
  }
  const out: Record<Arm, ChainTotals[]> = { treatment: [], control: [] }
  for (const { arm, t } of by.values()) if (t.tasks > 0) out[arm].push(t)
  return out
}

export type ArmSummary = {
  chains: number
  tasks: number
  finished: number
  strict: number
  cost: number
  costPerFinished: number | undefined
  finishedRate: number | undefined
  strictRate: number | undefined
}

export function summarize(rows: readonly ChainTotals[]): ArmSummary {
  const tasks = rows.reduce((a, r) => a + r.tasks, 0)
  const finished = rows.reduce((a, r) => a + r.finished, 0)
  const strict = rows.reduce((a, r) => a + r.strict, 0)
  const cost = rows.reduce((a, r) => a + r.cost, 0)
  return {
    chains: rows.length,
    tasks,
    finished,
    strict,
    cost,
    costPerFinished: finished > 0 ? cost / finished : undefined,
    finishedRate: tasks > 0 ? finished / tasks : undefined,
    strictRate: tasks > 0 ? strict / tasks : undefined,
  }
}

export type Range = { estimate: number; low: number; high: number }

export type Verdict = 'not enough data' | 'saving' | 'costlier' | 'no saving shown'

export type Comparison = {
  treatment: ArmSummary
  control: ArmSummary
  /** The two-sided level of every range. */
  level: number
  /** Treatment's cost per finished task against control's, in percent (negative is cheaper). */
  costChangePct: Range | undefined
  /** Treatment's finished rate minus control's, in percentage points. */
  finishedChangePts: Range | undefined
  /** The same for closes no action can cause (commit, /pointsman done). */
  strictChangePts: Range | undefined
  /** Share of resamples with a usable ratio. */
  usable: number
  verdict: Verdict
  qualityRisk: boolean
}

function percentile(sorted: readonly number[], q: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))
  return sorted[i] ?? Number.NaN
}

function resample<T>(rows: readonly T[], next: () => number): T[] {
  const out: T[] = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[Math.floor(next() * rows.length)]
    if (r !== undefined) out.push(r)
  }
  return out
}

function range(estimate: number, sorted: readonly number[], alpha: number): Range {
  return { estimate, low: percentile(sorted, alpha / 2), high: percentile(sorted, 1 - alpha / 2) }
}

/** Treatment against control over chain totals already grouped, at two-sided level 1 - alpha. */
export function compareGroups(by: Record<Arm, ChainTotals[]>, alpha = 0.05, seed = 20261221): Comparison {
  const treatment = summarize(by.treatment)
  const control = summarize(by.control)
  const empty = { treatment, control, level: 1 - alpha, costChangePct: undefined, finishedChangePts: undefined, strictChangePts: undefined, usable: 0, verdict: 'not enough data' as const, qualityRisk: false }
  if (by.treatment.length < MIN_CHAINS || by.control.length < MIN_CHAINS ||
    treatment.costPerFinished === undefined || control.costPerFinished === undefined ||
    treatment.finishedRate === undefined || control.finishedRate === undefined || control.costPerFinished <= 0)
    return empty

  const next = rng(seed)
  const costs: number[] = []
  const rates: number[] = []
  const stricts: number[] = []
  for (let i = 0; i < RESAMPLES; i++) {
    const a = summarize(resample(by.treatment, next))
    const b = summarize(resample(by.control, next))
    if (a.costPerFinished !== undefined && b.costPerFinished !== undefined && b.costPerFinished > 0)
      costs.push((a.costPerFinished / b.costPerFinished - 1) * 100)
    if (a.finishedRate !== undefined && b.finishedRate !== undefined) rates.push((a.finishedRate - b.finishedRate) * 100)
    if (a.strictRate !== undefined && b.strictRate !== undefined) stricts.push((a.strictRate - b.strictRate) * 100)
  }
  const usable = costs.length / RESAMPLES
  if (usable < MIN_USABLE) return { ...empty, usable }
  costs.sort((x, y) => x - y)
  rates.sort((x, y) => x - y)
  stricts.sort((x, y) => x - y)
  const costChangePct = range((treatment.costPerFinished / control.costPerFinished - 1) * 100, costs, alpha)
  const finishedChangePts = range((treatment.finishedRate - control.finishedRate) * 100, rates, alpha)
  const strictChangePts = treatment.strictRate !== undefined && control.strictRate !== undefined && stricts.length > 0
    ? range((treatment.strictRate - control.strictRate) * 100, stricts, alpha)
    : undefined
  const qualityRisk = finishedChangePts.high < -QUALITY_MARGIN_PTS || (strictChangePts !== undefined && strictChangePts.high < -QUALITY_MARGIN_PTS)
  // A saving is claimed only when the cost range is below zero and neither finished rate could be more than 3 points worse.
  const holds = finishedChangePts.low > -QUALITY_MARGIN_PTS && (strictChangePts === undefined || strictChangePts.low > -QUALITY_MARGIN_PTS)
  const verdict: Verdict = costChangePct.high < 0 && holds ? 'saving' : costChangePct.low > 0 ? 'costlier' : 'no saving shown'
  return { treatment, control, level: 1 - alpha, costChangePct, finishedChangePts, strictChangePts, usable, verdict, qualityRisk }
}

/** P2 overall: comparable sessions, treatment arm against control arm, by chain. */
export function compare(sessions: readonly SessionRecord[], seed = 20261221): Comparison {
  return compareGroups(chains(sessions.filter(comparable), s => s.arm), 0.05, seed)
}

/** P3: actions go back to shadow when a finished rate is clearly worse with enough chains in both arms. */
export function shouldRollback(c: Comparison): boolean {
  return c.qualityRisk && c.treatment.chains >= ROLLBACK_MIN_CHAINS && c.control.chains >= ROLLBACK_MIN_CHAINS
}
