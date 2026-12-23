// Helper Guard: warn before helpers use up the 5-hour limit, and let the person choose. Arithmetic only, no model call.
// Why: in 30 days of the authors' own Claude Code logs, 8 of 11 hits on the 5-hour limit were about half or more helper spend.

export type Sample = { t: number; pct: number; resetsAt: string | undefined }

const MINUTE = 60_000
/** Readings older than this say nothing about the 5-hour window in force. */
const KEEP_MS = 6 * 60 * MINUTE
/** The pace is measured over this much recent time. */
export const PACE_SPAN_MS = 30 * MINUTE
/** A pace needs at least this much time between its first and last reading... */
export const MIN_SPAN_MS = 5 * MINUTE
/** ...and at least this many points of movement: the engine reports whole points, so less is rounding. */
export const MIN_GAIN = 4
export const DEFAULT_WARN_FROM = 25
/** Below this many helpers at work there is no batch to decide about. */
export const MIN_RUNNING = 2
/** Helpers must be at least this share of the session's recent spend, else the main chat is what uses the limit. */
export const MIN_SHARE = 0.5
/** Asked again only once this many more points are used. */
export const ASK_AGAIN_POINTS = 25
export const MAX_ASKS = 2
/** Being blocked for less than this before the reset is not worth a question. */
export const MIN_BLOCKED_MS = 20 * MINUTE
/** An unanswered question lets the helper go after this long, so a person who walked away finds the work done. */
export const ASK_WAIT_MS = 2 * MINUTE

/** Adds a reading. Readings from another window (or another login: its reset time differs) are dropped. */
export function addSample(samples: readonly Sample[], s: Sample): Sample[] {
  const same = samples.filter(x => x.resetsAt === s.resetsAt && x.t > s.t - KEEP_MS && x.t <= s.t && x.pct <= s.pct)
  const last = same[same.length - 1]
  const before = same[same.length - 2]
  // A flat stretch keeps its first and latest reading: the pace must see that time passed with nothing used.
  if (last !== undefined && before !== undefined && last.pct === s.pct && before.pct === s.pct) return [...same.slice(0, -1), s]
  return [...same, s]
}

export type Pace = {
  pct: number
  resetsAt: number | undefined
  /** Points per hour lately; undefined with too little to go on. */
  perHour: number | undefined
  /** When the limit is reached at that pace, only if that is before the reset. */
  runsOutAt: number | undefined
}

function time(iso: string | undefined): number | undefined {
  const t = iso === undefined ? Number.NaN : Date.parse(iso)
  return Number.isNaN(t) ? undefined : t
}

/** The 5-hour window's pace over the last half hour. */
export function pace(samples: readonly Sample[], now: number): Pace | undefined {
  const last = samples[samples.length - 1]
  if (last === undefined) return undefined
  const resetsAt = time(last.resetsAt)
  const none = { pct: last.pct, resetsAt, perHour: undefined, runsOutAt: undefined }
  if (resetsAt !== undefined && resetsAt <= now) return undefined
  const first = samples.find(s => s.t >= now - PACE_SPAN_MS)
  if (first === undefined || last.t - first.t < MIN_SPAN_MS || last.pct - first.pct < MIN_GAIN) return none
  // Up to now, not to the last reading: time since then with no new point is time at a slower pace.
  const perMs = (last.pct - first.pct) / (now - first.t)
  const at = Math.round(now + (100 - last.pct) / perMs)
  return { pct: last.pct, resetsAt, perHour: perMs * 60 * MINUTE, runsOutAt: resetsAt !== undefined && at < resetsAt ? at : undefined }
}

/** The weekly window's pace since it opened. Half an hour says nothing about a week. */
export function weekPace(s: Sample, now: number): Pace {
  const resetsAt = time(s.resetsAt)
  const none = { pct: s.pct, resetsAt, perHour: undefined, runsOutAt: undefined }
  if (resetsAt === undefined) return none
  const elapsed = now - (resetsAt - 7 * 24 * 60 * MINUTE)
  if (elapsed < 24 * 60 * MINUTE || s.pct <= 0) return none
  const perMs = s.pct / elapsed
  const at = Math.round(now + (100 - s.pct) / perMs)
  return { pct: s.pct, resetsAt, perHour: perMs * 60 * MINUTE, runsOutAt: at < resetsAt ? at : undefined }
}

/** One request's list price, for the share helpers take of recent spend. */
export type Spend = { t: number; usd: number; isHelper: boolean }

export function addSpend(spend: readonly Spend[], s: Spend): Spend[] {
  return [...spend.filter(x => x.t > s.t - PACE_SPAN_MS), s]
}

export function helperShare(spend: readonly Spend[], now: number): number {
  let all = 0
  let helpers = 0
  for (const s of spend) {
    if (s.t <= now - PACE_SPAN_MS) continue
    all += s.usd
    if (s.isHelper) helpers += s.usd
  }
  return all > 0 ? helpers / all : 0
}

/** With no plan limit to watch (pay per token), the person is asked at this many helpers in one turn. */
export const ASK_AT_COUNT = 10

/** What the person wants done with new helpers. */
export type Choice = 'keep' | 'sonnet' | 'stop'

/** What was decided in the limit window that resets at `resetsAt`. Shared by every session: the limit is the account's. */
export type Decision = { resetsAt: number | undefined; asks: number; askedAtPct: number; choice: Choice | undefined }

export type GuardFacts = {
  pace: Pace | undefined
  running: number
  share: number
  warnFrom: number
  decision: Decision | undefined
}

/** The decision that still holds: one from an earlier limit window does not. */
export function current(d: Decision | undefined, p: Pace | undefined): Decision | undefined {
  // With no reading to compare, a choice the person made stands.
  if (d === undefined || p === undefined || d.resetsAt === undefined || p.resetsAt === undefined) return d
  // The engine's reset time can move by seconds between readings of one window.
  return Math.abs(d.resetsAt - p.resetsAt) < 10 * MINUTE ? d : undefined
}

export function shouldAsk(f: GuardFacts): boolean {
  if (f.pace?.runsOutAt === undefined || f.pace.pct < f.warnFrom) return false
  if (f.pace.resetsAt !== undefined && f.pace.resetsAt - f.pace.runsOutAt < MIN_BLOCKED_MS) return false
  if (f.running < MIN_RUNNING || f.share < MIN_SHARE) return false
  const d = current(f.decision, f.pace)
  if (d === undefined) return true
  return d.choice !== 'stop' && d.asks < MAX_ASKS && f.pace.pct >= d.askedAtPct + ASK_AGAIN_POINTS
}

export const OPTIONS = ['Keep going', 'Use a cheaper model', 'Stop new helpers'] as const

/** The choice behind an answer, or undefined for free text the person typed. */
export function choiceOf(answer: string): Choice | undefined {
  return answer === OPTIONS[0] ? 'keep' : answer === OPTIONS[1] ? 'sonnet' : answer === OPTIONS[2] ? 'stop' : undefined
}

export function stopText(typed: string | undefined): string {
  const why = typed === undefined ? 'The person asked for no new helpers for now, to save their limit.' : `The person was asked about new helpers and answered: "${typed}".`
  return `pointsman: ${why} Do this work yourself in this conversation, one step at a time, or ask them how to go on.`
}
