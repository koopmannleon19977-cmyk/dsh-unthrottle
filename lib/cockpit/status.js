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

export const STATUS_VERSION = 1

/** Utilization (0..1) from which a plan window counts as nearly used up. */
export const QUOTA_WARN_AT = 0.9
/** Failure share from which a member counts as unhealthy in the health view. */
export const HEALTH_FAILURE_WARN_AT = 0.2

/**
 * @typedef {{ expires?: number, refreshExpires?: number, blocked?: { reason: string, at?: number } }} GrantSummary
 * @typedef {{ status?: string, windows: Array<{ window: string, utilization: number }>, resetAt?: string, claim?: string, billingResetAt?: string, at: number, history?: ReadonlyArray<{ at: number, window: string, utilization: number, resetAt?: string }> }} UsageSnapshot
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
 *   latency?: ReadonlyArray<{ provider: string, samples: number, p50: number, p95: number }>,
 *   keySources?: Map<string, string>,
 *   accounts?: Map<string, ReadonlyArray<AccountEntry>>,
 *   optIn?: readonly string[],
 *   loginCommand?: (provider: string) => string,
 *   loginApp?: (provider: string) => boolean,
 *   health?: Map<string, HealthEntry> | ((provider: string) => HealthEntry|undefined),
 *   poolDecision?: (poolId: string) => PoolDecision|undefined,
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
      learning: rate.learning === true,
      intervals: Number.isInteger(rate.intervals) && rate.intervals > 0 ? rate.intervals : 0,
      observed: Number.isFinite(rate.observed) && rate.observed > 0 ? Math.round(rate.observed * 1000) / 1000 : 0,
      ...(Number.isFinite(rate.usdPerPercent) && rate.usdPerPercent > 0 ? { usdPerPercent: Math.round(rate.usdPerPercent * 1000) / 1000 } : {}),
      ...(Number.isFinite(rate.leftUsd) && rate.leftUsd >= 0 ? { leftUsd: Math.round(rate.leftUsd * 100) / 100 } : {}),
      ...(Number.isInteger(rate.callsLeft) && rate.callsLeft >= 0 ? { callsLeft: rate.callsLeft } : {})
    }))
}

/** @param {UsageSnapshot} usage @param {string} provider @param {ReadonlyArray<any>} [learned] */
function quotaEntry(provider, usage, learned) {
  const rates = rateEntries(learned)
  const top = usage.windows[0]
  // Projected from the reading itself, so the snapshot stays reproducible.
  const forecast = Array.isArray(usage.history) ? forecastFull(usage.history, Number.isFinite(usage.at) ? usage.at : Date.now()) : undefined
  return {
    provider,
    ...(usage.status ? { status: usage.status } : {}),
    windows: usage.windows.map(window => ({ window: window.window, utilization: window.utilization })),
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
    return quotaEntry(provider, usage, learned)
  })
  const latency = input.latency || []
  const cacheBreaks = cacheBreakEntries(input.cacheBreaks)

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
    ...(cacheBreaks.length ? { cacheBreaks } : {}),
    ...(latency.length ? { latency } : {})
  }
}

const BREAK_KINDS = new Set(['tools', 'system', 'message', 'expired', 'evicted'])

/**
 * The prompt-cache breaks worth showing: known kinds, ids and counts only, a
 * system heading of at most 60 characters. Newest first, at most ten.
 * @param {ReadonlyArray<any>|undefined} events
 */
function cacheBreakEntries(events) {
  if (!Array.isArray(events)) return []
  const count = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  return events
    .filter(event => event && BREAK_KINDS.has(event.kind) && typeof event.at === 'string')
    .slice(0, 10)
    .map(event => ({
      at: event.at,
      account: String(event.account || '').slice(0, 64),
      model: String(event.model || '').slice(0, 80),
      kind: event.kind,
      ...(Number.isInteger(event.index) && event.index >= 0 ? { index: event.index } : {}),
      ...(typeof event.role === 'string' && /^[a-z]{1,16}$/.test(event.role) ? { role: event.role } : {}),
      ...(typeof event.section === 'string' && event.section ? { section: event.section.slice(0, 60) } : {}),
      readTokens: count(event.readTokens),
      rewrittenTokens: count(event.rewrittenTokens),
      expectedTokens: count(event.expectedTokens),
      pauseS: count(event.pauseS)
    }))
}
