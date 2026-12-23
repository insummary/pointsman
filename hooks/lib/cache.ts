// Warm cache: keep warm and the 1-hour cache setting, from this person's own pauses between turns.
// Keep warm: one ping costs N r P + o, one avoided miss saves N (w - r) P, so ping when the chance of a
// return within the next interval beats their ratio, about r / (w - r): 1.3% to 8.7%. On the authors' own logs, 2.7% to 3.5% was the most it could save.
// The setting: Anthropic's rule, turn on the 1-hour cache when about 1 turn in 20 follows a 5 to 60 minute pause.

export const GAPS_MAX = 500
/** Pauses shorter than this are tool or typing gaps, not a person away. */
export const MIN_GAP_MS = 1000
export const MIN_GAPS_FOR_WARM = 20
// Replayed on 30 days of the authors' own logs: over 100K tokens and at most 4 pings saved the most after the pings' own cost.
export const WARM_MIN_CONTEXT = 100_000
export const MAX_PINGS = 4
/** Past this much of a plan window a ping would spend what the person needs for work. */
export const MAX_LIMIT_PCT = 80
export const PING_OUTPUT_TOKENS = 5
/**
 * Ping this long before the cache would expire. Claude Code compacts a big idle chat about 54 minutes into a 1-hour
 * cache, so there the ping goes at 50 minutes. The 5-minute cache has no such step, so there it goes at 4.5.
 */
export const PING_LEAD_MS: Readonly<Record<'5m' | '1h', number>> = { '5m': 30_000, '1h': 600_000 }

export function addGap(gaps: readonly number[], ms: number): number[] {
  if (ms < MIN_GAP_MS) return [...gaps]
  const next = [...gaps, ms]
  return next.length > GAPS_MAX ? next.slice(next.length - GAPS_MAX) : next
}

/**
 * Chance that a ping now pays, given they have been away `idle` ms: they return after the cache would have expired
 * (`leftMs` from now) and before the ping's own time runs out. Undefined with too little history.
 */
export function returnChance(gaps: readonly number[], idleMs: number, leftMs: number, ttlMs: number): number | undefined {
  if (gaps.length < MIN_GAPS_FOR_WARM) return undefined
  const still = gaps.filter(g => g > idleMs)
  if (still.length === 0) return 0
  return still.filter(g => g > idleMs + leftMs && g <= idleMs + ttlMs).length / still.length
}

export type WarmFacts = {
  contextTokens: number
  inputPerToken: number
  readPerToken: number
  writeMult: number
  chance: number | undefined
  pingsSoFar: number
  spentSoFar: number
  /** The fullest plan window's percent, or 0 with none. */
  limitPct: number
}

export type WarmCall = { ping: false; reason: string } | { ping: true; costUsd: number; breakEven: number; chance: number }

export function shouldPing(f: WarmFacts): WarmCall {
  if (f.contextTokens < WARM_MIN_CONTEXT) return { ping: false, reason: 'context under 100K' }
  if (f.limitPct > MAX_LIMIT_PCT) return { ping: false, reason: 'plan limit nearly used' }
  if (f.chance === undefined) return { ping: false, reason: 'fewer than 20 past pauses' }
  if (f.pingsSoFar >= MAX_PINGS) return { ping: false, reason: 'ping cap reached' }
  const costUsd = f.contextTokens * f.readPerToken + PING_OUTPUT_TOKENS * 5 * f.inputPerToken
  const savedIfBack = f.contextTokens * (f.writeMult * f.inputPerToken - f.readPerToken)
  if (f.spentSoFar + costUsd > (f.contextTokens * f.writeMult * f.inputPerToken) / 2)
    return { ping: false, reason: 'ping spend would pass half of one rebuild' }
  const breakEven = costUsd / savedIfBack
  if (f.chance <= breakEven) return { ping: false, reason: `return chance ${(f.chance * 100).toFixed(1)}% under break-even ${(breakEven * 100).toFixed(1)}%` }
  return { ping: true, costUsd, breakEven, chance: f.chance }
}

export const PING_PROMPT = 'Reply with the single word: ok. Do not use tools or think it over.'

/** True when at least 1 pause in 20 of the recent ones falls between 5 and 60 minutes. */
export function wantsHourCache(gaps: readonly number[]): { want: boolean; share: number; n: number } {
  const recent = gaps.slice(-200)
  if (recent.length < 40) return { want: false, share: 0, n: recent.length }
  const mid = recent.filter(g => g >= 5 * 60_000 && g <= 60 * 60_000).length
  const share = mid / recent.length
  return { want: share >= 1 / 20, share, n: recent.length }
}

