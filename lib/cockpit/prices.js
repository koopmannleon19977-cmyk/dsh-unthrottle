/**
 * API list prices per million tokens. They show what subscription usage would
 * have cost on the pay-as-you-go API, rank pool members for cheapest-adequate,
 * and are what a pool's monthlyCapUsd is held against. Every key names the
 * vendor whose page its rows were checked against, with the date, right above
 * the rows. A model that is not listed here is counted but not priced, never
 * guessed. A provider id is chosen by whoever writes the descriptor, so a route
 * the table does not name by id is priced by the vendor its endpoint bills at
 * (`priceProviderOf`).
 */

export const PRICES_CHECKED = '2026-12-06'

/**
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite5m?: number, cacheWrite1h?: number }} Rate
 * @typedef {{ match: RegExp, rate: Rate, longPrompt?: { over: number, atLeast?: boolean, rate: Rate } }} PriceRow
 */

/** @type {Record<string, PriceRow[]>} */
const TABLE = {
  // https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-06)
  anthropic: [
    // Fable 5.2 is the Fable line's flagship; Mythos 5.2 is the same model at
    // the same prices.
    { match: /(fable|mythos)-5-2/, rate: { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 } },
    // 5.1 reads a cache hit at 0.025x input, plain 5 at the 0.1x most models pay.
    { match: /(fable|mythos)-5-1(?![a-z0-9-])/, rate: { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 } },
    { match: /(fable|mythos)-5(?![a-z0-9-])/, rate: { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 } },
    { match: /opus-5-5/, rate: { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 } },
    { match: /opus-5(?!-)/, rate: { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 } },
    { match: /opus-4-[5-8]/, rate: { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 } },
    { match: /sonnet-5-5/, rate: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 } },
    { match: /sonnet-5(?!-)/, rate: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 } },
    { match: /sonnet-4-[56]/, rate: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 } },
    {
      match: /haiku-5-5/,
      rate: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 },
      longPrompt: { over: 100_000, rate: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 } }
    },
    { match: /haiku-4-5/, rate: { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 } }
  ],
  // https://platform.openai.com/docs/pricing (checked 2026-12-06)
  openai: [
    // Standard processing. Short context is up to 272k prompt tokens, long
    // context the tier above it. The page's 30m cache write maps to the 5m write
    // slot and its 12h write to the 1h one; a model the page lists without a
    // cached or write rate keeps only the rates it does list, and a write falls
    // back to the input rate.
    { match: /gpt-6\.2-astra(?![a-z0-9-])/, rate: { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 20 }, longPrompt: { over: 272_000, rate: { input: 16, output: 60, cacheRead: 0.8, cacheWrite5m: 20, cacheWrite1h: 40 } } },
    { match: /gpt-6\.2-sol(?![a-z0-9-])/, rate: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 5 }, longPrompt: { over: 272_000, rate: { input: 4, output: 15, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 10 } } },
    { match: /gpt-6-astra(?![a-z0-9-])/, rate: { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 25 }, longPrompt: { over: 272_000, rate: { input: 20, output: 75, cacheRead: 2, cacheWrite5m: 25, cacheWrite1h: 50 } } },
    { match: /gpt-6-sol(?![a-z0-9-])/, rate: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 5 }, longPrompt: { over: 272_000, rate: { input: 4, output: 15, cacheRead: 0.4, cacheWrite5m: 5, cacheWrite1h: 10 } } },
    { match: /gpt-6\.1-sol(?![a-z0-9-])/, rate: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 5 }, longPrompt: { over: 272_000, rate: { input: 4, output: 15, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 10 } } },
    { match: /gpt-6\.1-terra(?![a-z0-9-])/, rate: { input: 1, output: 5, cacheRead: 0.05, cacheWrite5m: 1.25, cacheWrite1h: 2.5 }, longPrompt: { over: 272_000, rate: { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 5 } } },
    { match: /gpt-6-luna(?![a-z0-9-])/, rate: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.25 }, longPrompt: { over: 272_000, rate: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite5m: 0.25, cacheWrite1h: 0.5 } } },
    { match: /gpt-5\.6-sol(?![a-z0-9-])/, rate: { input: 5, output: 30, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 12.5 }, longPrompt: { over: 272_000, rate: { input: 10, output: 45, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 25 } } },
    { match: /gpt-5\.6-terra(?![a-z0-9-])/, rate: { input: 2, output: 12, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 5 }, longPrompt: { over: 272_000, rate: { input: 4, output: 18, cacheRead: 0.4, cacheWrite5m: 5, cacheWrite1h: 10 } } },
    { match: /gpt-5\.6-luna(?![a-z0-9-])/, rate: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite5m: 0.25, cacheWrite1h: 0.5 }, longPrompt: { over: 272_000, rate: { input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite5m: 0.5, cacheWrite1h: 1 } } },
    { match: /gpt-5\.5(?![a-z0-9-])/, rate: { input: 5, output: 30, cacheRead: 0.5 }, longPrompt: { over: 272_000, rate: { input: 10, output: 45, cacheRead: 1 } } },
    { match: /gpt-5\.4(?![a-z0-9-])/, rate: { input: 2.5, output: 15, cacheRead: 0.25 }, longPrompt: { over: 272_000, rate: { input: 5, output: 22.5, cacheRead: 0.5 } } },
    { match: /chat-latest(?![a-z0-9-])/, rate: { input: 5, output: 30, cacheRead: 0.5 } }
  ],
  // https://ai.google.dev/gemini-api/docs/pricing (checked 2026-12-06)
  google: [
    // Standard tier. These routes cache implicitly, so the context-caching price
    // is the read price; a lite or image variant keeps its own row or none at
    // all. The Flash rows carry the promotional rate that ends 2026-12-31 and
    // doubles on 2027-01-01 ($1.50 in, $7.50 out, $0.15 cached).
    { match: /gemini-3\.1-pro(-preview)?(-customtools)?(?![a-z0-9-])/, rate: { input: 2, output: 12, cacheRead: 0.2 }, longPrompt: { over: 200_000, rate: { input: 4, output: 18, cacheRead: 0.4 } } },
    { match: /gemini-3\.1-flash-lite(?![a-z0-9-])/, rate: { input: 0.25, output: 1.5, cacheRead: 0.025 } },
    { match: /gemini-3\.5-flash-lite(?![a-z0-9-])/, rate: { input: 0.3, output: 2.5, cacheRead: 0.03 } },
    { match: /gemini-3\.6-flash(?![a-z0-9-])/, rate: { input: 0.75, output: 3.75, cacheRead: 0.075 } },
    { match: /gemini-3\.8-flash(?![a-z0-9-])/, rate: { input: 0.75, output: 3.75, cacheRead: 0.075 } },
    { match: /gemini-4-neon(?![a-z0-9-])/, rate: { input: 3, output: 15, cacheRead: 0.15 } }
  ],
  // https://docs.x.ai/developers/pricing (checked 2026-12-06)
  xai: [
    {
      match: /grok-4\.[67](?![0-9])/,
      rate: { input: 2, output: 6, cacheRead: 0.5 },
      longPrompt: { over: 200_000, atLeast: true, rate: { input: 4, output: 12, cacheRead: 1 } }
    },
    {
      match: /grok-4\.5(?![0-9])/,
      rate: { input: 2, output: 6, cacheRead: 0.3 },
      longPrompt: { over: 200_000, atLeast: true, rate: { input: 4, output: 12, cacheRead: 0.6 } }
    },
    {
      match: /grok-4\.(3|20)(?![0-9])/,
      rate: { input: 1.25, output: 2.5, cacheRead: 0.2 },
      longPrompt: { over: 200_000, atLeast: true, rate: { input: 2.5, output: 5, cacheRead: 0.4 } }
    }
  ],
  // https://api-docs.deepseek.com/quick_start/pricing (checked 2026-12-06)
  deepseek: [
    // The page bills peak and off-peak hours, off-peak at half; a booked price
    // has no clock, so these are the peak rates and an off-peak call reads as the
    // upper bound. `deepseek-flash` is the documented model name and also serves
    // the retired deepseek-v4-flash ids.
    { match: /deepseek-(v4-)?flash(?![a-z0-9-])/, rate: { input: 0.3, output: 1.2, cacheRead: 0.006 } },
    { match: /deepseek-v4-pro(?![a-z0-9-])/, rate: { input: 1.32, output: 3.96, cacheRead: 0.044 } }
  ],
  // https://docs.mistral.ai/inference/pricing (checked 2026-12-06)
  mistral: [
    // Standard tier. A model the page lists without a cached-input rate has no
    // separate one, so reads bill as input; OCR, audio and embedding models are
    // priced per page, minute or char and stay unpriced here.
    // A listed id carries its version and release date as numeric suffixes
    // (`mistral-large-4-0`, `mistral-small-4-0-26-03`); any other suffix is a
    // different model and stays unpriced.
    { match: /mistral-large-4(?:-\d+)*(?![a-z0-9-])/, rate: { input: 0.7, output: 2.1, cacheRead: 0.07 } },
    { match: /mistral-small-4(?:-\d+)*(?![a-z0-9-])/, rate: { input: 0.15, output: 0.6, cacheRead: 0.15 } },
    { match: /magistral-medium/, rate: { input: 2, output: 5, cacheRead: 2 } },
    { match: /magistral-small/, rate: { input: 0.5, output: 1.5, cacheRead: 0.5 } },
    { match: /ministral-3-?14b/, rate: { input: 0.2, output: 0.2, cacheRead: 0.2 } },
    { match: /ministral-3-?8b/, rate: { input: 0.15, output: 0.15, cacheRead: 0.15 } },
    { match: /ministral-3-?3b/, rate: { input: 0.1, output: 0.1, cacheRead: 0.1 } }
  ],
  // The omp catalog ~/.omp/agent/models.yml (read 2026-11-29, unchanged 2026-12-06)
  yeta: [
    { match: /deepseek-v4\.1-flash-uncensored/, rate: { input: 0.08, output: 0.35, cacheRead: 0.01 } }
  ],
  abliteratedllm: [
    { match: /glm-5\.3-flash-abliterated/, rate: { input: 0.0977, output: 0.3421, cacheRead: 0.0098 } },
    { match: /glm-5\.3-cyber-abliterated/, rate: { input: 0.9, output: 1.8, cacheRead: 0.135 } },
    { match: /kimi-k3\.1-pro-abliterated/, rate: { input: 1.35, output: 2.7, cacheRead: 0.135 } }
  ]
}

/** The API host whose calls bill at Anthropic's list prices. */
const ANTHROPIC_HOST = 'api.anthropic.com'

/**
 * The provider whose list prices apply to a route. A descriptor id is chosen by
 * whoever writes the file, so an id the table does not list falls back to the
 * vendor its endpoint bills at. A route pinned to Anthropic's own API host bills
 * Anthropic's rates whatever its id, while the compatible gateways (Kimi Code,
 * MiniMax) have no listed rate here.
 * @param {{ baseUrl?: string }|undefined} descriptor
 * @returns {string|undefined}
 */
export function priceProviderOf(descriptor) {
  try {
    return new URL(String(descriptor?.baseUrl || '')).host === ANTHROPIC_HOST ? 'anthropic' : undefined
  } catch {
    return undefined
  }
}

/**
 * The price rows that apply to one call: the provider's own id when the table
 * lists it, else the vendor its endpoint bills at.
 * @param {string} provider
 * @param {{ priceProvider?: string }} [options]
 * @returns {PriceRow[]}
 */
function rowsFor(provider, options = {}) {
  return TABLE[provider] || TABLE[options.priceProvider || ''] || []
}

/**
 * @typedef {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} Usage
 */

/**
 * The split of a call's cache writes by lifetime as the provider reported it
 * (`cacheWriteSplit` in lib/providers/anthropic.js). It never enters the harness
 * usage chunk; it reaches the pricing through the usage `extra`.
 * @typedef {{ m5?: number, h1?: number }} WriteSplit
 */

const n = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

/**
 * The rate row that applies to a call: xAI bills the higher rate from 200k
 * prompt tokens on, Anthropic Haiku above 100k.
 * @param {PriceRow} row
 * @param {Usage} usage
 * @returns {Rate}
 */
function rateOf(row, usage) {
  const prompt = n(usage.inputTokens) + n(usage.cacheReadTokens) + n(usage.cacheWriteTokens)
  const long = row.longPrompt && (row.longPrompt.atLeast ? prompt >= row.longPrompt.over : prompt > row.longPrompt.over)
  return long && row.longPrompt ? row.longPrompt.rate : row.rate
}

/**
 * How a call's cache writes split between the 5-minute and the 1-hour TTL. When
 * the provider reported its own split (`usage.cache_creation.ephemeral_*`, read as
 * `cacheWriteSplit`) that split is the truth and an unexplained remainder goes to
 * the TTL the call asked for; without it the whole write counts under the asked
 * TTL, which is what the API did before the split was read.
 * @param {Usage} usage
 * @param {'5m'|'1h'} [cacheTtl]
 * @param {WriteSplit} [reported]
 * @returns {{ w5: number, w1: number }}
 */
export function splitCacheWrite(usage, cacheTtl, reported) {
  const total = n(usage.cacheWriteTokens)
  const five = reported ? reported.m5 : undefined
  const hour = reported ? reported.h1 : undefined
  if (total <= 0) return { w5: 0, w1: 0 }
  if (!(typeof five === 'number' && Number.isFinite(five)) && !(typeof hour === 'number' && Number.isFinite(hour))) {
    return cacheTtl === '5m' ? { w5: total, w1: 0 } : { w5: 0, w1: total }
  }
  let w5 = n(five)
  let w1 = n(hour)
  const rest = total - w5 - w1
  if (rest > 0) {
    if (cacheTtl === '5m') w5 += rest
    else w1 += rest
  }
  const sum = w5 + w1
  if (sum > 0 && Math.abs(sum - total) > 1e-9) {
    const factor = total / sum
    w5 *= factor
    w1 *= factor
  }
  return { w5, w1 }
}

/**
 * The list-price value in USD of one call, or undefined when the model has no
 * listed price. Cache writes use the reported TTL split, or the asked TTL when
 * the answer did not carry one. A route whose id the table does not list is
 * priced through the `priceProvider` its endpoint bills at.
 * @param {string} provider
 * @param {string} model
 * @param {Usage} usage
 * @param {{ cacheTtl?: '5m'|'1h', cacheWriteSplit?: WriteSplit, priceProvider?: string }} [options]
 */
export function listPrice(provider, model, usage, options = {}) {
  const row = rowsFor(provider, options).find(entry => entry.match.test(String(model || '')))
  if (!row) return undefined
  const input = n(usage.inputTokens)
  const cacheRead = n(usage.cacheReadTokens)
  const rate = rateOf(row, usage)
  const { w5, w1 } = splitCacheWrite(usage, options.cacheTtl, options.cacheWriteSplit)
  const writeUsd = w5 * (rate.cacheWrite5m ?? rate.input) + w1 * (rate.cacheWrite1h ?? rate.cacheWrite5m ?? rate.input)
  return (input * rate.input + n(usage.outputTokens) * rate.output + cacheRead * rate.cacheRead + writeUsd) / 1_000_000
}

/**
 * The token classes of one call for the meter calibration (lib/meter.js), each
 * weighted by the call model's list INPUT price per token so that families are
 * comparable: `weighted` is [input, cacheRead, cacheWrite5m, cacheWrite1h,
 * output] in input-price dollars, `price` the input price per token, and
 * `listed` the same five classes at their own list rate (so the class's list
 * multiplier is listed over weighted). Cache writes use the reported TTL split,
 * or the asked TTL when the answer did not carry one; reasoning tokens are part
 * of the output count. Undefined when the model has no listed price.
 * @param {string} provider
 * @param {string} model
 * @param {Usage} usage
 * @param {{ cacheTtl?: '5m'|'1h', cacheWriteSplit?: WriteSplit, priceProvider?: string }} [options]
 * @returns {{ price: number, weighted: number[], listed: number[] } | undefined}
 */
export function tokenClasses(provider, model, usage, options = {}) {
  const row = rowsFor(provider, options).find(entry => entry.match.test(String(model || '')))
  if (!row) return undefined
  const rate = rateOf(row, usage)
  const price = rate.input / 1_000_000
  if (!(price > 0)) return undefined
  const { w5, w1 } = splitCacheWrite(usage, options.cacheTtl, options.cacheWriteSplit)
  const tokens = [n(usage.inputTokens), n(usage.cacheReadTokens), w5, w1, n(usage.outputTokens)]
  const listRates = [
    rate.input,
    rate.cacheRead,
    rate.cacheWrite5m ?? rate.input,
    rate.cacheWrite1h ?? rate.cacheWrite5m ?? rate.input,
    rate.output
  ]
  return {
    price,
    weighted: tokens.map(count => count * price),
    listed: tokens.map((count, index) => (count * listRates[index]) / 1_000_000)
  }
}

/**
 * The call shape `estimateCallUsd` prices: 20,000 uncached input and 2,000
 * output tokens, a 10:1 mix typical of an agent turn. It is an assumption for
 * ranking members against each other, not a forecast of any real call; cache
 * reads and long-prompt tiers are left out on purpose so the ranking follows
 * the plain input and output list prices.
 */
export const ASSUMED_CALL = Object.freeze({ inputTokens: 20_000, outputTokens: 2_000 })

/**
 * Estimated list-price cost in USD of one call of the assumed shape, or
 * undefined when the model has no listed price.
 * @param {string} provider
 * @param {string} model
 */
export function estimateCallUsd(provider, model) {
  return listPrice(provider, model, ASSUMED_CALL)
}
