// pointsman: wiring. Each event hands its facts to a pure module in ./lib and records the result.
// Fails open: every hook carries a .catch that logs the failure, counts it in the record and lets the engine go on.
// The engine's rule: `$` is passed only to functions declared at the top of this file, so state lives in `State`.
// Per-conversation state lives in one `Run`, replaced whole when the session ends, so nothing crosses a /clear.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { ChatView, PaneData, ReportView } from '../types'
import { cut, emptyTalk, emptyWorkingSet, GOAL_MAX, hasFacts, mechanicalNote, namedWorkingFiles, noteAnswer, noteAsk, noteEdit, noteRead, type Talk, type WorkingSet } from './lib/brief.ts'
import { addGap, GAPS_MAX, PING_LEAD_MS, PING_PROMPT, returnChance, shouldPing, wantsHourCache } from './lib/cache.ts'
import { EDIT_TOOLS, emptyWork, isCommitCommand, isTestCommand, passedAfterLastEdit, testPassed, type WorkState } from './lib/done.ts'
import { askedSize, BIG_CHAT, boundary, DEFAULT_REMAINING_REQUESTS, FLOOR_USD, FRESH_OPTIONS, freshQuestion, hasCue, priceFresh, roughTokens, S8_MIN_REBUILD, worthOffering, type FreshKind } from './lib/fresh.ts'
import { addSample, addSpend, ASK_AT_COUNT, ASK_WAIT_MS, choiceOf, current, DEFAULT_WARN_FROM, helperShare, OPTIONS, pace, shouldAsk, stopText, weekPace, type Choice, type Decision, type Pace, type Sample, type Spend } from './lib/guard.ts'
import { addOutcome, chooseHelperModel, ESCALATE_NOTE, GUARD_REASON } from './lib/helper.ts'
import { FileReader, KIND_NAMES, month, saveOf, REPORT_DAYS, timeline, type FileSum, type Moment, type Month, type Step } from './lib/history.ts'
import { impact, impactLines, type Impact } from './lib/impact.ts'
import { addMessageTokens, fitPills, LINE_COLORS, linePills } from './lib/line.ts'
import { MOD_VERSION, addModCost, addUsage, closeTask, currentTask, newSession, notePoints, openTask, readRecord, type ActionId, type Arm, type HelperRecord, type Mode, type SessionRecord, type TaskRecord, type Why } from './lib/ledger.ts'
import { inputRates, priceUsage, writeMultiplier } from './lib/prices.ts'
import { ACTION_NAMES, busiest, barCells, chatCells, chatFacts, chatHead, chatsText, chatText, CHATS_SHOWN, clockTime, dayAxis, dayColumns, headline, helperLine, LEAK_NAMES, leakLines, money, NOTE, percent, PLACES_SHOWN, proofLines, reportText, savedHere, teamPitch, sessionSummary, statusText, stepNote, stepRows, taskLine, traceText, trimLines, WHY_TEXT, windowText, type ReportParts } from './lib/report.ts'
import { compare, shouldRollback } from './lib/stats.ts'
import { carryShare, unused, type Unused } from './lib/trim.ts'

const COMMAND = 'pointsman'
const PANE = 'pointsman'
const REPORT_PANE = 'pointsman-report'
const WINDOWS = ['five_hour', 'seven_day'] as const
const KEEP_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
const PERSON_ORIGINS = new Set(['composer', 'bridge', 'sdk'])
/** Cap on rows per session record: past it a row is counted, not kept. */
const MAX_ACTIONS = 5000
/** Per-repo outcome histories kept in the store, oldest dropped first. */
const MAX_TRACKED_KEYS = 100
/** The engine reads at most 4 MiB of a file at a time. */
const CHUNK_BYTES = 4 * 1024 * 1024
/** Log files read at once while the report is made. */
const READERS = 4
/** The report's reading of the logs is reused for this long. */
const REPORT_FRESH_MS = 5 * 60_000
/** How long the command waits for the first reading before it answers with the progress so far. */
const REPORT_WAIT_MS = 6_000
/** Bump when FileSum changes: summaries an earlier version kept are then read again. */
const HISTORY_SCHEMA = 1
/** Unused tools are mentioned outside the report only from this size. */
const TRIM_TOAST_TOKENS = 2_000
/** How often the line is redrawn between turns, while the cache runs down. */
const LINE_TICK_MS = 15_000

/**
 * One colour, one meaning, on every chart. Checked for colour-blind readers and for contrast on dark and light
 * terminals; every colour also has its name beside it, so none is needed to read the report.
 */
const COLORS = { clean: '#338ced', helpers: '#e76624', big: '#00a888', reload: '#d28e05' } as const
const LEAKS = ['helpers', 'big', 'reload'] as const

const EMPTY_PANE: PaneData = { task: 'No task yet.', helpers: [], limits: [], actions: [] }
const EMPTY_REPORT: ReportView = { status: 'Reading your last 30 days...', note: '', facts: '', leaks: [], saves: { helpers: 0, big: 0, reload: 0 }, kinds: [], places: [], daily: [], since: 0, busiest: '', chats: [], trim: [], did: [], pitch: { text: '', url: '' } }
const NO_CHAT: ChatView = { title: '', facts: [], status: '', note: '', steps: [] }
// Change the tag when a value's fields change: one an earlier version stored is then read as empty.
const pane = atom({ plugin: 'pointsman', key: 'pane' } as const, EMPTY_PANE, { shape: 'pane-1' })
const reportView = atom({ plugin: 'pointsman', key: 'report' } as const, EMPTY_REPORT, { shape: 'report-3' })
const chatView = atom({ plugin: 'pointsman', key: 'chat' } as const, NO_CHAT, { shape: 'chat-2' })
/** Which of the report's tabs is open, from 0. */
const reportTab = atom({ plugin: 'pointsman', key: 'tab' } as const, 0, { shape: 'tab-1' })
const TABS = ['Overview', 'Chats', 'Projects and tools', 'What Pointsman did'] as const
/** Rows the overview needs before it has room for the biggest chats too. */
const OVERVIEW_ROWS = 28

type $ = EngineInterface

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err)
}

type Options = Partial<Record<'mode' | 'control_percent' | 'cheaper_helpers' | 'helper_guard' | 'fresh_chat' | 'warm_cache' | 'hour_cache' | 'tool_trim' | 'status_line', unknown>>

type Config = {
  configured: 'on' | 'shadow' | 'off'
  controlPct: number
  enabled: ReadonlySet<ActionId>
  hasLine: boolean
}

/** One conversation's state. Replaced whole at `session.end`. */
type Run = {
  session: SessionRecord | undefined
  starting: Promise<SessionRecord | undefined> | undefined
  repo: string | undefined
  work: WorkState
  ws: WorkingSet
  seq: number
  helpers: Map<string, HelperRecord>
  spawnKeys: Set<string>
  talk: Talk
  lastTurnEnd: number | undefined
  running: boolean
  turnHelpers: number
  /** Pay per token: what the person chose at this turn's question about helpers. */
  turnChoice: Choice | undefined
  turnAsked: boolean
  /** A fresh chat was offered since the last task opened: never ask twice at one boundary. */
  offeredThisBoundary: boolean
  /** The chat's size when a fresh chat was last offered, 0 for never. */
  askedAtTokens: number
  warmTimer: { cancel: () => void } | undefined
  pings: number
  pingSpend: number
  warmStopped: boolean
  /** Keep-warm requests since the last turn ended: a return after the cache would have expired is their saving. */
  pingsThisPause: number
  failureShown: boolean
  /** The person sent a message: the next main request starts its bar in the line. */
  isNewMessage: boolean
  lineTimer: { cancel: () => void } | undefined
}

/** What a /clear or a fresh start hands to the next session of the chain. */
type Carry = { chain: string; arm: Arm }

type LogFile = { path: string; isHelper: boolean }

/** The last reading of the person's logs, and the one under way. */
type Scan = { running: Promise<Month> | undefined; done: number; total: number; at: number; month: Month | undefined; files: Map<string, LogFile[]> }

type State = {
  cfg: Config
  run: Run
  dataDir: string | undefined
  salt: string | undefined
  rollback: string | undefined
  carry: Carry | undefined
  /** Agent sources from `agent.offer`: they describe the installation, not one conversation. */
  sources: Map<string, string>
  /** The plan windows are the account's, so their readings outlive a conversation. */
  paces: Map<string, Pace>
  samples: readonly Sample[]
  lastPct: Map<string, { pct: number; resetsAt: string | undefined }>
  spend: readonly Spend[]
  /** Helper Guard's question while it is open: helpers that start meanwhile wait for the same answer. */
  asking: Promise<Choice | string | undefined> | undefined
  scan: Scan
}

function newConfig(o: Options): Config {
  const enabled = new Set<ActionId>()
  if (o.cheaper_helpers !== false) enabled.add('cheaper-helpers')
  if (o.helper_guard !== false) enabled.add('helper-guard')
  if (o.fresh_chat !== false) enabled.add('fresh-chat').add('cold-return').add('big-chat')
  if (o.warm_cache === true) enabled.add('keep-warm')
  if (o.hour_cache !== false) enabled.add('hour-cache')
  if (o.tool_trim !== false) enabled.add('tool-trim')
  return {
    configured: o.mode === 'shadow' || o.mode === 'off' ? o.mode : 'on',
    controlPct: Math.min(50, Math.max(0, typeof o.control_percent === 'number' ? o.control_percent : 10)),
    enabled,
    hasLine: o.status_line !== false,
  }
}

function newRun(): Run {
  return {
    session: undefined,
    starting: undefined,
    repo: undefined,
    work: emptyWork(),
    ws: emptyWorkingSet(),
    seq: 0,
    helpers: new Map(),
    spawnKeys: new Set(),
    talk: emptyTalk(),
    lastTurnEnd: undefined,
    running: false,
    turnHelpers: 0,
    turnChoice: undefined,
    turnAsked: false,
    offeredThisBoundary: false,
    askedAtTokens: 0,
    warmTimer: undefined,
    pings: 0,
    pingSpend: 0,
    warmStopped: false,
    pingsThisPause: 0,
    failureShown: false,
    isNewMessage: false,
    lineTimer: undefined,
  }
}

/** Why an action does or does not act in this session; `acted` is the one case it changes anything. */
function whyFor(st: State, id: ActionId): Why {
  const s = st.run.session
  if (s === undefined || s.mode === 'shadow') return 'shadow'
  if (s.arm === 'control') return 'control'
  if (st.rollback !== undefined) return 'rollback'
  if (!st.cfg.enabled.has(id)) return 'not-enabled'
  return 'acted'
}

/** A hook failed and its `.catch` let the engine go on: counted in the record, shown once per session, then to the debug log. */
function failed(st: State, $: $, event: string, error: { kind: string; message?: string } | undefined): void {
  const s = st.run.session
  if (s !== undefined) s.hookErrors += 1
  const line = `The ${event} hook failed (${error?.kind ?? 'unknown'}${error?.message === undefined ? '' : `: ${error.message}`}). Claude Code went on without it.`
  if (st.run.failureShown) $.ui.log(line, { to: 'debug' })
  else {
    st.run.failureShown = true
    $.ui.log(`${line} Later failures go to the debug log. /pointsman trace counts them.`)
  }
}

/** Awaits work whose failure must not stop the hook around it: the failure is counted and logged. */
async function soft<T>(st: State, $: $, what: string, work: Promise<T>): Promise<T | undefined> {
  try {
    return await work
  } catch (err) {
    failed(st, $, what, { kind: 'throw', message: errorText(err) })
    return undefined
  }
}

async function readSalt($: $): Promise<string> {
  const held = await $.store.get('salt')
  if (typeof held === 'string') return held
  const fresh = await sha256(`${crypto.randomUUID()}${await $.clock.now()}`)
  const { isSet } = await $.store.set('salt', fresh, { ifVersion: 0 })
  if (isSet) return fresh
  const won = await $.store.get('salt')
  if (typeof won !== 'string') throw new Error('pointsman: the salt could not be stored')
  return won
}

function sessionsDir(st: State): string {
  if (st.dataDir === undefined) throw new Error('pointsman: no data folder')
  return `${st.dataDir}/sessions`
}

/** Writes a record through a temporary file and a rename, so a crash never leaves half a record. */
async function writeRecord(st: State, $: $, rec: SessionRecord): Promise<void> {
  rec.updatedAt = await $.clock.now()
  const path = `${sessionsDir(st)}/${rec.id}.json`
  try {
    await $.fs.write(`${path}.tmp`, JSON.stringify(rec))
    await $.fs.rename(`${path}.tmp`, path)
  } catch (err) {
    // Recording must never stop Claude Code: the failure is shown in the transcript's log and the session goes on.
    $.ui.log(`Could not save the session record: ${errorText(err)}`)
  }
}

async function persist(st: State, $: $): Promise<void> {
  if (st.run.session !== undefined) await writeRecord(st, $, st.run.session)
}

/** This session's record from an earlier start (a resume), if it is one this version may extend. */
async function priorRecord(st: State, $: $, id: string): Promise<SessionRecord | undefined> {
  const path = `${sessionsDir(st)}/${id}.json`
  if (!(await $.fs.exists(path))) return undefined
  const now = await $.clock.now()
  let parsed: SessionRecord | 'older' | undefined
  try {
    parsed = readRecord(JSON.parse(await $.fs.read(path)))
  } catch (err) {
    await $.fs.rename(path, `${path}.corrupt-${now}`)
    $.ui.log(`The record of this session could not be read (${errorText(err)}). Kept aside as .corrupt, starting a new one.`)
    return undefined
  }
  if (parsed !== undefined && parsed !== 'older' && parsed.modVersion === MOD_VERSION) return parsed
  // Another version wrote it: kept under another name, so reports never mix the two.
  await $.fs.rename(path, `${sessionsDir(st)}/${id}.older-${now}.json`)
  return undefined
}

async function begin(st: State, $: $): Promise<SessionRecord | undefined> {
  if (st.cfg.configured === 'off') return undefined
  const env = await $.process.hookEnv()
  st.dataDir = env.CLAUDE_PLUGIN_DATA
  if (st.dataDir === undefined || st.dataDir === '') throw new Error('pointsman: CLAUDE_PLUGIN_DATA is not set')
  const salt = (st.salt ??= await readSalt($))
  const sid = await $.session.id()
  st.run.repo = (await sha256(`${salt}:repo:${await $.session.cwd()}`)).slice(0, 16)
  const id = (await sha256(`${salt}:session:${sid}`)).slice(0, 24)
  const held = await $.store.get('rollback')
  st.rollback = typeof held === 'string' ? held : undefined
  const prior = await priorRecord(st, $, id)
  if (prior !== undefined) return prior

  const carry = st.carry
  st.carry = undefined
  const arm: Arm = carry?.arm ?? (parseInt((await sha256(`${salt}:arm:${sid}`)).slice(0, 8), 16) % 100 < st.cfg.controlPct ? 'control' : 'treatment')
  let version: string | undefined
  try {
    version = (await $.session.version()).version
  } catch (err) {
    $.ui.log(`Engine version unknown: ${errorText(err)}`, { to: 'debug' })
  }
  const mode: Mode = st.cfg.configured
  return newSession({
    id,
    chain: carry?.chain ?? id,
    arm,
    mode,
    rolledBack: st.rollback !== undefined,
    enabled: [...st.cfg.enabled],
    now: await $.clock.now(),
    engineVersion: version,
  })
}

async function ensure(st: State, $: $): Promise<SessionRecord | undefined> {
  const r = st.run
  if (r.session !== undefined || st.cfg.configured === 'off') return r.session
  r.starting ??= begin(st, $).then(s => {
    r.session = s
    return s
  }).finally(() => {
    r.starting = undefined
  })
  return r.starting
}

type Extra = { saved?: number; costUsd?: number }

async function note(st: State, $: $, action: ActionId, what: string, why: Why, extra: Extra = {}): Promise<void> {
  const s = st.run.session
  if (s === undefined) return
  if (s.actions.length >= MAX_ACTIONS) {
    s.droppedRows += 1
    return
  }
  const task = currentTask(s) ?? s.tasks[s.tasks.length - 1]
  s.actions.push({ t: await $.clock.now(), task: task?.n ?? 0, action, what, applied: why === 'acted', why, ...extra })
}

/** Opens a task for a person's prompt and starts its working state afresh. Only a prompt opens a task. */
async function openFor(st: State, $: $, s: SessionRecord): Promise<TaskRecord> {
  const r = st.run
  const t = openTask(s, await $.clock.now())
  for (const [kind, p] of st.lastPct) notePoints(t, kind, p.pct, p.resetsAt)
  r.work = emptyWork()
  r.ws = emptyWorkingSet()
  r.spawnKeys.clear()
  r.offeredThisBoundary = false
  return t
}

/** Where usage lands: the open task, else the last one (a helper's tail after the task closed), else a first task. */
async function usageTask(st: State, $: $, s: SessionRecord): Promise<TaskRecord> {
  return currentTask(s) ?? s.tasks[s.tasks.length - 1] ?? (await openFor(st, $, s))
}

function windowsNow(st: State): Array<readonly [string, Pace]> {
  return WINDOWS.flatMap(k => {
    const p = st.paces.get(k)
    return p === undefined ? [] : [[k, p] as const]
  })
}

function cancelLine(r: Run): void {
  r.lineTimer?.cancel()
  r.lineTimer = undefined
}

/** Nothing else redraws the line while a chat rests or a long command runs, so this counts the cache down until it has expired. */
async function tickLine(st: State, $: $, r: Run): Promise<void> {
  cancelLine(r)
  if (st.run !== r || !st.cfg.hasLine) return
  $.ui.invalidate('ui.render')
  const at = (await $.session.usage()).promptCache?.expiresAt
  const left = at === undefined ? 0 : at - (await $.clock.now())
  // The chat may have changed, or another request started its own count, while the engine answered.
  if (left <= 0 || st.run !== r || r.lineTimer !== undefined) return
  r.lineTimer = $.clock.after(Math.min(LINE_TICK_MS, left + 1), () => {
    void tickLine(st, $, r).catch((err: unknown) => failed(st, $, 'status line', { kind: 'throw', message: errorText(err) }))
  })
}

/** Refreshes the line under the prompt. Only the terminal draws it, so elsewhere the same facts are pinned as plain text. */
async function showLine(st: State, $: $, s: SessionRecord, now: number): Promise<void> {
  const isDrawn = st.cfg.hasLine && (await $.session.surfaces()).includes('terminal')
  $.ui.status(isDrawn ? undefined : statusText(currentTask(s), windowsNow(st), savedHere(s), now))
  if (isDrawn) $.ui.invalidate('ui.render')
}

async function showStatus(st: State, $: $): Promise<void> {
  const s = st.run.session
  if (s === undefined) return
  const task = currentTask(s)
  const now = await $.clock.now()
  await showLine(st, $, s, now)
  const data: PaneData = {
    task: task === undefined ? 'No open task.' : taskLine(task),
    helpers: task === undefined ? [] : task.helpers.map(h => helperLine(h, task.cost)),
    limits: windowsNow(st).map(([k, p]) => windowText(k, p, now)),
    actions: s.actions.slice(-6).reverse().map(a => `${ACTION_NAMES[a.action]}: ${a.what}${a.why === 'acted' ? '' : ` (${WHY_TEXT[a.why]})`}`),
  }
  await update($, pane, () => data)
}

/** Closes the open task when nothing showed that it finished. */
async function closeUnclear(st: State, $: $, reason: string): Promise<void> {
  const s = st.run.session
  const t = s === undefined ? undefined : currentTask(s)
  if (t !== undefined) closeTask(t, 'unknown', reason, await $.clock.now())
}

async function readSessions(st: State, $: $, since: number): Promise<SessionRecord[]> {
  if (st.dataDir === undefined) return []
  const dir = sessionsDir(st)
  if (!(await $.fs.exists(dir))) return []
  const rows: SessionRecord[] = []
  for (const entry of await $.fs.list(dir)) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json') || entry.mtimeMs < since) continue
    try {
      const parsed = readRecord(JSON.parse(await $.fs.read(`${dir}/${entry.name}`)))
      if (parsed !== undefined && parsed !== 'older') rows.push(parsed)
    } catch (err) {
      // A record is renamed into place whole, so this is a damaged file: left out and named, never guessed at.
      $.ui.log(`Skipped ${entry.name}: ${errorText(err)}`, { to: 'debug' })
    }
  }
  // The open session's own record is the freshest copy.
  const mine = st.run.session
  if (mine !== undefined) {
    const i = rows.findIndex(r => r.id === mine.id)
    if (i >= 0) rows[i] = mine
    else rows.push(mine)
  }
  return rows
}

/** Removes the mod's own session files past the longest view (V7, 90 days), so reads stay bounded. */
async function prune(st: State, $: $, now: number): Promise<void> {
  const dir = sessionsDir(st)
  if (!(await $.fs.exists(dir))) return
  for (const entry of await $.fs.list(dir)) {
    if (entry.kind === 'file' && entry.mtimeMs < now - KEEP_DAYS * DAY_MS) await $.fs.remove(`${dir}/${entry.name}`)
  }
}

/** Once a day: prune old files, then roll actions back to shadow if quality fell. */
async function daily(st: State, $: $): Promise<void> {
  const now = await $.clock.now()
  const last = await $.store.get('rollbackCheckedAt')
  if (typeof last === 'number' && now - last < DAY_MS) return
  await $.store.set('rollbackCheckedAt', now)
  await soft(st, $, 'prune', prune(st, $, now))
  if (st.rollback !== undefined) return
  if (shouldRollback(compare(await readSessions(st, $, now - REPORT_DAYS * DAY_MS)))) {
    st.rollback = new Date(now).toISOString().slice(0, 10)
    await $.store.set('rollback', st.rollback)
    $.ui.log('Clearly fewer tasks were finished with Pointsman on, so it only watches from the next chat. See /pointsman report.')
  }
}

/** Read-modify-write of a list in $.store that other sessions write too. */
async function updateList<T>($: $, key: string, fn: (prior: T[]) => T[]): Promise<T[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const held = await $.store.get(key, { isVersioned: true })
    const prior = Array.isArray(held.value) ? (held.value as T[]) : []
    const next = fn(prior)
    const { isSet } = await $.store.set(key, next, { ifVersion: held.version })
    if (isSet) return next
  }
  throw new Error(`pointsman: ${key} kept changing under other sessions`)
}

async function readList(key: string, $: $): Promise<number[]> {
  const v = await $.store.get(key)
  return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []
}

/** One Sonnet helper's check outcome under its repo and type. */
async function addRouteOutcome($: $, key: string, hasFailed: boolean): Promise<void> {
  const now = await $.clock.now()
  await updateTracked($, key, prior => addOutcome(prior, hasFailed, now))
}

/** Updates a per-repo list in $.store, and keeps at most MAX_TRACKED_KEYS such lists, dropping the least recently used. */
async function updateTracked($: $, key: string, fn: (prior: number[]) => number[]): Promise<void> {
  await updateList<number>($, key, fn)
  const keys = await updateList<string>($, 'helperKeys', prior => [...prior.filter(k => k !== key), key])
  const drop = keys.slice(0, Math.max(0, keys.length - MAX_TRACKED_KEYS))
  if (drop.length === 0) return
  for (const k of drop) await $.store.delete(k)
  await updateList<string>($, 'helperKeys', prior => prior.filter(k => !drop.includes(k)))
}

/** Asks the person. Undefined when nobody can (a `-p` run) or the question was dismissed. */
async function askPerson(st: State, $: $, question: string, options: readonly string[]): Promise<string | undefined> {
  try {
    return await $.ui.ask(question, options)
  } catch (err) {
    // `ask` rejects in a -p run and when dismissed: the action then changes nothing, and the record says so.
    $.ui.log(`Could not ask (${errorText(err)}), going on`, { to: 'debug' })
    return undefined
  }
}

async function recordGap(st: State, $: $): Promise<void> {
  const last = st.run.lastTurnEnd
  if (last === undefined) return
  const gap = (await $.clock.now()) - last
  await updateList<number>($, 'gaps', prior => addGap(prior, gap))
}

async function medianRequests($: $): Promise<number> {
  const xs = await readList('taskRequests', $)
  if (xs.length < 5) return DEFAULT_REMAINING_REQUESTS
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? DEFAULT_REMAINING_REQUESTS
}

type FreshOffer = { kind: FreshKind; question: string; saved: number }

/**
 * Whether to offer a fresh chat for this prompt. Where the task boundary falls is decided the same way in every
 * group, so tasks are counted alike with the mod on and off.
 */
async function freshCheck(st: State, $: $, prompt: string): Promise<FreshOffer | undefined> {
  const r = st.run
  if (r.session === undefined) return undefined
  const usage = await $.session.usage()
  const ctx = usage.context.tokens ?? 0
  r.askedAtTokens = askedSize(ctx, r.askedAtTokens)
  const cache = usage.promptCache
  const size = cache?.recacheTokens ?? ctx
  const rates = inputRates(await $.session.model(), size)
  if (rates === undefined || cache === undefined) return undefined
  const noteTokens = roughTokens(mechanicalNote(r.ws, '', r.talk))
  const price = priceFresh({ contextTokens: size, isWarm: cache.isWarm, noteTokens, remainingRequests: await medianRequests($), inputPerToken: rates.input, readPerToken: rates.read, writeMult: writeMultiplier(cache.ttl) })
  const isWorth = worthOffering(price, FLOOR_USD)
  const prices = `continue ${money(price.continueUsd)} against fresh ${money(price.freshUsd)}`
  const offer = async (kind: FreshKind, what: string): Promise<FreshOffer | undefined> => {
    const why = isWorth ? whyFor(st, kind) : 'threshold'
    if (why === 'acted') return { kind, question: freshQuestion(kind, size, price), saved: price.savedUsd }
    await note(st, $, kind, `${what}, ${prices}`, why)
    return undefined
  }

  const hasStory = hasFacts(r.ws) || r.talk.asks.length > 0
  const isBig = hasStory && ctx >= r.askedAtTokens + BIG_CHAT
  const askBig = (): Promise<FreshOffer | undefined> => {
    r.askedAtTokens = ctx
    return offer('big-chat', `a ${Math.round(ctx / 1000)}K chat`)
  }
  if (r.offeredThisBoundary) return isBig ? askBig() : undefined

  // The working set is the last task's, open or just closed at the turn's end.
  const b = boundary({
    contextTokens: ctx,
    finishSignal: passedAfterLastEdit(r.work) || r.work.committed,
    namesWorkingFiles: namedWorkingFiles(r.ws, prompt).length,
    idleMs: r.lastTurnEnd === undefined ? 0 : (await $.clock.now()) - r.lastTurnEnd,
    cacheTtlMs: cache.ttl === '1h' ? 3_600_000 : 300_000,
    cue: hasCue(prompt),
  })
  const isNew = b.kind === 'new' && hasStory
  if (isNew) await closeUnclear(st, $, 'a new task began')
  if (!cache.isWarm && size >= S8_MIN_REBUILD) return offer('cold-return', 'cold return')
  if (isNew) return offer('fresh-chat', `new task in a ${Math.round(ctx / 1000)}K chat`)
  return isBig ? askBig() : undefined
}

/** The handoff note, and the chain the next session belongs to. */
async function leaveFor(st: State, $: $): Promise<string> {
  const r = st.run
  const s = r.session
  const text = mechanicalNote(r.ws, 'Handoff from the previous chat (pointsman). The next prompt may be new work: use only what helps.', r.talk)
  if (s !== undefined) {
    const open = currentTask(s)
    if (open !== undefined) closeTask(open, 'handed-off', 'fresh start', await $.clock.now())
    st.carry = { chain: s.chain, arm: s.arm }
    await persist(st, $)
  }
  return text
}

function cancelWarm(r: Run): void {
  r.warmTimer?.cancel()
  r.warmTimer = undefined
}

/** Keep warm: schedule the next look just before the cache would expire. */
async function armWarm(st: State, $: $): Promise<void> {
  const r = st.run
  cancelWarm(r)
  if (r.warmStopped || r.running || r.session === undefined) return
  const cache = (await $.session.usage()).promptCache
  if (cache?.expiresAt === undefined) return
  const wait = cache.expiresAt - (await $.clock.now()) - PING_LEAD_MS[cache.ttl === '1h' ? '1h' : '5m']
  if (wait <= 0) return
  r.warmTimer = $.clock.after(wait, () => {
    void warmTick(st, $, r).catch((err: unknown) => failed(st, $, 'keep warm', { kind: 'throw', message: errorText(err) }))
  })
}

/** One keep-warm look. Gives up when the conversation changed, a turn is running, or a prompt arrived meanwhile. */
async function warmTick(st: State, $: $, r: Run): Promise<void> {
  r.warmTimer = undefined
  const s = r.session
  const lastEnd = r.lastTurnEnd
  if (st.run !== r || s === undefined || lastEnd === undefined || r.running) return
  try {
    const usage = await $.session.usage()
    const cache = usage.promptCache
    const ctx = usage.context.tokens ?? 0
    const rates = inputRates(await $.session.model(), ctx)
    if (cache?.expiresAt === undefined || !cache.isWarm || rates === undefined) return
    const ttlMs = cache.ttl === '1h' ? 3_600_000 : 300_000
    const now = await $.clock.now()
    const idle = now - lastEnd
    const call = shouldPing({
      contextTokens: ctx,
      inputPerToken: rates.input,
      readPerToken: rates.read,
      writeMult: writeMultiplier(cache.ttl),
      chance: returnChance(await readList('gaps', $), idle, cache.expiresAt - now, ttlMs),
      pingsSoFar: r.pings,
      spentSoFar: r.pingSpend,
      limitPct: Math.max(0, ...usage.rateLimits.map(x => x.percentUsed)),
    })
    if (!call.ping) return
    const why = whyFor(st, 'keep-warm')
    const what = `ping at ${Math.round(idle / 60000)} min idle, return chance ${(call.chance * 100).toFixed(1)}% over break-even ${(call.breakEven * 100).toFixed(1)}%`
    if (why !== 'acted') {
      await note(st, $, 'keep-warm', what, why)
      await writeRecord(st, $, s)
      return
    }
    if (r.running || r.lastTurnEnd !== lastEnd) return
    const res = await $.model.fork({ prompt: PING_PROMPT })
    r.pings += 1
    r.pingsThisPause += 1
    if (!res.isAnswered) {
      r.warmStopped = true
      await note(st, $, 'keep-warm', `${what}: no answer (${res.reason}), keep warm off for this session`, 'acted')
      await writeRecord(st, $, s)
      return
    }
    const u = res.usage
    // A fork runs on the main conversation's model, which the usage record does not name.
    const cost = priceUsage({ ...u, model: await $.session.model() }) ?? call.costUsd
    r.pingSpend += cost
    addModCost(await usageTask(st, $, s), cost)
    await note(st, $, 'keep-warm', what, 'acted', { costUsd: cost })
    if (u.cache_read_input_tokens === 0 || u.cache_creation_input_tokens > 0.1 * u.cache_read_input_tokens) {
      r.warmStopped = true
      $.ui.log('A keep-warm ping did not read the cache, keep warm is off for this session')
    }
    await writeRecord(st, $, s)
    if (st.run === r && !r.running && r.lastTurnEnd === lastEnd) await armWarm(st, $)
  } catch (err) {
    // A timer has no hook to fail into: the failure is counted and keep warm stops for the session.
    r.warmStopped = true
    failed(st, $, 'keep warm', { kind: 'throw', message: errorText(err) })
  }
}

/** A person came back after the cache would have expired, to a chat keep warm held: what the rebuild would have cost. */
async function creditWarm(st: State, $: $): Promise<void> {
  const r = st.run
  if (r.pingsThisPause === 0 || r.lastTurnEnd === undefined) return
  r.pingsThisPause = 0
  const usage = await $.session.usage()
  const cache = usage.promptCache
  const ctx = usage.context.tokens ?? 0
  const rates = inputRates(await $.session.model(), ctx)
  const idle = (await $.clock.now()) - r.lastTurnEnd
  if (cache === undefined || !cache.isWarm || rates === undefined || idle <= (cache.ttl === '1h' ? 3_600_000 : 300_000)) return
  await note(st, $, 'keep-warm', `back after ${Math.round(idle / 60_000)} min to a warm chat`, 'acted', { saved: ctx * (writeMultiplier(cache.ttl) * rates.input - rates.read) })
}

/**
 * The 1-hour cache: once a day, for an API-key person, decide from their own pauses whether the 1-hour main cache pays.
 * It is a setting of the person's, so the person is asked and the setting changes through /config, never by
 * rewriting a settings read (the engine requires a read's answer to depend on the settings alone).
 */
async function checkCacheFit(st: State, $: $): Promise<void> {
  const now = await $.clock.now()
  const last = await $.store.get('hourCacheCheckedAt')
  if (typeof last === 'number' && now - last < DAY_MS) return
  if ((await $.store.get('hourCacheAnswered')) === true) return
  const usage = await $.session.usage()
  if (usage.rateLimits.length > 0 || usage.promptCache?.ttl !== '5m') return
  const fit = wantsHourCache(await readList('gaps', $))
  // Under 40 pauses there is nothing to judge yet: check again next turn, log nothing.
  if (fit.n < 40) return
  await $.store.set('hourCacheCheckedAt', now)
  if (!fit.want) return
  const why = whyFor(st, 'hour-cache')
  await note(st, $, 'hour-cache', `${(fit.share * 100).toFixed(1)}% of ${fit.n} pauses were 5 to 60 minutes: 1-hour cache pays`, why === 'acted' ? 'threshold' : why)
  if (why !== 'acted') return
  // Asked after the turn's hooks return, so the question never holds a turn open.
  $.clock.after(0, () => {
    void offerHourCache(st, $).catch((err: unknown) => failed(st, $, '1-hour cache offer', { kind: 'throw', message: errorText(err) }))
  })
}

async function offerHourCache(st: State, $: $): Promise<void> {
  const answer = await askPerson(st, $, 'pointsman: your pauses between prompts often run past 5 minutes, so the 1-hour prompt cache would save on cache rebuilds. Turn it on for your next sessions?', ['Yes', 'No'])
  if (answer === undefined) return
  await $.store.set('hourCacheAnswered', true)
  if (answer !== 'Yes') {
    await note(st, $, 'hour-cache', 'person kept the 5-minute cache', 'declined')
    await persist(st, $)
    return
  }
  const row = (await $.config.list()).find(x => /prompt.?cache.?ttl/i.test(x.key) && !x.isLocked)
  const set = row === undefined ? undefined : await $.config.set({ key: row.key, value: '1h' })
  if (set !== undefined && set.deny === undefined) {
    await note(st, $, 'hour-cache', '1-hour main cache turned on through /config', 'acted')
    $.ui.toast('The 1-hour main cache is on from your next session.')
  } else {
    await note(st, $, 'hour-cache', `person agreed, /config could not set it${set?.deny === undefined ? '' : ` (${set.deny})`}: told how`, 'acted')
    $.ui.toast('Add "promptCacheTtl": "1h" to ~/.claude/settings.json. It applies from your next session.')
  }
  await persist(st, $)
}

/** Swaps to a new session that opens with the note, then puts the person's prompt in the box. */
async function freshNow(st: State, $: $, noteText: string, prompt: string | undefined): Promise<void> {
  try {
    const loaded = await $.session.load({ messages: [{ role: 'user', text: noteText, toolUses: [] }] })
    if (loaded.skip !== undefined) {
      st.carry = undefined
      $.ui.toast(`The fresh start was refused: ${loaded.skip}`)
    }
    // Refused or not, the prompt was taken out of the box to ask: it goes back in.
    if (prompt !== undefined) await $.prompt.fill({ text: prompt })
  } catch (err) {
    // Off a hook, a failure has nowhere to go: the person is told, with their prompt, and nothing else changes.
    st.carry = undefined
    $.ui.toast(`Could not start fresh: ${errorText(err)}`)
    if (prompt !== undefined) $.ui.log(`Your prompt was: ${prompt}`)
  }
}

/** Runs the swap once the hook that asked for it has returned: the engine refuses one from inside it. */
function startFresh(st: State, $: $, noteText: string, prompt: string | undefined): void {
  $.clock.after(0, () => {
    void freshNow(st, $, noteText, prompt)
  })
}

/** Records a decision about helpers for this limit window, unless another chat changed it meanwhile. */
async function decideGuard($: $, fn: (prior: Decision | undefined) => Decision | undefined): Promise<boolean> {
  const held = await $.store.get('guard', { isVersioned: true })
  const next = fn(held.value as Decision | undefined)
  if (next === undefined) return false
  return (await $.store.set('guard', next, { ifVersion: held.version })).isSet
}

/** Asks about helpers and waits at most ASK_WAIT_MS: a person who walked away finds the work done. */
async function askGuard(st: State, $: $, question: string, onAnswer: (c: Choice) => Promise<unknown>): Promise<Choice | string | undefined> {
  const asked = askPerson(st, $, question, OPTIONS).then(async answer => {
    if (answer === undefined) return undefined
    const choice = choiceOf(answer)
    // An answer that comes after the wait still counts for the next helpers.
    if (choice !== undefined) await soft(st, $, 'guard choice', onAnswer(choice))
    return choice ?? answer
  })
  let timer: { cancel: () => void } | undefined
  const waited = new Promise<undefined>(resolve => {
    timer = $.clock.after(ASK_WAIT_MS, () => resolve(undefined))
  })
  try {
    return await Promise.race([asked, waited])
  } finally {
    timer?.cancel()
  }
}

/** Helper Guard, before a helper starts: go on, use a cheaper model, or stop (a choice, or the person's own words). */
async function guardHelper(st: State, $: $): Promise<Choice | string | undefined> {
  const r = st.run
  const now = await $.clock.now()
  if (st.asking !== undefined) return st.asking
  const last = st.samples[st.samples.length - 1]
  if (last === undefined) {
    // Pay per token: there is no limit to run out of, so only a crowd in one turn is worth a question.
    if (r.turnChoice !== undefined) return r.turnChoice
    if (r.turnHelpers < ASK_AT_COUNT || r.turnAsked) return undefined
    r.turnAsked = true
    const why = whyFor(st, 'helper-guard')
    if (why !== 'acted') {
      await note(st, $, 'helper-guard', `helper ${r.turnHelpers} in one turn`, why)
      return undefined
    }
    st.asking = askGuard(st, $, `pointsman: Claude is starting helper ${r.turnHelpers} for this one request. What should new helpers do?`, async c => {
      r.turnChoice = c
    })
  } else {
    const p = pace(st.samples, now)
    const held = (await $.store.get('guard')) as Decision | undefined
    const decision = current(held, p)
    const isOver = decision?.resetsAt !== undefined && decision.resetsAt <= now
    if (decision?.choice !== undefined && !isOver && whyFor(st, 'helper-guard') === 'acted' && decision.choice !== 'keep') return decision.choice
    const running = (await $.agent.list()).filter(a => a.status === 'running' || a.status === 'pending' || a.status === 'waiting').length
    if (!shouldAsk({ pace: p, running, share: helperShare(st.spend, now), warnFrom: DEFAULT_WARN_FROM, decision: isOver ? undefined : decision }) || p?.runsOutAt === undefined) return undefined
    const what = `${running} helpers at work, 5h limit at ${Math.round(p.pct)}%, running out before it resets`
    const why = whyFor(st, 'helper-guard')
    if (why !== 'acted') {
      if (!r.turnAsked) await note(st, $, 'helper-guard', what, why)
      r.turnAsked = true
      return undefined
    }
    // The question is claimed in the store first, so two chats never ask about the same limit at once.
    const isMine = await decideGuard($, prior => {
      const d = current(prior, p)
      return { resetsAt: p.resetsAt, asks: (d?.asks ?? 0) + 1, askedAtPct: p.pct, choice: d?.choice }
    })
    if (!isMine) return undefined
    const reset = p.resetsAt === undefined ? '' : `, before it resets at ${clockTime(p.resetsAt)}`
    st.asking = askGuard(st, $, `pointsman: ${running} helpers are at work. At this pace your 5-hour limit runs out around ${clockTime(p.runsOutAt)}${reset}. What should new helpers do?`, c => decideGuard($, d => (d === undefined ? undefined : { ...d, choice: c })))
  }
  try {
    const answer = await st.asking
    await note(st, $, 'helper-guard', answer === undefined ? 'no answer, helpers went on' : `you chose: ${answer}`, answer === undefined ? 'no-answer' : 'acted')
    return answer
  } finally {
    st.asking = undefined
  }
}

/** The folder Claude Code keeps this login's chats in. */
async function logsRoot(st: State, $: $): Promise<string> {
  const transcript = (await $.session.info()).transcriptPath
  if (transcript !== '') return transcript.split(/[\\/]/).slice(0, -2).join('/')
  if (st.dataDir === undefined) throw new Error('no data folder')
  // <config>/plugins/data/<plugin>
  return `${st.dataDir.split(/[\\/]/).slice(0, -3).join('/')}/projects`
}

/** Runs `fn` over the items, a few at a time. */
async function each<T>(items: readonly T[], width: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const lane = async () => {
    for (let i = next++; i < items.length; i = next++) await fn(items[i] as T)
  }
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane))
}

type Found = LogFile & { key: string; size: number; mtimeMs: number }

/** Every log file written in the period: each chat's own, and its helpers' under `<chat>/subagents/`. */
async function findLogs($: $, root: string, since: number): Promise<Found[]> {
  const out: Found[] = []
  const projects = (await $.fs.list(root)).filter(e => e.kind === 'dir')
  const chats: string[] = []
  await each(projects, 8, async p => {
    for (const e of await $.fs.list(`${root}/${p.name}`)) {
      const at = `${root}/${p.name}/${e.name}`
      if (e.kind === 'dir') chats.push(at)
      else if (e.kind === 'file' && e.name.endsWith('.jsonl') && e.mtimeMs >= since) out.push({ path: at, key: at.slice(0, -'.jsonl'.length), isHelper: false, size: e.size, mtimeMs: e.mtimeMs })
    }
  })
  const helpersIn = async (dir: string, key: string): Promise<void> => {
    for (const e of await $.fs.list(dir)) {
      if (e.kind === 'dir') await helpersIn(`${dir}/${e.name}`, key)
      else if (e.kind === 'file' && e.name.startsWith('agent-') && e.name.endsWith('.jsonl') && e.mtimeMs >= since) out.push({ path: `${dir}/${e.name}`, key, isHelper: true, size: e.size, mtimeMs: e.mtimeMs })
    }
  }
  await each(chats, 8, async dir => {
    if ((await $.fs.list(dir)).some(e => e.kind === 'dir' && e.name === 'subagents')) await helpersIn(`${dir}/subagents`, dir)
  })
  return out
}

/** Reads one log a piece at a time, so a file of any size fits. */
async function readLog($: $, file: LogFile, size: number, reader: FileReader): Promise<void> {
  for (let offset = 0; offset < size; offset += CHUNK_BYTES) reader.push(await $.fs.read(file.path, { offset, length: CHUNK_BYTES }))
}

type Kept = { size: number; mtimeMs: number; sum: FileSum | null }

/** Reads the last 30 days of this login's logs. A file that has not changed since the last reading is not read again. */
async function scanLogs(st: State, $: $): Promise<Month> {
  const now = await $.clock.now()
  const since = now - REPORT_DAYS * DAY_MS
  const cachePath = `${st.dataDir ?? '.'}/history.json`
  let kept: Record<string, Kept> = {}
  if (await $.fs.exists(cachePath)) {
    try {
      const held = JSON.parse(await $.fs.read(cachePath)) as { schema?: number; files?: Record<string, Kept> }
      if (held.schema === HISTORY_SCHEMA && held.files !== undefined) kept = held.files
    } catch (err) {
      // Only a cache: everything in it is read again from the logs.
      $.ui.log(`The report's cache could not be read, reading the logs again: ${errorText(err)}`, { to: 'debug' })
    }
  }
  const found = await findLogs($, await logsRoot(st, $), since)
  const next: Record<string, Kept> = {}
  const sums: Array<readonly [string, FileSum]> = []
  st.scan.total = found.length
  st.scan.done = 0
  let failures = 0
  const save = async () => {
    // A name of its own: two chats that make the report at once must not write the same file.
    const temp = `${cachePath}.${(await sha256(`${await $.session.id()}:${now}`)).slice(0, 12)}.tmp`
    await $.fs.write(temp, JSON.stringify({ schema: HISTORY_SCHEMA, files: next }))
    await $.fs.rename(temp, cachePath)
  }
  await each(found, READERS, async f => {
    const old = kept[f.path]
    let sum: FileSum | null
    if (old !== undefined && old.size === f.size && old.mtimeMs === f.mtimeMs) sum = old.sum
    else {
      try {
        const reader = new FileReader(f.isHelper, since)
        await readLog($, f, f.size, reader)
        sum = reader.finish() ?? null
      } catch (err) {
        failures += 1
        $.ui.log(`Could not read a chat's log: ${errorText(err)}`, { to: 'debug' })
        return
      }
    }
    next[f.path] = { size: f.size, mtimeMs: f.mtimeMs, sum }
    if (sum !== null) sums.push([f.key, sum])
    st.scan.done += 1
    if (st.scan.done % 50 === 0) await update($, reportView, v => (v.headline === undefined ? { ...v, status: progressText(st) } : v))
  })
  // The report stands without its cache: a failure to keep it only means the next one reads everything again.
  await soft(st, $, 'report cache', save())
  if (failures > 0) $.ui.log(`${failures} log files could not be read and are not in the report.`)
  const files = new Map<string, LogFile[]>()
  for (const f of found) files.set(f.key, [...(files.get(f.key) ?? []), f])
  st.scan.files = files
  return month(sums, now)
}

function progressText(st: State): string {
  const { done, total } = st.scan
  return total === 0 ? 'Reading your last 30 days...' : `Reading your last 30 days: ${Math.floor((100 * done) / total)}% done.`
}

/** The last 30 days, read at most once every few minutes. */
async function readMonth(st: State, $: $): Promise<Month> {
  const scan = st.scan
  if (scan.month !== undefined && (await $.clock.now()) - scan.at < REPORT_FRESH_MS) return scan.month
  scan.running ??= scanLogs(st, $).then(async m => {
    scan.month = m
    scan.at = await $.clock.now()
    await soft(st, $, 'pauses from the logs', seedGaps($, m.gaps))
    return m
  }).finally(() => {
    scan.running = undefined
  })
  return scan.running
}

/** The person's past pauses, from their logs, so keep warm need not wait weeks to learn them. */
async function seedGaps($: $, gaps: readonly number[]): Promise<void> {
  if ((await $.store.get('gapsSeeded')) === true) return
  await updateList<number>($, 'gaps', prior => gaps.reduce((a, g) => addGap(a, g), [] as number[]).concat(prior).slice(-GAPS_MAX))
  await $.store.set('gapsSeeded', true)
}

/** Connected tools and skills in every request that the last 30 days never used. */
async function findUnused($: $, m: Month): Promise<{ list: Unused[]; carried: number }> {
  const b = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
  if (b === undefined) return { list: [], carried: 0 }
  const list = unused({ tools: b.mcpTools, skills: b.skills?.skillFrontmatter ?? [] }, m.servers, m.skills)
  return { list, carried: carryShare(list.reduce((a, u) => a + u.tokens, 0), m.mainRequests, await $.session.model(), m.total) }
}

async function notePlan($: $): Promise<void> {
  const hasPlan = (await $.session.usage()).rateLimits.length > 0
  if ((await $.store.get('hasPlan')) !== hasPlan) await $.store.set('hasPlan', hasPlan)
}

async function makeReport(st: State, $: $): Promise<ReportParts> {
  const m = await readMonth(st, $)
  const now = await $.clock.now()
  const rows = await readSessions(st, $, now - REPORT_DAYS * DAY_MS)
  const trim = st.cfg.enabled.has('tool-trim') ? await soft(st, $, 'tool trim', findUnused($, m)) : undefined
  const parts: ReportParts = {
    month: m,
    trim: trim?.list ?? [],
    carried: trim?.carried ?? 0,
    impact: impact(rows, now - REPORT_DAYS * DAY_MS),
    proof: compare(rows),
    rollback: st.rollback,
    // On a plan the list price is not what the person pays: money shows only once a finished turn proved there is none.
    showMoney: (await $.store.get('hasPlan')) === false,
    setup: {
      mode: st.cfg.configured,
      helpers: st.cfg.enabled.has('cheaper-helpers'),
      fresh: st.cfg.enabled.has('fresh-chat'),
      warm: st.cfg.enabled.has('keep-warm'),
    },
  }
  await update($, reportView, () => viewOf(parts))
  return parts
}

/** The report as the pane draws it. */
function viewOf(p: ReportParts): ReportView {
  const m = p.month
  return {
    status: '',
    headline: headline(m),
    note: NOTE,
    facts: `${chatsText(m.chats.length)}. The top 10 took ${percent(m.topTenShare)} of your spend.${p.showMoney ? ` List price: ${money(m.total)}.` : ''}`,
    leaks: leakLines(m, p.setup),
    saves: { helpers: m.saves.helpers, big: m.saves.big, reload: m.saves.reload },
    kinds: m.kinds.map(k => ({ name: KIND_NAMES[k.kind], chats: k.chats, share: k.share, saves: k.saves })),
    places: m.places.slice(0, PLACES_SHOWN).map(p => ({ name: p.place === '' ? 'No folder' : p.place, chats: p.chats, share: p.share, saves: p.saves })),
    daily: m.daily,
    since: m.since,
    busiest: busiest(m),
    chats: m.chats.slice(0, CHATS_SHOWN),
    trim: trimLines(p.trim, p.carried),
    did: [...impactLines(p.impact), ...proofLines(p.proof, p.rollback)],
    pitch: teamPitch(p.impact, p.proof, p.rollback),
  }
}

/** One chat's timeline, read again from its logs and never stored. */
async function readChat(st: State, $: $, key: string): Promise<Step[]> {
  const since = (await $.clock.now()) - REPORT_DAYS * DAY_MS
  const moments: Moment[] = []
  for (const f of st.scan.files.get(key) ?? []) {
    const reader = new FileReader(f.isHelper, since, true)
    await readLog($, f, (await $.fs.stat(f.path)).size, reader)
    reader.finish()
    moments.push(...reader.moments())
  }
  return timeline(moments)
}

async function openChat(st: State, $: $, key: string): Promise<void> {
  const c = st.scan.month?.chats.find(x => x.key === key)
  if (c === undefined) return
  await update($, chatView, () => ({ title: c.title, facts: chatFacts(c), status: 'Reading this chat...', note: '', steps: [] }))
  const steps = await soft(st, $, 'chat timeline', readChat(st, $, key))
  await update($, chatView, v => (v.title === c.title ? steps === undefined ? { ...v, status: 'This chat could not be read.' } : { ...v, status: '', note: stepNote(steps), steps: stepRows(steps) } : v))
}

/** Makes the report off any hook: its reading can take longer than a hook may. */
function reportInBackground(st: State, $: $): Promise<ReportParts | undefined> {
  return new Promise(resolve => {
    $.clock.after(0, () => {
      makeReport(st, $).then(resolve, async (err: unknown) => {
        failed(st, $, 'report', { kind: 'throw', message: errorText(err) })
        await update($, reportView, v => ({ ...v, status: `The report could not be made: ${errorText(err)}` }))
        resolve(undefined)
      }).catch((err: unknown) => failed(st, $, 'report', { kind: 'throw', message: errorText(err) }))
    })
  })
}

/** The first look after the install, then one line a week. Never in a -p run. */
async function weekly(st: State, $: $): Promise<void> {
  const now = await $.clock.now()
  const last = await $.store.get('weeklyAt')
  if (typeof last === 'number' && now - last < WEEK_MS) return
  // Claimed before the reading, so chats opened together do it once.
  const held = await $.store.get('weeklyAt', { isVersioned: true })
  if (!(await $.store.set('weeklyAt', now, { ifVersion: held.version })).isSet) return
  const isFirst = typeof last !== 'number'
  void reportInBackground(st, $).then(async p => {
    if (p === undefined || p.month.chats.length === 0) return
    if (isFirst) $.ui.log(`${headline(p.month)} See where: /pointsman report`)
    else {
      const week: Impact = impact(await readSessions(st, $, now - WEEK_MS), now - WEEK_MS)
      const text = week.net > 0 ? `This week Pointsman saved about ${percent(week.share)}.` : 'Your weekly report is ready.'
      $.ui.log(`${text} See it: /pointsman report`)
    }
    const tokens = p.trim.reduce((a, u) => a + u.tokens, 0)
    if (tokens < TRIM_TOAST_TOKENS) return
    const why = whyFor(st, 'tool-trim')
    await note(st, $, 'tool-trim', `${p.trim.length} unused servers or plugins, ${tokens} tokens a request`, why)
    if (why === 'acted') $.ui.log(`${p.trim.length} connected tools or plugins were not used in 30 days but sit in every request. The report lists them.`)
  }).catch((err: unknown) => failed(st, $, 'weekly line', { kind: 'throw', message: errorText(err) }))
}

export const register: Register = (on, options) => {
  const st: State = {
    cfg: newConfig(options),
    run: newRun(),
    dataDir: undefined,
    salt: undefined,
    rollback: undefined,
    carry: undefined,
    sources: new Map(),
    paces: new Map(),
    samples: [],
    lastPct: new Map(),
    spend: [],
    asking: undefined,
    scan: { running: undefined, done: 0, total: 0, at: 0, month: undefined, files: new Map() },
  }

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (st.cfg.configured === 'off') return r
    await $.command.register({ name: COMMAND, description: 'Where your Claude Code usage goes, and what Pointsman saved', argumentHint: '[report|fresh|done|pane|trace]' })
    await ensure(st, $)
    await soft(st, $, 'daily check', daily(st, $))
    if (e.isInteractive) await soft(st, $, 'weekly line', weekly(st, $))
    await showStatus(st, $)
    return r
  }).catch(($, e, next) => {
    failed(st, $, 'session.start', next.error)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // The person went on working: the report they left open makes way. The command that opens it does not close it.
    if (PERSON_ORIGINS.has(e.origin.kind) && e.command?.name !== COMMAND) await soft(st, $, 'close the report', $.ui.close({ id: REPORT_PANE }))
    // A slash command that starts a turn is a message too; one that does not is followed by a message that is.
    if (e.isMeta !== true && e.turnId === undefined && PERSON_ORIGINS.has(e.origin.kind)) st.run.isNewMessage = true
    if (e.command !== undefined || e.isMeta === true || !PERSON_ORIGINS.has(e.origin.kind)) return next(e)
    const s = await ensure(st, $)
    if (s === undefined) return next(e)
    const r = st.run
    // A prompt typed into a running turn joins that turn: no pause ended, no boundary to judge.
    if (e.turnId === undefined) {
      cancelWarm(r)
      await soft(st, $, 'keep warm saving', creditWarm(st, $))
      // Only a person at the prompt can answer, so a -p or SDK prompt is never asked about.
      if (e.origin.kind === 'composer') {
        const offer = await freshCheck(st, $, e.text)
        if (offer !== undefined) {
          r.offeredThisBoundary = true
          r.askedAtTokens = (await $.session.usage()).context.tokens ?? 0
          const answer = await askPerson(st, $, offer.question, FRESH_OPTIONS)
          if (answer === FRESH_OPTIONS[0]) {
            await note(st, $, offer.kind, 'you started a fresh chat', 'acted', { saved: offer.saved })
            startFresh(st, $, await leaveFor(st, $), e.text)
            return { drop: 'pointsman: starting a fresh chat. Your prompt will be in the box: press Enter.' }
          }
          await note(st, $, offer.kind, 'you went on in this chat', answer === undefined ? 'no-answer' : 'declined')
        }
      }
      await soft(st, $, 'pause history', recordGap(st, $))
    }
    const wasOffered = r.offeredThisBoundary
    const isOpened = currentTask(s) === undefined
    if (isOpened) await openFor(st, $, s)
    // The offer belongs to this prompt: opening its task must not bring the question back at the next one.
    r.offeredThisBoundary = wasOffered
    if (isOpened || r.ws.goal === undefined) r.ws.goal = cut(e.text, GOAL_MAX)
    noteAsk(r.talk, e.text)
    await showStatus(st, $)
    return next(e)
  }).catch(($, e, next) => {
    failed(st, $, 'prompt.submit', next.error)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const r = st.run
      r.running = true
      cancelWarm(r)
      r.turnHelpers = 0
      r.turnChoice = undefined
      r.turnAsked = false
    }
    return next(e)
  }).catch(($, e, next) => {
    failed(st, $, 'turn.start', next.error)
    return next(e)
  })

  on('agent.offer', async ($, e, next) => {
    st.sources.set(e.agent, e.source)
    return next(e)
  }).catch(($, e, next) => {
    failed(st, $, 'agent.offer', next.error)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const s = await ensure(st, $)
    if (s === undefined) return next(e)
    const r = st.run
    r.turnHelpers += 1
    // A failure of the guard's own must not stop the helper: it then starts as Claude asked.
    const answer = e.resume === undefined ? await soft(st, $, 'helper guard', guardHelper(st, $)) : undefined
    if (answer !== undefined && answer !== 'keep' && answer !== 'sonnet') return { deny: stopText(answer === 'stop' ? undefined : answer) }
    const task = await usageTask(st, $, s)
    const key = `${e.subagentType}:${await sha256(e.description)}`
    const isRetry = r.spawnKeys.has(key)
    r.spawnKeys.add(key)
    const routeKey = r.repo === undefined ? undefined : `route:${r.repo}:${e.subagentType}`
    const choice = chooseHelperModel({
      subagentType: e.subagentType,
      source: st.sources.get(e.subagentType),
      askedModel: e.model,
      parentModel: e.parentModel,
      briefChars: e.prompt.length,
      isFork: e.fork,
      isTeammate: e.isTeammate === true,
      isWorkflow: e.workflow !== undefined,
      isResume: e.resume !== undefined,
      isRetry,
      isAskedCheaper: answer === 'sonnet',
      sonnetOutcomes: routeKey === undefined ? [] : await readList(routeKey, $),
      now: await $.clock.now(),
    })
    // The person's own answer moves the helper even where cheaper helpers are switched off.
    const why = choice.kind === 'keep' ? undefined : answer === 'sonnet' ? 'acted' : whyFor(st, 'cheaper-helpers')
    const isApplied = why === 'acted'
    const res = await next(isApplied && choice.kind === 'change' ? { ...e, model: choice.model } : e)
    if (res.deny !== undefined) return res
    const rec: HelperRecord = {
      agentKey: res.agentId === undefined || st.salt === undefined ? undefined : (await sha256(`${st.salt}:agent:${res.agentId}`)).slice(0, 16),
      agentType: e.subagentType,
      parentModel: e.parentModel,
      chosen: choice.kind === 'change' ? choice.model : undefined,
      applied: isApplied,
      reason: choice.reason,
      resolved: res.model,
      ranOn: undefined,
      requests: 0,
      cost: 0,
    }
    task.helpers.push(rec)
    if (res.agentId !== undefined) r.helpers.set(res.agentId, rec)
    if (why !== undefined && choice.kind === 'change') await note(st, $, 'cheaper-helpers', `${e.subagentType} to ${choice.model}: ${choice.reason}`, why)
    if (choice.kind === 'keep' && choice.reason === GUARD_REASON) await note(st, $, 'cheaper-helpers', `${e.subagentType} kept on the parent's model: ${choice.reason}`, 'threshold')
    return res
  }).catch(($, e, next) => {
    failed(st, $, 'agent.spawn', next.error)
    return next(e)
  })

  on('agent.report', async ($, e, next) => {
    const res = await next(e)
    const r = st.run
    const rec = r.helpers.get(e.agentId)
    // A helper the mod moved to Sonnet that checked its own work: the outcome is kept per repo and type, and a
    // failed check tells the main loop to redo the work on the parent's model.
    if (rec === undefined || !rec.applied || rec.chosen !== 'sonnet' || rec.lastCheckFailed === undefined) return res
    if (r.repo !== undefined) await soft(st, $, 'route outcome', addRouteOutcome($, `route:${r.repo}:${rec.agentType}`, rec.lastCheckFailed))
    if (!rec.lastCheckFailed || res.consumed !== undefined) return res
    await note(st, $, 'cheaper-helpers', `${rec.agentType} on sonnet reported after a failed check: redo on opus`, 'acted')
    return { ...res, text: `${res.text}\n\n${ESCALATE_NOTE}` }
  }).catch(($, e, next) => {
    failed(st, $, 'agent.report', next.error)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const r = st.run
    const res = yield* next(e)
    if (res.usage !== null) {
      // After the step has streamed: a failure here costs only this step's record, never the reply.
      try {
        const s = await ensure(st, $)
        if (s !== undefined) {
          addUsage(await usageTask(st, $, s), res.usage, e.agentId === undefined ? undefined : r.helpers.get(e.agentId))
          const now = await $.clock.now()
          st.spend = addSpend(st.spend, { t: now, usd: priceUsage(res.usage) ?? 0, isHelper: e.agentId !== undefined })
          if (e.agentId === undefined) {
            s.mainModel ??= res.usage.model
            const u = res.usage
            s.perMessage = addMessageTokens(s.perMessage, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, r.isNewMessage)
            r.isNewMessage = false
            await showLine(st, $, s, now)
            await tickLine(st, $, r)
          }
        }
      } catch (err) {
        failed(st, $, 'turn.step', { kind: 'throw', message: errorText(err) })
      }
    }
    return res
  })

  // Watches only: what was edited, tested and committed, for the handoff note and for knowing when a task is finished.
  on('tool.call', async ($, e, next) => {
    const r = st.run
    const res = await next(e)
    const task = r.session === undefined ? undefined : currentTask(r.session)
    if (res.deny !== undefined || st.run !== r || task === undefined) return res
    const text = res.text ?? ''
    const isError = res.isError === true
    if (e.agentId !== undefined) {
      const helper = r.helpers.get(e.agentId)
      if (helper !== undefined && e.tool === 'Bash' && isTestCommand(e.command)) helper.lastCheckFailed = !testPassed(isError, text)
      return res
    }
    // A failed call keeps its tool's name, never its output.
    if (isError) r.ws.lastError = String(e.tool)
    if (e.tool === 'Read' && !isError) noteRead(r.ws, e.file_path)
    if (EDIT_TOOLS.has(e.tool) && !isError) {
      r.work.edits += 1
      r.work.lastEditAt = ++r.seq
      task.edits += 1
      if (e.tool === 'Edit' || e.tool === 'Write') noteEdit(r.ws, e.file_path)
    }
    if (e.tool === 'Bash') {
      if (isTestCommand(e.command)) {
        const hasPassed = testPassed(isError, text)
        if (hasPassed) r.work.lastPassAt = ++r.seq
        else r.work.lastFailAt = ++r.seq
        r.ws.lastCheck = { command: e.command, passed: hasPassed }
      }
      if (isCommitCommand(e.command) && !isError) {
        r.work.committed = true
        task.committed = true
        r.ws.commits += 1
      }
    }
    task.testsPassedAfterLastEdit = passedAfterLastEdit(r.work)
    return res
  }).catch(($, e, next) => {
    failed(st, $, 'tool.call', next.error)
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const res = await next(e)
    if (!e.changed.includes('rateLimits')) return res
    const s = await ensure(st, $)
    if (s === undefined) return res
    const now = await $.clock.now()
    for (const rl of e.rateLimits) {
      if (rl.kind !== 'five_hour' && rl.kind !== 'seven_day') continue
      const sample: Sample = { t: now, pct: rl.percentUsed, resetsAt: rl.resetsAt }
      st.lastPct.set(rl.kind, { pct: rl.percentUsed, resetsAt: rl.resetsAt })
      if (rl.kind === 'seven_day') st.paces.set(rl.kind, weekPace(sample, now))
      else {
        // The 5-hour window is the account's: every chat adds its readings to one list.
        const samples = await soft(st, $, 'limit samples', updateList<Sample>($, 'samples:five_hour', prior => addSample(prior, sample)))
        st.samples = samples ?? addSample(st.samples, sample)
        const p = pace(st.samples, now)
        if (p === undefined) st.paces.delete(rl.kind)
        else st.paces.set(rl.kind, p)
      }
      const task = currentTask(s)
      if (task !== undefined) notePoints(task, rl.kind, rl.percentUsed, rl.resetsAt)
    }
    await showStatus(st, $)
    return res
  }).catch(($, e, next) => {
    failed(st, $, 'session.measure', next.error)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const res = await next(e)
    const r = st.run
    const s = r.session
    if (e.agentId !== undefined || s === undefined) return res
    r.running = false
    r.pingsThisPause = 0
    r.lastTurnEnd = await $.clock.now()
    noteAnswer(r.talk, e.answer)
    const task = currentTask(s)
    if (task !== undefined) {
      if (r.work.committed) closeTask(task, 'finished', 'commit', r.lastTurnEnd)
      else if (passedAfterLastEdit(r.work)) closeTask(task, 'finished', 'tests passed after the last edit', r.lastTurnEnd)
      if (task.status !== 'open') {
        r.offeredThisBoundary = false
        await soft(st, $, 'task history', updateList<number>($, 'taskRequests', prior => [...prior, task.requests].slice(-200)))
      }
    }
    // Plan limits are known only after a reply, so what this turn showed is kept for the report.
    await soft(st, $, 'plan', notePlan($))
    await soft(st, $, 'cache fit', checkCacheFit(st, $))
    await persist(st, $)
    await showStatus(st, $)
    await soft(st, $, 'keep warm', armWarm(st, $))
    await soft(st, $, 'status line', tickLine(st, $, r))
    return res
  }).catch(($, e, next) => {
    failed(st, $, 'turn.complete', next.error)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const r = st.run
    cancelWarm(r)
    cancelLine(r)
    const s = r.session
    if (s !== undefined) {
      await closeUnclear(st, $, `session ${e.reason}`)
      s.endedAt = await $.clock.now()
      await persist(st, $)
      // A /clear goes on under a new session id with no session.start: the chain and its group carry over.
      if (e.reason === 'clear') st.carry ??= { chain: s.chain, arm: s.arm }
    }
    st.run = newRun()
    return next(e)
  }).catch(($, e, next) => {
    st.run = newRun()
    failed(st, $, 'session.end', next.error)
    return next(e)
  })

  // The person's own status line, when they have one, keeps its rows and this one goes under it.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const ownRows = e.props.text === null ? 0 : e.props.text.split('\n').length
    if (st.cfg.configured === 'off' || !st.cfg.hasLine || ownRows + 1 > e.props.maxRows) return next(e)
    const usage = await $.session.usage()
    const cache = usage.promptCache
    const pills = fitPills(linePills({
      contextPct: usage.context.percent,
      limits: usage.rateLimits.map(l => ({ kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt === undefined ? undefined : Date.parse(l.resetsAt) })),
      paces: st.paces,
      // After a /clear there is no record until the next message; the limits still hold.
      messages: st.run.session?.perMessage ?? [],
      cache: cache === undefined ? undefined : { ttl: cache.ttl, expiresAt: cache.expiresAt, tokens: cache.recacheTokens ?? usage.context.tokens ?? 0 },
      now: await $.clock.now(),
    }), e.props.columns)
    const { Box, Text } = $.ui.resolve(e)
    const line = <Box gap={1}>{pills.map(p => <Text wrap="truncate-end" backgroundColor={LINE_COLORS.pill}> {p.pieces.map(x => <Text color={x.color}>{x.text}</Text>)} </Text>)}</Box>
    return <Box flexDirection="column">{await next(e)}{line}</Box>
  }).catch(($, e, next) => {
    failed(st, $, 'status line', next.error)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const d = await read($, pane)
    return (
      <Box flexDirection="column">
        <Text bold>{d.task}</Text>
        {d.helpers.map(line => <Text>{line}</Text>)}
        {d.limits.map(l => <Text dimColor>{l}</Text>)}
        {d.actions.length > 0 && <Text bold>Last actions</Text>}
        {d.actions.map(a => <Text dimColor>{a}</Text>)}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: REPORT_PANE }, async ($, e) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const v = await read($, reportView)
    const chat = await read($, chatView)
    const tab = await read($, reportTab)
    const width = e.props.bodyColumns
    const isWide = width >= 130
    const half = isWide ? Math.floor((width - 4) / 2) : width
    // Escape typed over text in the prompt is the prompt's, so the way out is spelled for where the keyboard is.
    const close = e.props.isFocused
      ? <Box gap={1}><Button key="close" plain hotkey="x" role="dismiss" onPress={() => $.ui.close({ id: REPORT_PANE })}>Close</Button><Text dimColor>or Esc</Text></Box>
      : <Text dimColor>To close: Esc on an empty prompt, or send a message</Text>
    const heading = (text: string, after = '') => <Box marginTop={1}><Text bold color="claude">{text}</Text><Text dimColor>{after === '' ? '' : `  ${after}`}</Text></Box>
    if (chat.title !== '') {
      const top = Math.max(...chat.steps.map(s => s.share), 1e-9)
      return (
        <Box flexDirection="column">
          <Box gap={2}><Button key="back" onPress={() => update($, chatView, () => NO_CHAT)}>Back to the report</Button>{close}</Box>
          <Box marginTop={1}><Text bold color="claude">{chat.title}</Text></Box>
          {chat.facts.map(f => <Text>{f}</Text>)}
          {heading('What you asked, and what it cost', 'the longer the bar, the more it cost')}
          {chat.status !== '' && <Text>{chat.status}</Text>}
          {chat.steps.map(s => (
            <Box gap={1}>
              <Box width={11}><Text dimColor>{s.when}</Text></Box>
              <Box width={20}><Box width={Math.max(1, Math.round((20 * s.share) / top))} height={1} backgroundColor={s.isJump ? COLORS.helpers : COLORS.clean} /></Box>
              <Box width={5}><Text bold={s.isJump}>{percent(s.share)}</Text></Box>
              <Box width={Math.max(20, width - 42)}><Text wrap="truncate-end">{s.isJump ? '▲ cost jumped: ' : ''}{s.helpers === 0 ? '' : `[${s.helpers} helper${s.helpers === 1 ? '' : 's'}] `}{s.text}</Text></Box>
            </Box>
          ))}
          {chat.note !== '' && <Text dimColor>{chat.note}</Text>}
        </Box>
      )
    }
    if (v.headline === undefined) return <Box flexDirection="column">{close}<Text>{v.status}</Text></Box>
    // Spend as one bar: blue with no leak found, then what each fix could have saved in its own colour.
    const bar = (share: number, saves: ReportView['saves'], of: number, cells: number) => {
      const c = barCells(share, saves, of, cells)
      return (
        <Box width={cells}>
          {(['clean', ...LEAKS] as const).filter(k => c[k] > 0).map(k => <Box width={c[k]} height={1} backgroundColor={COLORS[k]} />)}
        </Box>
      )
    }
    const most = (xs: ReadonlyArray<{ share: number }>) => Math.max(...xs.map(x => x.share), 1e-9)
    const group = (g: ReportView['kinds'][number], of: number, nameWidth: number, cells: number) => (
      <Box gap={1}>
        <Box width={nameWidth} flexShrink={0}><Text wrap="truncate-end">{g.name}</Text></Box>
        <Box width={cells} flexShrink={0}>{bar(g.share, g.saves, of, cells)}</Box>
        <Box width={5} flexShrink={0}><Text bold>{percent(g.share)}</Text></Box>
        <Text dimColor>{chatsText(g.chats)}, save {percent(saveOf(g.saves) / Math.max(g.share, 1e-9))}</Text>
      </Box>
    )
    // Two blocks side by side on a wide screen, one under the other on a narrow one.
    const pair = (a: unknown, b: unknown) => (
      <Box flexDirection={isWide ? 'row' : 'column'} gap={isWide ? 4 : 0}>
        <Box flexDirection="column" width={half} flexShrink={0}>{a as never}</Box>
        <Box flexDirection="column" width={half} flexShrink={0}>{b as never}</Box>
      </Box>
    )
    const cell = half >= 62 ? 2 : 1
    // The chat table gives up this much of the width to its bars, and to the mark before the advice.
    const tableWidth = width - 17
    const chatMost = most(v.chats)
    const table = (rows: ReportView['chats']) => [
      <Text dimColor>{' '.repeat(15)}{chatHead(tableWidth)}</Text>,
      ...rows.map((c, i) => {
        const scaled = { helpers: c.saves.helpers * c.share, big: c.saves.big * c.share, reload: c.saves.reload * c.share }
        return (
          <Box gap={1}>
            {bar(c.share, scaled, chatMost, 14)}
            {chatCells(c, i + 1, tableWidth).map(x =>
              x.head === 'Chat' ? <Button key={c.key} plain onPress={() => openChat(st, $, c.key)}>{x.text}</Button>
              : x.head === 'Next time' ? <Text wrap="truncate-end">{c.leak === 'none' ? '  ' : <Text color={COLORS[c.leak]}>■ </Text>}{x.text.trimEnd()}</Text>
              : <Text bold={x.head === 'Spend'} dimColor={x.head !== 'Spend' && x.head !== 'Save'}>{x.text}</Text>)}
          </Box>
        )
      }),
    ]
    const legend = (
      <Box gap={2}>
        {LEAKS.map(k => <Text><Text color={COLORS[k]}>■</Text> <Text dimColor>{LEAK_NAMES[k]}</Text></Text>)}
        <Text><Text color={COLORS.clean}>■</Text> <Text dimColor>No leak found</Text></Text>
      </Box>
    )
    const tabs = (
      <Box gap={2}>
        {TABS.map((name, i) => (
          <Box backgroundColor={i === tab ? 'userMessageBackground' : undefined}>
            <Button key={`tab-${i}`} plain hotkey={String(i + 1)} dimColor={i !== tab} onPress={() => update($, reportTab, () => i)}>{name}</Button>
          </Box>
        ))}
        {close}
      </Box>
    )
    const overview = () => [
      heading('Where your spend went'),
      bar(1, v.saves, 1, width),
      ...v.leaks.map(l => (
        <Box gap={1}>
          <Text color={COLORS[l.leak]}>■</Text>
          <Box width={22} flexShrink={0}><Text>{l.name}</Text></Box>
          <Box width={5} flexShrink={0}><Text bold>{percent(l.share)}</Text></Box>
          <Text dimColor wrap="truncate-end">{l.fix}</Text>
        </Box>
      )),
      <Box gap={1}>
        <Text color={COLORS.clean}>■</Text>
        <Box width={22} flexShrink={0}><Text>No leak found</Text></Box>
        <Text bold>{percent(1 - saveOf(v.saves))}</Text>
      </Box>,
      pair(
        [heading('Day by day', v.busiest), ...dayColumns(v.daily, 4, cell).map(l => <Text color={COLORS.clean}>{l === '' ? ' ' : l}</Text>), <Text dimColor>{dayAxis(v.since, v.daily.length, cell)}</Text>],
        [heading('What you were up to'), ...v.kinds.map(k => group(k, most(v.kinds), 22, 14))],
      ),
      ...(e.props.scroll.bodyRows >= OVERVIEW_ROWS ? [heading('Your 5 biggest chats', 'press 2 for more'), ...table(v.chats.slice(0, 5))] : []),
    ]
    const page = tab === 1 ? [heading('Your biggest chats', 'Tab to one and press Enter to open it'), legend, ...table(v.chats)]
      : tab === 2 ? [heading('By project'), legend, ...v.places.map(p => group(p, most(v.places), 34, 30)), heading('Tools you never use'), ...v.trim.map(l => <Text>{l}</Text>)]
      : tab === 3 ? [heading('What Pointsman did'), ...v.did.map(l => <Text>{l}</Text>)]
      : overview()
    return (
      <Box flexDirection="column">
        {tabs}
        {v.status !== '' && <Text>{v.status}</Text>}
        <Box marginTop={1}><Text bold>{v.headline}</Text></Box>
        <Text>{v.facts} <Text dimColor>{v.note}</Text></Text>
        {page}
        {v.pitch.text !== '' && <Box marginTop={1}><Text color={COLORS.clean}><Link href={v.pitch.url}>{v.pitch.text}</Link></Text></Box>}
      </Box>
    )
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const s = await ensure(st, $)
    if (s === undefined) return { text: 'pointsman is off (mode: off).', isTextDisplayOnly: true }
    const [arg = '', which = ''] = e.args.trim().toLowerCase().split(/\s+/)
    const now = await $.clock.now()
    if (arg === 'report') {
      await update($, chatView, () => NO_CHAT)
      await update($, reportTab, () => 0)
      const making = reportInBackground(st, $)
      const isPane = which === '' && e.origin.kind === 'composer' && (await $.ui.open({ id: REPORT_PANE, title: 'Your 30 days', placement: 'full', rows: 60, focus: true, closeOnEscape: true })).isPlaced
      const parts = await Promise.race([making, $.clock.sleep(REPORT_WAIT_MS).then(() => 'waiting' as const)])
      if (parts === undefined) return { text: 'pointsman: the report could not be made. The line above says why.', isTextDisplayOnly: true }
      if (parts === 'waiting') return { text: `${progressText(st)} ${isPane ? 'The report opens in the pane when it is ready.' : 'Run /pointsman report again in a moment.'}`, isTextDisplayOnly: true }
      if (which === '') return { text: isPane ? headline(parts.month) : reportText(parts), isTextDisplayOnly: true }
      const c = parts.month.chats[Number(which) - 1]
      if (c === undefined) return { text: `No chat ${which} in the report.`, isTextDisplayOnly: true }
      return { text: chatText(c, await readChat(st, $, c.key)), isTextDisplayOnly: true }
    }
    if (arg === 'done') {
      const t = currentTask(s)
      if (t === undefined) return { text: 'No open task.', isTextDisplayOnly: true }
      closeTask(t, 'finished', 'marked done by the user', now)
      st.run.offeredThisBoundary = false
      await persist(st, $)
      await showStatus(st, $)
      return { text: `Task ${t.n} marked finished.`, isTextDisplayOnly: true }
    }
    if (arg === 'fresh') {
      if (!hasFacts(st.run.ws) && st.run.talk.asks.length === 0) return { text: 'Nothing to hand over yet: this chat has no prompt since Pointsman started.', isTextDisplayOnly: true }
      startFresh(st, $, await leaveFor(st, $), undefined)
      return { text: 'Starting a fresh chat with a handoff note.', isTextDisplayOnly: true }
    }
    if (arg === 'pane') {
      await $.ui.open({ id: PANE, title: 'pointsman' })
      await showStatus(st, $)
      return { text: 'Pane opened.', isTextDisplayOnly: true }
    }
    if (arg === 'trace') return { text: traceText(s), isTextDisplayOnly: true }
    if (arg !== '') return { text: `Unknown: ${arg}. Use report, fresh, done, pane or trace.`, isTextDisplayOnly: true }
    return { text: sessionSummary(s, windowsNow(st), now), isTextDisplayOnly: true }
  }).catch(($, e, next) => {
    failed(st, $, 'command.run', next.error)
    return { text: `pointsman: this command failed (${next.error.kind}${next.error.message === undefined ? '' : `: ${next.error.message}`}).`, isTextDisplayOnly: true }
  })
}
