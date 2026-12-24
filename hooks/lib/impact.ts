// What Pointsman did and what it saved, from its own session records. Every saving here is an estimate at list price:
// the same tokens priced on the model, or the path, the mod moved them away from. Proof is the comparison in stats.ts.
import type { ActionId, SessionRecord } from './ledger.ts'

export type Impact = {
  sessions: number
  /** Every helper that started, moved or not. */
  helpersRan: number
  helpersMoved: number
  helpersSaved: number
  guardAsks: number
  freshStarts: number
  freshSaved: number
  warmReturns: number
  warmSaved: number
  /** The mod's own keep-warm requests. */
  ownCost: number
  spent: number
  /** Savings less the mod's own cost. */
  net: number
  /** `net` against what would have been spent, 0 to 1. */
  share: number
}

export function impact(sessions: readonly SessionRecord[], since: number): Impact {
  const i: Impact = { sessions: 0, helpersRan: 0, helpersMoved: 0, helpersSaved: 0, guardAsks: 0, freshStarts: 0, freshSaved: 0, warmReturns: 0, warmSaved: 0, ownCost: 0, spent: 0, net: 0, share: 0 }
  for (const s of sessions) {
    const tasks = s.tasks.filter(t => t.openedAt >= since)
    if (tasks.length > 0) i.sessions += 1
    for (const t of tasks) {
      i.spent += t.cost
      i.ownCost += t.modCost
      i.helpersRan += t.helpers.length
      for (const h of t.helpers) {
        if (!h.applied) continue
        i.helpersMoved += 1
        i.helpersSaved += h.saved ?? 0
      }
    }
    for (const a of s.actions) {
      if (a.t < since || !a.applied) continue
      const is = (id: ActionId) => a.action === id
      if (is('helper-guard')) i.guardAsks += 1
      if (a.saved === undefined) continue
      if (is('fresh-chat') || is('cold-return') || is('big-chat')) {
        i.freshStarts += 1
        i.freshSaved += a.saved
      }
      if (is('keep-warm')) {
        i.warmReturns += 1
        i.warmSaved += a.saved
      }
    }
  }
  i.net = i.helpersSaved + i.freshSaved + i.warmSaved - i.ownCost
  const without = i.spent + i.net
  i.share = without > 0 ? i.net / without : 0
  return i
}

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`

export function impactLines(i: Impact): string[] {
  if (i.sessions === 0) return ['Nothing yet: Pointsman starts counting from your next chat.']
  const pct = (usd: number) => `${((100 * usd) / Math.max(1e-9, i.spent + i.net)).toFixed(1)}%`
  const out: string[] = []
  if (i.helpersMoved > 0) out.push(`Moved ${n(i.helpersMoved, 'helper')} to a cheaper model: about ${pct(i.helpersSaved)} saved`)
  if (i.freshStarts > 0) out.push(`Started ${n(i.freshStarts, 'fresh chat')}: about ${pct(i.freshSaved)} saved`)
  if (i.warmReturns > 0) out.push(`Kept the chat warm for ${n(i.warmReturns, 'return')}: about ${pct(i.warmSaved)} saved`)
  if (i.ownCost > 0) out.push(`Pointsman's own requests: ${pct(i.ownCost)} spent`)
  if (i.guardAsks > 0) out.push(`Asked you about helpers ${n(i.guardAsks, 'time')}`)
  // Say why there is no helper saving, so an empty tab is not read as "helpers saved nothing".
  if (i.helpersMoved === 0) out.push(i.helpersRan === 0 ? 'No helpers ran yet, so none were moved to a cheaper model' : `${n(i.helpersRan, 'helper')} ran and stayed on the model Claude chose for ${i.helpersRan === 1 ? 'it' : 'them'}`)
  if (i.helpersMoved === 0 && i.freshStarts === 0 && i.warmReturns === 0) return [`Watched ${n(i.sessions, 'chat')}. Nothing saved yet.`, ...out]
  return [...out, `In ${n(i.sessions, 'chat')} so far: about ${(100 * i.share).toFixed(1)}% less than without Pointsman (estimated from the same tokens at list price)`]
}
