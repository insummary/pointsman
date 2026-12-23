// Anthropic list prices in dollars per million tokens: [input, cache read].
// Cache writes cost 1.25x input for 5 minutes and 2x input for 1 hour. Output is 5x input on every model here.
// Same table as token-lab/analysis/claude_logs.py, which matched Claude Code's own cost to the cent (doc 03).
// 5.6 rates: platform.claude.com/docs/en/about-claude/pricing, checked 2026-12-22 (same as 5.5).
const RATES: Readonly<Record<string, readonly [number, number]>> = {
  'claude-opus-5-6': [4.0, 0.2],
  'claude-sonnet-5-6': [2.0, 0.1],
  'claude-opus-5-5': [4.0, 0.2],
  'claude-sonnet-5-5': [2.0, 0.1],
  'claude-haiku-5-5': [0.1, 0.01],
  'claude-fable-5-2': [8.0, 0.2],
  'claude-fable-5-1': [10.0, 0.25],
  'claude-fable-5': [10.0, 1.0],
  'claude-opus-5': [5.0, 0.5],
  'claude-opus-4-8': [5.0, 0.5],
  'claude-opus-4-7': [5.0, 0.5],
  'claude-opus-4-6': [5.0, 0.5],
  'claude-sonnet-5': [2.0, 0.2],
  'claude-sonnet-4-6': [3.0, 0.3],
  'claude-haiku-4-5': [1.0, 0.1],
}
const BY_LENGTH = Object.keys(RATES).sort((a, b) => b.length - a.length)
// Prompts over 100K tokens (input + cache read + cache write) cost 5x on Haiku 5.5 (Claude Haiku 5.5 overview, checked 2026-12-21).
const LONG_PROMPT_TOKENS = 100_000
const LONG_RATES: Readonly<Record<string, readonly [number, number]>> = {
  'claude-haiku-5-5': [0.5, 0.05],
}

function ratesFor(key: string, promptTokens: number): readonly [number, number] | undefined {
  return (promptTokens > LONG_PROMPT_TOKENS ? LONG_RATES[key] : undefined) ?? RATES[key]
}

export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_5m_input_tokens?: number
  ephemeral_1h_input_tokens?: number
  model: string
}

// What may follow a table key in a model id: nothing, a release date, or a bracketed tag such as [1m].
// A bare prefix match would price claude-opus-5-6 as claude-opus-5, a different model at a different price.
const SUFFIX = /^(-\d{8})?(\[[^\]]*\])?$/

/** The price-table key for a model id, or undefined for one we cannot price, including any model newer than the table. */
export function family(model: string): string | undefined {
  return BY_LENGTH.find(k => model.startsWith(k) && SUFFIX.test(model.slice(k.length)))
}

/** List-price cost of one response in dollars, or undefined when the model is not in the table. */
export function priceUsage(u: Usage): number | undefined {
  const key = family(u.model)
  if (key === undefined) return undefined
  const rate = ratesFor(key, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
  if (rate === undefined) return undefined
  const [input, cacheRead] = rate
  const oneHour = u.ephemeral_1h_input_tokens ?? 0
  // Claude Code's /cost prices any write without a named lifetime as five minutes.
  const fiveMin = u.cache_creation_input_tokens - oneHour
  const dollars =
    u.input_tokens * input +
    u.output_tokens * input * 5 +
    u.cache_read_input_tokens * cacheRead +
    fiveMin * input * 1.25 +
    oneHour * input * 2
  return dollars / 1e6
}

/** Model tier by cost, for comparing a parent with a helper. */
export function tier(model: string): 'haiku' | 'sonnet' | 'opus' | 'fable' | 'unknown' {
  const m = model.toLowerCase()
  if (m.includes('fable')) return 'fable'
  if (m.includes('opus')) return 'opus'
  if (m.includes('sonnet')) return 'sonnet'
  if (m.includes('haiku')) return 'haiku'
  return 'unknown'
}

/** Base input price in dollars per token and the cache-read price for a prompt of that size, or undefined for an unknown model. */
export function inputRates(model: string, promptTokens = 0): { input: number; read: number } | undefined {
  const key = family(model)
  const rate = key === undefined ? undefined : ratesFor(key, promptTokens)
  if (rate === undefined) return undefined
  return { input: rate[0] / 1e6, read: rate[1] / 1e6 }
}

/** The write multiplier of a cache lifetime: 1.25 for five minutes, 2 for one hour. */
export function writeMultiplier(ttl: '5m' | '1h'): number {
  return ttl === '1h' ? 2 : 1.25
}
