// Session records for the pure tests, built the way begin() builds them.
import { ACTION_IDS, closeTask, newSession, openTask, type ActionId, type Arm, type SessionRecord, type TaskStatus } from '../hooks/lib/ledger.ts'

export type Fake = {
  chain?: string
  mode?: 'on' | 'shadow'
  rolledBack?: boolean
  enabled?: readonly ActionId[]
  now?: number
  engineVersion?: string
}

export function session(id: string, arm: Arm, o: Fake = {}): SessionRecord {
  return newSession({
    id,
    chain: o.chain ?? id,
    arm,
    mode: o.mode ?? 'on',
    rolledBack: o.rolledBack ?? false,
    enabled: [...(o.enabled ?? ACTION_IDS)],
    now: o.now ?? 0,
    engineVersion: o.engineVersion,
  })
}

/** Adds closed tasks: [cost, status, closeReason]. */
export function withTasks(s: SessionRecord, tasks: ReadonlyArray<readonly [number, Exclude<TaskStatus, 'open'>, string?]>): SessionRecord {
  for (const [cost, status, reason] of tasks) {
    const t = openTask(s, s.startedAt)
    t.cost = cost
    closeTask(t, status, reason ?? 'tests passed after the last edit', s.startedAt + 1)
  }
  return s
}
