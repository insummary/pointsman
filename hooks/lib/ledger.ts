// What one session records. Numbers, model ids, agent types, action names and fixed reasons only:
// no prompt, code, path or command text, and every id the engine gives is stored only as a salted hash.
import { family, priceUsage, type Usage } from './prices.ts'

export const SCHEMA = 4
/** Reports compare only records written by this version, so a change in action logic never mixes into a result. */
export const MOD_VERSION = '0.1.0'

export type Arm = 'treatment' | 'control'
export type Mode = 'on' | 'shadow'
/** `handed-off`: the person took a fresh start and the work goes on in the next session of the chain. */
export type TaskStatus = 'open' | 'finished' | 'unknown' | 'handed-off'
export const ACTION_IDS = ['cheaper-helpers', 'helper-guard', 'fresh-chat', 'cold-return', 'big-chat', 'keep-warm', 'hour-cache', 'tool-trim'] as const
export type ActionId = (typeof ACTION_IDS)[number]

/**
 * Why an action did or did not change anything. `acted` is the only one that changed the session.
 * The rest say what held it back: the comparison group, the mode, the rollback, the feature's own switch,
 * a threshold the rule did not reach, nobody to answer, or the person said no.
 */
export type Why = 'acted' | 'control' | 'shadow' | 'rollback' | 'not-enabled' | 'threshold' | 'no-answer' | 'declined'

export type ModelTotals = { requests: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number }

export type HelperRecord = {
  /** A salted hash of the engine's agent id: the raw id names the transcript file and through it the session. */
  agentKey: string | undefined
  agentType: string
  parentModel: string
  /** The model the mod chose, or would have chosen; undefined when the rule kept the parent's. */
  chosen: 'haiku' | 'sonnet' | undefined
  applied: boolean
  reason: string
  /** What the engine said the helper runs on, from `agent.spawn`'s result. */
  resolved: string | undefined
  /** The model that answered the helper's first request. */
  ranOn: string | undefined
  requests: number
  cost: number
  /** What its tokens would have cost on the parent's model, less what they did cost. An estimate, only where the mod moved it. */
  saved?: number
  /** The helper's own last test or build run failed. */
  lastCheckFailed?: boolean
}

/** Window points used by a task. A window that resets mid-task banks what was used before the reset. */
export type PointsReading = { start: number; end: number; banked: number; resetsAt: string | undefined }

export type TaskRecord = {
  n: number
  openedAt: number
  closedAt: number | undefined
  status: TaskStatus
  closeReason: string | undefined
  /** Everything the task cost: the main loop, its helpers and the mod's own calls. */
  cost: number
  helperCost: number
  /** The mod's own spend inside `cost`: keep-warm requests. */
  modCost: number
  requests: number
  unpricedRequests: number
  byModel: Record<string, ModelTotals>
  helpers: HelperRecord[]
  points: Record<string, PointsReading>
  edits: number
  testsPassedAfterLastEdit: boolean
  committed: boolean
}

export type ActionRecord = {
  t: number
  task: number
  action: ActionId
  what: string
  applied: boolean
  why: Why
  /** An estimated saving that did happen: a fresh start taken, or a return to a chat kept warm. */
  saved?: number
  /** What the action itself cost, for a keep-warm request. */
  costUsd?: number
}

export type SessionRecord = {
  schema: number
  modVersion: string
  id: string
  /** The first session of a chain: /clear and a fresh start carry the chain and its arm. */
  chain: string
  arm: Arm
  mode: Mode
  /** Actions were rolled back to shadow when this session began. */
  rolledBack: boolean
  /** Features switched on in the settings. */
  enabled: ActionId[]
  startedAt: number
  updatedAt: number
  endedAt: number | undefined
  engineVersion: string | undefined
  /** The main model at the first request, for the trace. */
  mainModel?: string
  tasks: TaskRecord[]
  actions: ActionRecord[]
  /** Tokens sent to the main model for each of the last messages, for the line under the prompt. */
  perMessage: number[]
  /** Hooks that failed and were passed over: the engine went on without them. */
  hookErrors: number
  /** Action rows not kept once the cap was reached. */
  droppedRows: number
}

export type NewSession = {
  id: string
  chain: string
  arm: Arm
  mode: Mode
  rolledBack: boolean
  enabled: ActionId[]
  now: number
  engineVersion: string | undefined
}

export function newSession(n: NewSession): SessionRecord {
  return {
    schema: SCHEMA,
    modVersion: MOD_VERSION,
    id: n.id,
    chain: n.chain,
    arm: n.arm,
    mode: n.mode,
    rolledBack: n.rolledBack,
    enabled: n.enabled,
    startedAt: n.now,
    updatedAt: n.now,
    endedAt: undefined,
    engineVersion: n.engineVersion,
    tasks: [],
    actions: [],
    perMessage: [],
    hookErrors: 0,
    droppedRows: 0,
  }
}

export function openTask(s: SessionRecord, now: number): TaskRecord {
  const t: TaskRecord = {
    n: s.tasks.length + 1,
    openedAt: now,
    closedAt: undefined,
    status: 'open',
    closeReason: undefined,
    cost: 0,
    helperCost: 0,
    modCost: 0,
    requests: 0,
    unpricedRequests: 0,
    byModel: {},
    helpers: [],
    points: {},
    edits: 0,
    testsPassedAfterLastEdit: false,
    committed: false,
  }
  s.tasks.push(t)
  return t
}

export function currentTask(s: SessionRecord): TaskRecord | undefined {
  const t = s.tasks[s.tasks.length - 1]
  return t !== undefined && t.status === 'open' ? t : undefined
}

export function closeTask(t: TaskRecord, status: Exclude<TaskStatus, 'open'>, reason: string, now: number): void {
  t.status = status
  t.closeReason = reason
  t.closedAt = now
}

/** Adds one priced response to the task, and to the helper it came from when there is one. */
export function addUsage(t: TaskRecord, u: Usage, helper: HelperRecord | undefined): void {
  const cost = priceUsage(u)
  t.requests += 1
  if (helper !== undefined) {
    helper.requests += 1
    if (helper.ranOn === undefined) helper.ranOn = u.model
  }
  if (cost === undefined) {
    t.unpricedRequests += 1
    return
  }
  t.cost += cost
  if (helper !== undefined) {
    t.helperCost += cost
    helper.cost += cost
    if (helper.applied) helper.saved = (helper.saved ?? 0) + (priceUsage({ ...u, model: helper.parentModel }) ?? cost) - cost
  }
  const key = family(u.model) ?? u.model
  const m = (t.byModel[key] ??= { requests: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  m.requests += 1
  m.cost += cost
  m.input += u.input_tokens
  m.output += u.output_tokens
  m.cacheRead += u.cache_read_input_tokens
  m.cacheWrite += u.cache_creation_input_tokens
}

/** The mod's own spend (a keep-warm request), counted in the task's cost and apart as modCost. */
export function addModCost(t: TaskRecord, usd: number): void {
  t.cost += usd
  t.modCost += usd
}

/** Records a window's percent at the task's start and keeps its latest; a reset banks what was used before it. */
export function notePoints(t: TaskRecord, kind: string, pct: number, resetsAt: string | undefined): void {
  const r = t.points[kind]
  if (r === undefined) {
    t.points[kind] = { start: pct, end: pct, banked: 0, resetsAt }
    return
  }
  if (resetsAt !== undefined && r.resetsAt !== undefined && resetsAt !== r.resetsAt) {
    r.banked += Math.max(0, r.end - r.start)
    r.start = pct
    r.end = pct
    r.resetsAt = resetsAt
    return
  }
  r.end = Math.max(r.end, pct)
  r.resetsAt ??= resetsAt
}

export function pointsUsed(r: PointsReading): number {
  return r.banked + Math.max(0, r.end - r.start)
}

/** A stored record of this schema, `older` for one an earlier version wrote, or undefined for anything else. */
export function readRecord(v: unknown): SessionRecord | 'older' | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const r = v as Partial<SessionRecord>
  if (typeof r.schema === 'number' && r.schema < SCHEMA) return 'older'
  const ok = r.schema === SCHEMA && typeof r.id === 'string' && typeof r.chain === 'string' && Array.isArray(r.tasks) &&
    Array.isArray(r.actions) && Array.isArray(r.enabled) && (r.arm === 'treatment' || r.arm === 'control')
  return ok ? (r as SessionRecord) : undefined
}
