// The chat report's reader: turns Claude Code's own log lines into one summary per file, then into the last 30 days.
// Pure: register.tsx reads the files and hands the text over. Nothing here keeps a prompt, except `detail` mode,
// which reads one chat again when the person opens it and is never stored.
import { family, inputRates, priceUsage, type Usage } from './prices.ts'

export const REPORT_DAYS = 30
const DAY_MS = 24 * 60 * 60_000
/** Re-reading above this many tokens is what a fresh chat would have avoided. */
export const BIG_CHAT_TOKENS = 200_000
/** A prompt this large that is mostly cache writes after a pause is a chat being loaded again. */
const RELOAD_MIN_TOKENS = 50_000
/** A pause this long or longer lets the shorter cache expire. */
const PAUSE_MS = 5 * 60_000
const GAPS_PER_FILE = 100
const HELPER_MODEL = 'claude-sonnet-5-6'
/** A user row past this size carries pasted files, never only a typed prompt. */
const MAX_PROMPT_LINE = 2_000_000

export const KINDS = ['code', 'writing', 'browser', 'web', 'apps', 'commands', 'talk'] as const
export type Kind = (typeof KINDS)[number]
export const KIND_NAMES: Readonly<Record<Kind, string>> = {
  code: 'Changing code',
  writing: 'Writing documents',
  browser: 'Working in the browser',
  web: 'Web research',
  apps: 'Connected apps',
  commands: 'Running commands',
  talk: 'Planning and talking',
}

/** One day of one file. `kinds` follows KINDS. */
export type Day = { cost: number; helpers: number; big: number; reload: number; requests: number; kinds: number[] }

/** What the report keeps of one log file: numbers, the chat's title, its folder's name and tool names. */
export type FileSum = {
  title: string | undefined
  place: string | undefined
  isHelper: boolean
  from: number
  to: number
  peak: number
  days: Record<string, Day>
  /** When each connected server and each skill was last used. */
  servers: Record<string, number>
  skills: Record<string, number>
  /** The person's pauses, `[when they came back, how long they were away]`, newest last. */
  gaps: Array<[number, number]>
}

const CODE_FILE = /\.(py|tsx?|jsx?|mjs|cjs|go|rs|sql|css|scss|sh|ya?ml|toml|json|tf|swift|java|kt|rb|php|c|h|cc|cpp|cs|vue|svelte)$/i
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

function toolKind(name: string, path: string): Kind {
  if (EDITS.has(name)) return CODE_FILE.test(path) || name === 'NotebookEdit' ? 'code' : 'writing'
  if (/chrome|browser|playwright|puppeteer/i.test(name)) return 'browser'
  if (name === 'WebSearch' || name === 'WebFetch') return 'web'
  if (name.startsWith('mcp__')) return 'apps'
  if (name === 'Bash' || name === 'Read' || name === 'Grep' || name === 'Glob' || name === 'PowerShell') return 'commands'
  return 'talk'
}

/** The server in `mcp__server__tool`. */
export function serverOf(tool: string): string | undefined {
  return /^mcp__(.+?)__/.exec(tool)?.[1]
}

type Block = { type?: string; name?: string; text?: string; input?: Record<string, unknown> }
type RawUsage = Partial<Usage> & { cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } }
type Row = {
  type?: string
  timestamp?: string
  requestId?: string
  isMeta?: boolean
  isSidechain?: boolean
  isCompactSummary?: boolean
  cwd?: string
  aiTitle?: string
  promptSource?: string
  origin?: { kind?: string }
  message?: { id?: string; model?: string; usage?: RawUsage; content?: string | Block[] }
}

type Request = { t: number; usage: Usage; kind: Kind }

/** A prompt or a request of one chat, for its timeline. */
export type Moment = { t: number; kind: 'prompt'; text: string } | { t: number; kind: 'spend'; cost: number; isHelper: boolean } | { t: number; kind: 'helper' }

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function promptText(content: string | Block[] | undefined): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.some(b => b.type === 'tool_result')) return undefined
  return content.map(b => b.text ?? '').join(' ')
}

/** A prompt the person typed, not a tool result, a notice or a command's own row. */
function typedPrompt(d: Row): string | undefined {
  if (d.isMeta === true || d.isSidechain === true || d.isCompactSummary === true) return undefined
  // Rows from before `origin` existed carry neither field: they count unless the engine wrote them.
  if (d.origin === undefined ? d.promptSource === 'system' || d.promptSource === 'sdk' : d.origin.kind !== 'human') return undefined
  const text = promptText(d.message?.content)?.trim()
  return text === undefined || text === '' || text.startsWith('<') ? undefined : text
}

/** What cold reloading cost beyond keeping the chat warm through the pause, never below zero. */
function reloadWaste(write: number, tokens: number, readPerToken: number, gapMs: number, ttlMs: number): number {
  const pings = Math.max(1, Math.floor(gapMs / (ttlMs * 0.92)))
  return Math.max(0, write - tokens * readPerToken - pings * tokens * readPerToken)
}

/** Reads one log file, piece by piece. */
export class FileReader {
  private rest = ''
  private title: string | undefined
  private place: string | undefined
  private readonly requests = new Map<string, Request>()
  private readonly prompts: Array<{ t: number; text: string }> = []
  private readonly gaps: Array<[number, number]> = []
  private readonly servers: Record<string, number> = {}
  private readonly skills: Record<string, number> = {}
  private lastReply = 0

  private readonly isHelper: boolean
  private readonly since: number
  private readonly isDetail: boolean

  constructor(isHelper: boolean, since: number, isDetail = false) {
    this.isHelper = isHelper
    this.since = since
    this.isDetail = isDetail
  }

  push(text: string): void {
    const all = this.rest + text
    let from = 0
    for (;;) {
      const end = all.indexOf('\n', from)
      if (end < 0) break
      this.line(all.slice(from, end))
      from = end + 1
    }
    this.rest = all.slice(from)
  }

  private line(l: string): void {
    const isReply = l.includes('"type":"assistant"') && l.includes('"usage"')
    const isPrompt = !isReply && !this.isHelper && l.length < MAX_PROMPT_LINE && l.includes('"type":"user"') && !l.includes('"tool_result"')
    const isTitle = !isReply && !isPrompt && l.length < 2000 && l.includes('"ai-title"')
    if (!isReply && !isPrompt && !isTitle) return
    let d: Row
    try {
      d = JSON.parse(l) as Row
    } catch {
      // A half-written last line of a chat still running: the next read sees it whole.
      return
    }
    if (d.type === 'ai-title') {
      if (typeof d.aiTitle === 'string') this.title = d.aiTitle
      return
    }
    const t = d.timestamp === undefined ? Number.NaN : Date.parse(d.timestamp)
    if (Number.isNaN(t)) return
    if (d.type === 'user') {
      const text = typedPrompt(d)
      if (text === undefined) return
      if (this.lastReply > 0 && t > this.lastReply) this.gaps.push([t, t - this.lastReply])
      if (this.isDetail && t >= this.since) this.prompts.push({ t, text: text.slice(0, 400).replace(/\s+/g, ' ') })
      return
    }
    if (d.type === 'assistant') this.reply(d, t)
  }

  private reply(d: Row, t: number): void {
    const m = d.message
    const u = m?.usage
    const id = d.requestId ?? m?.id
    if (m?.model === undefined || u === undefined || id === undefined || family(m.model) === undefined) return
    this.lastReply = t
    if (d.cwd !== undefined) this.place = d.cwd.split(/[\\/]/).filter(x => x !== '').pop()
    if (t < this.since) return
    const usage: Usage = {
      model: m.model,
      input_tokens: count(u.input_tokens),
      output_tokens: count(u.output_tokens),
      cache_read_input_tokens: count(u.cache_read_input_tokens),
      cache_creation_input_tokens: count(u.cache_creation_input_tokens),
      ephemeral_1h_input_tokens: count(u.cache_creation?.ephemeral_1h_input_tokens),
    }
    // One response is logged a row per content block, each with the usage so far: the last row's counts stand.
    const prior = this.requests.get(id)
    let kind: Kind = prior?.kind ?? 'talk'
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type !== 'tool_use' || b.name === undefined) continue
      const k = toolKind(b.name, String(b.input?.file_path ?? ''))
      if (KINDS.indexOf(k) < KINDS.indexOf(kind)) kind = k
      const server = serverOf(b.name)
      if (server !== undefined) this.servers[server] = t
      if (b.name === 'Skill' && typeof b.input?.skill === 'string') this.skills[b.input.skill] = t
    }
    this.requests.set(id, { t: prior?.t ?? t, usage, kind })
  }

  private sorted(): Request[] {
    return [...this.requests.values()].sort((a, b) => a.t - b.t)
  }

  /** The file's summary, or undefined when it holds no priced request in the period. */
  finish(): FileSum | undefined {
    if (this.rest !== '') this.line(this.rest)
    this.rest = ''
    const rows = this.sorted()
    const first = rows[0]
    if (first === undefined) return undefined
    const days: Record<string, Day> = {}
    let peak = 0
    let last = first.t
    let prev: number | undefined
    for (const r of rows) {
      const u = r.usage
      const tokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      const cost = priceUsage(u) ?? 0
      const rates = inputRates(u.model, tokens)
      const day = (days[String(Math.floor(r.t / DAY_MS))] ??= { cost: 0, helpers: 0, big: 0, reload: 0, requests: 0, kinds: KINDS.map(() => 0) })
      day.cost += cost
      day.requests += 1
      const k = KINDS.indexOf(r.kind)
      day.kinds[k] = (day.kinds[k] ?? 0) + cost
      if (this.isHelper) day.helpers += Math.max(0, cost - (priceUsage({ ...u, model: HELPER_MODEL }) ?? cost))
      else if (rates !== undefined) {
        if (tokens > BIG_CHAT_TOKENS) day.big += (u.cache_read_input_tokens * rates.read * (tokens - BIG_CHAT_TOKENS)) / tokens
        const gap = prev === undefined ? 0 : r.t - prev
        const written = u.cache_creation_input_tokens
        if (gap > PAUSE_MS && written > RELOAD_MIN_TOKENS && written > tokens / 2) {
          const oneHour = u.ephemeral_1h_input_tokens ?? 0
          const write = (oneHour * 2 + (written - oneHour) * 1.25) * rates.input
          day.reload += reloadWaste(write, written, rates.read, gap, oneHour > written / 2 ? 60 * 60_000 : PAUSE_MS)
        }
      }
      peak = Math.max(peak, tokens)
      last = r.t
      prev = r.t
    }
    return {
      title: this.title,
      place: this.place,
      isHelper: this.isHelper,
      from: first.t,
      to: last,
      peak,
      days,
      servers: this.servers,
      skills: this.skills,
      gaps: this.gaps.filter(([t]) => t >= this.since).slice(-GAPS_PER_FILE),
    }
  }

  /** The chat's timeline, in `detail` mode. */
  moments(): Moment[] {
    const rows = this.sorted()
    const out: Moment[] = this.prompts.map(p => ({ t: p.t, kind: 'prompt', text: p.text }))
    if (this.isHelper && rows[0] !== undefined) out.push({ t: rows[0].t, kind: 'helper' })
    for (const r of rows) out.push({ t: r.t, kind: 'spend', cost: priceUsage(r.usage) ?? 0, isHelper: this.isHelper })
    return out
  }
}

export type Leak = 'helpers' | 'big' | 'reload' | 'none'

/** The most each fix could have saved, as a share of the same whole its group is measured in. */
export type Saves = { helpers: number; big: number; reload: number }

export type Chat = {
  key: string
  title: string
  place: string
  kind: Kind
  from: number
  to: number
  cost: number
  /** Of the whole period's spend, 0 to 1. */
  share: number
  helpers: number
  requests: number
  peak: number
  /** The most each fix could have saved, as a share of this chat, 0 to 1. */
  saves: { helpers: number; big: number; reload: number }
  leak: Leak
}

export type Month = {
  since: number
  chats: Chat[]
  total: number
  /** The most each fix could have saved, as a share of everything. The three price different tokens, so they add up. */
  saves: { helpers: number; big: number; reload: number; all: number }
  kinds: Array<{ kind: Kind; chats: number; share: number; saves: Saves }>
  /** Spend by the folder the chats ran in, biggest first. */
  places: Array<{ place: string; chats: number; share: number; saves: Saves }>
  /** Each day's share of the spend, oldest first, today last. */
  daily: number[]
  topTenShare: number
  mainRequests: number
  servers: Record<string, number>
  skills: Record<string, number>
  gaps: number[]
}

/** Under this share of a chat, a leak is not worth a line. */
export const LEAK_MIN = 0.05
/**
 * The share of a chat's spend at which it is named for a kind of work. Low for edits: a coding chat spends most of
 * its requests reading and running commands, and a short edit request is what tells it from one that only looks.
 */
const KIND_MIN: Readonly<Partial<Record<Kind, number>>> = { code: 0.03, writing: 0.03, browser: 0.15, web: 0.08, apps: 0.15 }

function chatKind(kinds: readonly number[], cost: number): Kind {
  let best: Kind | undefined
  let bestScore = 1
  KINDS.forEach((k, i) => {
    const min = KIND_MIN[k]
    const score = min === undefined || cost <= 0 ? 0 : (kinds[i] ?? 0) / cost / min
    if (score >= bestScore) {
      best = k
      bestScore = score
    }
  })
  if (best !== undefined) return best
  return (kinds[KINDS.indexOf('commands')] ?? 0) >= (kinds[KINDS.indexOf('talk')] ?? 0) ? 'commands' : 'talk'
}

function newest(into: Record<string, number>, from: Record<string, number>): void {
  for (const [k, t] of Object.entries(from)) into[k] = Math.max(into[k] ?? 0, t)
}

/** Joins file summaries into chats and totals. The key is the chat's own log path without `.jsonl`. */
export function month(files: ReadonlyArray<readonly [string, FileSum]>, now: number, days = REPORT_DAYS): Month {
  const firstDay = Math.floor(now / DAY_MS) - days + 1
  type Sum = { main: FileSum | undefined; any: FileSum; helpers: number; from: number; to: number; peak: number; day: Day }
  const by = new Map<string, Sum>()
  const servers: Record<string, number> = {}
  const skills: Record<string, number> = {}
  const gaps: Array<[number, number]> = []
  const daily = Array.from({ length: days }, () => 0)
  let mainRequests = 0
  for (const [key, f] of files) {
    const mine = Object.entries(f.days).filter(([d]) => Number(d) >= firstDay)
    if (mine.length === 0) continue
    const s = by.get(key) ?? { main: undefined, any: f, helpers: 0, from: f.from, to: f.to, peak: 0, day: { cost: 0, helpers: 0, big: 0, reload: 0, requests: 0, kinds: KINDS.map(() => 0) } }
    by.set(key, s)
    if (f.isHelper) s.helpers += 1
    else {
      s.main = f
      s.peak = Math.max(s.peak, f.peak)
    }
    s.from = Math.min(s.from, f.from)
    s.to = Math.max(s.to, f.to)
    for (const [n, d] of mine) {
      const at = Number(n) - firstDay
      if (at < days) daily[at] = (daily[at] ?? 0) + d.cost
      s.day.cost += d.cost
      s.day.helpers += d.helpers
      s.day.big += d.big
      s.day.reload += d.reload
      s.day.requests += d.requests
      if (!f.isHelper) mainRequests += d.requests
      d.kinds.forEach((c, i) => (s.day.kinds[i] = (s.day.kinds[i] ?? 0) + c))
    }
    newest(servers, f.servers)
    newest(skills, f.skills)
    gaps.push(...f.gaps)
  }
  const sums = [...by.entries()].filter(([, s]) => s.day.cost > 0)
  const total = sums.reduce((a, [, s]) => a + s.day.cost, 0)
  const chats = sums.map(([key, s]): Chat => {
    const c = s.day.cost
    const saves = { helpers: s.day.helpers / c, big: s.day.big / c, reload: s.day.reload / c }
    const order: Array<Exclude<Leak, 'none'>> = ['helpers', 'big', 'reload']
    const top = order.reduce((a, b) => (saves[b] > saves[a] ? b : a))
    return {
      key,
      title: s.main?.title ?? 'Chat without a title',
      place: s.main?.place ?? s.any.place ?? '',
      kind: chatKind(s.day.kinds, c),
      from: s.from,
      to: s.to,
      cost: c,
      share: c / total,
      helpers: s.helpers,
      requests: s.day.requests,
      peak: s.peak,
      saves,
      leak: saves[top] >= LEAK_MIN ? top : 'none',
    }
  }).sort((a, b) => b.cost - a.cost)
  const share = (pick: (d: Day) => number) => (total > 0 ? sums.reduce((a, [, s]) => a + pick(s.day), 0) / total : 0)
  const saves = { helpers: share(d => d.helpers), big: share(d => d.big), reload: share(d => d.reload) }
  const kinds = KINDS.map(kind => {
    const of = chats.filter(c => c.kind === kind)
    return { kind, chats: of.length, share: of.reduce((a, c) => a + c.share, 0), saves: joined(of) }
  }).filter(k => k.chats > 0).sort((a, b) => b.share - a.share)
  const byPlace = new Map<string, Chat[]>()
  for (const c of chats) byPlace.set(c.place, [...(byPlace.get(c.place) ?? []), c])
  return {
    since: firstDay * DAY_MS,
    chats,
    total,
    saves: { ...saves, all: saves.helpers + saves.big + saves.reload },
    kinds,
    places: [...byPlace.entries()].map(([place, of]) => ({ place, chats: of.length, share: of.reduce((a, c) => a + c.share, 0), saves: joined(of) })).sort((a, b) => b.share - a.share),
    daily: daily.map(c => (total > 0 ? c / total : 0)),
    topTenShare: chats.slice(0, 10).reduce((a, c) => a + c.share, 0),
    mainRequests,
    servers,
    skills,
    gaps: gaps.sort((a, b) => a[0] - b[0]).map(([, ms]) => ms),
  }
}

/** The most that could have been saved in one chat, as a share of it. */
export function saveOf(s: Saves): number {
  return Math.min(1, s.helpers + s.big + s.reload)
}

/** The leaks of several chats together, as shares of the whole period. */
function joined(chats: readonly Chat[]): Saves {
  const of = (k: keyof Saves) => chats.reduce((a, c) => a + c.share * c.saves[k], 0)
  return { helpers: of('helpers'), big: of('big'), reload: of('reload') }
}

export type Step = { t: number; text: string; cost: number; share: number; helpers: number; isJump: boolean }

/** One chat, prompt by prompt: what was asked, what it cost, how many helpers it started, and where the cost jumped. */
export function timeline(moments: readonly Moment[]): Step[] {
  const rows = [...moments].sort((a, b) => a.t - b.t || (a.kind === 'prompt' ? -1 : b.kind === 'prompt' ? 1 : 0))
  const steps: Step[] = []
  let total = 0
  for (const m of rows) {
    if (m.kind === 'prompt') {
      steps.push({ t: m.t, text: m.text, cost: 0, share: 0, helpers: 0, isJump: false })
      continue
    }
    let step = steps[steps.length - 1]
    if (step === undefined) steps.push((step = { t: m.t, text: '(before the first prompt in this period)', cost: 0, share: 0, helpers: 0, isJump: false }))
    if (m.kind === 'helper') step.helpers += 1
    else {
      step.cost += m.cost
      total += m.cost
    }
  }
  const sorted = steps.map(s => s.cost).sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0
  return steps.map(s => {
    const share = total > 0 ? s.cost / total : 0
    return { ...s, share, isJump: steps.length > 2 && share >= 0.1 && s.cost > 3 * median }
  })
}
