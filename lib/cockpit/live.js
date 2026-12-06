/**
 * Glue between the running plugin and the cockpit snapshot: a usage tracker for
 * the plan headers and one assembly step that turns live objects into the input
 * `buildStatus()` expects. Nothing here decides what is secret — that is
 * `buildStatus()` — but everything here stays a plain data view.
 */

import { FORECAST_HISTORY_LIMIT, parsePlanUsage } from '../usage.js'
import { mergeBands } from '../windows.js'

/**
 * Remembers the last plan headers each provider answered with. Headers arrive on
 * successful responses only, so a quiet provider keeps its last reading and the
 * snapshot says how old it is. Each reading also appends the fullest plan window
 * to a short history: `forecastFull()` fits a burn line through it.
 *
 * @param {{ now?: () => number }} [options]
 */
export function createUsageTracker(options = {}) {
  const now = options.now || Date.now
  /** @type {Map<string, any>} */
  const seen = new Map()
  /** @type {Map<string, Array<{ at: number, window: string, utilization: number, resetAt?: string }>>} */
  const history = new Map()
  /** @param {string} provider */
  const readingsOf = provider => (history.get(provider) || []).slice()
  /**
   * @param {string} provider
   * @param {any} usage
   * @param {number} at
   */
  const appendReading = (provider, usage, at) => {
    const top = usage.windows[0]
    if (!top) return
    const readings = history.get(provider) || []
    readings.push({ at, window: top.window, utilization: top.utilization, ...(usage.resetAt ? { resetAt: usage.resetAt } : {}) })
    if (readings.length > FORECAST_HISTORY_LIMIT) readings.splice(0, readings.length - FORECAST_HISTORY_LIMIT)
    history.set(provider, readings)
  }
  return {
    /** @param {string} provider @param {Record<string, string>|Headers|undefined} headers */
    record(provider, headers) {
      const usage = parsePlanUsage(headers)
      if (usage.windows.length === 0 && !usage.status && !usage.bands) return false
      const at = now()
      const { bands: _fresh, ...rest } = usage
      // A model-scoped band arrives on that model's calls only: keep the last one across the others.
      const bands = mergeBands(seen.get(provider), usage, at)
      seen.set(provider, { ...rest, ...(bands.length > 0 ? { bands } : {}), at })
      appendReading(provider, usage, at)
      return true
    },
    get(provider) {
      return seen.get(provider)
    },
    /** The recent readings of a provider, oldest first. @param {string} provider */
    history(provider) {
      return readingsOf(provider)
    },
    map() {
      const snapshot = new Map()
      for (const [provider, usage] of seen) snapshot.set(provider, { ...usage, history: readingsOf(provider) })
      return snapshot
    },
    /** Drop one provider's reading and history, e.g. after switching accounts. */
    forget(provider) {
      seen.delete(provider)
      history.delete(provider)
    },
    clear() {
      seen.clear()
      history.clear()
    }
  }
}

/**
 * @param {{
 *   descriptors: readonly any[],
 *   hub: any,
 *   pools: ReadonlyArray<any>,
 *   poolStatus?: { state?: { pools?: Record<string, any> } },
 *   grants: Map<string, any>,
 *   keyed: Set<string>,
 *   reachable: Set<string>,
 *   selection?: { needsOptIn?: readonly string[], skipped?: ReadonlyArray<{ id: string, reason: string }> },
 *   unacknowledged?: readonly string[],
 *   usage?: { map: () => Map<string, any> },
 *   planRates?: (account: string) => ReadonlyArray<any>,
 *   ledger?: (options?: { since?: number }) => any,
 *   budgets?: () => ReadonlyArray<any>,
 *   budgetProblems?: readonly string[],
 *   fit?: (() => any) | any,
 *   drift?: (() => any) | any,
 *   statusFeed?: (() => any) | any,
 *   cacheBreaks?: ReadonlyArray<any>,
 *   cacheTtl?: ReadonlyArray<any>,
 *   meterRouting?: 'auto'|'off',
 *   secondBreakpoint?: ReadonlyArray<any>,
 *   warmCaches?: ReadonlyArray<any>,
 *   accounts?: Map<string, ReadonlyArray<{ slot: string, label?: string, active?: boolean }>>,
 *   latency?: ReadonlyArray<{ provider: string, samples: number, p50: number, p95: number }>,
 *   health?: Map<string, any> | ((provider: string) => any),
 *   poolDecision?: (poolId: string) => any,
 *   activeRoutes?: Set<string>,
 *   keySources?: Map<string, string>,
 *   optIn?: readonly string[],
 *   loginCommand?: (provider: string) => string,
 *   loginApp?: (provider: string) => boolean,
 *   now?: number
 * }} input
 */
export function statusInput(input) {
  const active = input.activeRoutes || new Set(input.hub?.activeRoutes || [])
  return {
    descriptors: input.descriptors,
    activeRoutes: active,
    grants: input.grants,
    keyed: input.keyed,
    reachable: input.reachable,
    needsOptIn: input.selection?.needsOptIn || [],
    ...(input.unacknowledged && input.unacknowledged.length ? { unacknowledged: input.unacknowledged } : {}),
    skipped: input.selection?.skipped || [],
    pools: input.pools,
    poolRouteLive: active.has('pool'),
    poolActivity: input.poolStatus?.state?.pools || {},
    ...(input.hub?.cooldowns
      ? {
          cooldown: (member) => ({
            ms: input.hub.cooldowns.remaining(member),
            // Provider-wide cooldowns are kept per account, `provider@slot` for a pinned member.
            reason: input.hub.cooldowns.entries.get(member.slot ? `${member.provider}@${member.slot}` : member.provider)?.reason || input.hub.cooldowns.entries.get(member.key)?.reason
          })
        }
      : {}),
    ...(typeof input.hub?.memberRoute === 'function'
      ? { memberLive: (member) => input.hub.memberRoute(member) !== undefined }
      : {}),
    ...(input.usage ? { usage: input.usage.map() } : {}),
    ...(input.planRates ? { planRates: input.planRates } : {}),
    ...(input.ledger ? { ledger: input.ledger } : {}),
    ...(input.budgets ? { budgets: input.budgets } : {}),
    ...(input.budgetProblems && input.budgetProblems.length ? { budgetProblems: input.budgetProblems } : {}),
    ...(input.fit ? { fit: input.fit } : {}),
    ...(input.drift ? { drift: input.drift } : {}),
    ...(input.statusFeed ? { statusFeed: input.statusFeed } : {}),
    ...(input.cacheBreaks ? { cacheBreaks: input.cacheBreaks } : {}),
    ...(input.cacheTtl ? { cacheTtl: input.cacheTtl } : {}),
    ...(input.meterRouting ? { meterRouting: input.meterRouting } : {}),
    ...(input.secondBreakpoint ? { secondBreakpoint: input.secondBreakpoint } : {}),
    ...(input.warmCaches ? { warmCaches: input.warmCaches } : {}),
    ...(input.accounts ? { accounts: input.accounts } : {}),
    ...(input.keySources ? { keySources: input.keySources } : {}),
    ...(input.optIn ? { optIn: input.optIn } : {}),
    ...(input.loginCommand ? { loginCommand: input.loginCommand } : {}),
    ...(input.loginApp ? { loginApp: input.loginApp } : {}),
    ...(input.now ? { now: input.now } : {})
  }
}
