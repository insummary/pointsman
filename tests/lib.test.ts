import { expect, test } from 'claude-code/testing'
import { isCommitCommand, isTestCommand, passedAfterLastEdit, testPassed, emptyWork } from '../hooks/lib/done.ts'
import { addOutcome, chooseHelperModel, GUARD_REASON, GUARD_WINDOW, guardBlocks, OUTCOME_LIFE_MS, type SpawnFacts } from '../hooks/lib/helper.ts'
import { addUsage, openTask, type SessionRecord } from '../hooks/lib/ledger.ts'
import { family, priceUsage } from '../hooks/lib/prices.ts'
import { impact } from '../hooks/lib/impact.ts'
import { teamPitch, TEAM_AUDIT_URL } from '../hooks/lib/report.ts'
import { compare, rng, summarize, type ArmSummary, type Comparison } from '../hooks/lib/stats.ts'
import { session, withTasks } from './fixtures.ts'

/** The kit has no toBeCloseTo: equal within a tolerance. */
function near(actual: number | undefined, expected: number, tol = 1e-9): void {
  expect(actual).toBeDefined()
  expect(Math.abs((actual ?? Number.NaN) - expected) <= tol).toBe(true)
}

const usage = (model: string, o: Partial<Record<string, number>> = {}) => ({
  model,
  input_tokens: o.input ?? 0,
  output_tokens: o.output ?? 0,
  cache_read_input_tokens: o.read ?? 0,
  cache_creation_input_tokens: o.write ?? 0,
  ...(o.write1h === undefined ? {} : { ephemeral_5m_input_tokens: (o.write ?? 0) - o.write1h, ephemeral_1h_input_tokens: o.write1h }),
})

test('prices match the hand-computed list price', () => {
  // Opus 5.5: input 4, output 20, cache read 0.20, 5-minute write 5, 1-hour write 8 dollars per million.
  const cost = priceUsage(usage('claude-opus-5-5', { input: 1000, output: 2000, read: 100_000, write: 10_000, write1h: 4000 }))
  const expected = (1000 * 4 + 2000 * 20 + 100_000 * 0.2 + 6000 * 5 + 4000 * 8) / 1e6
  near(cost, expected, 1e-6)
  expect(family('claude-sonnet-5-5-20261101')).toBe('claude-sonnet-5-5')
  expect(family('claude-opus-5-5[1m]')).toBe('claude-opus-5-5')
  expect(priceUsage(usage('some-other-model', { input: 5 }))).toBeUndefined()
})

test('a newer model is never priced as an older family that shares its prefix', () => {
  // claude-opus-5-6 once matched claude-opus-5 ($5 input, $0.50 cache read) and overpriced runs by 20%.
  expect(family('claude-opus-5-6')).toBe('claude-opus-5-6')
  expect(family('claude-sonnet-5-6-20261221')).toBe('claude-sonnet-5-6')
  expect(family('claude-opus-5')).toBe('claude-opus-5')
  expect(family('claude-opus-5-7')).toBeUndefined()
  expect(family('claude-sonnet-5-5-extra')).toBeUndefined()
  near(priceUsage(usage('claude-opus-5-6', { read: 100_000 })), 100_000 * 0.2 / 1e6, 1e-12)
})

const NOW = Date.parse('2026-12-21T12:00:00Z')

const spawn = (o: Partial<SpawnFacts>): SpawnFacts => ({
  subagentType: 'Explore', source: 'built-in', askedModel: undefined, parentModel: 'claude-opus-5-5', briefChars: 300,
  isFork: false, isTeammate: false, isWorkflow: false, isResume: false, isRetry: false, isAskedCheaper: false, sonnetOutcomes: [], now: NOW, ...o,
})

test('cheaper helpers: lookups to Haiku, code helpers to Sonnet, everything else left alone', () => {
  expect(chooseHelperModel(spawn({}))).toEqual({ kind: 'change', model: 'haiku', reason: 'read-only lookup' })
  expect(chooseHelperModel(spawn({ subagentType: 'general-purpose' }))).toMatchObject({ kind: 'change', model: 'sonnet' })
  expect(chooseHelperModel(spawn({ subagentType: 'Plan', parentModel: 'claude-fable-5-2' }))).toMatchObject({ kind: 'change', model: 'sonnet' })
  expect(chooseHelperModel(spawn({ subagentType: 'general-purpose', parentModel: 'claude-sonnet-5-5' })).kind).toBe('keep')
  expect(chooseHelperModel(spawn({ briefChars: 5000 }))).toMatchObject({ kind: 'change', model: 'sonnet' })
  expect(chooseHelperModel(spawn({ briefChars: 5000, parentModel: 'claude-sonnet-5-5' })).kind).toBe('keep')
  expect(chooseHelperModel(spawn({ parentModel: 'claude-haiku-5-5' })).kind).toBe('keep')
  for (const kept of [
    { askedModel: 'opus' }, { source: 'userSettings' }, { source: undefined }, { isFork: true }, { isTeammate: true },
    { isWorkflow: true }, { isResume: true }, { isRetry: true }, { subagentType: 'my-reviewer' },
  ] as const) expect(chooseHelperModel(spawn(kept)).kind).toBe('keep')
  expect(chooseHelperModel(spawn({ askedModel: 'inherit' })).kind).toBe('change')
})

test('finished work: test, commit and pass detection', () => {
  for (const c of ['pytest -q', 'uv run pytest tests/', 'go test ./...', 'npm test', 'npm run test -- --watch=false', 'cd app && cargo test', 'python -m pytest', 'make check'])
    expect(isTestCommand(c)).toBe(true)
  for (const c of ['ls', 'cat pytest.ini', 'git status', 'echo latest', 'npm install'])
    expect(isTestCommand(c)).toBe(false)
  expect(isCommitCommand('git add -A && git commit -m "x"')).toBe(true)
  expect(isCommitCommand('git -C repo commit -m x')).toBe(true)
  expect(isCommitCommand('git commit-tree abc')).toBe(false)
  expect(testPassed(false, '12 passed in 0.3s')).toBe(true)
  expect(testPassed(false, '10 passed, 0 failed')).toBe(true)
  expect(testPassed(false, '1 failed, 3 passed')).toBe(false)
  expect(testPassed(true, 'Exit code 1')).toBe(false)
  const w = emptyWork()
  expect(passedAfterLastEdit(w)).toBe(false)
  w.edits = 1
  w.lastEditAt = 1
  w.lastPassAt = 2
  expect(passedAfterLastEdit(w)).toBe(true)
  w.lastEditAt = 3
  expect(passedAfterLastEdit(w)).toBe(false)
  w.lastPassAt = 4
  w.lastFailAt = 5
  expect(passedAfterLastEdit(w)).toBe(false)
})

test('ledger: usage lands in the task and its helper', () => {
  const s = session('id', 'treatment')
  const t = openTask(s, 0)
  const h = { agentKey: 'a1', agentType: 'Explore', parentModel: 'claude-opus-5-5', chosen: 'haiku' as const, applied: true, reason: '', resolved: 'haiku', ranOn: undefined, requests: 0, cost: 0 }
  addUsage(t, usage('claude-opus-5-5', { input: 1_000_000 }), undefined)
  // 50K tokens: under Haiku's 100K long-prompt line, so $0.10 a million.
  addUsage(t, usage('claude-haiku-5-5-20261001', { input: 50_000 }), h)
  addUsage(t, usage('mystery', { input: 5 }), undefined)
  near(t.cost, 4.005, 1e-9)
  near(t.helperCost, 0.005, 1e-9)
  // The same 50K on Opus is $0.20, so moving the helper saved $0.195.
  near((h as { saved?: number }).saved, 0.195, 1e-9)
  expect(h.ranOn).toBe('claude-haiku-5-5-20261001')
  expect(t.requests).toBe(3)
  expect(t.unpricedRequests).toBe(1)
  expect(t.byModel['claude-haiku-5-5']?.requests).toBe(1)
})

function fakeSession(i: number, arm: 'treatment' | 'control', tasks: ReadonlyArray<readonly [number, boolean]>): SessionRecord {
  return withTasks(session(`s${i}`, arm), tasks.map(([cost, ok]) => [cost, ok ? 'finished' : 'unknown'] as const))
}

test('proof: ratio of sums, ranges, verdicts', () => {
  expect(summarize([{ tasks: 2, finished: 1, strict: 0, cost: 3 }, { tasks: 2, finished: 2, strict: 1, cost: 3 }])).toEqual({
    chains: 2, tasks: 4, finished: 3, strict: 1, cost: 6, costPerFinished: 2, finishedRate: 0.75, strictRate: 0.25,
  })
  const few = compare([fakeSession(1, 'treatment', [[1, true]]), fakeSession(2, 'control', [[1, true]])])
  expect(few.verdict).toBe('not enough data')

  // Treatment costs half as much per finished task with the same finished rate, with a little spread.
  const rows: SessionRecord[] = []
  const r = rng(7)
  // Every task finishes in both groups, so the finished rate is shown to hold and the saving can be claimed.
  for (let i = 0; i < 30; i++) rows.push(fakeSession(i, 'treatment', [[0.5 + r() * 0.1, true], [0.5 + r() * 0.1, true]]))
  for (let i = 0; i < 30; i++) rows.push(fakeSession(100 + i, 'control', [[1 + r() * 0.2, true], [1 + r() * 0.2, true]]))
  const c = compare(rows)
  expect(c.verdict).toBe('saving')
  expect(c.costChangePct?.estimate).toBeLessThan(-40)
  expect(c.costChangePct?.high).toBeLessThan(0)
  near(c.finishedChangePts?.estimate, 0, 1e-6)
  expect(c.qualityRisk).toBe(false)
  // Same seed, same files, same report.
  expect(compare(rows).costChangePct).toEqual(c.costChangePct)

  // Identical arms: the range must cross zero.
  const same: SessionRecord[] = []
  for (let i = 0; i < 20; i++) {
    same.push(fakeSession(i, 'treatment', [[1 + (i % 3) * 0.3, true]]))
    same.push(fakeSession(50 + i, 'control', [[1 + ((i + 1) % 3) * 0.3, true]]))
  }
  expect(compare(same).verdict).toBe('no saving shown')
})

test('cheaper helpers: two failed checks and a third of the window stop the move to Sonnet; Haiku lookups are never blocked', () => {
  const pass = NOW - 1000
  const fail = -(NOW - 1000)
  expect(guardBlocks([], NOW)).toBe(false)
  // One failure is never enough, however few the outcomes.
  expect(guardBlocks([fail], NOW)).toBe(false)
  // Two of six is exactly a third: blocked. Two of seven is under a third: not blocked.
  expect(guardBlocks([fail, fail, pass, pass, pass, pass], NOW)).toBe(true)
  expect(guardBlocks([fail, fail, pass, pass, pass, pass, pass], NOW)).toBe(false)
  // Six old failures then a clean window: only the latest GUARD_WINDOW count.
  expect(guardBlocks([...Array(6).fill(fail), ...Array(GUARD_WINDOW).fill(pass)], NOW)).toBe(false)
  expect(addOutcome(Array(GUARD_WINDOW).fill(pass), true, NOW)).toHaveLength(GUARD_WINDOW)
  expect(addOutcome([], true, NOW)).toEqual([-NOW])
  expect(addOutcome([], false, NOW)).toEqual([NOW])
  const bad = [fail, fail, pass]
  expect(chooseHelperModel(spawn({ subagentType: 'general-purpose', sonnetOutcomes: bad }))).toEqual({ kind: 'keep', reason: GUARD_REASON })
  expect(chooseHelperModel(spawn({ subagentType: 'Explore', briefChars: 5000, sonnetOutcomes: bad }))).toEqual({ kind: 'keep', reason: GUARD_REASON })
  expect(chooseHelperModel(spawn({ subagentType: 'Explore', sonnetOutcomes: bad }))).toMatchObject({ model: 'haiku' })
})

test('cheaper helpers: a type stopped for failing gets another try once the failures are a week old', () => {
  const then = -(NOW - 1000)
  expect(guardBlocks([then, then], NOW)).toBe(true)
  expect(guardBlocks([then, then], NOW + OUTCOME_LIFE_MS)).toBe(false)
  expect(chooseHelperModel(spawn({ subagentType: 'general-purpose', sonnetOutcomes: [then, then], now: NOW + OUTCOME_LIFE_MS }))).toMatchObject({ kind: 'change', model: 'sonnet' })
})

test('cheaper helpers: asked for by the person, it covers their own agent types but never a named model or a fork', () => {
  const own = { subagentType: 'my-reviewer', source: 'userSettings', isAskedCheaper: true } as const
  expect(chooseHelperModel(spawn(own))).toMatchObject({ kind: 'change', model: 'sonnet' })
  expect(chooseHelperModel(spawn({ ...own, askedModel: 'opus' })).kind).toBe('keep')
  expect(chooseHelperModel(spawn({ ...own, isFork: true })).kind).toBe('keep')
  expect(chooseHelperModel(spawn({ ...own, parentModel: 'claude-sonnet-5-6' })).kind).toBe('keep')
})

const ARM: ArmSummary = { chains: 30, tasks: 30, finished: 24, strict: 20, cost: 10, costPerFinished: 0.4, finishedRate: 0.8, strictRate: 0.67 }
const proof = (over: Partial<Comparison> = {}): Comparison => ({ treatment: ARM, control: ARM, level: 0.95, costChangePct: undefined, finishedChangePts: undefined, strictChangePts: undefined, usable: 1, verdict: 'not enough data', qualityRisk: false, ...over })
const saved = (share: number) => ({ ...impact([], 0), sessions: 4, net: share, share })

test('team offer: leads with a proven saving, then an estimated one, else makes no claim', () => {
  const proven = teamPitch(saved(0.1), proof({ verdict: 'saving', costChangePct: { estimate: -21.6, low: -30, high: -12 } }), undefined)
  expect(proven.text).toBe('Proven here: about 22% less per finished task, with quality held. Pointsman for teams does the same for everyone on your team, and proves every saving. Start with a free audit of your team’s Claude Code logs at pointsman.ai')
  expect(proven.url).toBe(`${TEAM_AUDIT_URL}&utm_content=proven`)
  const estimated = teamPitch(saved(0.18), proof(), undefined)
  expect(estimated.text.startsWith('Pointsman saved you about 18% so far. ')).toBe(true)
  expect(estimated.url.endsWith('&utm_content=estimated')).toBe(true)
  const none = teamPitch(impact([], 0), proof(), undefined)
  expect(none.text).toBe('Pointsman for teams cuts this waste for everyone on your team and proves every saving. Start with a free audit of your team’s Claude Code logs at pointsman.ai')
  expect(none.url.endsWith('&utm_content=none')).toBe(true)
})

test('team offer: claims no saving when Pointsman cost more, finished fewer tasks or was rolled back', () => {
  for (const [c, rollback] of [
    [proof({ verdict: 'costlier' }), undefined],
    [proof({ verdict: 'saving', costChangePct: { estimate: -20, low: -25, high: -15 }, qualityRisk: true }), undefined],
    [proof(), '20 Dec'],
  ] as const) {
    const pitch = teamPitch(saved(0.2), c, rollback)
    expect(pitch.text.startsWith('Pointsman for teams cuts this waste')).toBe(true)
    expect(pitch.url.endsWith('&utm_content=none')).toBe(true)
  }
  expect(teamPitch(saved(0.004), proof(), undefined).url.endsWith('&utm_content=none')).toBe(true)   // under 1% says nothing
})
