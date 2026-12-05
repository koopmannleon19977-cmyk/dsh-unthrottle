/**
 * The fit check's arithmetic: a lower bound on what a request's prompt costs
 * of a plan window, and whether that fits in what the window has left. It only
 * ever prices the prompt, at the cheapest prompt class; the unknown output
 * length is never guessed, so the bound can only be too low, never too high.
 */

import { listPrice, tokenClasses } from './cockpit/prices.js'

/** The share of a window kept free for the answer and the next turn. */
export const FIT_RESERVE_SHARE = 0.02
/** What one image block counts, whatever its encoded size. */
export const FIT_IMAGE_TOKENS = 2_000

/**
 * The usage field of each prompt class, in the meter's class order.
 * @type {ReadonlyArray<{ field: 'inputTokens'|'cacheReadTokens'|'cacheWriteTokens', cacheTtl?: '5m'|'1h' }>}
 */
const PROMPT_CLASSES = Object.freeze([
  { field: 'inputTokens' },
  { field: 'cacheReadTokens' },
  { field: 'cacheWriteTokens', cacheTtl: '5m' },
  { field: 'cacheWriteTokens', cacheTtl: '1h' }
])

/**
 * The request with every image block replaced by a bare marker, and the
 * number of images. The encoded bytes of an image say nothing about its
 * tokens, and counting them would turn one screenshot into a full window.
 * @param {unknown} value
 * @param {{ images: number }} count
 * @returns {unknown}
 */
function withoutImageData(value, count) {
  if (Array.isArray(value)) return value.map(item => withoutImageData(item, count))
  if (!value || typeof value !== 'object') return value
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.type === 'image') {
    count.images += 1
    return { type: 'image' }
  }
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, item] of Object.entries(record)) out[key] = withoutImageData(item, count)
  return out
}

/**
 * A rough prompt size: the request's JSON bytes over four, and a flat
 * FIT_IMAGE_TOKENS per image block.
 * @param {{ messages?: unknown, system?: unknown, tools?: unknown }|undefined} request
 */
export function estimateRequestTokens(request) {
  const count = { images: 0 }
  const body = withoutImageData({ messages: request?.messages, system: request?.system, tools: request?.tools }, count)
  return Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 4) + count.images * FIT_IMAGE_TOKENS
}

/**
 * Prompt tokens in the prompt class a ready meter weighs least, as a usage
 * record and the cache lifetime its price needs; list cache reads without a
 * meter. The output class never counts: a prompt is no output.
 * @param {number} tokens
 * @param {{ model?: string, weights?: number[] }} [meter]
 * @returns {{ usage: Record<string, number>, cacheTtl?: '5m'|'1h' }}
 */
export function cheapestPromptUsage(tokens, meter) {
  const weights = meter?.model === 'meter' && Array.isArray(meter.weights) ? meter.weights : undefined
  let cheapest = 1
  if (weights) {
    cheapest = 0
    for (let index = 1; index < PROMPT_CLASSES.length; index += 1) {
      if (weights[index] < weights[cheapest]) cheapest = index
    }
  }
  const kind = PROMPT_CLASSES[cheapest]
  return { usage: { [kind.field]: tokens }, ...(kind.cacheTtl ? { cacheTtl: kind.cacheTtl } : {}) }
}

/**
 * The share (0..1) of a plan window the prompt costs at least, or undefined
 * when the window's rate is still being learned or the model has no price.
 * With a ready meter the prompt is priced in the prompt class the meter weighs
 * least; without it, as list-price cache reads. The output class never counts.
 * @param {{
 *   tokens: number,
 *   provider: string,
 *   model: string,
 *   account: string,
 *   window: string,
 *   planRates?: { shareOf: (account: string, window: string, usd: number, classes?: any) => number|undefined },
 *   meter?: { model?: string, weights?: number[] }
 * }} input
 * @returns {number|undefined}
 */
export function promptShare(input) {
  const { tokens, provider, model, account, window, planRates, meter } = input
  if (!planRates || typeof planRates.shareOf !== 'function' || !(tokens > 0)) return undefined
  try {
    const weights = meter?.model === 'meter' && Array.isArray(meter.weights) ? meter.weights : undefined
    if (weights) {
      let cheapest = 0
      for (let index = 1; index < PROMPT_CLASSES.length; index += 1) {
        if (weights[index] < weights[cheapest]) cheapest = index
      }
      const kind = PROMPT_CLASSES[cheapest]
      const usage = { [kind.field]: tokens }
      const options = kind.cacheTtl ? { cacheTtl: kind.cacheTtl } : {}
      const usd = listPrice(provider, model, usage, options)
      const classes = tokenClasses(provider, model, usage, options)
      if (usd === undefined || !classes) return undefined
      return finite(planRates.shareOf(account, window, usd, classes))
    }
    const usd = listPrice(provider, model, { cacheReadTokens: tokens })
    if (usd === undefined) return undefined
    return finite(planRates.shareOf(account, window, usd))
  } catch {
    return undefined
  }
}

/** @param {unknown} value */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * The fit check the hub asks before it sends a request to a member: the
 * prompt's lower-bound share of each window the member's account reports,
 * against what that window has left. Undefined when the mode is off, so the
 * estimator never runs. Anything unknown allows: no reading, a reading past
 * its reset, a rate still being learned, a model without a price.
 * @param {{
 *   mode?: string,
 *   usage?: { get: (account: string) => any },
 *   planRates?: { shareOf: (account: string, window: string, usd: number, classes?: any) => number|undefined, estimate?: (account: string, reading: any) => ReadonlyArray<any> },
 *   now?: () => number
 * }} input
 */
export function createFitCheck({ mode, usage, planRates, now = Date.now }) {
  if (mode !== 'warn' && mode !== 'enforce') return undefined
  /** One estimate per request, however many members are asked. */
  const tokensOf = new WeakMap()
  let warnings = 0
  let blocks = 0

  /**
   * @param {{ provider: string, model: string, slot?: string }} member
   * @param {any} options the request
   * @returns {{ action: 'allow'|'warn'|'block', window?: string, needed?: number, remaining?: number, resetAt?: string }}
   */
  function check(member, options) {
    /** @type {{ action: 'allow' }} */
    const allow = { action: 'allow' }
    if (!member || typeof member.provider !== 'string') return allow
    const account = member.slot ? `${member.provider}@${member.slot}` : member.provider
    const reading = typeof usage?.get === 'function' ? usage.get(account) : undefined
    if (!reading || !Array.isArray(reading.windows)) return allow
    // Without a reset the reading cannot be dated: the overage claim drops it,
    // and a member the gate skips sends no request that could bring a new one.
    const resetAt = typeof reading.resetAt === 'string' ? Date.parse(reading.resetAt) : Number.NaN
    if (!Number.isFinite(resetAt) || resetAt <= now()) return allow
    const keyed = options !== null && typeof options === 'object'
    let tokens = keyed ? tokensOf.get(options) : undefined
    if (tokens === undefined) {
      tokens = estimateRequestTokens(options)
      if (keyed) tokensOf.set(options, tokens)
    }
    /** @type {ReadonlyArray<any>} */
    let rates = []
    try {
      rates = typeof planRates?.estimate === 'function' ? planRates.estimate(account, reading) : []
    } catch {
      rates = []
    }
    /** @type {{ window: string, needed: number, remaining: number }|undefined} */
    let worst
    for (const entry of reading.windows) {
      if (!entry || typeof entry.window !== 'string' || typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) continue
      const meter = Array.isArray(rates) ? rates.find(rate => rate && rate.window === entry.window)?.meter : undefined
      const needed = promptShare({ tokens, provider: member.provider, model: member.model, account, window: entry.window, planRates, meter })
      if (needed === undefined) continue
      const decision = decideFit({ needed, utilization: Math.min(1, Math.max(0, entry.utilization)) })
      if (!decision.fits && (!worst || needed - decision.remaining > worst.needed - worst.remaining)) {
        worst = { window: entry.window, needed, remaining: decision.remaining }
      }
    }
    if (!worst) return allow
    return {
      action: mode === 'enforce' ? 'block' : 'warn',
      ...worst,
      ...(typeof reading.resetAt === 'string' ? { resetAt: reading.resetAt } : {})
    }
  }

  return {
    check,
    /**
     * Count a call the gate warned about, or the members it skipped.
     * @param {string} action
     * @param {number} [count]
     */
    note(action, count = 1) {
      const n = Number.isInteger(count) && count > 0 ? count : 1
      if (action === 'warn') warnings += 1
      else if (action === 'block') blocks += n
    },
    status: () => ({ state: mode, warnings, blocks })
  }
}

/**
 * Whether a prompt share fits in what is left of the window after the reserve.
 * @param {{ needed: number, utilization: number, reserve?: number }} input
 * @returns {{ fits: boolean, remaining: number }}
 */
export function decideFit({ needed, utilization, reserve = FIT_RESERVE_SHARE }) {
  const remaining = Math.max(0, 1 - utilization - reserve)
  return { fits: needed <= remaining, remaining }
}
