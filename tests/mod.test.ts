// The mod driven through the engine's own events (tests/world.ts stands in for the engine).
import { expect, test } from 'claude-code/testing'
import { T0, DATA, world, usageOf, record, OFFER_EXPLORE, SPAWN, START, PROMPT, drain } from './world.ts'

test('treatment: an Explore helper goes to Haiku and is priced as Haiku', { options: { control_percent: 0 } }, async ($, on) => {
  // control_percent 0 puts every session in treatment.
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await drain($.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 }))
  await $.agent.offer(OFFER_EXPLORE)
  const res = await $.agent.spawn(SPAWN)
  expect(w.spawnedWith).toEqual(['haiku'])
  expect(res.model).toBe('haiku')
  await drain($.turn.step({ turnId: 't2', index: 0, model: 'haiku', messageCount: 1, agentId: 'agent-1' }))
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const r = record(w)
  expect(r.arm).toBe('treatment')
  const task = r.tasks[0]
  expect(task?.helpers[0]).toMatchObject({ agentType: 'Explore', chosen: 'haiku', applied: true, resolved: 'haiku', ranOn: 'claude-haiku-5-5', requests: 1 })
  // 50K input tokens each: Opus 50K x $4 = $0.20, Haiku 50K x $0.10 = $0.005.
  expect(Math.abs((task?.cost ?? 0) - 0.205) < 1e-9).toBe(true)
  expect(Math.abs((task?.helperCost ?? 0) - 0.005) < 1e-9).toBe(true)
  expect(r.actions).toEqual([expect.objectContaining({ action: 'cheaper-helpers', applied: true, why: 'acted' })])
  // No brief text, and the engine's agent id (which names the transcript file) only as a salted hash.
  expect(JSON.stringify(r)).not.toContain('price table')
  expect(JSON.stringify(r)).not.toContain('agent-1')
  expect(task?.helpers[0]?.agentKey).toMatch(/^[0-9a-f]{16}$/)
  expect(w.status.at(-1)).toMatch(/task \$0\.2[01] list/)
})

test('control: with a fixed salt, a session drawn into control leaves the helper alone and logs shadow', { options: { control_percent: 50 } }, async ($, on) => {
  // sha256("fixed-salt:arm:session-0") gives draw 11, below 50: control. Worked out with Python's hashlib.
  const w = world(on, 'session-0', { salt: 'fixed-salt' })
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.agent.offer(OFFER_EXPLORE)
  await $.agent.spawn(SPAWN)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const r = record(w)
  expect(r.arm).toBe('control')
  expect(w.spawnedWith).toEqual([undefined])
  expect(r.tasks[0]?.helpers[0]).toMatchObject({ chosen: 'haiku', applied: false })
  expect(r.actions[0]).toMatchObject({ action: 'cheaper-helpers', applied: false })
})

test('the same fixed salt draws session-3 (55) into treatment', { options: { control_percent: 50 } }, async ($, on) => {
  const w = world(on, 'session-3', { salt: 'fixed-salt' })
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.agent.offer(OFFER_EXPLORE)
  await $.agent.spawn(SPAWN)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(record(w).arm).toBe('treatment')
  expect(w.spawnedWith).toEqual(['haiku'])
})

test('shadow mode: actions logged, nothing changed', { options: { control_percent: 0, mode: 'shadow' } }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.agent.offer(OFFER_EXPLORE)
  await $.agent.spawn(SPAWN)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(w.spawnedWith).toEqual([undefined])
  expect(record(w).actions[0]).toMatchObject({ action: 'cheaper-helpers', applied: false })
})

test('off mode: no file, no change', { options: { mode: 'off' } }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.agent.offer(OFFER_EXPLORE)
  await $.agent.spawn(SPAWN)
  expect(w.spawnedWith).toEqual([undefined])
  expect(w.files.size).toBe(0)
})

test('tests passed after the last edit close the task as finished; the mod adds nothing to what Claude sees', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  let failing = true
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') return failing ? { isError: true as const, result: 'Exit code 1', text: '1 failed' } : { result: { stdout: '3 passed', stderr: '' }, text: '3 passed' }
    return { result: {}, text: 'ok' }
  })
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.tool.call({ tool: 'Bash', command: 'pytest -q' })
  await $.tool.call({ tool: 'Edit', file_path: '/repo/a.py', old_string: 'a', new_string: 'b' })
  failing = false
  for (let i = 0; i < 6; i++) {
    const r = await $.tool.call({ tool: 'Bash', command: 'pytest -q' })
    expect(r.deny === undefined ? r.context : 'denied').toBeUndefined()
  }
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const r = record(w)
  expect(r.tasks[0]).toMatchObject({ status: 'finished', closeReason: 'tests passed after the last edit', edits: 1 })
  expect(r.actions).toEqual([])
  await $.prompt.submit({ ...PROMPT, text: 'now add a docstring' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  expect(record(w).tasks.map(t => t.status)).toEqual(['finished', 'open'])
})

test('limit forecast: the status line says when the limit runs out; no helper is slowed for it', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  const reading = (pct: number) => ({
    context: { window: 200000 } as never,
    rateLimits: [{ kind: 'five_hour', percentUsed: pct, resetsAt: '2026-12-21T14:00:00Z' }],
    changed: ['rateLimits' as const],
  })
  await $.session.measure(reading(55))
  await w.clock.advance(20 * 60_000)
  await $.session.measure(reading(70))
  expect(w.status.at(-1)).toContain('5h 70%, runs out')
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'm', reason: 'answer' })
  const r = record(w)
  expect(r.actions).toEqual([])
  expect(r.tasks[0]?.points.five_hour).toEqual({ start: 55, end: 70, banked: 0, resetsAt: '2026-12-21T14:00:00Z' })
})

test('commands: done closes the task, the summary shows it, an unknown word lists the commands', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  const run = (args: string) => $.command.run({ command: 'pointsman', args, origin: { kind: 'composer' }, presentation: { layout: 'main', columns: 100 } as never })
  expect((await run('done')).text).toBe('Task 1 marked finished.')
  const summary = await run('')
  expect(summary.text).toContain('Task 1:')
  expect(summary.text).toContain('finished (marked done by the user)')
  expect((await run('trace')).text).toContain('task 1 finished (marked done by the user)')
  expect((await run('receipt')).text).toContain('Use report, fresh, done, pane or trace.')
  expect(w.logs).toEqual([])
})

test('a session file left by an earlier load is resumed, not replaced', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const saved = record(w)
  // A second load of the module in the same session (a reload) reads the record back.
  await $.session.end({ reason: 'other', sessionId: 'session-a', resume: {} as never })
  await $.session.start(START)
  await $.prompt.submit({ ...PROMPT, text: 'second' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  const after = record(w)
  expect(after.id).toBe(saved.id)
  expect(after.tasks.map(t => t.status)).toEqual(['unknown', 'open'])
})
