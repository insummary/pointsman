// Edge cases found in review, each driven through the engine's own events.
import { expect, test } from 'claude-code/testing'
import { DATA, PROMPT, START, T0, drain, record, records, world } from './world.ts'

const ALL = { control_percent: 0, warm_cache: true } as const
const ORIGIN = { kind: 'composer' } as const
const PRESENTATION = { layout: 'main', columns: 100 } as never
const BUILT_IN = { plugin: 'engine', tier: 'core' } as const
const DONE = { answer: '', durationMs: 1, isAborted: false, reason: 'answer' } as const

test('a helper still running after its task closed adds to that task and opens no stray one', { options: ALL }, async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {}, text: '3 passed' }))
  await $.session.start(START)
  await $.prompt.submit({ ...PROMPT, text: 'fix the parser' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/p.go', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'go test ./...' })
  await $.turn.complete({ ...DONE, turnId: 't1' })
  // The background helper's last step arrives after the task closed.
  await drain($.turn.step({ turnId: 'h', index: 0, model: 'claude-haiku-5-5', messageCount: 1, agentId: 'late-helper' }))
  await $.turn.complete({ ...DONE, turnId: 't1b' })
  const r = record(w)
  expect(r.tasks).toHaveLength(1)
  expect(r.tasks[0]?.status).toBe('finished')
  expect(r.tasks[0]?.requests).toBe(1)
})

test('calls from a loop the mod did not see start (an engine fork) never move the task', { options: ALL }, async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {}, text: '3 passed' }))
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.tool.call({ tool: 'Edit', file_path: '/repo/a.py', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'pytest -q' })
  // A memory fork writes a file after the tests passed: the main loop's passing state stands.
  const late = await $.tool.call({ tool: 'Write', file_path: '/home/memory/notes.md', content: 'x', agentId: 'engine-fork' })
  expect(late.deny === undefined ? late.context : 'denied').toBeUndefined()
  await $.turn.complete({ ...DONE, turnId: 't' })
  expect(record(w).tasks[0]).toMatchObject({ status: 'finished', edits: 1 })
})

test('/clear starts a new record in the same chain and arm, and nothing of the old conversation leaks', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { salt: 'fixed-salt' })
  on('tool.call', () => ({ result: {}, text: 'ok' }))
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.tool.call({ tool: 'Edit', file_path: '/repo/a.py', old_string: 'a', new_string: 'b' })
  await $.turn.complete({ ...DONE, answer: 'Fixed it.', turnId: 't1' })
  await $.session.end({ reason: 'clear', sessionId: 'session-a' } as never)
  w.sessionId = 'session-b'
  await $.prompt.submit({ ...PROMPT, text: 'something else' })
  await $.turn.complete({ ...DONE, turnId: 't2' })
  const [a, b] = records(w)
  expect(b?.chain).toBe(a?.id)
  expect(b?.arm).toBe(a?.arm)
  expect(b?.id).not.toBe(a?.id)
  // The edit belonged to the cleared conversation.
  expect(b?.tasks[0]?.edits).toBe(0)
})

test('a turn that starts while the keep-warm check waits on the engine stops the ping', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't1' })
  // A task notification starts a turn with no person prompt, just as the check reads the cache.
  w.duringUsage = () => $.turn.start({ text: '', turnId: 't2' })
  await w.clock.advance(270_000)
  expect(w.forks).toEqual([])
  expect(record(w).actions.filter(a => a.action === 'keep-warm')).toEqual([])
})

test('the same keep-warm check with no turn starting does ping (the control for the test above)', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't1' })
  w.duringUsage = async () => undefined
  await w.clock.advance(270_000)
  expect(w.forks).toHaveLength(1)
})

test('a prompt typed into a running turn is never asked about and records no pause', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', {})
  on('tool.call', () => ({ result: {}, text: '5 passed' }))
  w.usage = { ...w.usage, context: { tokens: 400_000, window: 1_000_000 }, promptCache: { isWarm: true, ttl: '5m', expiresAt: T0 + 300_000, recacheTokens: 400_000 } }
  await $.session.start(START)
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'fix the parser bug' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/parser.go', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'go test ./...' })
  await $.turn.complete({ ...DONE, turnId: 't1' })
  await $.turn.start({ text: 'x', turnId: 't2' })
  const r = await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'now add a dark mode', turnId: 't2' })
  expect(r.drop).toBeUndefined()
  expect(record(w).actions).toEqual([])
})

test('a hook that fails is passed over, counted in the record and shown once', { options: ALL }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  w.usageFails = 'usage is down'
  // A prompt at the box reads the context size: that read fails, and the prompt still goes through.
  const res = await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'go on' })
  expect(res.drop).toBeUndefined()
  w.usageFails = undefined
  await $.turn.complete({ ...DONE, turnId: 't2' })
  expect(record(w).hookErrors).toBe(1)
  expect(w.logs.filter(l => l.includes('The prompt.submit hook failed'))).toHaveLength(1)
})

test('a corrupt record of this session is kept aside and a new one started', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { salt: 'fixed-salt' })
  // sha256("fixed-salt:session:session-a"), first 24 hex digits.
  const id = '9e929484cf8824d03bdce3c8'
  w.files.set(`${DATA}/sessions/${id}.json`, '{"schema":4,"id":')
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  expect([...w.files.keys()].some(k => k.startsWith(`${DATA}/sessions/${id}.json.corrupt-`))).toBe(true)
  expect(record(w).tasks).toHaveLength(1)
})

test('a keep-warm ping is priced into the task and onto its action', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(270_000)
  const r = record(w)
  // 100K cache read at Opus $0.20 + 1 output token at $20, per million.
  const cost = (100_000 * 0.2 + 1 * 20) / 1e6
  expect(Math.abs((r.tasks[0]?.modCost ?? 0) - cost) < 1e-12).toBe(true)
  expect(r.actions.find(a => a.action === 'keep-warm')?.costUsd).toBe(cost)
})

test('a record an earlier version wrote for this session is set aside, never mixed in', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { salt: 'fixed-salt' })
  const id = '9e929484cf8824d03bdce3c8'
  w.files.set(`${DATA}/sessions/${id}.json`, JSON.stringify({ schema: 3, id, arm: 'treatment', tasks: [{ n: 1 }], actions: [] }))
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  const mine = JSON.parse(w.files.get(`${DATA}/sessions/${id}.json`) ?? '{}') as { schema: number; tasks: unknown[] }
  expect(mine.schema).toBe(4)
  expect(mine.tasks).toHaveLength(1)
  expect([...w.files.keys()].some(k => k.includes('.older-'))).toBe(true)
})

test('session files past 90 days are pruned at the daily check; newer ones stay', { options: ALL }, async ($, on) => {
  const w = world(on)
  const old = `${DATA}/sessions/old.json`
  const recent = `${DATA}/sessions/recent.json`
  w.files.set(old, '{}')
  w.mtimes.set(old, T0 - 91 * 24 * 60 * 60_000)
  w.files.set(recent, '{}')
  w.mtimes.set(recent, T0 - 10 * 24 * 60 * 60_000)
  await $.session.start(START)
  expect(w.files.has(old)).toBe(false)
  expect(w.files.has(recent)).toBe(true)
})
