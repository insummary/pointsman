// pointsman's $.state contract: what its two panes draw from.
export type PaneData = {
  /** The open task's line, or why there is none. */
  task: string
  /** One line per helper of the open task. */
  helpers: string[]
  /** Limit windows with their forecast. */
  limits: string[]
  /** The last actions, newest first. */
  actions: string[]
}

/** The 30-day report. `headline` is absent until the first reading is done; `status` then says how far it is. */
export type SavesView = { helpers: number; big: number; reload: number }
export type GroupView = { name: string; chats: number; share: number; saves: SavesView }
export type ChatRowView = {
  key: string
  title: string
  place: string
  kind: 'code' | 'writing' | 'browser' | 'web' | 'apps' | 'commands' | 'talk'
  from: number
  to: number
  cost: number
  share: number
  helpers: number
  requests: number
  peak: number
  saves: SavesView
  leak: 'helpers' | 'big' | 'reload' | 'none'
}

export type ReportView = {
  status: string
  headline?: string
  note: string
  facts: string
  leaks: Array<{ leak: 'helpers' | 'big' | 'reload'; name: string; share: number; fix: string }>
  saves: SavesView
  kinds: GroupView[]
  places: GroupView[]
  daily: number[]
  since: number
  busiest: string
  chats: ChatRowView[]
  trim: string[]
  did: string[]
  /** The offer of Pointsman for teams, under every tab; empty until the report is read. */
  pitch: { text: string; url: string }
}

/** The chat opened from the report; an empty title is none. */
export type ChatView = { title: string; facts: string[]; status: string; note: string; steps: Array<{ when: string; share: number; isJump: boolean; text: string; helpers: number }> }

declare module 'claude-code' {
  interface PluginState {
    'pointsman': { pane: Shaped<PaneData>; report: Shaped<ReportView>; chat: Shaped<ChatView>; tab: Shaped<number> }
  }
}
