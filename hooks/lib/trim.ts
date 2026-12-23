// Tool trim: which connected servers and skills sit in every request but were never used in the period. Advice only.
import { inputRates } from './prices.ts'

/** Under this many tokens a server or a plugin's skills are not worth a line. */
export const TRIM_MIN_TOKENS = 300

export type Loaded = {
  tools: ReadonlyArray<{ name: string; serverName: string; tokens: number; isLoaded: boolean }>
  skills: ReadonlyArray<{ name: string; pluginName?: string; tokens: number }>
}

export type Unused = { name: string; what: 'server' | 'plugin'; tokens: number; items: number }

/** `claude.ai Gmail` and `claude_ai_Gmail` are one server: the log has the second spelling. */
function plain(name: string): string {
  return name.replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase()
}

/** A tool whose schema waits for a search costs only its name in the list, about 4 characters a token. */
function weight(t: { name: string; tokens: number; isLoaded: boolean }): number {
  return t.isLoaded ? t.tokens : Math.ceil(t.name.length / 4)
}

export function unused(l: Loaded, servers: Readonly<Record<string, number>>, skills: Readonly<Record<string, number>>): Unused[] {
  const used = new Set(Object.keys(servers).map(plain))
  const usedPlugins = new Set<string>()
  // A plugin's skill is logged as `plugin:skill`; one of its tools as `mcp__plugin_<plugin>_<server>__tool`.
  for (const s of Object.keys(skills)) if (s.includes(':')) usedPlugins.add(plain(s.split(':')[0] ?? s))
  const out: Unused[] = []
  const byServer = new Map<string, Unused>()
  for (const t of l.tools) {
    const u = byServer.get(t.serverName) ?? { name: t.serverName, what: 'server' as const, tokens: 0, items: 0 }
    u.tokens += weight(t)
    u.items += 1
    byServer.set(t.serverName, u)
  }
  for (const u of byServer.values()) if (!used.has(plain(u.name))) out.push(u)
  const byPlugin = new Map<string, Unused>()
  for (const s of l.skills) {
    if (s.pluginName === undefined) continue
    const u = byPlugin.get(s.pluginName) ?? { name: s.pluginName, what: 'plugin' as const, tokens: 0, items: 0 }
    u.tokens += s.tokens
    u.items += 1
    byPlugin.set(s.pluginName, u)
  }
  for (const u of byPlugin.values()) {
    const p = plain(u.name)
    const hasUsedServer = [...used].some(s => s.startsWith(`plugin_${p}_`))
    if (!usedPlugins.has(p) && !hasUsedServer) out.push(u)
  }
  return out.filter(u => u.tokens >= TRIM_MIN_TOKENS).sort((a, b) => b.tokens - a.tokens)
}

/** What carrying those tokens in every main request cost, as a share of the period, at the cache-read price. */
export function carryShare(tokens: number, mainRequests: number, model: string, total: number): number {
  const rates = inputRates(model)
  return rates === undefined || total <= 0 ? 0 : (tokens * mainRequests * rates.read) / total
}
