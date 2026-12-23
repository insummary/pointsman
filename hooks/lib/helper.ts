// Cheaper helpers: which model a new helper should run on. A rule, no model call.
// Why: in the authors' own tests, Sonnet helpers under an Opus chat scored about the same at about a third less cost.
// Haiku helpers on coding lost about 4 points of pass rate, so Haiku gets short read-only lookups only.
import { tier } from './prices.ts'

export const LOOKUP_BRIEF_MAX = 2000

/** A failed check older than this no longer counts, so a type that was stopped gets another try. */
export const OUTCOME_LIFE_MS = 7 * 24 * 60 * 60_000
/** The quality guard looks at this many of the latest Sonnet outcomes in a repo for a helper type. */
export const GUARD_WINDOW = 12
/** It stops moving the type once at least this many of them failed their own check... */
export const GUARD_MIN_FAILS = 2
/** ...and at least this share of them did. */
export const GUARD_RATE = 1 / 3

/** The text that tells the main loop to redo work a Sonnet helper got wrong, on the parent's model. */
export const ESCALATE_NOTE =
  'pointsman: this helper ran on Sonnet (moved there to save cost) and its own last test or build run failed. ' +
  'If you redo this work in a helper, pass model "opus" on that Agent call, or do it yourself.'

/**
 * True when Sonnet helpers of a type failed their own checks too often lately in this repo. An outcome is the time of
 * the check, negative when it failed, oldest first. Only helpers that ran a test or build count, so a type that never
 * checks its work is never blocked by this.
 */
export function guardBlocks(outcomes: readonly number[], now: number): boolean {
  const recent = outcomes.filter(x => Math.abs(x) > now - OUTCOME_LIFE_MS).slice(-GUARD_WINDOW)
  const fails = recent.filter(x => x < 0).length
  return fails >= GUARD_MIN_FAILS && fails / recent.length >= GUARD_RATE
}

/** Appends one outcome, keeping the window. */
export function addOutcome(outcomes: readonly number[], failed: boolean, now: number): number[] {
  return [...outcomes, failed ? -now : now].slice(-GUARD_WINDOW)
}

export type SpawnFacts = {
  subagentType: string
  /** Where the agent definition came from, as `agent.offer` reported it; undefined when no offer was seen. */
  source: string | undefined
  /** The model the Agent call itself asked for. */
  askedModel: string | undefined
  parentModel: string
  briefChars: number
  isFork: boolean
  isTeammate: boolean
  isWorkflow: boolean
  isResume: boolean
  /** The same helper (type and description) was already started in this task. */
  isRetry: boolean
  /** The person answered Helper Guard with "use a cheaper model": it covers their own agent types too. */
  isAskedCheaper: boolean
  /** This repo's latest Sonnet outcomes for this type, as `guardBlocks` reads them. */
  sonnetOutcomes: readonly number[]
  now: number
}

export const GUARD_REASON = 'Sonnet helpers of this type failed their own checks here too often'

export type HelperChoice =
  | { kind: 'keep'; reason: string }
  | { kind: 'change'; model: 'haiku' | 'sonnet'; reason: string }

export function chooseHelperModel(f: SpawnFacts): HelperChoice {
  if (f.isFork) return { kind: 'keep', reason: 'fork inherits the parent' }
  if (f.isTeammate) return { kind: 'keep', reason: 'teammate' }
  if (f.isWorkflow) return { kind: 'keep', reason: 'workflow script chooses' }
  if (f.isResume) return { kind: 'keep', reason: 'resumed helper' }
  if (f.askedModel !== undefined && f.askedModel !== '' && f.askedModel !== 'inherit')
    return { kind: 'keep', reason: 'the call named a model' }
  const above = tier(f.parentModel) === 'opus' || tier(f.parentModel) === 'fable'
  if (f.isAskedCheaper && above && f.subagentType !== 'Explore') return { kind: 'change', model: 'sonnet', reason: 'you asked for cheaper helpers' }
  if (f.source !== 'built-in') return { kind: 'keep', reason: 'not a built-in agent' }
  if (f.isRetry) return { kind: 'keep', reason: 'second start of the same helper in this task' }

  const parent = tier(f.parentModel)
  if (f.subagentType === 'Explore') {
    if (parent === 'haiku') return { kind: 'keep', reason: 'parent already on Haiku' }
    if (f.briefChars > LOOKUP_BRIEF_MAX) {
      if (!above) return { kind: 'keep', reason: 'long lookup brief, parent not above Sonnet' }
      if (guardBlocks(f.sonnetOutcomes, f.now)) return { kind: 'keep', reason: GUARD_REASON }
      return { kind: 'change', model: 'sonnet', reason: 'long lookup brief' }
    }
    return { kind: 'change', model: 'haiku', reason: 'read-only lookup' }
  }
  if (f.subagentType === 'general-purpose' || f.subagentType === 'Plan') {
    if (!above) return { kind: 'keep', reason: 'parent not above Sonnet' }
    if (guardBlocks(f.sonnetOutcomes, f.now)) return { kind: 'keep', reason: GUARD_REASON }
    return { kind: 'change', model: 'sonnet', reason: 'helper that may write code' }
  }
  return { kind: 'keep', reason: 'agent type without a rule' }
}
