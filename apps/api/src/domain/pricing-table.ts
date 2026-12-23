export interface ModelPricing {
  inputPer1M: number
  outputPer1M: number
  cacheReadPer1M?: number
  /** 5-minute cache write. */
  cacheCreationPer1M?: number
  /** 1-hour cache write — the TTL Claude Code uses for nearly every write. */
  cacheCreation1hPer1M?: number
  /** Rate card for requests whose prompt (input + cache reads + cache writes)
   *  is longer than `aboveTokens`; replaces every rate for that request. */
  longPrompt?: { aboveTokens: number; pricing: ModelPricing }
}

/** Cache writes follow one rule on every Claude model: 1.25x input for the
 *  5-minute TTL, 2x input for 1 hour. Cache reads do not, so they are explicit. */
function rates(input: number, output: number, cacheRead: number): ModelPricing {
  return {
    inputPer1M: input,
    outputPer1M: output,
    cacheReadPer1M: cacheRead,
    cacheCreationPer1M: input * 1.25,
    cacheCreation1hPer1M: input * 2,
  }
}

// Published first-party API rates, USD per 1M tokens, checked 2026-12-23:
// https://platform.claude.com/docs/en/about-claude/pricing
//
// Dated ids resolve by prefix in declaration order, so a longer id must come
// before the shorter one it starts with (`claude-opus-5-5` before `claude-opus-5`).
const PRICING: Record<string, ModelPricing> = {
  // Claude 5 family
  'claude-opus-5-6':   rates(4, 20, 0.20),
  'claude-opus-5-5':   rates(4, 20, 0.20),
  'claude-opus-5':     rates(5, 25, 0.50),
  'claude-sonnet-5-6': rates(2, 10, 0.10),
  'claude-sonnet-5-5': rates(2, 10, 0.10),
  'claude-sonnet-5':   rates(2, 10, 0.20),
  'claude-fable-5-2':  rates(8, 40, 0.20),
  'claude-fable-5-1':  rates(10, 50, 0.25),
  'claude-fable-5':    rates(10, 50, 1.00),
  'claude-haiku-5-5':  {
    ...rates(0.10, 0.50, 0.01),
    longPrompt: { aboveTokens: 100_000, pricing: rates(0.50, 2.50, 0.05) },
  },
  // Prior generation
  'claude-opus-4-8':   rates(5, 25, 0.50),
  'claude-opus-4-7':   rates(5, 25, 0.50),
  'claude-opus-4-6':   rates(5, 25, 0.50),
  'claude-sonnet-4-6': rates(3, 15, 0.30),
  'claude-haiku-4-5':  rates(1, 5, 0.10),
  // Legacy aliases — catch older ids by prefix
  'claude-sonnet':     rates(3, 15, 0.30),
  'claude-opus':       rates(15, 75, 1.50),
  'claude-haiku':      rates(0.80, 4, 0.08),
}

const DEFAULT_PRICING: ModelPricing = {
  inputPer1M: 3.0,
  outputPer1M: 15.0,
}

export function getPricing(model: string | undefined): ModelPricing {
  if (!model) return DEFAULT_PRICING

  // exact match
  if (PRICING[model]) return PRICING[model]!

  // partial match on prefix (e.g. "claude-sonnet-4-6-20251022" → "claude-sonnet-4-6")
  for (const [key, pricing] of Object.entries(PRICING)) {
    if (model.startsWith(key)) return pricing
  }

  return DEFAULT_PRICING
}

/**
 * Cost in USD. `cacheCreation` is the total cache-write count; `cacheCreation1h`
 * is the part of it written with the 1-hour TTL (the rest is billed as 5-minute).
 *
 * Call this per request: `longPrompt` tiers are decided by one request's prompt
 * size, so feeding it a session total would pick the wrong tier.
 */
export function computeCost(
  tokens: {
    input: number
    output: number
    cacheRead?: number
    cacheCreation?: number
    cacheCreation1h?: number
  },
  model: string | undefined,
): number {
  const cacheRead = tokens.cacheRead ?? 0
  const cacheCreation = tokens.cacheCreation ?? 0
  const write1h = Math.min(tokens.cacheCreation1h ?? 0, cacheCreation)
  const write5m = cacheCreation - write1h

  let p = getPricing(model)
  if (p.longPrompt && tokens.input + cacheRead + cacheCreation > p.longPrompt.aboveTokens) {
    p = p.longPrompt.pricing
  }

  return (
    tokens.input * p.inputPer1M +
    tokens.output * p.outputPer1M +
    cacheRead * (p.cacheReadPer1M ?? 0) +
    write5m * (p.cacheCreationPer1M ?? 0) +
    write1h * (p.cacheCreation1hPer1M ?? p.cacheCreationPer1M ?? 0)
  ) / 1_000_000
}
