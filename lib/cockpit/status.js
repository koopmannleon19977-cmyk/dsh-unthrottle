/**
 * The cockpit snapshot: what the plugin page, the conversation badges and the
 * agent tool show about routes, grants, pools and plan usage.
 *
 * Pure: the caller hands in what the running plugin knows and gets plain JSON
 * back. The snapshot never carries a token, a key, a refresh token or an
 * upstream body; grants are reduced to their expiry and block state, keys to
 * whether one is present.
 */

import { AUP_URL } from '../compliance.js'
import { forecastFull } from '../usage.js'
import { ACCOUNT_SCOPE, bandLabel, liveBands } from '../windows.js'
import { ttlVerdict } from '../cache-breaks.js'
import { listPrice } from './prices.js'

export const STATUS_VERSION = 1

/** Utilization (0..1) from which a plan window counts as nearly used up. */
export const QUOTA_WARN_AT = 0.9
/** Failure share from which a member counts as unhealthy in the health view. */
export const HEALTH_FAILURE_WARN_AT = 0.2

/**
 * @typedef {{ expires?: number, refreshExpires?: number, blocked?: { reason: string, at?: number } }} GrantSummary
 * @typedef {{ status?: string, windows: Array<{ window: string, utilization: number }>, bands?: ReadonlyArray<import('../windows.js').Band>, resetAt?: string, claim?: string, billingResetAt?: string, at: number, history?: ReadonlyArray<{ at: number, window: string, utilization: number, resetAt?: string }> }} UsageSnapshot
 * @typedef {{ servedBy?: string, servedAt?: string, calls?: number, failovers?: any[] }} PoolActivity
 * @typedef {{ latencyP95?: number, failureRate?: number, planUtilization?: number, reachable?: boolean, warnings?: readonly string[] }} HealthEntry
 * @typedef {{ routing?: string, order?: ReadonlyArray<{ key?: unknown, score?: unknown, reason?: unknown }>, cap?: { monthlyCapUsd?: unknown, spentUsd?: unknown, reached?: unknown } }} PoolDecision
 * @typedef {{ slot: string, label?: string, active?: boolean, addedAt?: number }} AccountEntry
 * @typedef {{
 *   descriptors: readonly any[],
 *   activeRoutes: Set<string>,
 *   grants: Map<string, GrantSummary>,
 *   keyed: Set<string>,
 *   reachable: Set<string>,
 *   needsOptIn?: readonly string[],
 *   unacknowledged?: readonly string[],
 *   skipped?: ReadonlyArray<{ id: string, reason: string }>,
 *   pools: ReadonlyArray<{ id: string, name?: string, routing?: string, monthlyCapUsd?: number, members: ReadonlyArray<{ key: string, provider: string, model: string, slot?: string }> }>,
 *   poolRouteLive?: boolean,
 *   poolActivity?: Record<string, PoolActivity>,
 *   cooldown?: (member: { key: string, provider: string }) => { ms: number, reason?: string },
 *   memberLive?: (member: { key: string, provider: string }) => boolean,
 *   usage?: Map<string, UsageSnapshot>,
 *   planRates?: (account: string) => ReadonlyArray<any>,
 *   cacheBreaks?: ReadonlyArray<any>,
 *   cacheTtl?: ReadonlyArray<any>,
 *   meterRouting?: 'auto'|'off',
 *   secondBreakpoint?: ReadonlyArray<any>,
 *   warmCaches?: ReadonlyArray<any>,
 *   latency?: ReadonlyArray<{ provider: string, samples: number, p50: number, p95: number }>,
 *   keySources?: Map<string, string>,
 *   accounts?: Map<string, ReadonlyArray<AccountEntry>>,
 *   optIn?: readonly string[],
 *   loginCommand?: (provider: string) => string,
 *   loginApp?: (provider: string) => boolean,
 *   health?: Map<string, HealthEntry> | ((provider: string) => HealthEntry|undefined),
 *   poolDecision?: (poolId: string) => PoolDecision|undefined,
 *   ledger?: (options?: { since?: number }) => any,
 *   budgets?: () => ReadonlyArray<any>,
 *   budgetProblems?: ReadonlyArray<unknown>,
 *   fit?: (() => any) | any,
 *   drift?: (() => any) | any,
 *   statusFeed?: (() => any) | any,
 *   now?: number
 * }} StatusInput
 */

/**
 * The health facts worth showing: finite, non-negative numbers and known
 * warnings only. A provider without health data gets no health block at all.
 * @param {HealthEntry} entry
 * @returns {Record<string, any>|undefined}
 */
function sanitizeHealth(entry) {
  /** @type {Record<string, any>} */
  const out = {}
  if (Number.isFinite(entry?.latencyP95) && /** @type {number} */ (entry.latencyP95) >= 0) out.latencyP95 = Math.round(/** @type {number} */ (entry.latencyP95))
  if (Number.isFinite(entry?.failureRate) && /** @type {number} */ (entry.failureRate) >= 0) {
    out.failureRate = Math.min(1, Math.round(/** @type {number} */ (entry.failureRate) * 10000) / 10000)
  }
  if (Number.isFinite(entry?.planUtilization) && /** @type {number} */ (entry.planUtilization) >= 0) {
    out.planUtilization = Math.min(1, Math.round(/** @type {number} */ (entry.planUtilization) * 10000) / 10000)
  }
  if (typeof entry?.reachable === 'boolean') out.reachable = entry.reachable
  /** @type {string[]} */
  const warnings = []
  if (out.reachable === false) warnings.push('unreachable')
  if (typeof out.failureRate === 'number' && out.failureRate >= HEALTH_FAILURE_WARN_AT) {
    warnings.push(`failure rate ${Math.round(out.failureRate * 100)}%`)
  }
  if (Array.isArray(entry?.warnings)) {
    for (const warning of entry.warnings) {
      if (typeof warning === 'string' && warning.trim()) warnings.push(warning.trim().slice(0, 80))
    }
  }
  if (warnings.length) out.warnings = warnings
  return Object.keys(out).length ? out : undefined
}

/**
 * @param {string} provider
 * @param {StatusInput} input
 */
function healthFor(provider, input) {
  const source = input.health
  if (!source) return undefined
  let entry
  try {
    entry = typeof source === 'function' ? source(provider) : source.get(provider)
  } catch {
    return undefined
  }
  return entry && typeof entry === 'object' ? sanitizeHealth(entry) : undefined
}

/**
 * The last routing decision of one pool, reduced to what the page and the agent
 * may see: member keys, scores and the reason line.
 * @param {string} poolId
 * @param {StatusInput} input
 */
function poolDecisionFor(poolId, input) {
  if (typeof input.poolDecision !== 'function') return undefined
  let decision
  try {
    decision = input.poolDecision(poolId)
  } catch {
    return undefined
  }
  if (!decision || typeof decision !== 'object') return undefined
  const routing = typeof decision.routing === 'string' && decision.routing.trim() ? decision.routing.trim().slice(0, 32) : undefined
  const order = Array.isArray(decision.order)
    ? decision.order
        .filter(entry => entry && typeof entry === 'object')
        .map(entry => ({
          key: typeof entry.key === 'string' ? entry.key.slice(0, 128) : '',
          ...(typeof entry.score === 'number' && Number.isFinite(entry.score) ? { score: entry.score } : {}),
          ...(typeof entry.reason === 'string' && entry.reason ? { reason: entry.reason.slice(0, 200) } : {})
        }))
    : []
  const rawCap = decision.cap && typeof decision.cap === 'object' ? decision.cap : undefined
  const cap = rawCap && typeof rawCap.monthlyCapUsd === 'number' && Number.isFinite(rawCap.monthlyCapUsd)
    ? {
        monthlyCapUsd: rawCap.monthlyCapUsd,
        ...(typeof rawCap.spentUsd === 'number' && Number.isFinite(rawCap.spentUsd) ? { spentUsd: rawCap.spentUsd } : {}),
        reached: rawCap.reached === true
      }
    : undefined
  if (!routing && order.length === 0) return undefined
  return { ...(routing ? { routing } : {}), ...(order.length ? { order } : {}), ...(cap ? { cap } : {}) }
}

/**
 * The accounts of one provider as the page lists them: the default account
 * first, then the order they were added, then by label. A card without accounts
 * carries no field at all, so the page can tell "one account" from "not asked".
 * @param {string} provider
 * @param {StatusInput} input
 */
function accountsFor(provider, input) {
  let list
  try {
    list = input.accounts?.get(provider)
  } catch {
    // an unreadable map behaves like no accounts
    return undefined
  }
  if (!Array.isArray(list)) return undefined
  const entries = list
    .filter(entry => entry && typeof entry === 'object' && typeof entry.slot === 'string')
    .map(entry => ({
      slot: entry.slot.slice(0, 24),
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 60) : entry.slot || 'default',
      active: entry.active === true,
      addedAt: Number.isFinite(entry.addedAt) ? Number(entry.addedAt) : undefined
    }))
    .sort((a, b) => {
      // '' is the default account and always leads.
      if ((a.slot === '') !== (b.slot === '')) return a.slot === '' ? -1 : 1
      if (a.addedAt !== undefined && b.addedAt !== undefined && a.addedAt !== b.addedAt) return a.addedAt - b.addedAt
      return a.label.localeCompare(b.label)
    })
  if (!entries.length) return undefined
  return entries.map(({ slot, label, active }) => ({ slot, label, active }))
}

/**
 * @param {any} descriptor
 * @returns {'subscription'|'api-key'|'local'}
 */
function kindOf(descriptor) {
  if (descriptor?.preset) return 'subscription'
  if (descriptor?.auth?.type === 'none') return 'local'
  return 'api-key'
}

/**
 * The registry's skip reasons as codes the page can translate.
 * @param {string|undefined} reason
 */
export function reasonCode(reason) {
  const text = String(reason || '')
  if (/harness ships this route itself/.test(text)) return 'native'
  if (/owned by another adapter/.test(text)) return 'foreign'
  if (/acknowledg/i.test(text)) return 'consumer-oauth'
  if (/optIn/.test(text)) return 'opt-in'
  if (/policy/.test(text)) return 'policy'
  return undefined
}

/**
 * One provider card.
 * @param {any} descriptor
 * @param {StatusInput} input
 * @param {number} now
 */
function providerCard(descriptor, input, now) {
  const kind = kindOf(descriptor)
  const live = input.activeRoutes.has(descriptor.id)
  /** @type {Record<string, any>} */
  const card = { id: descriptor.id, name: descriptor.name || descriptor.id, kind, live }
  const skipped = input.skipped?.find(entry => entry.id === descriptor.id)

  if (kind === 'subscription') {
    const grant = input.grants.get(descriptor.preset.provider)
    card.account = descriptor.preset.provider
    if (input.loginCommand) card.signIn = input.loginCommand(descriptor.preset.provider)
    // Whether the tile can run the sign-in itself; the terminal line stays as fallback.
    if (input.loginApp) card.signInApp = Boolean(input.loginApp(descriptor.preset.provider))
    if (grant?.blocked) {
      card.state = 'blocked'
      card.reason = grant.blocked.reason
    } else if (input.unacknowledged?.includes(descriptor.preset.provider)) {
      // The route exists but stays unregistered until the human acknowledges
      // the consumer-plan use; say so instead of showing a sign-in that leads
      // nowhere.
      card.state = 'needs-ack'
      card.reasonCode = 'consumer-oauth'
    } else if (grant) {
      card.state = live ? 'live' : 'signed-in'
      if (Number.isFinite(grant.expires)) card.expiresInS = Math.round((Number(grant.expires) - now) / 1000)
      // The sign-in's own end; a token refresh cannot move it, only a new sign-in can.
      if (Number.isFinite(grant.refreshExpires)) card.loginExpiresInS = Math.round((Number(grant.refreshExpires) - now) / 1000)
    } else {
      card.state = 'sign-in'
    }
  } else if (kind === 'local') {
    card.state = live ? 'live' : input.reachable.has(descriptor.id) ? 'reachable' : 'offline'
  } else {
    const hasKey = input.keyed.has(descriptor.id)
    card.state = live ? 'live' : !hasKey ? 'no-key' : input.needsOptIn?.includes(descriptor.id) ? 'opt-in' : 'key'
    if (descriptor.auth?.env) card.keyRef = descriptor.auth.env
  }
  if (skipped && !live) {
    card.reason = card.reason || skipped.reason
    // A stable code the page translates; the English text stays for the agent.
    const code = reasonCode(skipped.reason)
    if (code) card.reasonCode = code
  }
  if (descriptor.policy) card.policy = descriptor.policy
  // Accounts hang off the provider a subscription signs into; the tile lists
  // them and the page switches between them.
  const accounts = accountsFor(descriptor.preset?.provider || descriptor.id, input)
  if (accounts) card.accounts = accounts
  // What the tile's detail panel shows. Static descriptor facts only.
  const keySource = input.keySources?.get(descriptor.id)
  if (keySource) card.keySource = keySource
  if (input.optIn?.includes(descriptor.id)) card.optedIn = true
  if (typeof descriptor.docs === 'string' && /^https:\/\//.test(descriptor.docs)) card.docs = descriptor.docs
  if (typeof descriptor.notes === 'string' && descriptor.notes.trim()) card.notes = descriptor.notes.trim().slice(0, 400)
  try {
    if (descriptor.baseUrl) card.host = new URL(descriptor.baseUrl).host
  } catch {
    // A descriptor without a parseable URL shows no host.
  }
  if (Array.isArray(descriptor.models) && descriptor.models.length) card.declaredModels = descriptor.models.length
  if (typeof descriptor.defaultModel === 'string') card.defaultModel = descriptor.defaultModel
  // A route waiting for its acknowledgement links the terms that are being
  // acknowledged, not the provider's API documentation.
  if (card.state === 'needs-ack') card.docs = AUP_URL
  // Health is measured per provider; a subscription descriptor is keyed by its
  // provider id, a keyed route by its own id.
  const health = healthFor(descriptor.id, input) || (descriptor.preset?.provider ? healthFor(descriptor.preset.provider, input) : undefined)
  if (health) card.health = health
  return card
}

/**
 * The meter calibration of one window, rounded for the snapshot: the class
 * weights relative to their own list price with their confidence interval, the
 * same weights as multiples of input, what one percent of the window buys in
 * tokens, which model is weighing the plan share, and - while it is still
 * learning - the reason and the out-of-sample errors.
 * @param {any} meter
 */
function meterEntry(meter) {
  if (!meter || (meter.status !== 'ready' && meter.status !== 'learning')) return undefined
  const round = (/** @type {number} */ value, /** @type {number} */ digits) => Math.round(value * 10 ** digits) / 10 ** digits
  /** @type {Record<string, any>} */
  const out = {
    status: meter.status,
    intervals: Number.isInteger(meter.intervals) && meter.intervals > 0 ? meter.intervals : 0,
    needed: Number.isInteger(meter.needed) && meter.needed > 0 ? meter.needed : 0,
    // Which weighting the plan share uses, and the phrase that says why.
    model: meter.model === 'meter' ? 'meter' : 'list'
  }
  if (typeof meter.modelReason === 'string' && meter.modelReason) out.modelReason = meter.modelReason.slice(0, 120)
  if (meter.status === 'learning' && typeof meter.reason === 'string') out.reason = meter.reason.slice(0, 120)
  const errors = meter.errors
  if (errors && typeof errors === 'object') {
    const kept = {}
    for (const name of ['meter', 'list', 'relative']) {
      if (Number.isFinite(errors[name]) && errors[name] >= 0) kept[name] = round(errors[name], 4)
    }
    for (const name of ['blocks', 'heldOut']) {
      if (Number.isInteger(errors[name]) && errors[name] > 0) kept[name] = errors[name]
    }
    if (Object.keys(kept).length) out.errors = kept
  }
  if (meter.status !== 'ready') return out
  out.multipliers = {}
  for (const [name, value] of Object.entries(meter.multipliers || {})) {
    const m = /** @type {any} */ (value)
    if ([m?.estimate, m?.lo, m?.hi].every(Number.isFinite)) out.multipliers[name] = { estimate: round(m.estimate, 3), lo: round(m.lo, 3), hi: round(m.hi, 3) }
  }
  out.ofInput = {}
  for (const [name, value] of Object.entries(meter.ofInput || {})) {
    const m = /** @type {any} */ (value)
    if ([m?.estimate, m?.lo, m?.hi].every(Number.isFinite)) out.ofInput[name] = { estimate: round(m.estimate, 3), lo: round(m.lo, 3), hi: round(m.hi, 3) }
  }
  out.tokensPerPercent = {}
  for (const [name, value] of Object.entries(meter.tokensPerPercent || {})) {
    if (Number.isFinite(value) && /** @type {number} */ (value) > 0) out.tokensPerPercent[name] = Math.round(/** @type {number} */ (value))
  }
  if (Number.isFinite(meter.inputUsdPerMTok)) out.inputUsdPerMTok = round(meter.inputUsdPerMTok, 3)
  if (meter.costShare && typeof meter.costShare === 'object') {
    out.costShare = {}
    for (const [name, value] of Object.entries(meter.costShare)) {
      if (Number.isFinite(value)) out.costShare[name] = round(/** @type {number} */ (value), 3)
    }
  }
  if (Array.isArray(meter.excluded) && meter.excluded.length) {
    out.excluded = meter.excluded.filter(name => typeof name === 'string').slice(0, 5)
  }
  return out
}


/**
 * The learned plan rates worth showing, rounded: list-price dollars per percent
 * of a window, what is left of it and how many calls of the recent size that is.
 * @param {ReadonlyArray<any>|undefined} rates
 */
function rateEntries(rates) {
  if (!Array.isArray(rates)) return []
  return rates
    .filter(rate => rate && typeof rate.window === 'string')
    .map(rate => ({
      window: rate.window,
      ...(meterEntry(rate.meter) ? { meter: meterEntry(rate.meter) } : {}),
      learning: rate.learning === true,
      intervals: Number.isInteger(rate.intervals) && rate.intervals > 0 ? rate.intervals : 0,
      observed: Number.isFinite(rate.observed) && rate.observed > 0 ? Math.round(rate.observed * 1000) / 1000 : 0,
      ...(Number.isFinite(rate.usdPerPercent) && rate.usdPerPercent > 0 ? { usdPerPercent: Math.round(rate.usdPerPercent * 1000) / 1000 } : {}),
      ...(Number.isFinite(rate.leftUsd) && rate.leftUsd >= 0 ? { leftUsd: Math.round(rate.leftUsd * 100) / 100 } : {}),
      ...(Number.isInteger(rate.callsLeft) && rate.callsLeft >= 0 ? { callsLeft: rate.callsLeft } : {})
    }))
}

/**
 * The account windows in their own order, with each live band slotted in before
 * the first window it fills more than, so the fullest window stays first.
 * @param {UsageSnapshot} usage @param {number} now
 */
function windowsWithBands(usage, now) {
  const merged = usage.windows.map(window => ({ window: window.window, utilization: window.utilization, label: window.window, scope: ACCOUNT_SCOPE }))
  for (const band of liveBands(usage.bands, now)) {
    const at = merged.findIndex(window => window.utilization < band.utilization)
    merged.splice(at < 0 ? merged.length : at, 0, {
      window: band.window,
      utilization: band.utilization,
      label: bandLabel(band),
      scope: band.scope,
      ...(band.resetAt ? { resetAt: band.resetAt } : {})
    })
  }
  return merged
}

/** @param {UsageSnapshot} usage @param {string} provider @param {ReadonlyArray<any>} [learned] @param {StatusInput} [input] */
function quotaEntry(provider, usage, learned, input) {
  const now = input.now ?? Date.now()
  const rates = rateEntries(learned)
  const top = usage.windows[0]
  // Projected from the reading itself, so the snapshot stays reproducible.
  const forecast = Array.isArray(usage.history) ? forecastFull(usage.history, Number.isFinite(usage.at) ? usage.at : Date.now()) : undefined
  return {
    provider,
    ...(usage.status ? { status: usage.status } : {}),
    windows: windowsWithBands(usage, now),
    ...(usage.resetAt ? { resetAt: usage.resetAt } : {}),
    ...(usage.claim ? { claim: usage.claim } : {}),
    // Extra usage is billed past this instant; it is no plan reset.
    ...(usage.claim === 'overage' ? { overage: true, ...(usage.billingResetAt ? { billingResetAt: usage.billingResetAt } : {}) } : {}),
    ...(forecast ? { forecast } : {}),
    ...(rates.length ? { rates } : {}),
    at: new Date(usage.at).toISOString(),
    warn: Boolean((top && top.utilization >= QUOTA_WARN_AT) || (usage.status && usage.status !== 'allowed') || usage.claim === 'overage')
  }
}

/**
 * Tokens a compaction keeps, as an assumption for the payback estimate, not a
 * measurement: a compacted history is smaller than this often enough that the
 * read price stays a lower bound for the saving.
 */
export const COMPACT_KEEP_TOKENS = 40_000
/**
 * Output tokens one compaction summary costs, as an assumption for the payback
 * estimate (summary plus the instructions that produced it).
 */
export const COMPACT_SUMMARY_TOKENS = 8_000
/** Warm entries the snapshot carries; the newest survive. */
export const WARM_CACHE_LIMIT = 20
/** Prompt size from which a compaction pays back often enough to mention it. */
export const COMPACT_PAYBACK_FROM_TOKENS = 200_000
/** Session ids the snapshot may carry, the same shape the turn ledger accepts. */
const SESSION_ID = /^[A-Za-z0-9_.:@/-]{1,160}$/

/**
 * The live meter weights of a plan-rate's classes, or undefined when the meter
 * does not carry them: lib/meter.js reports each class against its own list
 * price and delivers weights only while the meter is in use, and the routing
 * switch can keep them out of the plan share. An unused or unknown weight must
 * not invent a discount, so a class without one counts as 1.
 * @param {any} rate
 * @param {'auto'|'off'|undefined} routing
 * @returns {{ cacheRead: number, cacheWrite5m: number, cacheWrite1h: number, output: number }|undefined}
 */
function meterWeights(rate, routing) {
  const meter = rate && rate.meter
  if (routing === 'off' || !meter || meter.model !== 'meter') return undefined
  const weight = (/** @type {string} */ name) => {
    const entry = meter.multipliers && meter.multipliers[name]
    return entry && Number.isFinite(entry.estimate) && entry.estimate > 0 ? entry.estimate : 1
  }
  return { cacheRead: weight('cacheRead'), cacheWrite5m: weight('cacheWrite5m'), cacheWrite1h: weight('cacheWrite1h'), output: weight('output') }
}

/**
 * The warm prompt caches worth warning about: one per session, still alive at
 * the snapshot time, priced at the list price of rewriting the prompt with the
 * lifetime actually written and, above COMPACT_PAYBACK_FROM_TOKENS, with the
 * number of requests after which a compaction would pay back. A model without a
 * listed price is dropped: the warning is about dollars. The live meter's class
 * weights of the learned 5-hour rate scale the write price and every payback
 * term (cache read, kept-token write, summary output) while the meter is in use
 * and routing is on; otherwise the list price counts.
 * @param {ReadonlyArray<any>|undefined} entries
 * @param {StatusInput} input
 * @param {number} now
 */
function warmEntries(entries, input, now) {
  if (!Array.isArray(entries)) return []
  /** @type {Array<{ at: number, entry: Record<string, any> }>} */
  const candidates = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.session !== 'string' || !SESSION_ID.test(entry.session)) continue
    if (typeof entry.account !== 'string' || !entry.account) continue
    if (typeof entry.model !== 'string' || !entry.model) continue
    const promptTokens = typeof entry.promptTokens === 'number' && Number.isFinite(entry.promptTokens) && entry.promptTokens > 0
      ? Math.round(entry.promptTokens)
      : 0
    const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : NaN
    const ttlMs = typeof entry.ttlMs === 'number' && Number.isFinite(entry.ttlMs) && entry.ttlMs > 0 ? entry.ttlMs : 0
    if (promptTokens <= 0 || !Number.isFinite(at) || ttlMs <= 0) continue
    const ageMs = Math.max(0, now - at)
    if (ageMs >= ttlMs) continue
    const provider = entry.account.split('@')[0]
    // The book names the lifetime it wrote. Without it the entry TTL is the
    // evidence; a mixed write stays at the 1h price as an upper bound.
    const writeTtl = entry.writeTtl === '5m' ? '5m' : entry.writeTtl === '1h' || entry.writeTtl === 'mixed'
      ? '1h'
      : ttlMs <= 5 * 60 * 1000 ? '5m' : '1h'
    const rewriteUsd = listPrice(provider, entry.model, { cacheWriteTokens: promptTokens }, { cacheTtl: writeTtl })
    if (rewriteUsd === undefined) continue
    /** @type {any} */
    let rates
    try {
      rates = input.planRates?.(entry.account)
    } catch {
      rates = undefined
    }
    const fiveHour = Array.isArray(rates)
      ? rates.find(rate => rate && rate.window === '5h' && rate.learning !== true &&
        typeof rate.usdPerPercent === 'number' && Number.isFinite(rate.usdPerPercent) && rate.usdPerPercent > 0)
      : undefined
    const weights = meterWeights(fiveHour, input.meterRouting)
    const readWeight = weights ? weights.cacheRead : 1
    const writeWeight = weights ? (writeTtl === '5m' ? weights.cacheWrite5m : weights.cacheWrite1h) : 1
    const readUsd = listPrice(provider, entry.model, { cacheReadTokens: promptTokens })
    const afterUsd = listPrice(provider, entry.model, { cacheReadTokens: COMPACT_KEEP_TOKENS })
    const summaryUsd = listPrice(provider, entry.model, { outputTokens: COMPACT_SUMMARY_TOKENS })
    const keepWriteUsd = listPrice(provider, entry.model, { cacheWriteTokens: COMPACT_KEEP_TOKENS }, { cacheTtl: '1h' })
    // The compaction numbers only matter from a context that is worth compacting.
    const readCost = promptTokens >= COMPACT_PAYBACK_FROM_TOKENS && readUsd !== undefined ? readUsd * readWeight : undefined
    let paybackRequests
    if (readCost !== undefined && readUsd !== undefined && afterUsd !== undefined &&
      summaryUsd !== undefined && keepWriteUsd !== undefined) {
      const saved = (readUsd - afterUsd) * readWeight
      if (saved > 0) {
        // Every term carries its own class weight: the summary is output, the
        // kept tokens are written as a 1-hour cache.
        const summaryCost = summaryUsd * (weights ? weights.output : 1)
        const keepCost = keepWriteUsd * (weights ? weights.cacheWrite1h : 1)
        paybackRequests = Math.ceil((readCost + summaryCost + keepCost) / saved)
      }
    }
    candidates.push({
      at,
      entry: {
        session: entry.session.slice(0, 160),
        account: entry.account.slice(0, 64),
        model: entry.model.slice(0, 80),
        promptTokens,
        ageS: Math.floor(ageMs / 1000),
        expiresInS: Math.ceil((ttlMs - ageMs) / 1000),
        rewriteUsd: Math.round(rewriteUsd * 100) / 100,
        ...(weights ? { weighted: true } : {}),
        ...(fiveHour
          ? { rewritePct: { window: '5h', pct: Math.round((rewriteUsd * writeWeight / fiveHour.usdPerPercent) * 10) / 10 } }
          : {}),
        ...(readCost !== undefined ? { readUsd: Math.round(readCost * 1000) / 1000 } : {}),
        ...(paybackRequests !== undefined ? { paybackRequests } : {})
      }
    })
  }
  return candidates.sort((a, b) => b.at - a.at).slice(0, WARM_CACHE_LIMIT).map(candidate => candidate.entry)
}

/**
 * The ledger rows worth showing: ids, counts, USD and shares only. An entry
 * that does not fit the shape is dropped rather than passed through.
 * @param {any} summary
 * @param {number} now
 */
function sanitizeLedger(summary, now) {
  if (!summary || typeof summary !== 'object') return undefined
  const number = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  const shareOf = value => {
    /** @type {Record<string, number>} */
    const out = {}
    if (!value || typeof value !== 'object') return out
    for (const [window, amount] of Object.entries(value)) {
      if (typeof window !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(window)) continue
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1) continue
      out[window] = Math.round(amount * 10000) / 10000
    }
    return out
  }
  const rows = list => (Array.isArray(list) ? list : [])
    .filter(row => row && typeof row.key === 'string')
    .slice(0, 5)
    .map(row => ({
      key: row.key.slice(0, 160),
      calls: Number.isInteger(row.calls) && row.calls > 0 ? row.calls : 0,
      usd: Math.round(number(row.usd) * 100) / 100,
      share: shareOf(row.share)
    }))
  const totals = summary.totals && typeof summary.totals === 'object' ? summary.totals : {}
  const unattributed = summary.unattributed && typeof summary.unattributed === 'object' ? summary.unattributed : {}
  return {
    generatedAt: new Date(now).toISOString(),
    entries: Number.isInteger(summary.entries) && summary.entries >= 0 ? summary.entries : 0,
    totals: { usd: Math.round(number(totals.usd) * 100) / 100, share: shareOf(totals.share) },
    clients: rows(summary.byClient),
    sessions: rows(summary.bySession),
    unattributed: { total: Math.round(number(unattributed.total) * 10000) / 10000 }
  }
}

const BUDGET_KINDS = new Set(['default', 'session', 'purpose'])
const BUDGET_ROWS_MAX = 20
const BUDGET_PROBLEMS_MAX = 10

/**
 * Budget rows as the book reports them: ids, the window, shares and the
 * action. A row that does not fit the shape is dropped.
 * @param {unknown} rows
 */
function sanitizeBudgets(rows) {
  if (!Array.isArray(rows)) return []
  const fraction = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? Math.round(value * 10000) / 10000 : undefined)
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !BUDGET_KINDS.has(row.kind)) continue
    if (typeof row.window !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(row.window)) continue
    const share = fraction(row.share)
    if (share === undefined || share === 0) continue
    const id = typeof row.id === 'string' && row.id ? row.id.slice(0, 160) : undefined
    if (row.kind !== 'default' && !id) continue
    out.push({
      kind: row.kind,
      ...(id && row.kind !== 'default' ? { id } : {}),
      window: row.window,
      share,
      action: row.action === 'block' ? 'block' : 'warn',
      // The default row has no spend of its own; a scoped row names the
      // account its spend was counted on.
      ...(fraction(row.spent) !== undefined ? { spent: fraction(row.spent) } : {}),
      ...(fraction(row.remaining) !== undefined ? { remaining: fraction(row.remaining) } : {}),
      ...(typeof row.account === 'string' && /^[A-Za-z0-9_.:@/-]{1,160}$/.test(row.account) ? { account: row.account } : {})
    })
    if (out.length >= BUDGET_ROWS_MAX) break
  }
  return out
}

const FIT_STATES = new Set(['off', 'warn', 'enforce'])

/**
 * The status feed rows: provider, whether its page was read, and the names of
 * its open incidents; a function is read now. A row that does not fit is dropped.
 * @param {unknown} value
 */
function sanitizeStatusFeed(value) {
  let raw = value
  try {
    if (typeof raw === 'function') raw = raw()
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  return raw.flatMap(row => {
    const ok = row && typeof row.provider === 'string' && (row.state === 'reachable' || row.state === 'unreachable') && Array.isArray(row.incidents)
    if (!ok) return []
    const components = Array.isArray(row.components) ? row.components : []
    const names = Array.isArray(row.incidents) ? row.incidents : []
    return [{
      provider: row.provider,
      state: row.state,
      incidents: names.filter((/** @type {unknown} */ name) => typeof name === 'string').map((/** @type {string} */ name) => name.slice(0, 200)),
      components: components.filter((/** @type {any} */ entry) => entry && typeof entry.name === 'string' && typeof entry.state === 'string')
        .slice(0, 20)
        .map((/** @type {any} */ entry) => ({ name: entry.name.slice(0, 120), state: /** @type {string} */ (entry.state).slice(0, 20) }))
    }]
  })
}

/**
 * The meter drift rows: account, window, class and two rounded multipliers;
 * a function is read now. A row that does not fit is dropped.
 * @param {unknown} value
 */
function sanitizeDrift(value) {
  let raw = value
  try {
    if (typeof raw === 'function') raw = raw()
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const classes = new Set(['cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'])
  return raw.flatMap(row => {
    const ok = row && typeof row.account === 'string' && typeof row.window === 'string' && classes.has(row.class) &&
      Number.isFinite(row.from) && Number.isFinite(row.to) && Number.isInteger(row.intervals) && (row.direction === 'up' || row.direction === 'down')
    return ok ? [{ account: row.account, window: row.window, class: row.class, from: row.from, to: row.to, intervals: row.intervals, direction: row.direction }] : []
  })
}

/**
 * The fit check's mode and counters; a function is read now.
 * @param {unknown} value
 */
function sanitizeFit(value) {
  let raw = value
  try {
    if (typeof raw === 'function') raw = raw()
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== 'object') return undefined
  const record = /** @type {Record<string, unknown>} */ (raw)
  if (typeof record.state !== 'string' || !FIT_STATES.has(record.state)) return undefined
  const count = (/** @type {unknown} */ n) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0)
  return { state: record.state, warnings: count(record.warnings), blocks: count(record.blocks) }
}

/** @param {unknown} problems */
function sanitizeBudgetProblems(problems) {
  if (!Array.isArray(problems)) return []
  return problems.filter(problem => typeof problem === 'string' && problem).slice(0, BUDGET_PROBLEMS_MAX).map(problem => problem.slice(0, 160))
}

/**
 * @param {StatusInput} input
 */
export function buildStatus(input) {
  const now = input.now ?? Date.now()
  const providers = input.descriptors.map(descriptor => providerCard(descriptor, input, now))
  const order = { live: 0, 'signed-in': 1, key: 1, reachable: 1, 'opt-in': 2, 'needs-ack': 2, blocked: 3, 'sign-in': 4, 'no-key': 5, offline: 5 }
  providers.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.name.localeCompare(b.name))

  const pools = input.pools.map(pool => {
    const activity = input.poolActivity?.[pool.id] || {}
    const decision = poolDecisionFor(pool.id, input)
    const routing = decision?.routing || (typeof pool.routing === 'string' && pool.routing ? pool.routing : undefined)
    return {
      id: pool.id,
      name: pool.name || pool.id,
      live: input.poolRouteLive === true,
      ...(activity.servedBy ? { servedBy: activity.servedBy } : {}),
      ...(activity.servedAt ? { servedAt: activity.servedAt } : {}),
      calls: activity.calls || 0,
      ...(routing ? { routing } : {}),
      ...(decision?.order ? { decision: decision.order } : {}),
      // The monthly API budget: spent and reached once a routing pass ran, the configured cap before.
      ...(decision?.cap
        ? { cap: decision.cap }
        : typeof pool.monthlyCapUsd === 'number' && pool.monthlyCapUsd > 0 ? { cap: { monthlyCapUsd: pool.monthlyCapUsd } } : {}),
      members: pool.members.map(member => {
        const cooling = input.cooldown?.(member) || { ms: 0 }
        // A pinned member's health is its own account's (`provider@slot`).
        const health = healthFor(member.slot ? `${member.provider}@${member.slot}` : member.provider, input)
        return {
          key: member.key,
          provider: member.provider,
          ...(member.slot ? { account: member.slot } : {}),
          available: input.memberLive ? input.memberLive(member) : input.activeRoutes.has(member.provider),
          ...(cooling.ms > 0 ? { coolingS: Math.ceil(cooling.ms / 1000), ...(cooling.reason ? { coolingReason: cooling.reason } : {}) } : {}),
          ...(health ? { health } : {})
        }
      }),
      failovers: (activity.failovers || []).slice(0, 20)
    }
  })

  const quota = [...(input.usage || new Map()).entries()].map(([provider, usage]) => {
    let learned
    try {
      learned = input.planRates?.(provider)
    } catch {
      learned = undefined
    }
    return quotaEntry(provider, usage, learned, input)
  })
  const latency = input.latency || []
  const cacheBreaks = cacheBreakEntries(input.cacheBreaks)
  const cacheTtl = cacheTtlEntries(input.cacheTtl)
  const secondBreakpoint = secondBreakpointEntries(input.secondBreakpoint)
  const warmCaches = warmEntries(input.warmCaches, input, now)
  const ledger = (() => {
    if (typeof input.ledger !== 'function') return undefined
    try {
      const summary = sanitizeLedger(input.ledger(), now)
      // Without a call and without unattributed growth there is nothing to show.
      return summary && (summary.clients.length || summary.sessions.length || summary.unattributed.total > 0) ? summary : undefined
    } catch {
      return undefined
    }
  })()
  const budgets = (() => {
    if (typeof input.budgets !== 'function') return []
    try {
      return sanitizeBudgets(input.budgets())
    } catch {
      return []
    }
  })()
  const budgetProblems = sanitizeBudgetProblems(input.budgetProblems)
  const fit = sanitizeFit(input.fit)
  const drift = sanitizeDrift(input.drift)
  const statusFeed = sanitizeStatusFeed(input.statusFeed)

  const live = providers.filter(card => card.live).length
  return {
    version: STATUS_VERSION,
    generatedAt: new Date(now).toISOString(),
    summary: {
      liveRoutes: live,
      providers: providers.length,
      // An expired access token is renewed on the next request; a block or an
      // unacknowledged consumer route needs the human.
      needsAttention: providers.filter(card => card.state === 'blocked' || card.state === 'needs-ack').length,
      quotaWarning: quota.some(entry => entry.warn)
    },
    providers,
    pools,
    quota,
    ...(ledger ? { ledger } : {}),
    ...(budgets.length ? { budgets } : {}),
    ...(budgetProblems.length ? { budgetProblems } : {}),
    ...(fit ? { fit } : {}),
    ...(drift.length ? { drift } : {}),
    ...(statusFeed.length ? { statusFeed } : {}),
    ...(cacheBreaks.length ? { cacheBreaks } : {}),
    ...(cacheTtl.length ? { cacheTtl } : {}),
    ...(input.meterRouting ? { meterRouting: input.meterRouting } : {}),
    ...(secondBreakpoint.length ? { secondBreakpoint } : {}),
    ...(warmCaches.length ? { warmCaches } : {}),
    ...(latency.length ? { latency } : {})
  }
}

const BREAK_KINDS = new Set(['tools', 'system', 'message', 'params', 'lookback', 'lookback-unknown', 'expired', 'evicted'])
/** States and reasons the second-breakpoint rows may carry. */
const SECOND_STATES = new Set(['on', 'off'])
const SECOND_REASONS = new Set(['config', 'rejected'])
/** Request settings a params break may name. */
const BREAK_PARAMS = new Set(['effort', 'thinking', 'toolChoice', 'images'])
/** Effort ids a params break may carry as from/to. */
const BREAK_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * The cache write lifetimes worth showing: per account the requested lifetime,
 * how much was written and which share the provider wrote as requested.
 * @param {ReadonlyArray<any>|undefined} entries
 */
function cacheTtlEntries(entries) {
  if (!Array.isArray(entries)) return []
  const count = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  /** @type {Map<string, { account: string, model: string, requested: string, requests: number, reported: number, writeTokens: number, honoredTokens: number }>} */
  const groups = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry.account !== 'string' || !entry.account || (entry.requested !== '1h' && entry.requested !== '5m')) continue
    // A pinned account (provider@slot) folds into its provider: the question
    // is how the provider treats the lifetime, per model.
    const account = entry.account.split('@')[0].slice(0, 64)
    const model = typeof entry.model === 'string' ? entry.model.slice(0, 80) : ''
    const key = `${account}|${entry.requested}|${model}`
    const group = groups.get(key) || { account, model, requested: entry.requested, requests: 0, reported: 0, writeTokens: 0, honoredTokens: 0 }
    group.requests += count(entry.requests)
    group.reported += count(entry.reported)
    group.writeTokens += count(entry.writeTokens)
    group.honoredTokens += Math.min(count(entry.honoredTokens), count(entry.writeTokens))
    groups.set(key, group)
  }
  return [...groups.values()].slice(0, 20).map(group => ({
    account: group.account,
    ...(group.model ? { model: group.model } : {}),
    requested: group.requested,
    requests: group.requests,
    writeTokens: group.writeTokens,
    ...(group.writeTokens > 0 ? { honoredShare: Math.round((group.honoredTokens / group.writeTokens) * 1000) / 1000 } : {}),
    verdict: ttlVerdict(group)
  }))
}

/**
 * The fourth-breakpoint state per account and model: on or off, why, how many
 * requests it saved, how many tokens that was and how many breaks crossed the
 * lookback. Sanitized like the other cache fields, at most twenty rows.
 * @param {ReadonlyArray<any>|undefined} entries
 */
function secondBreakpointEntries(entries) {
  if (!Array.isArray(entries)) return []
  const count = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  return entries
    .filter(entry => entry && typeof entry.account === 'string' && entry.account &&
      typeof entry.model === 'string' && entry.model && SECOND_STATES.has(entry.state))
    .slice(0, 20)
    .map(entry => ({
      account: entry.account.slice(0, 64),
      model: entry.model.slice(0, 80),
      state: entry.state,
      ...(entry.state === 'off' && SECOND_REASONS.has(entry.reason) ? { reason: entry.reason } : {}),
      savedRequests: count(entry.savedRequests),
      savedTokens: count(entry.savedTokens),
      lookbackBreaks: count(entry.lookbackBreaks)
    }))
}

/**
 * The prompt-cache breaks worth showing: known kinds, ids and counts only, a
 * system heading of at most 60 characters, and for a params break the names of
 * the changed settings (effort values only from the known ladder). Newest
 * first, at most ten.
 * @param {ReadonlyArray<any>|undefined} events
 */
function cacheBreakEntries(events) {
  if (!Array.isArray(events)) return []
  const count = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  return events
    .filter(event => event && BREAK_KINDS.has(event.kind) && typeof event.at === 'string')
    .slice(0, 10)
    .map(event => {
      const changed = Array.isArray(event.changed)
        ? event.changed.filter((/** @type {unknown} */ name) => typeof name === 'string' && BREAK_PARAMS.has(name)).slice(0, 4)
        : []
      // Both lookback kinds carry the pair: one names a confirmed break, the
      // other a break the block rule claims and the position rule does not.
      const lookback = event.kind === 'lookback' || event.kind === 'lookback-unknown'
      return {
        at: event.at,
        account: String(event.account || '').slice(0, 64),
        model: String(event.model || '').slice(0, 80),
        kind: event.kind,
        ...(Number.isInteger(event.index) && event.index >= 0 ? { index: event.index } : {}),
        ...(typeof event.role === 'string' && /^[a-z]{1,16}$/.test(event.role) ? { role: event.role } : {}),
        ...(typeof event.section === 'string' && event.section ? { section: event.section.slice(0, 60) } : {}),
        ...(changed.length ? { changed } : {}),
        ...(changed.includes('effort') && typeof event.from === 'string' && BREAK_EFFORTS.has(event.from) ? { from: event.from } : {}),
        ...(changed.includes('effort') && typeof event.to === 'string' && BREAK_EFFORTS.has(event.to) ? { to: event.to } : {}),
        ...(lookback && Number.isInteger(event.blocks) && event.blocks > 0 ? { blocks: event.blocks } : {}),
        ...(lookback && Number.isInteger(event.positions) && event.positions > 0 ? { positions: event.positions } : {}),
        readTokens: count(event.readTokens),
        rewrittenTokens: count(event.rewrittenTokens),
        expectedTokens: count(event.expectedTokens),
        pauseS: count(event.pauseS),
        ...(event.writeTtl === '1h' || event.writeTtl === '5m' || event.writeTtl === 'mixed' ? { writeTtl: event.writeTtl } : {})
      }
    })
}
