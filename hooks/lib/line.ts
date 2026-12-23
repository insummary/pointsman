// The line under the prompt: how full the chat is, how much of the plan is used, and what each message sent.
// Pure: it answers pills of coloured text, and register.tsx draws them.
import type { Pace } from './guard.ts'
import { whenText } from './report.ts'

export const LINE_COLORS = {
  label: '#b6b1d4', dim: '#848bbd', empty: '#3b2d55', ok: '#72f1b8', warn: '#fede5d', alert: '#fe4450', calm: '#36f9f6', pill: '#241b2f',
} as const
/** The filled cells of a bar, left to right. */
const GRADIENT = ['#36f9f6', '#61d3f5', '#b395e2', '#ff7edb', '#ff827f', '#ff8b39', '#feb54b', '#fede5d'] as const
const SPARK = [...'▁▂▃▄▅▆▇█']
/** Stands in for a reading Claude Code does not have yet, such as before a chat's first reply. */
const UNKNOWN = '–'
const WARN_AT = 60
const ALERT_AT = 80
/** Messages the chart keeps. */
export const MESSAGES_KEPT = 12

export type Piece = { text: string; color: string }
export type PillId = 'context' | 'five_hour' | 'seven_day' | 'messages' | 'cache'
export type Pill = { id: PillId; pieces: Piece[] }

export type LineFacts = {
  /** Percent of the context window in use; undefined before the first reply. */
  contextPct: number | undefined
  /** Plan windows as last read; empty for a person who pays per token. */
  limits: ReadonlyArray<{ kind: string; pct: number; resetsAt: number | undefined }>
  paces: ReadonlyMap<string, Pace>
  /** Tokens sent to the main model for each recent message, the current one last. */
  messages: readonly number[]
  /** The main chat's prompt cache; undefined before the first reply. */
  cache: { ttl: '5m' | '1h'; expiresAt: number | undefined; tokens: number } | undefined
  now: number
}

/** 950, 62k or 1.2M. */
export function shortTokens(n: number): string {
  if (n >= 999_500) return `${(n / 1e6).toFixed(1)}M`
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

function meter(label: string, pct: number | undefined, after?: Piece): Piece[] {
  if (pct === undefined) return [{ text: `${label} `, color: LINE_COLORS.label }, { text: '▱'.repeat(GRADIENT.length), color: LINE_COLORS.empty }, { text: ` ${UNKNOWN}`, color: LINE_COLORS.dim }]
  const cells = GRADIENT.length
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * cells)
  return [
    { text: `${label} `, color: LINE_COLORS.label },
    ...GRADIENT.slice(0, filled).map(color => ({ text: '▰', color })),
    ...(filled < cells ? [{ text: '▱'.repeat(cells - filled), color: LINE_COLORS.empty }] : []),
    { text: ` ${Math.round(pct)}%`, color: pct >= ALERT_AT ? LINE_COLORS.alert : pct >= WARN_AT ? LINE_COLORS.warn : LINE_COLORS.ok },
    ...(after === undefined ? [] : [{ text: ' ', color: after.color }, after]),
  ]
}

/** Calm below the person's average, yellow above it, red for the biggest. Under three there is no average to speak of. */
function messageColor(n: number, all: readonly number[]): string {
  if (all.length < 3) return LINE_COLORS.calm
  if (n === Math.max(...all)) return LINE_COLORS.alert
  return n > all.reduce((a, b) => a + b, 0) / all.length ? LINE_COLORS.warn : LINE_COLORS.calm
}

function messagePill(all: readonly number[]): Pill {
  const last = all[all.length - 1]
  if (last === undefined) return { id: 'messages', pieces: [{ text: 'per msg ', color: LINE_COLORS.label }, { text: UNKNOWN, color: LINE_COLORS.dim }] }
  const top = Math.max(...all, 1)
  return {
    id: 'messages',
    pieces: [
      { text: 'per msg ', color: LINE_COLORS.label },
      ...all.map(n => ({ text: SPARK[Math.min(7, Math.floor((n / top) * 7))] ?? '▁', color: messageColor(n, all) })),
      { text: ` ${shortTokens(last)}`, color: messageColor(last, all) },
    ],
  }
}

/** The time left turns yellow this long before the cache expires. */
const CACHE_WARN_MS = { '5m': 2 * 60_000, '1h': 15 * 60_000 } as const

/** The time left on the cache, yellow near the end; once it has expired, what the next message loads again at full price. */
function cachePill(c: LineFacts['cache'], now: number): Pill {
  const one = (text: string, color: string): Pill => ({ id: 'cache', pieces: [{ text, color }] })
  if (c?.expiresAt === undefined) return one(`⏳ ${UNKNOWN}`, LINE_COLORS.dim)
  const left = c.expiresAt - now
  if (left <= 0) return one(`❄ ${shortTokens(c.tokens)}`, LINE_COLORS.alert)
  return one(`⏳ ${left < 60_000 ? '<1' : Math.floor(left / 60_000)}m`, left > CACHE_WARN_MS[c.ttl] ? LINE_COLORS.ok : LINE_COLORS.warn)
}

export function linePills(f: LineFacts): Pill[] {
  const out: Pill[] = [{ id: 'context', pieces: meter('context', f.contextPct) }]
  for (const l of f.limits) {
    // Past its reset a reading describes a window that is over.
    if (l.resetsAt !== undefined && l.resetsAt <= f.now) continue
    const at = f.paces.get(l.kind)?.runsOutAt
    const forecast = at !== undefined && at > f.now ? { text: `⚠ ${whenText(at, f.now)}`, color: LINE_COLORS.warn } : undefined
    if (l.kind === 'five_hour') out.push({ id: 'five_hour', pieces: meter('5h', l.pct, forecast ?? (l.pct >= WARN_AT && l.resetsAt !== undefined ? { text: `↻ ${whenText(l.resetsAt, f.now)}`, color: LINE_COLORS.dim } : undefined)) })
    // The week shows only when it would run out before it resets.
    else if (l.kind === 'seven_day' && forecast !== undefined) out.push({ id: 'seven_day', pieces: meter('week', l.pct, forecast) })
  }
  out.push(messagePill(f.messages), cachePill(f.cache, f.now))
  return out
}

/** Columns a pill takes, its two padding spaces included. Only the hourglass is two columns wide. */
export function pillWidth(p: Pill): number {
  return 2 + p.pieces.reduce((a, x) => a + [...x.text].length + (x.text.includes('⏳') ? 1 : 0), 0)
}

/** What goes first where the terminal is too narrow; the context is always kept. */
const DROP: readonly PillId[] = ['messages', 'cache', 'seven_day', 'five_hour']

export function fitPills(pills: readonly Pill[], columns: number): Pill[] {
  let kept = [...pills]
  for (const id of DROP) {
    if (kept.reduce((a, p) => a + pillWidth(p), kept.length - 1) <= columns) break
    kept = kept.filter(p => p.id !== id)
  }
  return kept
}

/** Adds a request's tokens to the current message, or starts the next message's bar. */
export function addMessageTokens(all: readonly number[], tokens: number, isNew: boolean): number[] {
  if (isNew || all.length === 0) return [...all, tokens].slice(-MESSAGES_KEPT)
  return all.map((n, i) => (i === all.length - 1 ? n + tokens : n))
}
