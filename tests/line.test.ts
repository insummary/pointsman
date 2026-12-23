// The line under the prompt: its rules, and the line as the engine draws it.
import { expect, test } from 'claude-code/testing'
import { addMessageTokens, fitPills, LINE_COLORS, linePills, MESSAGES_KEPT, pillWidth, shortTokens, type LineFacts, type Pill } from '../hooks/lib/line.ts'
import { drain, PROMPT, record, START, T0, world } from './world.ts'

const HOUR = 3_600_000
const facts = (o: Partial<LineFacts> = {}): LineFacts => ({ contextPct: 34, limits: [{ kind: 'five_hour', pct: 1, resetsAt: T0 + 4 * HOUR }], paces: new Map(), messages: [116_000, 233_000], cache: { ttl: '1h', expiresAt: T0 + 59 * 60_000, tokens: 142_000 }, now: T0, ...o })
const text = (p: Pill | undefined) => p?.pieces.map(x => x.text).join('')
const pace = (pct: number, runsOutAt: number | undefined) => ({ pct, resetsAt: T0 + 4 * HOUR, perHour: 20, runsOutAt })

test('line: context, 5h, per message and the cache', () => {
  expect(linePills(facts()).map(text)).toEqual(['context ▰▰▰▱▱▱▱▱ 34%', '5h ▱▱▱▱▱▱▱▱ 1%', 'per msg ▄█ 233k', '⏳ 59m'])
})

test('line: before the first reply every part is there, with a dash for what is not known', () => {
  expect(linePills(facts({ contextPct: undefined, messages: [], cache: undefined })).map(text)).toEqual(['context ▱▱▱▱▱▱▱▱ –', '5h ▱▱▱▱▱▱▱▱ 1%', 'per msg –', '⏳ –'])
  // Pay per token: no plan limits.
  expect(linePills(facts({ limits: [] })).map(p => p.id)).toEqual(['context', 'messages', 'cache'])
  // A reading from a window that has reset says nothing.
  expect(linePills(facts({ limits: [{ kind: 'five_hour', pct: 90, resetsAt: T0 }] })).map(p => p.id)).toEqual(['context', 'messages', 'cache'])
})

test('line: 5h says when it runs out, or when it resets once it is high; the week appears only when it would run out', () => {
  const high = { kind: 'five_hour', pct: 70, resetsAt: T0 + 4 * HOUR }
  const week = { kind: 'seven_day', pct: 64, resetsAt: T0 + 90 * HOUR }
  expect(text(linePills(facts({ limits: [high] }))[1])).toMatch(/70% ↻ \d\d:\d\d$/)
  expect(text(linePills(facts({ limits: [high], paces: new Map([['five_hour', pace(70, T0 + HOUR)]]) }))[1])).toMatch(/70% ⚠ \d\d:\d\d$/)
  expect(linePills(facts({ limits: [high, week] })).some(p => p.id === 'seven_day')).toBe(false)
  expect(text(linePills(facts({ limits: [week], paces: new Map([['seven_day', pace(64, T0 + 30 * HOUR)]]) }))[1])).toMatch(/^week .* 64% ⚠ \w{3} \d\d:\d\d$/)
})

test('line: colours turn at 60 and 80 percent, and mark the biggest message', () => {
  const at = (pct: number) => linePills(facts({ contextPct: pct }))[0]?.pieces.at(-1)?.color
  expect([at(59), at(60), at(80)]).toEqual([LINE_COLORS.ok, LINE_COLORS.warn, LINE_COLORS.alert])
  const bars = linePills(facts({ messages: [10_000, 80_000, 100_000, 20_000] })).find(p => p.id === 'messages')?.pieces.slice(1).map(x => x.color)
  expect(bars).toEqual([LINE_COLORS.calm, LINE_COLORS.warn, LINE_COLORS.alert, LINE_COLORS.calm, LINE_COLORS.calm])
})

test('line: a narrow terminal drops per message first and keeps the context', () => {
  const pills = linePills(facts())
  const full = pills.reduce((a, p) => a + pillWidth(p), 3)
  expect(fitPills(pills, full)).toHaveLength(4)
  expect(fitPills(pills, full - 1).map(p => p.id)).toEqual(['context', 'five_hour', 'cache'])
  expect(fitPills(pills, 45).map(p => p.id)).toEqual(['context', 'five_hour'])
  expect(fitPills(pills, 10).map(p => p.id)).toEqual(['context'])
})

test('line: every request of a message adds to its bar, and old messages fall off', () => {
  let all = addMessageTokens([], 5, true)
  all = addMessageTokens(all, 7, false)
  expect(all).toEqual([12])
  for (let i = 0; i < 20; i++) all = addMessageTokens(all, i, true)
  expect(all).toHaveLength(MESSAGES_KEPT)
  expect(all.at(-1)).toBe(19)
  expect([shortTokens(950), shortTokens(233_400), shortTokens(999_700), shortTokens(1_240_000)]).toEqual(['950', '233k', '1.0M', '1.2M'])
})

test('line: the cache counts down, turns yellow near the end, then says what the next message reloads', () => {
  const at = (ttl: '5m' | '1h', left: number, tokens = 142_000) => text(linePills(facts({ cache: { ttl, expiresAt: T0 + left, tokens } })).find(p => p.id === 'cache'))
  const color = (ttl: '5m' | '1h', min: number) => linePills(facts({ cache: { ttl, expiresAt: T0 + min * 60_000, tokens: 1 } })).at(-1)?.pieces[0]?.color
  expect([color('1h', 16), color('1h', 14), color('5m', 3), color('5m', 1), color('5m', 0)]).toEqual([LINE_COLORS.ok, LINE_COLORS.warn, LINE_COLORS.ok, LINE_COLORS.warn, LINE_COLORS.alert])
  expect(at('1h', 12.5 * 60_000)).toBe('⏳ 12m')
  expect(at('5m', 90_000)).toBe('⏳ 1m')
  expect(at('5m', 20_000)).toBe('⏳ <1m')
  expect(at('5m', 0)).toBe('❄ 142k')
  expect(pillWidth({ id: 'cache', pieces: [{ text: '⏳ 12m', color: '' }] })).toBe(8)
})

const PROPS = { text: null, isManaged: false, isWorking: false, maxRows: 5, columns: 120 }
const LINE = { plugin: 'pointsman', component: 'StatusLine', surface: 'terminal' } as const

test('drawn line: two messages make two bars, a helper adds to neither, and the pinned text gives way', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  w.surfaces = ['terminal']
  w.usage = { ...w.usage, context: { tokens: 340_000, window: 1_000_000, percent: 34 }, rateLimits: [{ kind: 'five_hour', percentUsed: 1, resetsAt: new Date(T0 + 4 * HOUR).toISOString() }] } as never
  await $.session.start(START)
  const step = (agentId?: string) => drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1, ...(agentId === undefined ? {} : { agentId }) }))
  await $.prompt.submit(PROMPT)
  await step()
  await $.prompt.submit(PROMPT)
  await step()
  await step('agent-9')
  await step()
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  expect(record(w).perMessage).toEqual([50_000, 100_000])
  const ui = await $.ui.mount({ ...LINE, props: PROPS } as never)
  expect(await ui.find({ type: 'Text', text: /context ▰▰▰▱▱▱▱▱ 34%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /5h ▱{8} 1%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /per msg ▄█ 100k/ })).toBeDefined()
  await ui.unmount()
  expect(w.status.at(-1)).toBe('')
})

test('drawn line: after a turn the cache counts down by itself and expires', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  w.surfaces = ['terminal']
  w.usage = { ...w.usage, context: { tokens: 142_000, window: 1_000_000, percent: 14 }, promptCache: { isWarm: true, ttl: '5m', expiresAt: T0 + 300_000, recacheTokens: 142_000 } } as never
  const drawn = async (re: RegExp) => {
    const ui = await $.ui.mount({ ...LINE, props: PROPS } as never)
    const found = (await ui.find({ type: 'Text', text: re })) !== undefined
    await ui.unmount()
    return found
  }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  expect(await drawn(/⏳ 5m/)).toBe(true)
  const before = w.redraws
  await w.clock.advance(200_000)
  expect(w.redraws > before).toBe(true)
  expect(await drawn(/⏳ 1m/)).toBe(true)
  await w.clock.advance(101_000)
  expect(await drawn(/❄ 142k/)).toBe(true)
  // Expired: nothing is left to count, so the redraws stop.
  const after = w.redraws
  await w.clock.advance(600_000)
  expect(w.redraws).toBe(after)
})

test('drawn line: the person keeps their own status line, with ours under it only where there is room', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  w.surfaces = ['terminal']
  w.usage = { ...w.usage, context: { tokens: 340_000, window: 1_000_000, percent: 34 } } as never
  on('ui.render', { component: 'StatusLine' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, {}, e.props.text ?? '') as never
  })
  await $.session.start(START)
  const roomy = await $.ui.mount({ ...LINE, props: { ...PROPS, text: 'my own line' } } as never)
  expect(await roomy.find({ type: 'Text', text: /my own line/ })).toBeDefined()
  expect(await roomy.find({ type: 'Text', text: /context/ })).toBeDefined()
  await roomy.unmount()
  const tight = await $.ui.mount({ ...LINE, props: { ...PROPS, text: 'my own line', maxRows: 1 } } as never)
  expect(await tight.find({ type: 'Text', text: /my own line/ })).toBeDefined()
  expect(await tight.find({ type: 'Text', text: /context/ })).toBeUndefined()
  await tight.unmount()
})

test('drawn line: a /clear keeps the 5h limit on screen and starts the messages afresh', { options: { control_percent: 0 } }, async ($, on) => {
  const w = world(on)
  w.surfaces = ['terminal']
  w.usage = { ...w.usage, rateLimits: [{ kind: 'five_hour', percentUsed: 1, resetsAt: new Date(T0 + 4 * HOUR).toISOString() }] } as never
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1 }))
  await $.session.end({ reason: 'clear', sessionId: 'session-a', resume: {} as never })
  const ui = await $.ui.mount({ ...LINE, props: PROPS } as never)
  expect(await ui.find({ type: 'Text', text: /5h ▱{8} 1%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /per msg –/ })).toBeDefined()
  await ui.unmount()
})

test('drawn line: mode off draws nothing', { options: { mode: 'off' } }, async ($, on) => {
  const w = world(on)
  w.surfaces = ['terminal']
  w.usage = { ...w.usage, context: { tokens: 340_000, window: 1_000_000, percent: 34 } } as never
  on('ui.render', { component: 'StatusLine' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, {}, 'beneath') as never
  })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...LINE, props: PROPS } as never)
  expect(await ui.find({ type: 'Text', text: /context/ })).toBeUndefined()
  await ui.unmount()
})

test('drawn line: switched off, the plain text is pinned instead', { options: { control_percent: 0, status_line: false } }, async ($, on) => {
  const w = world(on)
  w.surfaces = ['terminal']
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1 }))
  expect(w.status.at(-1)).toContain('list')
})
