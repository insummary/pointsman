// Each feature driven through the engine's own events (tests/world.ts stands in for the engine).
import type { On } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'
import { DATA, PROMPT, START, T0, chatLog, drain, record, world, type World } from './world.ts'

const ALL = { control_percent: 0, warm_cache: true } as const
const ORIGIN = { kind: 'composer' } as const
const PRESENTATION = { layout: 'main', columns: 100 } as never
const BUILT_IN = { plugin: 'engine', tier: 'core' } as const
const DONE = { answer: '', durationMs: 1, isAborted: false, reason: 'answer' } as const

/** The engine's answers to tool calls: Bash as the test sets it, `$.ui.ask` from `w.answers`. */
function tools(on: On, w: World, bash: (command: string) => { ok: boolean; text: string } = () => ({ ok: true, text: 'ok' })): void {
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      const q = e.questions[0]?.question ?? ''
      w.asked.push(q)
      const a = w.answers.shift()
      if (a === undefined) throw new Error('no one to ask')
      return { result: { questions: e.questions, answers: { [q]: a } } }
    }
    if (e.tool === 'Bash') {
      const r = bash(e.command)
      return r.ok ? { result: { stdout: r.text, stderr: '' }, text: r.text } : { isError: true as const, result: 'Exit code 1', text: r.text }
    }
    return { result: {}, text: 'ok' }
  })
}

const offer = (agent: string) => ({ agent, description: agent, source: 'built-in', provider: BUILT_IN }) as never
const spawn = (n: number, o: Record<string, unknown> = {}) => ({
  tool_use_id: `t${n}`, prompt: 'Fix it.', description: `part ${n}`, subagentType: 'general-purpose', provider: BUILT_IN,
  parentModel: 'claude-opus-5-5', background: false, fork: false, ...o,
}) as never
const reading = (pct: number) => ({
  context: { window: 200000 } as never,
  rateLimits: [{ kind: 'five_hour', percentUsed: pct, resetsAt: '2026-12-21T14:00:00Z' }],
  changed: ['rateLimits' as const],
})
const big = (w: World, tokens: number, isWarm: boolean) => ({ ...w.usage, context: { tokens, window: 1_000_000 }, promptCache: { isWarm, ttl: '5m' as const, expiresAt: T0 + 300_000, recacheTokens: tokens } })

// ---------------------------------------------------------------- Helper Guard

test('helper guard on a plan: helpers running the 5-hour limit out bring one question, and the answer holds for the next helpers', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.answers = ['Use a cheaper model']
  w.running = 3
  await $.session.start(START)
  await $.agent.offer(offer('my-reviewer'))
  await $.prompt.submit(PROMPT)
  await $.session.measure(reading(40))
  await w.clock.advance(20 * 60_000)
  // Only helpers have spent lately.
  await drain($.turn.step({ turnId: 'h', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId: 'h1' }))
  await $.session.measure(reading(70))
  await $.agent.spawn(spawn(1, { subagentType: 'my-reviewer' }))
  await $.agent.spawn(spawn(2, { subagentType: 'my-reviewer' }))
  expect(w.asked).toHaveLength(1)
  expect(w.asked[0]).toContain('3 helpers are at work. At this pace your 5-hour limit runs out')
  expect(w.spawnedWith).toEqual(['sonnet', 'sonnet'])
  await $.turn.complete({ ...DONE, turnId: 't' })
  expect(record(w).actions.filter(a => a.action === 'helper-guard').map(a => a.what)).toEqual(['you chose: sonnet'])
})

test('helper guard: "Stop new helpers" refuses the helper and tells Claude to do the work itself', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.answers = ['Stop new helpers']
  w.running = 2
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.session.measure(reading(40))
  await w.clock.advance(20 * 60_000)
  await drain($.turn.step({ turnId: 'h', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId: 'h1' }))
  await $.session.measure(reading(70))
  const first = await $.agent.spawn(spawn(1))
  const second = await $.agent.spawn(spawn(2))
  expect(first.deny).toContain('Do this work yourself')
  expect(second.deny).toContain('Do this work yourself')
  expect(w.asked).toHaveLength(1)
  expect(w.spawnedWith).toEqual([])
})

test('helper guard: nobody answers, so helpers go on', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.running = 2
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.session.measure(reading(40))
  await w.clock.advance(20 * 60_000)
  await drain($.turn.step({ turnId: 'h', index: 0, model: 'claude-opus-5-5', messageCount: 1, agentId: 'h1' }))
  await $.session.measure(reading(70))
  expect((await $.agent.spawn(spawn(1))).deny).toBeUndefined()
  await $.turn.complete({ ...DONE, turnId: 't' })
  expect(record(w).actions.filter(a => a.action === 'helper-guard').map(a => a.why)).toEqual(['no-answer'])
})

test('helper guard paying per token: the 10th helper of a turn asks once, and the next turn starts counting again', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.answers = ['Stop new helpers']
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.start({ text: '', turnId: 't1' })
  const denied: boolean[] = []
  for (let i = 1; i <= 11; i++) denied.push((await $.agent.spawn(spawn(i))).deny !== undefined)
  expect(denied).toEqual([...Array(9).fill(false), true, true])
  expect(w.asked).toHaveLength(1)
  await $.turn.complete({ ...DONE, turnId: 't1' })
  await $.turn.start({ text: '', turnId: 't2' })
  expect((await $.agent.spawn(spawn(12))).deny).toBeUndefined()
})

test('helper guard switched off never asks', { options: { control_percent: 0, helper_guard: false } }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  for (let i = 1; i <= 12; i++) expect((await $.agent.spawn(spawn(i))).deny).toBeUndefined()
  expect(w.asked).toEqual([])
})

// ---------------------------------------------------------------- Fresh chat

test('fresh chat: new work in a 400K chat is asked about once; "Start fresh" opens a clean chat with the note and the prompt in the box', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w, () => ({ ok: true, text: '5 passed' }))
  w.answers = ['Start fresh']
  w.usage = big(w, 400_000, true)
  await $.session.start(START)
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'fix the parser bug' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/parser.go', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'go test ./...' })
  await $.turn.complete({ ...DONE, answer: 'Fixed. We chose the simple grammar.', turnId: 't1' })
  const res = await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'now add a dark mode to the settings page' })
  expect(w.asked[0]).toContain('This looks like new work, and this chat is already 400K tokens')
  expect(res.drop).toContain('starting a fresh chat')
  // The swap waits until the hook has returned.
  expect(w.loads).toEqual([])
  await w.clock.settle()
  const load = w.loads[0] as { messages: Array<{ text: string }> }
  expect(load.messages[0]?.text).toContain('Files edited: /repo/parser.go')
  expect(load.messages[0]?.text).toContain('`go test ./...` passed')
  expect(load.messages[0]?.text).toContain('- fix the parser bug')
  expect(load.messages[0]?.text).toContain('We chose the simple grammar.')
  expect(w.filled).toEqual(['now add a dark mode to the settings page'])
  const a = record(w).actions.find(x => x.action === 'fresh-chat')
  expect(a?.why).toBe('acted')
  // Continue 10 x 400K x $0.2/M = 0.80 against about 38K written once and read 10 times, about 0.27.
  expect((a?.saved ?? 0) > 0.5 && (a?.saved ?? 0) < 0.55).toBe(true)
})

test('fresh chat works with no tests or commits: "next chapter" in a big writing chat is offered, "Continue here" goes on', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.answers = ['Continue here']
  w.usage = big(w, 400_000, true)
  await $.session.start(START)
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'write chapter 3' })
  await $.turn.complete({ ...DONE, answer: 'Chapter 3 is done.', turnId: 't1' })
  const res = await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'write the next chapter' })
  expect(w.asked).toHaveLength(1)
  expect(res.drop).toBeUndefined()
  // Going on with the same work is not asked about.
  await $.turn.complete({ ...DONE, turnId: 't2' })
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'make it shorter' })
  expect(w.asked).toHaveLength(1)
  await $.turn.complete({ ...DONE, turnId: 't3' })
  expect(record(w).actions.filter(a => a.action === 'fresh-chat').map(a => a.why)).toEqual(['declined'])
  expect(w.loads).toEqual([])
})

test('fresh chat: a big chat that has gone cold is offered on return', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.answers = ['Start fresh']
  await $.session.start(START)
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'start' })
  await $.turn.complete({ ...DONE, turnId: 't1' })
  w.usage = big(w, 200_000, false)
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'go on' })
  expect(w.asked[0]).toContain('This 200K tokens chat has gone cold')
  expect(record(w).tasks[0]).toMatchObject({ status: 'handed-off', closeReason: 'fresh start' })
})

test('fresh chat: the same work is asked about at 300K, not again until it has grown by 300K more', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.answers = ['Continue here', 'Continue here', 'Start fresh']
  const say = async (tokens: number, turnId: string) => {
    w.usage = big(w, tokens, true)
    const res = await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'make it shorter' })
    if (res.drop === undefined) await $.turn.complete({ ...DONE, turnId })
    return res
  }
  await $.session.start(START)
  await say(50_000, 't1')
  await say(299_000, 't2')
  expect(w.asked).toEqual([])
  await say(310_000, 't3')
  expect(w.asked).toHaveLength(1)
  expect(w.asked[0]).toContain('This chat is now 310K tokens')
  await say(360_000, 't4')
  expect(w.asked).toHaveLength(1)
  // Compacted, then grown back: asked again.
  await say(60_000, 't5')
  await say(305_000, 't6')
  expect(w.asked).toHaveLength(2)
  expect((await say(610_000, 't7')).drop).toContain('starting a fresh chat')
  expect(record(w).actions.filter(a => a.action === 'big-chat').map(a => a.why)).toEqual(['declined', 'declined', 'acted'])
})

test('fresh chat never asks about a prompt nobody typed (-p, SDK)', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  w.usage = big(w, 200_000, false)
  await $.session.start(START)
  expect((await $.prompt.submit(PROMPT)).drop).toBeUndefined()
  expect(w.asked).toEqual([])
})

test('/pointsman fresh starts a clean chat at any time', { options: ALL }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  const run = () => $.command.run({ command: 'pointsman', args: 'fresh', origin: ORIGIN, presentation: PRESENTATION })
  expect((await run()).text).toContain('Nothing to hand over yet')
  await $.prompt.submit({ ...PROMPT, origin: ORIGIN, text: 'plan the launch' })
  await $.turn.complete({ ...DONE, answer: 'Next step: book the venue.', turnId: 't1' })
  await run()
  await w.clock.settle()
  expect((w.loads[0] as { messages: Array<{ text: string }> }).messages[0]?.text).toContain('Next step: book the venue.')
})

// ---------------------------------------------------------------- Warm cache

test('keep warm: just before the cache expires, a likely return gets one ping through a fork of the conversation', { options: ALL }, async ($, on) => {
  // 25 past pauses of 6 minutes: whoever is still away at 4.5 minutes is back after the cache would have expired.
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  expect(w.forks).toEqual([])
  await w.clock.advance(270_000)
  expect(w.forks).toHaveLength(1)
  expect(record(w).actions.filter(a => a.action === 'keep-warm')).toEqual([expect.objectContaining({ applied: true })])
})

test('keep warm on a 1-hour cache: the ping goes at 50 minutes, before Claude Code compacts an idle chat at 54', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(90 * 60_000) })
  w.usage = { ...w.usage, context: { tokens: 250_000, window: 1_000_000 }, promptCache: { isWarm: true, ttl: '1h', expiresAt: T0 + 3_600_000, recacheTokens: 250_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(49 * 60_000)
  expect(w.forks).toEqual([])
  await w.clock.advance(60_000)
  expect(w.forks).toHaveLength(1)
})

test('keep warm: someone who always returns before the cache expires gets no ping', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(55 * 60_000) })
  w.usage = { ...w.usage, context: { tokens: 250_000, window: 1_000_000 }, promptCache: { isWarm: true, ttl: '1h', expiresAt: T0 + 3_600_000, recacheTokens: 250_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(59 * 60_000)
  expect(w.forks).toEqual([])
})

test('keep warm: a ping that read nothing from the cache turns keep warm off for the session', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  w.forkRead = 0
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.advance(270_000)
  expect(w.forks).toHaveLength(1)
  expect(w.logs.some(l => l.includes('did not read the cache'))).toBe(true)
  // The next turn's requests move the cache's expiry on, as in a real session.
  await $.prompt.submit({ ...PROMPT, text: 'go on' })
  w.usage = { ...w.usage, promptCache: { isWarm: true, ttl: '5m', expiresAt: T0 + 570_000, recacheTokens: 100_000 } }
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.advance(270_000)
  expect(w.forks).toHaveLength(1)
})

test('keep warm on a plan: it pings, and coming back to a warm chat is counted as saved', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: '2026-12-21T14:00:00Z' }] as never }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(270_000)
  expect(w.forks).toHaveLength(1)
  // Back after 5.5 minutes, past the 5 the cache would have lasted alone.
  w.usage = { ...w.usage, promptCache: { isWarm: true, ttl: '5m', expiresAt: T0 + 570_000, recacheTokens: 100_000 } }
  await w.clock.advance(60_000)
  await $.prompt.submit({ ...PROMPT, text: 'go on' })
  await $.turn.complete({ ...DONE, turnId: 't2' })
  const back = record(w).actions.filter(a => a.action === 'keep-warm' && a.saved !== undefined)
  expect(back).toHaveLength(1)
  // 100K x (1.25 x $4 - $0.20) a million = $0.48.
  expect(Math.abs((back[0]?.saved ?? 0) - 0.48) < 1e-9).toBe(true)
})

test('keep warm on a plan stops when the limit is nearly used, and never runs switched off', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 85, resetsAt: '2026-12-21T14:00:00Z' }] as never }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(270_000)
  expect(w.forks).toEqual([])
})

test('warm cache switched off never pings', { options: { control_percent: 0, warm_cache: false } }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(270_000)
  expect(w.forks).toEqual([])
})

test('warm cache is off by default: with no setting, a chat that would get a ping gets none', { options: { control_percent: 0 } }, async ($, on) => {
  // The same chat as the test above; only warm_cache is left unset.
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(270_000)
  expect(w.forks).toEqual([])
})

test('warm cache switched on pings the same chat (the control for the two tests above)', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
  w.usage = { ...w.usage, context: { tokens: 100_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  await w.clock.advance(270_000)
  expect(w.forks).toHaveLength(1)
})

const CACHE_ROW = { key: 'promptCacheTtl', label: 'Prompt cache lifetime', kind: 'choice', value: '5m', options: ['5m', '1h'], provider: BUILT_IN, isLocked: false }

test('1-hour cache: an API-key person whose pauses fit is asked once; Yes sets the 1-hour cache through /config', { options: ALL }, async ($, on) => {
  const store: Record<string, unknown> = { gaps: [...Array(38).fill(20_000), 600_000, 600_000] }
  const w = world(on, 'session-a', store)
  tools(on, w)
  const set: unknown[] = []
  on('config.list', () => ({ value: [CACHE_ROW] as never }))
  on('config.set', (_, e) => {
    set.push(e.value)
    return { value: e.value }
  })
  w.answers = ['Yes']
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  // The question comes after the turn's hooks return, never inside them.
  expect(w.asked).toEqual([])
  await w.clock.settle()
  expect(w.asked).toHaveLength(1)
  expect(set).toEqual(['1h'])
  expect(w.toasts.at(-1)).toBe('The 1-hour main cache is on from your next session.')
  expect(record(w).actions.filter(a => a.action === 'hour-cache').map(a => a.why)).toEqual(['threshold', 'acted'])
  // Answered once: never asked again.
  await $.prompt.submit({ ...PROMPT, text: 'next' })
  await w.clock.advance(2 * 24 * 60 * 60_000)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.settle()
  expect(w.asked).toHaveLength(1)
})

for (const [name, options, asks] of [
  ['on by default, with keep warm off', { control_percent: 0 }, 1],
  ['switched off alone, with keep warm on', { control_percent: 0, warm_cache: true, hour_cache: false }, 0],
] as const) {
  test(`1-hour cache has its own setting: ${name}`, { options }, async ($, on) => {
    const w = world(on, 'session-a', { gaps: [...Array(38).fill(20_000), 600_000, 600_000] })
    tools(on, w)
    on('config.list', () => ({ value: [CACHE_ROW] as never }))
    on('config.set', (_, e) => ({ value: e.value }))
    w.answers = ['No']
    await $.session.start(START)
    await $.prompt.submit(PROMPT)
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
    await w.clock.settle()
    expect(w.asked).toHaveLength(asks)
    expect(w.forks).toEqual([])
  })
}

test('1-hour cache where /config has no such row: the person is told the exact setting to add', { options: ALL }, async ($, on) => {
  const w = world(on, 'session-a', { gaps: [...Array(38).fill(20_000), 600_000, 600_000] })
  tools(on, w)
  on('config.list', () => ({ value: [] }))
  w.answers = ['Yes']
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await w.clock.settle()
  expect(w.toasts.at(-1)).toContain('Add "promptCacheTtl": "1h" to ~/.claude/settings.json')
})

test('1-hour cache leaves subscribers alone (plan windows reported)', { options: ALL }, async ($, on) => {
  const store: Record<string, unknown> = { gaps: [...Array(38).fill(20_000), 600_000, 600_000] }
  const w = world(on, 'session-a', store)
  w.usage = { ...w.usage, rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: '2026-12-21T14:00:00Z' }] as never }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await w.clock.settle()
  expect(record(w).actions.filter(a => a.action === 'hour-cache')).toEqual([])
  expect(w.toasts).toEqual([])
})

// ---------------------------------------------------------------- Cheaper helpers

test('cheaper helpers: a Sonnet helper that fails its own test asks for a redo; after two failures that type stays on the parent, and a week later it is tried again', { options: ALL }, async ($, on) => {
  const w = world(on)
  let failing = true
  tools(on, w, () => (failing ? { ok: false, text: '2 failed' } : { ok: true, text: '5 passed' }))
  await $.session.start(START)
  await $.agent.offer(offer('general-purpose'))
  await $.prompt.submit(PROMPT)
  const run = async (n: number) => {
    const s = await $.agent.spawn(spawn(n))
    await $.tool.call({ tool: 'Bash', command: 'pytest -q', agentId: s.agentId })
    return $.agent.report({ agentId: s.agentId ?? '', subagentType: 'general-purpose', provider: BUILT_IN, status: 'completed', text: 'Fixed.' })
  }
  expect((await run(1)).text).toContain('pass model "opus"')
  failing = false
  expect((await run(2)).text).toBe('Fixed.')
  failing = true
  await run(3)
  await run(4)
  expect(w.spawnedWith).toEqual(['sonnet', 'sonnet', 'sonnet', undefined])
  await w.clock.advance(7 * 24 * 60 * 60_000 + 1)
  await run(5)
  expect(w.spawnedWith.at(-1)).toBe('sonnet')
})

test('comparison chats: nothing is moved, asked or learned, and what would have happened is noted', { options: { control_percent: 50 } }, async ($, on) => {
  // With this salt, session-g draws 7 of 100: comparison group.
  const w = world(on, 'session-g', { salt: 'fixed-salt' })
  tools(on, w, () => ({ ok: false, text: '2 failed' }))
  w.usage = big(w, 200_000, false)
  await $.session.start(START)
  await $.agent.offer(offer('general-purpose'))
  expect((await $.prompt.submit({ ...PROMPT, origin: ORIGIN })).drop).toBeUndefined()
  const s = await $.agent.spawn(spawn(1))
  await $.tool.call({ tool: 'Bash', command: 'pytest -q', agentId: s.agentId })
  const rep = await $.agent.report({ agentId: s.agentId ?? '', subagentType: 'general-purpose', provider: BUILT_IN, status: 'completed', text: 'Fixed.' })
  expect(rep.text).toBe('Fixed.')
  expect(w.spawnedWith).toEqual([undefined])
  expect(w.asked).toEqual([])
  await $.turn.complete({ ...DONE, turnId: 't' })
  expect(record(w).actions.map(a => `${a.action} ${a.why}`)).toEqual(['cold-return control', 'cheaper-helpers control'])
})

// ---------------------------------------------------------------- Chat report

const LOGS = '/cfg/projects/-home-me-shop'

/** Two chats: a coding one that grew to 400K with an Opus helper, and a small writing one. */
function logs(w: World): void {
  w.files.set(`${LOGS}/aaa.jsonl`, chatLog('Build the checkout page', [
    { min: 100, ask: 'add a checkout page' }, { min: 99, read: 400_000, tool: 'Edit', file: '/home/me/shop/pay.ts' },
    { min: 90, ask: 'now make it faster' }, { min: 89, read: 400_000 }, { min: 88, read: 400_000 },
  ]))
  w.files.set(`${LOGS}/aaa/subagents/agent-1.jsonl`, chatLog('', [{ min: 98, read: 100_000, write: 200_000, tool: 'Read' }]))
  w.files.set(`${LOGS}/bbb.jsonl`, chatLog('Write the launch email', [{ min: 50, ask: 'write an email' }, { min: 49, read: 20_000, tool: 'Write', file: '/home/me/mail.md' }]))
  for (const k of w.files.keys()) w.mtimes.set(k, T0)
  // Older than 30 days: never read.
  w.files.set(`${LOGS}/old.jsonl`, chatLog('Ancient', [{ min: 60 * 24 * 40, read: 900_000 }]))
  w.mtimes.set(`${LOGS}/old.jsonl`, T0 - 40 * 24 * 60 * 60_000)
}

const report = async ($: Engine, w: World, args: string, kind = 'sdk') => {
  const run = $.command.run({ command: 'pointsman', args, origin: { kind } as never, presentation: PRESENTATION })
  await w.clock.settle()
  return run
}

test('chat report: what you were up to, biggest chats first, where each leaked and what to do next time', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  const r = await report($, w, 'report')
  expect(r.text).toMatch(/^You could have saved up to \d+% in the last 30 days\./)
  expect(r.text).toContain('2 chats.')
  expect(r.text).toMatch(/1 +\d+% +Build the checkout page +shop +code +1 +400K/)
  expect(r.text).toMatch(/2 +[\d.]+% +Write the launch email/)
  expect(r.text).toMatch(/BY PROJECT\n +shop +2 chats +100%/)
  expect(r.text).toContain('Changing code')
  expect(r.text).toContain('Writing documents')
  expect(r.text).toContain('Expensive helpers')
  expect(r.text).toContain('Cheaper helpers')
  expect(r.text).not.toContain('Ancient')
  expect(r.text).toContain('Not enough data to prove a saving yet')
  // What is kept between readings: titles and numbers, no prompt.
  const kept = w.files.get(`${DATA}/history.json`) ?? ''
  expect(kept).toContain('Build the checkout page')
  expect(kept).not.toContain('add a checkout page')
})

test('chat report: one chat opens as its prompts in order, with cost and helpers', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  const r = await report($, w, 'report 1')
  expect(r.text).toMatch(/^Build the checkout page\n/)
  expect(r.text).toMatch(/add a checkout page, 1 helper started/)
  expect((r.text ?? '').indexOf('add a checkout page') < (r.text ?? '').indexOf('now make it faster')).toBe(true)
  expect((await report($, w, 'report 9')).text).toBe('No chat 9 in the report.')
})

test('chat report: dollars only for a person paying per token, never before that is known', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  expect((await report($, w, 'report')).text).not.toContain('List price: $')
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ ...DONE, turnId: 't' })
  expect((await report($, w, 'report')).text).toContain('List price: $')
  w.usage = { ...w.usage, rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: '2026-12-21T14:00:00Z' }] as never }
  await $.turn.complete({ ...DONE, turnId: 't2' })
  expect((await report($, w, 'report')).text).not.toContain('List price: $')
})

test('chat report: ends with the offer of Pointsman for teams, its one link shown and never opened', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  const text = (await report($, w, 'report')).text ?? ''
  expect(text.trimEnd().endsWith('Start with a free audit of your team’s Claude Code logs at pointsman.ai (https://pointsman.ai/?utm_source=pointsman-plugin&utm_medium=report&utm_content=none)')).toBe(true)
  expect(text.match(/https?:\/\//g)?.length).toBe(1)
})

test('chat report: with no logs it says so', { options: ALL }, async ($, on) => {
  const w = world(on)
  w.files.set(`${LOGS}/empty.jsonl`, '')
  await $.session.start(START)
  expect((await report($, w, 'report')).text).toContain('No chats found in the last 30 days.')
})

test('chat report: a file that has not changed is not read twice', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  await report($, w, 'report')
  const read = () => w.reads.filter(p => p.startsWith(LOGS)).length
  const first = read()
  await w.clock.advance(10 * 60_000)
  await report($, w, 'report')
  expect(first > 0).toBe(true)
  expect(read()).toBe(first)
})

test('chat report: the pane draws it, and pressing a chat opens that chat', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  const r = await report($, w, 'report', 'composer')
  expect(r.text).toMatch(/^You could have saved up to/)
  expect(r.text).not.toContain('YOUR BIGGEST CHATS')
  const ui = await $.ui.mount({
    plugin: 'pointsman', component: 'Pane', requestId: 'pointsman-report', surface: 'terminal',
    props: { title: 'Your 30 days', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  } as never)
  expect(await ui.find({ type: 'Text', text: /^You could have saved up to/ })).toBeDefined()
  // The one link, drawn for the person to click; the plugin never opens it.
  const link = await ui.find({ type: 'Link' } as never) as { props?: { href?: string } } | undefined
  expect(link?.props?.href).toBe('https://pointsman.ai/?utm_source=pointsman-plugin&utm_medium=report&utm_content=none')
  // Never stuck on screen: a button closes it, and so does going on with the work.
  expect(w.closed).toEqual([])
  await ui.press({ key: 'close' })
  expect(w.closed).toEqual(['pointsman-report'])
  await $.prompt.submit(PROMPT)
  expect(w.closed).toEqual(['pointsman-report', 'pointsman-report'])
  // Every section is one key away, never below the edge.
  await ui.press({ key: 'tab-2' })
  expect(await ui.find({ type: 'Text', text: /^By project/ })).toBeDefined()
  await ui.press({ key: 'tab-3' })
  expect(await ui.find({ type: 'Text', text: /^What Pointsman did/ })).toBeDefined()
  await ui.press({ key: 'tab-1' })
  await ui.press({ key: `${LOGS}/aaa` })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /\[1 helper\] add a checkout page/ })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find({ type: 'Text', text: /^You could have saved up to/ })).toBeDefined()
  await ui.unmount()
})

test('first start: one line with the saving found, and nothing in a -p run', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start({ ...START, isInteractive: true } as never)
  await w.clock.settle()
  expect(w.logs.filter(l => l.includes('See where: /pointsman report'))).toHaveLength(1)
  // A second chat the same day says nothing.
  await $.session.end({ reason: 'other', sessionId: 'session-a' } as never)
  await $.session.start({ ...START, isInteractive: true } as never)
  await w.clock.settle()
  expect(w.logs.filter(l => l.includes('See where: /pointsman report'))).toHaveLength(1)
})

test('a -p run never reads the logs by itself', { options: ALL }, async ($, on) => {
  const w = world(on)
  logs(w)
  await $.session.start(START)
  await w.clock.settle()
  expect(w.logs).toEqual([])
  expect(w.files.has(`${DATA}/history.json`)).toBe(false)
})

test('the live pane shows the open task and its helpers', { options: ALL }, async ($, on) => {
  const w = world(on)
  tools(on, w)
  await $.session.start(START)
  await $.agent.offer(offer('Explore'))
  await $.prompt.submit(PROMPT)
  await drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1 }))
  await $.agent.spawn(spawn(1, { subagentType: 'Explore' }))
  await $.turn.complete({ ...DONE, turnId: 't' })
  const ui = await $.ui.mount({
    plugin: 'pointsman', component: 'Pane', requestId: 'pointsman', surface: 'terminal',
    props: { title: 'pointsman', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
  } as never)
  expect((await ui.find({ type: 'Text', text: /^Task 1: \$0\.20 list price/ }))?.text).toContain('open')
  expect(await ui.find({ type: 'Text', text: /^cheaper helpers: Explore to haiku/ })).toBeDefined()
  await ui.unmount()
})
