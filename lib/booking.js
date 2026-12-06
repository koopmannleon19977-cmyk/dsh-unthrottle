/**
 * Book one served call into the plan-unit ledger.
 *
 * The ledger itself is pure storage; this module turns a provider usage chunk
 * into an entry with raw token classes, the list-price USD and, when the plan
 * rate is ready, the call's share of its fullest window. A ledger or meter
 * failure never touches the conversation: the call returns undefined.
 */

import { listPrice, splitCacheWrite, tokenClasses } from './cockpit/prices.js'

/** @param {unknown} value */
const token = value => Math.max(0, Math.round(typeof value === 'number' && Number.isFinite(value) ? value : 0))

/**
 * @param {any} used
 * @param {{ cacheTtl?: '5m'|'1h', cacheWriteSplit?: { m5?: number, h1?: number } }} options
 */
function countsOf(used, options) {
  const { w5, w1 } = splitCacheWrite(used, options.cacheTtl, options.cacheWriteSplit)
  return {
    input: token(used.inputTokens),
    cacheRead: token(used.cacheReadTokens),
    cacheWrite5m: token(w5),
    cacheWrite1h: token(w1),
    output: token(used.outputTokens)
  }
}

/**
 * The share of an account's fullest plan window one call used, at list price
 * through the learned rate, or undefined while the rate is learned or the
 * model has no price. Used for the cost of a failed pool attempt, which is
 * never booked as a served call.
 * @param {{
 *   provider: string,
 *   model: string,
 *   used: any,
 *   account: string,
 *   planRates?: { shareOf?: (account: string, window: string, usd: number, classes?: any) => number|undefined },
 *   usage?: { get: (account: string) => any }
 * }} input
 */
export function shareOfCall(input) {
  const { provider, model, used, account, planRates, usage } = input
  if (!used || !planRates || typeof planRates.shareOf !== 'function') return undefined
  try {
    const reading = usage && typeof usage.get === 'function' ? usage.get(account) : undefined
    const window = Array.isArray(reading?.windows) ? reading.windows.find(item => typeof item?.window === 'string' && item.window)?.window : undefined
    if (!window) return undefined
    const usd = listPrice(provider, model, used)
    if (usd === undefined) return undefined
    const value = planRates.shareOf(account, window, usd, tokenClasses(provider, model, used))
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {{
 *   provider: string,
 *   model: string,
 *   used: any,
 *   extra?: { account?: string, client?: string, sessionId?: string, purpose?: string, cacheTtl?: '5m'|'1h', cacheWriteSplit?: { m5?: number, h1?: number }, priceProvider?: string, attempt?: string, estimated?: boolean },
 *   ledger?: { book: (entry: any) => any },
 *   planRates?: { shareOf?: (account: string, window: string, usd: number, classes: any) => number|undefined, estimate?: (account: string, reading: any) => ReadonlyArray<any> },
 *   usage?: { get: (account: string) => any },
 *   now?: (() => number) | number
 * }} input
 */
export function bookUsage(input) {
  const { provider, model, used, ledger, planRates, usage } = input
  const extra = input.extra || {}
  if (!ledger || typeof ledger.book !== 'function' || !used) return undefined
  const account = typeof extra.account === 'string' && extra.account ? extra.account : provider
  const client = typeof extra.client === 'string' && extra.client ? extra.client : 'dsh'
  const reading = usage && typeof usage.get === 'function' ? usage.get(account) : undefined
  // The reading lists the fullest window first; a call books a share of each.
  /** @type {string[]} */
  const windows = Array.isArray(reading?.windows)
    ? reading.windows.map(item => item?.window).filter(window => typeof window === 'string' && window !== '')
    : []
  /** @type {{ cacheTtl?: '5m'|'1h', cacheWriteSplit?: { m5?: number, h1?: number }, priceProvider?: string }} */
  const priceOptions = {}
  if (extra.cacheTtl) priceOptions.cacheTtl = extra.cacheTtl
  if (extra.cacheWriteSplit) priceOptions.cacheWriteSplit = extra.cacheWriteSplit
  if (typeof extra.priceProvider === 'string' && extra.priceProvider) priceOptions.priceProvider = extra.priceProvider
  const usd = listPrice(provider, model, used, priceOptions)
  const classes = tokenClasses(provider, model, used, priceOptions)
  /** @type {Array<{ window: string, value: number }>} */
  const shares = []
  let basis = 'list'
  if (windows.length && usd !== undefined && planRates && typeof planRates.shareOf === 'function') {
    try {
      for (const window of windows) {
        const value = planRates.shareOf(account, window, usd, classes)
        if (typeof value === 'number' && Number.isFinite(value)) shares.push({ window, value })
      }
      if (shares.length && typeof planRates.estimate === 'function') {
        const rate = planRates.estimate(account, reading).find(entry => entry && entry.window === shares[0].window)
        if (rate?.meter?.model === 'meter') basis = 'meter'
      }
    } catch {
      shares.length = 0
      basis = 'list'
    }
  }
  const at = typeof input.now === 'function' ? input.now() : typeof input.now === 'number' ? input.now : Date.now()
  const entry = {
    at,
    provider,
    account,
    model,
    client,
    ...(typeof extra.sessionId === 'string' && extra.sessionId ? { sessionId: extra.sessionId } : {}),
    ...(typeof extra.purpose === 'string' && extra.purpose ? { purpose: extra.purpose } : {}),
    classes: countsOf(used, priceOptions),
    usd: usd === undefined ? 0 : usd,
    ...(shares.length ? { share: shares[0] } : {}),
    ...(shares.length > 1 ? { shares } : {}),
    basis,
    ...(extra.attempt === 'failed' || extra.attempt === 'repair' ? { attempt: extra.attempt } : {}),
    ...(extra.estimated === true ? { estimated: true } : {})
  }
  try {
    return ledger.book(entry)
  } catch {
    return undefined
  }
}
