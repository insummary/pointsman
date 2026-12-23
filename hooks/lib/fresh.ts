// Fresh chat, at a new task or a cold return: continue the big conversation, or start fresh with a note.
// Why: in the authors' own tests, mixing unrelated tasks in one chat cost 11.5 points of success rate, and reloading
// cold chats was 10.7% of the main chat's cost, against 0.6% had those chats started fresh. Claude Code reports the reload size.

export const S7_MIN_CONTEXT = 100_000
export const S8_MIN_REBUILD = 50_000
/** A warm chat is asked about at this size, and again each time it has grown by as much. */
export const BIG_CHAT = 300_000
export const FLOOR_USD = 0.1
/** What a fresh session sends before the note: system prompt and tools, measured at 23,200 tokens. */
export const FRESH_BASE_TOKENS = 23_000
/** Tokens a fresh session reads again to get going; measured per person over time, this is the starting value. */
export const REREAD_TOKENS = 15_000

export type BoundaryFacts = {
  contextTokens: number
  /** The open task already passed its tests after the last edit, or committed. */
  finishSignal: boolean
  /** Working-set files the new prompt names. */
  namesWorkingFiles: number
  /** Milliseconds since the last main turn ended. */
  idleMs: number
  cacheTtlMs: number
  /** The prompt says itself that this is new work ("new task", "next chapter", "unrelated"). */
  cue: boolean
}

export type Boundary = { kind: 'continue' | 'new'; reason: string }

const WORK = 'task|topic|project|feature|bug|issue|ticket|question|job|chapter|lesson|video|report|document|article'
// Said outright only: "now" and "next" alone are how people go on with the same work.
const CUE = new RegExp(String.raw`\b(new|another|different|separate|next) (${WORK})\b|\bunrelated\b|\b(switch(ing)?|mov(e|ing) on) to\b`, 'i')

export function hasCue(prompt: string): boolean {
  return CUE.test(prompt)
}

/** When new work starts. A cue in the prompt works for any kind of job, not only ones with tests and commits. */
export function boundary(f: BoundaryFacts): Boundary {
  if (f.contextTokens < S7_MIN_CONTEXT) return { kind: 'continue', reason: 'context under 100K' }
  if (f.namesWorkingFiles > 0) return { kind: 'continue', reason: 'the prompt names a file of this task' }
  if (f.finishSignal) return { kind: 'new', reason: 'the last task finished and the prompt names none of its files' }
  if (f.idleMs > f.cacheTtlMs) return { kind: 'new', reason: 'the cache expired and the prompt names none of the task files' }
  if (f.cue) return { kind: 'new', reason: 'the prompt says it is new work' }
  return { kind: 'continue', reason: 'no boundary signal' }
}

export type FreshPrice = { continueUsd: number; freshUsd: number; savedUsd: number }

/** Requests a task makes after the prompt, when this person's history has no median yet. */
export const DEFAULT_REMAINING_REQUESTS = 10

/**
 * Fresh against continue, over the T requests left: continuing reads the whole prefix each time, after a rebuild
 * if the cache is cold. Fresh writes the small prefix once, then reads it. New tokens per request are the same
 * either way and left out. The prefix grows as the task goes, in both, so this understates neither side.
 */
export function priceFresh(o: {
  contextTokens: number
  isWarm: boolean
  noteTokens: number
  remainingRequests: number
  inputPerToken: number
  readPerToken: number
  writeMult: number
}): FreshPrice {
  const T = Math.max(1, o.remainingRequests)
  const small = FRESH_BASE_TOKENS + o.noteTokens + REREAD_TOKENS
  const rebuild = o.isWarm ? 0 : o.contextTokens * o.writeMult * o.inputPerToken
  const continueUsd = rebuild + T * o.contextTokens * o.readPerToken
  const freshUsd = small * o.writeMult * o.inputPerToken + T * small * o.readPerToken
  return { continueUsd, freshUsd, savedUsd: continueUsd - freshUsd }
}

export function worthOffering(p: FreshPrice, floorUsd: number): boolean {
  return p.savedUsd > floorUsd
}

/** About 4 characters a token for English text and code. */
export function roughTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

/** The size at the last question, 0 for none. A chat that shrank by a quarter was compacted, so it counts from zero again. */
export function askedSize(contextTokens: number, askedAt: number): number {
  return contextTokens < askedAt * 0.75 ? 0 : askedAt
}

/** Why a fresh chat is offered: new work, a big chat gone cold, or a chat that is simply too big. */
export type FreshKind = 'fresh-chat' | 'cold-return' | 'big-chat'

export const FRESH_OPTIONS = ['Start fresh', 'Continue here'] as const

export function freshQuestion(kind: FreshKind, contextTokens: number, p: FreshPrice): string {
  const size = `${Math.round(contextTokens / 1000)}K tokens`
  const why = {
    'fresh-chat': `This looks like new work, and this chat is already ${size}`,
    'cold-return': `This ${size} chat has gone cold and must be loaded again`,
    'big-chat': `This chat is now ${size}, and Claude reads all of it again at every step`,
  }[kind]
  const less = Math.round((p.savedUsd / p.continueUsd) * 100)
  return `pointsman: ${why}. Start a fresh chat with a short handoff note? Re-reading would cost about ${less}% less.`
}
