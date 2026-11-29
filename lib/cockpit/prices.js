/**
 * API list prices per million tokens, used only to show what subscription usage
 * would have cost on the pay-as-you-go API. Checked 2026-11-29 against the
 * providers' own pricing pages:
 *   Anthropic https://platform.claude.com/docs/en/about-claude/pricing
 *   xAI       https://docs.x.ai/developers/pricing
 * The uncensored routes yeta and abliteratedllm take their rates from the omp
 * catalog (~/.omp/agent/models.yml, read 2026-11-29).
 * A model that is not listed here is counted but not priced.
 */

export const PRICES_CHECKED = '2026-11-29'

/**
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite5m?: number, cacheWrite1h?: number }} Rate
 * @typedef {{ match: RegExp, rate: Rate, longPrompt?: { over: number, atLeast?: boolean, rate: Rate } }} PriceRow
 */

/** @type {Record<string, PriceRow[]>} */
const TABLE = {
  anthropic: [
    { match: /fable-5-2/, rate: { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 } },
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
  yeta: [
    { match: /deepseek-v4\.1-flash-uncensored/, rate: { input: 0.08, output: 0.35, cacheRead: 0.01 } }
  ],
  abliteratedllm: [
    { match: /glm-5\.3-flash-abliterated/, rate: { input: 0.0977, output: 0.3421, cacheRead: 0.0098 } },
    { match: /glm-5\.3-cyber-abliterated/, rate: { input: 0.9, output: 1.8, cacheRead: 0.135 } },
    { match: /kimi-k3\.1-pro-abliterated/, rate: { input: 1.35, output: 2.7, cacheRead: 0.135 } }
  ]
}

/**
 * @typedef {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} Usage
 */

const n = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

/**
 * The list-price value in USD of one call, or undefined when the model has no
 * listed price. Cache writes use the 1-hour rate unless the call asked for 5 min.
 * @param {string} provider
 * @param {string} model
 * @param {Usage} usage
 * @param {{ cacheTtl?: '5m'|'1h' }} [options]
 */
export function listPrice(provider, model, usage, options = {}) {
  const row = (TABLE[provider] || []).find(entry => entry.match.test(String(model || '')))
  if (!row) return undefined
  const input = n(usage.inputTokens)
  const cacheRead = n(usage.cacheReadTokens)
  const cacheWrite = n(usage.cacheWriteTokens)
  const prompt = input + cacheRead + cacheWrite
  // xAI bills the higher rate from 200k prompt tokens on; Anthropic Haiku above 100k.
  const long = row.longPrompt && (row.longPrompt.atLeast ? prompt >= row.longPrompt.over : prompt > row.longPrompt.over)
  const rate = long && row.longPrompt ? row.longPrompt.rate : row.rate
  const writeRate = options.cacheTtl === '5m'
    ? (rate.cacheWrite5m ?? rate.input)
    : (rate.cacheWrite1h ?? rate.cacheWrite5m ?? rate.input)
  return (input * rate.input + n(usage.outputTokens) * rate.output + cacheRead * rate.cacheRead + cacheWrite * writeRate) / 1_000_000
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
