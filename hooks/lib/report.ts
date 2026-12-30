// Text the person reads: the status line, the command's summary, the chat report and the trace.
import type { Pace } from './guard.ts'
import { KIND_NAMES, LEAK_MIN, saveOf, type Chat, type Saves, type Leak, type Month, type Step } from './history.ts'
import { impactLines, type Impact } from './impact.ts'
import { MOD_VERSION, pointsUsed, type ActionId, type ActionRecord, type HelperRecord, type SessionRecord, type TaskRecord, type Why } from './ledger.ts'
import { MIN_CHAINS, type Comparison, type Range } from './stats.ts'
import type { Unused } from './trim.ts'

export function money(d: number): string {
  return d >= 10 ? `$${d.toFixed(1)}` : `$${d.toFixed(2)}`
}

export function percent(x: number): string {
  const p = 100 * x
  return p > 0 && p < 0.1 ? '<0.1%' : `${p.toFixed(p < 10 ? 1 : 0)}%`
}

export function helpersText(n: number): string {
  return n === 0 ? 'no helpers' : n === 1 ? '1 helper' : `${n} helpers`
}

export function chatsText(n: number): string {
  return n === 1 ? '1 chat' : `${n} chats`
}

export function clockTime(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

export function whenText(ms: number, now: number): string {
  return ms - now < 20 * 60 * 60_000 ? clockTime(ms) : `${DAYS[new Date(ms).getDay()]} ${clockTime(ms)}`
}

const WINDOW_LABEL: Record<string, string> = { five_hour: '5h', seven_day: 'week' }

export type Windows = ReadonlyArray<readonly [string, Pace]>

export function windowText(kind: string, p: Pace, now: number): string {
  const pct = `${WINDOW_LABEL[kind] ?? kind} ${Math.round(p.pct)}%`
  if (p.runsOutAt !== undefined) return `${pct}, runs out ~${whenText(p.runsOutAt, now)} at this pace`
  return p.perHour === undefined ? pct : `${pct}, lasts to reset`
}

/** The session's estimated saving so far, less the mod's own requests. */
export function savedHere(s: SessionRecord): number {
  const helpers = s.tasks.reduce((a, t) => a + t.helpers.reduce((b, h) => b + (h.saved ?? 0), 0) - t.modCost, 0)
  return helpers + s.actions.reduce((a, x) => a + (x.applied ? (x.saved ?? 0) : 0), 0)
}

export function statusText(task: TaskRecord | undefined, windows: Windows, saved: number, now: number): string {
  const parts: string[] = []
  if (task !== undefined) parts.push(`task ${money(task.cost)} list`)
  if (saved >= 0.01) parts.push(`saved ~${money(saved)} here`)
  for (const [kind, p] of windows) parts.push(windowText(kind, p, now))
  return parts.length === 0 ? 'watching' : parts.join(' · ')
}

function pointsText(t: TaskRecord): string {
  const out: string[] = []
  for (const [kind, r] of Object.entries(t.points)) {
    const used = pointsUsed(r)
    if (used > 0) out.push(`${used.toFixed(1)} pts of ${WINDOW_LABEL[kind] ?? kind}`)
  }
  return out.length === 0 ? '' : `, ${out.join(', ')}`
}

export function taskLine(t: TaskRecord): string {
  const helpers = t.helpers.length === 0 ? '' : `, ${t.helpers.length} helper${t.helpers.length === 1 ? '' : 's'} ${money(t.helperCost)}`
  const how = t.status === 'open' ? 'open'
    : t.status === 'finished' ? `finished (${t.closeReason ?? ''})`
    : t.status === 'handed-off' ? 'handed off to a fresh chat'
    : `not known to be finished (${t.closeReason ?? ''})`
  const mod = t.modCost > 0 ? `, ${money(t.modCost)} of it Pointsman's own requests` : ''
  return `Task ${t.n}: ${money(t.cost)} list price, ${t.requests} requests${helpers}${mod}${pointsText(t)}. ${how}.`
}

export const ACTION_NAMES: Readonly<Record<ActionId, string>> = {
  'cheaper-helpers': 'cheaper helpers',
  'helper-guard': 'helper guard',
  'fresh-chat': 'fresh chat',
  'cold-return': 'fresh chat after a break',
  'big-chat': 'fresh chat for a big chat',
  'keep-warm': 'keep warm',
  'hour-cache': '1-hour cache',
  'tool-trim': 'tool trim',
}

/** How each `why` reads in the summary. */
export const WHY_TEXT: Readonly<Record<Why, string>> = {
  acted: 'done',
  control: 'only noted (comparison chat)',
  shadow: 'only noted (shadow mode)',
  rollback: 'only noted (paused after worse results)',
  'not-enabled': 'only noted (switched off)',
  threshold: 'not worth it',
  'no-answer': 'no answer',
  declined: 'you said no',
}

/** One helper's model, cost and share of its task. */
export function helperLine(h: HelperRecord, taskCost: number): string {
  const model = h.ranOn ?? h.resolved ?? h.chosen ?? h.parentModel
  const share = taskCost > 0 ? ` (${Math.round((h.cost / taskCost) * 100)}% of the task)` : ''
  const changed = h.chosen === undefined ? '' : h.applied ? `, moved to ${h.chosen}` : `, would move to ${h.chosen}`
  return `  ${h.agentType} on ${model}: ${money(h.cost)}${share}${changed}`
}

function actionCounts(actions: readonly ActionRecord[]): string {
  const by = new Map<ActionId, Map<Why, number>>()
  for (const a of actions) {
    const c = by.get(a.action) ?? new Map<Why, number>()
    c.set(a.why, (c.get(a.why) ?? 0) + 1)
    by.set(a.action, c)
  }
  if (by.size === 0) return 'Pointsman has not needed to do anything here.'
  return [...by.entries()].map(([k, c]) => `${ACTION_NAMES[k]}: ${[...c.entries()].map(([why, n]) => `${n} ${WHY_TEXT[why]}`).join(', ')}`).join('. ') + '.'
}

export function sessionSummary(s: SessionRecord, windows: Windows, now: number): string {
  const lines = [
    `pointsman ${MOD_VERSION}${s.arm === 'control' ? ' · comparison chat: Pointsman only notes what it would do, so its savings can be measured' : ''}${s.mode === 'shadow' ? ' · shadow mode' : ''}`,
  ]
  for (const t of s.tasks) {
    lines.push(taskLine(t))
    for (const h of t.helpers) lines.push(helperLine(h, t.cost))
  }
  if (s.tasks.length === 0) lines.push('No task yet.')
  if (s.hookErrors > 0) lines.push(`${s.hookErrors} hook failure${s.hookErrors === 1 ? '' : 's'} in this chat: Claude Code went on without Pointsman there. See /pointsman trace.`)
  for (const [kind, p] of windows) lines.push(`Limit: ${windowText(kind, p, now)}.`)
  lines.push(actionCounts(s.actions))
  lines.push('List price is what the tokens cost at API rates. On a plan it is not your bill.')
  lines.push('/pointsman report shows your last 30 days. /pointsman fresh starts a clean chat with a handoff note.')
  return lines.join('\n')
}

export const LEAK_NAMES: Readonly<Record<Leak, string>> = { helpers: 'Expensive helpers', big: 'Giant chat', reload: 'Reloaded after breaks', none: 'No big leak' }

/** What Pointsman is set to do, so the report never claims a fix that is switched off. */
export type Setup = { mode: 'on' | 'shadow' | 'off'; helpers: boolean; fresh: boolean; warm: boolean }

/** What Pointsman does about each leak from now on, as it is set up. */
export function leakFix(leak: Exclude<Leak, 'none'>, s: Setup): string {
  if (s.mode !== 'on') return `Pointsman only notes this (mode: ${s.mode}). Set mode to on in /config`
  if (leak === 'helpers') return s.helpers ? 'Pointsman now moves helpers to cheaper models' : 'Turn on cheaper_helpers in /config to move helpers to cheaper models'
  if (leak === 'big') return s.fresh ? 'Pointsman now offers a fresh chat for new work and at 300K' : 'Turn on fresh_chat in /config for a fresh chat at 300K'
  if (s.warm) return 'Pointsman now keeps big chats warm over short breaks'
  return s.fresh ? 'Pointsman offers a fresh chat after long breaks. Turn on warm_cache in /config to keep big chats warm' : 'Turn on warm_cache in /config to keep big chats warm over short breaks'
}

/** The one thing to do differently next time. */
export function tip(c: Chat): string {
  if (c.leak === 'helpers') return c.helpers > 20 ? 'Fewer, cheaper helpers' : 'Cheaper helpers'
  if (c.leak === 'big') return 'Fresh chat for each part'
  if (c.leak === 'reload') return 'Fresh chat after breaks'
  return 'Nothing big to fix'
}

export function headline(m: Month): string {
  if (m.chats.length === 0) return 'No chats found in the last 30 days.'
  return m.saves.all < 0.01 ? 'Last 30 days: no big leaks found.' : `You could have saved up to ${percent(m.saves.all)} in the last 30 days.`
}

/** The leaks of the whole period, biggest first. */
export function leakLines(m: Month, setup: Setup): Array<{ leak: Exclude<Leak, 'none'>; name: string; share: number; fix: string }> {
  return (['helpers', 'big', 'reload'] as const).map(k => ({ leak: k, name: LEAK_NAMES[k], share: m.saves[k], fix: leakFix(k, setup) })).filter(x => x.share >= 0.001).sort((a, b) => b.share - a.share)
}

export function trimLines(list: readonly Unused[], carried: number): string[] {
  if (list.length === 0) return ['Every connected tool you carry was used, or costs next to nothing.']
  const shown = list.slice(0, 6).map(u => `${u.name}: ${u.items} ${u.what === 'server' ? 'tools' : 'skills'}, about ${u.tokens.toLocaleString('en-US')} tokens in every request. Turn off in ${u.what === 'server' ? '/mcp' : '/plugin'}`)
  const more = list.length > 6 ? [`and ${list.length - 6} more`] : []
  return [...shown, ...more, `Not used in 30 days. Together they were about ${percent(carried)} of your spend. Keep any you still plan to use.`]
}

function rangeText(r: Range, unit: string): string {
  const f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}${unit}`
  return `${f(r.estimate)} (likely between ${f(r.low)} and ${f(r.high)})`
}

/** Cost with Pointsman on against off, and whether it is proven. */
export function proofLines(c: Comparison, rollback: string | undefined): string[] {
  const out: string[] = []
  if (c.costChangePct === undefined || c.finishedChangePts === undefined) {
    out.push(`Not enough data to prove a saving yet: ${c.treatment.chains} chats with Pointsman on and ${c.control.chains} with it off, ${MIN_CHAINS} of each needed, with finished tasks in both.`)
  } else {
    out.push(`Cost per finished task with Pointsman on: ${rangeText(c.costChangePct, '%')}. Tasks finished: ${rangeText(c.finishedChangePts, ' points')}.`)
    out.push(
      c.verdict === 'saving' ? 'Proven saving: the whole range is below zero and quality held.'
      : c.verdict === 'costlier' ? 'Pointsman is costing you more. Turn it off, or tell us.'
      : 'No saving proven yet: the range still crosses zero, or quality could be worse.',
    )
    if (c.qualityRisk) out.push('Warning: clearly fewer tasks finished with Pointsman on.')
  }
  if (rollback !== undefined) out.push(`Pointsman has only been watching since ${rollback}, because fewer tasks were finished with it on.`)
  return out
}

export type ReportParts = { month: Month; trim: readonly Unused[]; carried: number; impact: Impact; proof: Comparison; rollback: string | undefined; showMoney: boolean; setup: Setup }

export const NOTE = 'Worked out from your own logs at list price, not tested: it is the most you could hope for.'
// The plugin's one web address. It is only shown: the plugin never opens it or sends anything to it, and a click
// opens it in the person's own browser. The tags tell pointsman.ai the visit came from this report.
// scripts/check-network.sh allows this line and no other.
export const TEAM_AUDIT_URL = 'https://pointsman.ai/?utm_source=pointsman-plugin&utm_medium=report'

export type TeamPitch = { text: string; url: string }

/** The line offering Pointsman for teams, led by what Pointsman did here when there is something true to say.
 *  Percentages only, so it reads the same on a plan. `utm_content` tells pointsman.ai which version was clicked. */
export function teamPitch(i: Impact, c: Comparison, rollback: string | undefined): TeamPitch {
  const doubtful = c.verdict === 'costlier' || c.qualityRisk || rollback !== undefined
  const proven = !doubtful && c.verdict === 'saving' && c.costChangePct !== undefined ? Math.round(-c.costChangePct.estimate) : 0
  const estimated = !doubtful && i.net > 0 ? Math.round(100 * i.share) : 0
  const [lead, content] = proven >= 1 ? [`Proven here: about ${proven}% less per finished task, with quality held.`, 'proven']
    : estimated >= 1 ? [`Pointsman saved you about ${estimated}% so far.`, 'estimated']
    : ['', 'none']
  const offer = lead === ''
    ? 'Pointsman for teams cuts this waste for everyone on your team and proves every saving.'
    : 'Pointsman for teams does the same for everyone on your team, and proves every saving.'
  return { text: [lead, offer, 'Start with a free audit of your team’s Claude Code logs at pointsman.ai'].filter(Boolean).join(' '), url: `${TEAM_AUDIT_URL}&utm_content=${content}` }
}
export const CHATS_SHOWN = 15
export const PLACES_SHOWN = 10

const BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

/** Spend day by day as columns, `rows` high, top row first. A day with nothing leaves a gap. */
export function dayColumns(daily: readonly number[], rows: number, cell: number): string[] {
  const most = Math.max(...daily, 1e-9)
  return Array.from({ length: rows }, (_, r) => daily.map(d => {
    const eighths = d <= 0 ? 0 : Math.max(1, Math.round((8 * rows * d) / most))
    const here = eighths - 8 * (rows - 1 - r)
    return (here <= 0 ? ' ' : (BARS[Math.min(8, here) - 1] ?? '█')).repeat(Math.max(1, cell - 1)).padEnd(cell)
  }).join('').trimEnd())
}

/** The line under the columns: the first day at the left, today at the right. */
export function dayAxis(since: number, days: number, cell: number): string {
  const d = new Date(since)
  const first = `${d.getUTCDate()}/${d.getUTCMonth() + 1}`
  return first + 'today'.padStart(Math.max(6, days * cell - 1 - first.length))
}

/** How many cells of a bar each leak takes; what is left of `total` had no leak. A leak that rounds to nothing is left out. */
export function barCells(share: number, s: Saves, of: number, width: number): { clean: number; helpers: number; big: number; reload: number; empty: number } {
  const cells = (x: number) => Math.round((width * x) / Math.max(of, 1e-9))
  const total = Math.min(width, Math.max(1, cells(share)))
  const helpers = Math.min(total, cells(s.helpers))
  const big = Math.min(total - helpers, cells(s.big))
  const reload = Math.min(total - helpers - big, cells(s.reload))
  return { clean: total - helpers - big - reload, helpers, big, reload, empty: width - total }
}

export function busiest(m: Month): string {
  const top = m.daily.indexOf(Math.max(...m.daily))
  if (top < 0 || (m.daily[top] ?? 0) <= 0) return ''
  const d = new Date(m.since + top * 24 * 60 * 60_000)
  return `busiest day ${d.getUTCDate()}/${d.getUTCMonth() + 1} with ${percent(m.daily[top] ?? 0)}`
}

const SHORT_KIND: Readonly<Record<Chat['kind'], string>> = { code: 'code', writing: 'writing', browser: 'browser', web: 'research', apps: 'apps', commands: 'commands', talk: 'talking' }

type Column = { head: string; width: number; cell: (c: Chat, n: number) => string }

/** The chat table's columns for a width: the narrower the screen, the fewer. */
function chatColumns(width: number): Column[] {
  const all: Array<Column & { from: number }> = [
    { from: 0, head: '#', width: 3, cell: (_, n) => String(n) },
    { from: 0, head: 'Spend', width: 6, cell: c => percent(c.share) },
    { from: 0, head: 'Chat', width: 0, cell: c => c.title },
    { from: 110, head: 'Project', width: 26, cell: c => c.place },
    { from: 140, head: 'Work', width: 9, cell: c => SHORT_KIND[c.kind] },
    { from: 90, head: 'Helpers', width: 7, cell: c => (c.helpers === 0 ? '-' : String(c.helpers)) },
    { from: 95, head: 'Grew to', width: 7, cell: c => `${Math.round(c.peak / 1000)}K` },
    { from: 70, head: 'Save', width: 5, cell: c => percent(saveOf(c.saves)) },
    { from: 0, head: 'Next time', width: 24, cell: tip },
  ]
  const cols = all.filter(c => width >= c.from)
  const used = cols.reduce((a, c) => a + c.width + 1, 0)
  return cols.map(c => (c.head === 'Chat' ? { ...c, width: Math.min(60, Math.max(14, width - used)) } : c))
}

/** One chat's cells for the pane, which draws the title as the thing to press. */
export function chatCells(c: Chat, n: number, width: number): Array<{ head: string; text: string }> {
  return chatColumns(width).map(col => ({ head: col.head, text: pad(col.cell(c, n), col.width) }))
}

export function chatHead(width: number): string {
  return chatColumns(width).map(c => pad(c.head, c.width)).join(' ').trimEnd()
}

export function chatRow(c: Chat, n: number, width: number): string {
  return chatColumns(width).map(col => pad(col.cell(c, n), col.width)).join(' ').trimEnd()
}

export function pad(s: string, w: number): string {
  const chars = [...s]
  return chars.length > w ? `${chars.slice(0, w - 1).join('')}…` : s + ' '.repeat(w - chars.length)
}

const TEXT_WIDTH = 140

/** The whole report as text, for a terminal without the pane. */
export function reportText(p: ReportParts): string {
  const m = p.month
  const out = [headline(m)]
  if (m.chats.length > 0) {
    out.push(NOTE, '', `${chatsText(m.chats.length)}. The top 10 took ${percent(m.topTenShare)} of your spend.${p.showMoney ? ` List price: ${money(m.total)}.` : ''}`)
    out.push('', 'WHERE IT LEAKED', ...leakLines(m, p.setup).map(l => `  ${pad(l.name, 24)} up to ${pad(percent(l.share), 6)} ${l.fix}`))
    out.push('', 'WHAT YOU WERE UP TO', ...m.kinds.map(k => `  ${pad(KIND_NAMES[k.kind], 30)} ${pad(chatsText(k.chats), 10)} ${percent(k.share)}`))
    out.push('', 'BY PROJECT', ...m.places.slice(0, PLACES_SHOWN).map(p => `  ${pad(p.place === '' ? 'No folder' : p.place, 30)} ${pad(chatsText(p.chats), 10)} ${pad(percent(p.share), 6)} could save ${percent(saveOf(p.saves) / Math.max(p.share, 1e-9))} of it`))
    out.push('', 'DAY BY DAY', ...dayColumns(m.daily, 3, 2).map(l => `  ${l}`), `  ${dayAxis(m.since, m.daily.length, 2)}`, `  ${busiest(m)}`)
    out.push('', 'YOUR BIGGEST CHATS')
    out.push(`  ${chatHead(TEXT_WIDTH)}`, ...m.chats.slice(0, CHATS_SHOWN).map((c, i) => `  ${chatRow(c, i + 1, TEXT_WIDTH)}`))
    out.push('  Open one with /pointsman report <number>.')
    out.push('', 'TOOLS YOU NEVER USE', ...trimLines(p.trim, p.carried).map(l => `  ${l}`))
  }
  out.push('', 'WHAT POINTSMAN DID', ...impactLines(p.impact).map(l => `  ${l}`), ...proofLines(p.proof, p.rollback).map(l => `  ${l}`))
  const pitch = teamPitch(p.impact, p.proof, p.rollback)
  out.push('', `${pitch.text} (${pitch.url})`)
  return out.join('\n')
}

export function chatFacts(c: Chat): string[] {
  const leaks = (['helpers', 'big', 'reload'] as const).filter(k => c.saves[k] >= LEAK_MIN / 2).sort((a, b) => c.saves[b] - c.saves[a])
  return [
    `${percent(c.share)} of your 30 days · ${KIND_NAMES[c.kind]}${c.place === '' ? '' : ` · ${c.place}`} · ${helpersText(c.helpers)} · grew to ${Math.round(c.peak / 1000)}K tokens`,
    ...leaks.map(k => `${LEAK_NAMES[k]}: up to ${percent(c.saves[k])} of this chat`),
    `Next time: ${tip(c)}`,
  ]
}

function dayTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getDate()}/${d.getMonth() + 1} ${clockTime(ms)}`
}

export const STEPS_SHOWN = 20

export type StepRow = { when: string; share: number; isJump: boolean; text: string; helpers: number }

/** The chat's costliest prompts, in the order they were asked. */
export function stepRows(steps: readonly Step[]): StepRow[] {
  const top = new Set([...steps].sort((a, b) => b.cost - a.cost).slice(0, STEPS_SHOWN))
  return steps.filter(s => top.has(s)).map(s => ({ when: dayTime(s.t), share: s.share, isJump: s.isJump, text: s.text, helpers: s.helpers }))
}

/** Says when only the costliest prompts are shown. */
export function stepNote(steps: readonly Step[]): string {
  return steps.length > STEPS_SHOWN ? `The ${STEPS_SHOWN} costliest of ${steps.length} prompts, in order.` : ''
}

export function stepLines(steps: readonly Step[]): string[] {
  const lines = stepRows(steps).map(s => {
    const helpers = s.helpers === 0 ? '' : `, ${helpersText(s.helpers)} started`
    return `${s.when.padEnd(11)}  ${pad(percent(s.share), 6)} ${s.isJump ? 'COST JUMPED  ' : ''}${pad(s.text, 70).trimEnd()}${helpers}`
  })
  const more = stepNote(steps)
  return more === '' ? lines : [...lines, more]
}

export function chatText(c: Chat, steps: readonly Step[]): string {
  return [c.title, ...chatFacts(c), '', 'WHAT YOU ASKED, AND WHAT IT COST', ...stepLines(steps).map(l => `  ${l}`)].join('\n')
}

function hms(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19)
}

/** The session's own timeline: setup, tasks and every action with why. */
export function traceText(s: SessionRecord, max = 200): string {
  const head = [
    `pointsman ${s.modVersion} trace · ${s.arm} group, mode ${s.mode}${s.rolledBack ? ', rolled back' : ''} · chain ${s.chain.slice(0, 8)}`,
    `Switched on: ${s.enabled.join(', ') || 'none'}`,
    `Hook failures: ${s.hookErrors}${s.droppedRows > 0 ? ` · rows past the cap: ${s.droppedRows}` : ''}`,
  ]
  const rows: Array<{ t: number; line: string }> = []
  for (const t of s.tasks) {
    rows.push({ t: t.openedAt, line: `task ${t.n} opened` })
    if (t.closedAt !== undefined) rows.push({ t: t.closedAt, line: `task ${t.n} ${t.status} (${t.closeReason ?? ''}), ${money(t.cost)}` })
  }
  for (const a of s.actions) {
    const saved = a.saved === undefined ? '' : `, saved about ${money(a.saved)}`
    const cost = a.costUsd === undefined ? '' : `, cost ${money(a.costUsd)}`
    rows.push({ t: a.t, line: `${ACTION_NAMES[a.action]}, ${WHY_TEXT[a.why]}: ${a.what}${saved}${cost}` })
  }
  rows.sort((a, b) => a.t - b.t)
  const cutNote = rows.length > max ? [`(${rows.length - max} earlier rows not shown)`] : []
  return [...head, ...cutNote, ...rows.slice(-max).map(r => `${hms(r.t)}  ${r.line}`)].join('\n')
}
