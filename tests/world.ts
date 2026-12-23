// The engine, as the mod's tests stand it in: hooks registered here sit beneath the mod and answer its calls.
import type { On, SessionUsage, TurnUsage } from 'claude-code'
import { expect, mock } from 'claude-code/testing'
import type { SessionRecord } from '../hooks/lib/ledger.ts'

export const T0 = Date.parse('2026-12-21T10:00:00Z')
export const DATA = '/data/pointsman'

export type World = {
  files: Map<string, string>
  /** Every path read, in order. */
  reads: string[]
  /** When each file was last written, by the test clock. */
  mtimes: Map<string, number>
  clock: ReturnType<typeof mock.clock>
  status: string[]
  logs: string[]
  toasts: string[]
  spawnedWith: Array<string | undefined>
  /** What `$.session.usage()` answers; tests change it. */
  usage: SessionUsage
  /** Answers `$.ui.ask` gives, in order; a missing one rejects, as in a -p run. */
  answers: string[]
  asked: string[]
  forks: string[]
  loads: unknown[]
  /** What the prompt box was filled with. */
  filled: string[]
  /** Helpers `$.agent.list()` reports as running. */
  running: number
  /** The chat's own log path, as `$.session.info()` gives it. */
  transcript: string
  /** Cache tokens a keep-warm fork reads. */
  forkRead: number
  settings: Record<string, unknown>
  /** The session id the engine answers; a /clear changes it. */
  sessionId: string
  /** When set, `$.session.usage()` throws this, to drive a hook into failing. */
  usageFails: string | undefined
  /** Where the session draws; empty as in a -p run. */
  surfaces: string[]
  /** Times the mod asked for its drawings again. */
  redraws: number
  /** Panes the mod closed. */
  closed: string[]
  /** Run once inside the next usage read, then cleared: lets a test start a turn while a timer's check waits on the engine. */
  duringUsage: (() => Promise<unknown>) | undefined
  /** Calls that could carry data off the machine (web, programs, MCP, model calls other than keep warm). Must stay empty. */
  outbound: string[]
}

/**
 * Every engine call through which a plugin could send something off the machine, other than the keep-warm fork.
 * The plugin promises to use none of them; the world traps each one, so a test that reaches one fails.
 */
export const OUTBOUND_EVENTS = [
  'http.fetch', 'process.run', 'process.spawn', 'process.open', 'mcp.call', 'mcp.connect', 'model.complete', 'model.classify',
] as const

export function world(on: On, sessionId = 'session-a', store: Record<string, unknown> = {}): World {
  const w: World = {
    files: new Map(), reads: [], mtimes: new Map(), clock: mock.clock(on, { now: T0 }), status: [], logs: [], toasts: [], spawnedWith: [],
    usage: { startedAt: T0, context: { tokens: 30_000, window: 1_000_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '5m', expiresAt: T0 + 300_000, recacheTokens: 30_000 } },
    answers: [], asked: [], forks: [], loads: [], filled: [], running: 0, transcript: '/cfg/projects/-repo/session-a.jsonl', settings: {}, forkRead: 100_000,
    sessionId, usageFails: undefined, surfaces: [], redraws: 0, closed: [], duringUsage: undefined, outbound: [],
  }
  const trap = (name: string): never => {
    w.outbound.push(name)
    throw new Error(`pointsman promised never to call ${name}`)
  }
  for (const name of OUTBOUND_EVENTS) {
    // process.spawn streams, so its hook is a generator; it throws before yielding anything.
    if (name === 'process.spawn') on(name, async function* () { yield* []; return trap(name) })
    else on(name, () => trap(name))
  }
  mock.store(on, store)
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', async () => {
    if (w.usageFails !== undefined) throw new Error(w.usageFails)
    const during = w.duringUsage
    w.duringUsage = undefined
    if (during !== undefined) await during()
    return { value: w.usage }
  })
  on('session.surfaces', () => ({ value: w.surfaces as never }))
  on('ui.invalidate', () => {
    w.redraws += 1
    return { value: undefined }
  })
  on('session.redact', (_, e) => ({ value: e.text }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', (_, e) => {
    w.closed.push(e.id)
    return { value: undefined }
  })
  on('model.fork', (_, e) => {
    w.forks.push(e.prompt)
    return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: w.forkRead, cache_creation_input_tokens: 0 } } }
  })
  on('session.load', (_, e) => {
    // A test hook can only veto a load (the id is core's alone), so the swap is recorded and refused here.
    w.loads.push(e)
    return { skip: 'test engine: no session to swap to' }
  })
  on('prompt.fill', (_, e) => {
    w.filled.push(e.text)
    return { isFilled: true }
  })
  on('agent.list', () => ({ value: Array.from({ length: w.running }, (_, i) => ({ id: `r${i}`, status: 'running' })) as never }))
  on('session.info', () => ({ value: { transcriptPath: w.transcript } as never }))
  on('agent.report', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId ?? 'turn' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('session.id', () => ({ value: w.sessionId }))
  on('session.version', () => ({ value: { version: '2.1.353' } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('fs.exists', (_, e) => ({ value: w.files.has(e.path) || [...w.files.keys()].some(k => k.startsWith(`${e.path}/`)) }))
  on('fs.read', (_, e) => {
    w.reads.push(e.path)
    const text = w.files.get(e.path)
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: e.offset === undefined && e.length === undefined ? text : text.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? text.length)) }
  })
  on('fs.write', (_, e) => {
    w.files.set(e.path, e.text)
    w.mtimes.set(e.path, w.clock.now())
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    const text = w.files.get(e.from)
    if (text === undefined) throw new Error(`ENOENT ${e.from}`)
    w.files.delete(e.from)
    w.files.set(e.to, text)
    w.mtimes.set(e.to, w.mtimes.get(e.from) ?? w.clock.now())
    w.mtimes.delete(e.from)
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    w.files.delete(e.path)
    return { value: undefined }
  })
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: (w.files.get(e.path) ?? '').length, mtimeMs: w.mtimes.get(e.path) ?? w.clock.now() } as never }))
  // One level, as the engine lists: files as they are, and a folder once for everything under it.
  on('fs.list', (_, e) => {
    const out = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
    for (const [k, v] of w.files) {
      if (!k.startsWith(`${e.path}/`)) continue
      const [name = '', ...deeper] = k.slice(e.path.length + 1).split('/')
      out.set(name, deeper.length > 0 ? { name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false } : { name, kind: 'file', size: v.length, mtimeMs: w.mtimes.get(k) ?? w.clock.now(), isLink: false })
    }
    return { value: [...out.values()] }
  })
  on('ui.status', (_, e) => {
    w.status.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('settings.read', () => ({ value: w.settings }))
  on('agent.offer', () => ({ isOffered: true }))
  on('agent.spawn', (_, e) => {
    w.spawnedWith.push(e.model)
    return { model: e.model ?? e.parentModel, agentId: `agent-${w.spawnedWith.length}` }
  })
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: usageOf(e.model) }
  })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  return w
}

/** 50K uncached input tokens a request. */
export function usageOf(model: string): TurnUsage {
  return { model: model === 'haiku' ? 'claude-haiku-5-5' : model, input_tokens: 50_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
}

export function record(w: World): SessionRecord {
  expect(w.outbound).toEqual([])
  const files = [...w.files.entries()].filter(([k]) => k.startsWith(`${DATA}/sessions/`) && k.endsWith('.json'))
  expect(files).toHaveLength(1)
  const first = files[0]
  if (first === undefined) throw new Error('no session file')
  return JSON.parse(first[1]) as SessionRecord
}

export const OFFER_EXPLORE = { agent: 'Explore', description: 'search', source: 'built-in', provider: { plugin: 'engine', tier: 'core' } } as const
export const SPAWN = {
  tool_use_id: 'toolu_1', prompt: 'Find where the price table is defined.', description: 'find prices', subagentType: 'Explore',
  provider: { plugin: 'engine', tier: 'core' }, parentModel: 'claude-opus-5-5', background: false, fork: false,
} as const
export const START = { cwd: '/repo', surface: null, isInteractive: false } as const
export const PROMPT = { text: 'fix the failing test', wait: false, origin: { kind: 'sdk' } } as const

export async function drain<C, R>(s: AsyncGenerator<C, R> & { result: Promise<R> }): Promise<R> {
  for await (const _ of s) void _
  return s.result
}

/** Every session record written so far, oldest first. */
export function records(w: World): SessionRecord[] {
  expect(w.outbound).toEqual([])
  return [...w.files.entries()]
    .filter(([k]) => k.startsWith(`${DATA}/sessions/`) && k.endsWith('.json'))
    .map(([, v]) => JSON.parse(v) as SessionRecord)
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
}

const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`

/** One chat's log as Claude Code writes it: a title, then prompts and requests at the given minutes before T0. */
export function chatLog(title: string, rows: ReadonlyArray<{ min: number; ask?: string; read?: number; write?: number; tool?: string; file?: string; model?: string }>): string {
  let n = 0
  return line({ type: 'ai-title', aiTitle: title, sessionId: 'x' }) + rows.map(r => {
    const timestamp = new Date(T0 - r.min * 60_000).toISOString()
    if (r.ask !== undefined) return line({ type: 'user', timestamp, origin: { kind: 'human' }, message: { content: r.ask } })
    n += 1
    return line({
      type: 'assistant', timestamp, cwd: '/home/me/shop', requestId: `${title}-${n}`,
      message: {
        id: `m${n}`, model: r.model ?? 'claude-opus-5-6',
        usage: { input_tokens: 0, output_tokens: 100, cache_read_input_tokens: r.read ?? 0, cache_creation_input_tokens: r.write ?? 0 },
        content: r.tool === undefined ? [{ type: 'text', text: 'ok' }] : [{ type: 'tool_use', name: r.tool, input: { file_path: r.file ?? '' } }],
      },
    })
  }).join('')
}
