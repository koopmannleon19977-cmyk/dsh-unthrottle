/**
 * Hub adapter: exposes registry descriptors as ordinary harness LLM routes.
 *
 * A route is BYOK (key from the harness credential store or the environment),
 * keyless (a loopback server such as Ollama) or an OAuth preset backed by
 * a grant. Presets with `transport: subscription` reuse the verified provider
 * modules in `lib/providers/*`, which carry the vendor-specific OAuth context
 * (Claude Code identity, ChatGPT-plan preview rules, Cloud Code Assist); the
 * generic protocol modules serve BYOK and preset transports alike otherwise.
 */

import { harnessCode, hydrateAttachmentImages, imageRequestLimitsFor, imageTargetFor, llmError, resolveCacheTtl, retryPolicyFor, toolImageCarriers } from '../adapter.js'
import { badgeFor, planBand } from '../badges.js'
import { resolvedModelInfo } from '../catalog.js'
import { priceProviderOf } from '../cockpit/prices.js'
import { CREDIT_EMPTY, ProviderError, code, sanitizeSecrets } from '../errors.js'
import { estimateRequestTokens } from '../fit.js'
import { ACCOUNT_BOUND, canReadThinking, stampThinking, thinkingSource } from '../reasoning.js'
import { REPAIR_MAX_TOKENS, isReadOnlyTool, mergeRegenerated, regenerationMessage, repairJson, validateArgs } from './tool-repair.js'
import { createKeySource } from './keys.js'
import { presetEnabled, presetNeedsAcknowledgement } from './policy.js'
import { planUtilizationOf } from '../usage.js'
import {
  CooldownBook, FIRST_CHUNK_TIMEOUT_MS, POOL_DISPLAY_NAME, POOL_PROVIDER, SHORT_RETRY_MAX_MS, StickyBook, mapEffort, memberAccount, mergeModelInfo,
  parseMember, planAwareOrder, planNearlySpent, runPool, shouldFailover
} from './pool.js'
import { protocols } from './protocols/index.js'
import * as anthropicProvider from '../providers/anthropic.js'
import * as antigravityProvider from '../providers/antigravity.js'
import * as openaiProvider from '../providers/openai.js'
import * as xaiProvider from '../providers/xai.js'

const CATALOG_TTL_MS = 5 * 60 * 1000
const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384
const RETRYABLE_CODES = Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'])
const LOCAL_PROBE_TIMEOUT_MS = 1500
/** The host re-lists a route at most this often after a badge would change. */
const BADGE_NOTIFY_MIN_INTERVAL_MS = 30_000
/** Slack after a cooldown ends before the pool badge is re-checked. */
const POOL_BADGE_MARGIN_MS = 50
/**
 * Routes whose calls are already paid for outside the harness, so their members
 * cost nothing per call and never draw on an API budget. The native DeepSeek
 * route of the installed harness is the one every setup has.
 */
const DEFAULT_PREPAID_ROUTES = Object.freeze(['deepseek-account'])

/** Verified subscription implementations used by `preset.transport: subscription`. */
export const SUBSCRIPTION_HANDLERS = Object.freeze({
  anthropic: anthropicProvider,
  xai: xaiProvider,
  openai: openaiProvider,
  antigravity: antigravityProvider
})

/**
 * Pick the descriptors that become routes.
 *
 * - an id reserved by a legacy subscription route, outside the allowlist or
 *   already owned by another harness adapter is skipped;
 * - a `native` descriptor (its id is a built-in harness route) needs
 *   `hub.optIn`;
 * - a keyless loopback descriptor needs a reachable server;
 * - a keyed descriptor needs its key, and a key-based plan whose policy is not
 *   `standard` needs `hub.optIn`;
 * - otherwise a policy-enabled OAuth preset needs its grant.
 *
 * `keyed` lists descriptor ids whose key resolved; without it the process
 * environment is read synchronously, which keeps simple callers simple.
 *
 * @param {{ descriptors: readonly any[], env?: Record<string, string|undefined>,
 *   reserved?: readonly string[], allow?: readonly string[], grants?: readonly string[],
 *   config?: any, usePresets?: boolean, keyed?: Iterable<string>, reachable?: Iterable<string>,
 *   optIn?: readonly string[], foreign?: Iterable<string> }} input
 * @returns {{ selected: any[], missingKey: string[], missingGrant: string[], needsOptIn: string[],
 *   offline: string[], skipped: Array<{ id: string, reason: string }> }}
 */
export function hubProviderRoutes(input) {
  const env = input.env || process.env
  const reserved = new Set(input.reserved || [])
  const allow = new Set(input.allow || [])
  const grants = new Set(input.grants || [])
  const keyed = input.keyed ? new Set(input.keyed) : undefined
  const reachable = new Set(input.reachable || [])
  const optIn = new Set(input.optIn || [])
  const foreign = new Set(input.foreign || [])
  const config = input.config || {}
  const usePresets = input.usePresets === true
  /** @type {any[]} */
  const selected = []
  /** @type {string[]} */
  const missingKey = []
  /** @type {string[]} */
  const missingGrant = []
  /** @type {string[]} */
  const needsOptIn = []
  /** @type {string[]} */
  const offline = []
  /** @type {Array<{ id: string, reason: string }>} */
  const skipped = []
  for (const descriptor of input.descriptors || []) {
    if (!descriptor || reserved.has(descriptor.id)) continue
    if (allow.size > 0 && !allow.has(descriptor.id)) continue
    if (!protocols[descriptor.protocol]) continue
    if (foreign.has(descriptor.id)) {
      skipped.push({ id: descriptor.id, reason: 'route id is owned by another adapter' })
      continue
    }
    if (descriptor.native && !optIn.has(descriptor.id)) {
      skipped.push({ id: descriptor.id, reason: 'the harness ships this route itself; list it in hub.optIn to use the hub route instead' })
      continue
    }
    if (descriptor.auth?.type === 'none') {
      if (reachable.has(descriptor.id)) selected.push(descriptor)
      else offline.push(descriptor.id)
      continue
    }
    const envName = descriptor.auth?.env
    const hasKey = envName
      ? (keyed ? keyed.has(descriptor.id) : Boolean(env[envName] && String(env[envName]).trim()))
      : false
    if (hasKey) {
      const policy = descriptor.policy || 'standard'
      if (policy !== 'standard' && !optIn.has(descriptor.id)) {
        needsOptIn.push(descriptor.id)
        continue
      }
      selected.push(descriptor)
      continue
    }
    if (usePresets && descriptor.preset && presetEnabled(descriptor, config)) {
      if (grants.has(descriptor.preset.provider)) selected.push(descriptor)
      else missingGrant.push(descriptor.id)
      continue
    }
    // A consumer-plan route that waits for the row's acknowledgement says so
    // instead of vanishing from the page and the agent view.
    if (usePresets && descriptor.preset && presetNeedsAcknowledgement(descriptor, config)) {
      skipped.push({ id: descriptor.id, reason: 'consumer-plan OAuth needs acknowledgement; add compliance.acknowledged to the unthrottle row' })
      continue
    }
    if (!descriptor.preset && envName) missingKey.push(descriptor.id)
  }
  return { selected, missingKey, missingGrant, needsOptIn, offline, skipped }
}

/**
 * Whether a keyless loopback endpoint answers. Any HTTP answer below 500 means
 * a server is listening; a refused connection or a timeout means it is not.
 *
 * @param {any} descriptor
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function probeLocal(descriptor, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const timeoutMs = options.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS
  try {
    const response = await fetchImpl(`${descriptor.baseUrl}/models`, {
      method: 'GET',
      headers: { accept: 'application/json', ...(descriptor.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs)
    })
    try {
      await response.body?.cancel?.()
    } catch {
      // The status is all the probe needs.
    }
    return response.status < 500
  } catch {
    return false
  }
}

/**
 * A rate limit that only lifts after this long is an exhausted plan window, not a
 * burst: report it as QUOTA so the harness shows its quota notice instead of
 * retrying for hours.
 */
export const QUOTA_WAIT_MS = 10 * 60 * 1000

/**
 * A rate limit is only relabelled as the harness's quota notice when the
 * vendor says the plan window itself is spent: the code is already `QUOTA`, or
 * the failed response carried a unified plan claim of `overage`/`rejected`.
 * A `Retry-After` of minutes alone is still a rate limit; turning it into QUOTA
 * hid the harness retry and showed a quota notice for a temporary burst. A
 * wait of an hour or more is a spent window in practice even when the vendor
 * sends no plan headers (most API-key providers), so it keeps the notice.
 *
 * @param {string} harnessCode
 * @param {number|undefined} waitMs the vendor wait
 * @param {string|undefined} [planClaim] lower-case unified-header claim
 */
export function quotaCode(harnessCode, waitMs, planClaim) {
  if (harnessCode !== 'RATE_LIMIT') return harnessCode
  if (planClaim === 'overage' || planClaim === 'rejected') return 'QUOTA'
  if (typeof waitMs === 'number' && Number.isFinite(waitMs) && waitMs >= QUOTA_LONG_WAIT_MS) return 'QUOTA'
  return harnessCode
}

/** A vendor wait this long reads as a spent window without plan headers. */
export const QUOTA_LONG_WAIT_MS = 60 * 60 * 1000

/**
 * Wait for a vendor retry hint, cancelable by the caller. An injected sleep
 * hook (tests) replaces the timer; the request itself never waits longer than
 * `SHORT_RETRY_MAX_MS`.
 *
 * @param {number} ms
 * @param {AbortSignal|undefined} signal
 * @param {((ms: number) => Promise<void>)|undefined} sleep
 * @returns {Promise<void>}
 */
function waitForRetryHint(ms, signal, sleep) {
  if (typeof sleep === 'function') return Promise.resolve(sleep(ms))
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Passes every chunk through and hands the last usage report to a listener.
 * @param {AsyncIterable<any>} source
 * @param {(usage: any) => void} onUsage
 */
async function* tapUsage(source, onUsage) {
  for await (const chunk of source) {
    if (chunk && chunk.type === 'usage' && chunk.usage) onUsage(chunk.usage)
    yield chunk
  }
}

/**
 * @param {any} error
 * @param {typeof Error} LlmError
 */
function rethrowLlm(error, LlmError) {
  if (error instanceof LlmError) throw error
  if (error && typeof error === 'object' && error.name === 'AbortError') throw error
  if (error instanceof ProviderError) {
    if (error.code === code.ABORTED && error.cause && typeof error.cause === 'object' && 'name' in error.cause && error.cause.name === 'AbortError') {
      throw error.cause
    }
    /** @type {Record<string, any>} */
    const opts = {}
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) opts.status = error.status
    if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) opts.providerRetryAfterMs = error.retryAfterMs
    if (typeof error.requestId === 'string' && error.requestId.length > 0) opts.requestId = error.requestId
    if (error.cause !== undefined) opts.cause = error.cause
    const message = error.body ? `${error.message}: ${error.body}` : error.message
    const failure = llmError(LlmError, message, quotaCode({
      NO_CREDENTIAL: 'AUTH',
      AUTH: 'AUTH',
      RATE_LIMIT: 'RATE_LIMIT',
      QUOTA: 'QUOTA',
      // The harness has no budget code: a spent budget is a quota stop.
      BUDGET: 'QUOTA',
      FIT: 'QUOTA',
      SERVER: 'SERVER',
      TIMEOUT: 'TIMEOUT',
      TRANSPORT: 'TRANSPORT',
      EMPTY_RESPONSE: 'EMPTY_RESPONSE',
      PROTOCOL: 'MALFORMED_RESPONSE',
      UNSUPPORTED: 'MALFORMED_RESPONSE',
      ABORTED: 'ABORTED'
    }[error.code] || 'TRANSPORT', opts.providerRetryAfterMs, error.planClaim), opts)
    // The plan claim is not part of the harness's LlmFailure; keep it beside it
    // so the pool can label an exhausted plan window honestly.
    if (error.planClaim) failure.planClaim = error.planClaim
    if (error.code === code.BUDGET) failure.reason = 'budget'
    if (error.code === code.FIT) failure.reason = 'fit'
    if (error.reason === CREDIT_EMPTY) failure.reason = CREDIT_EMPTY
    throw failure
  }
  const message = sanitizeSecrets(error instanceof Error ? error.message : String(error), 300)
  throw llmError(LlmError, message || 'LLM adapter failed', harnessCode(error))
}

/**
 * @param {any} descriptor
 * @param {string} modelId
 */
function declaredModel(descriptor, modelId) {
  return (descriptor.models || []).find(model => model.id === modelId)
}

/**
 * The cache lifetime one call asked for, which prices a write the answer did not
 * split. The subscription transport asks for `claudeCacheTtl`. The Messages
 * protocol at Anthropic's own host opts the request into automatic caching, whose
 * markers last five minutes.
 * @param {any} descriptor
 * @param {'auto'|'5m'|'1h'|undefined} setting
 * @param {string|undefined} purpose
 * @returns {'5m'|'1h'|undefined}
 */
function askedCacheTtl(descriptor, setting, purpose) {
  if (!descriptor) return undefined
  if (descriptor.preset?.transport === 'subscription') return resolveCacheTtl(setting, purpose)
  return priceProviderOf(descriptor) === 'anthropic' ? '5m' : undefined
}

/**
 * A direct route's chunks with its replay envelope stamped by the account it
 * used; without a resolved account the chunks pass as they are.
 * @param {AsyncIterable<any>} source
 * @param {{ provider: string, slot?: string }|undefined} account
 */
async function * stampedRoute(source, account) {
  for await (const chunk of source) yield account ? stampThinking(chunk, account) : chunk
}

/**
 * @param {{ LlmAdapter: any, LlmError: any,
 *   resolveAttachments?: () => { readImageRequest?: Function } | undefined,
 *   handlers?: Record<string, any>,
 *   projectImages?: (messages: readonly any[]) => any[] }} base
 */
export function createHubAdapterClass({ LlmAdapter, LlmError, resolveAttachments, handlers, projectImages }) {
  const subscriptionHandlers = handlers || SUBSCRIPTION_HANDLERS

  class HubAdapter extends LlmAdapter {
    /**
     * @param {readonly any[]} descriptors
     * @param {{ env?: Record<string, string|undefined>, keys?: import('./keys.js').KeySource,
     *   edition?: 'private'|'public',
     *   config?: Record<string, any>,
     *   fetchImpl?: typeof fetch,
     *   catalogTtlMs?: number, now?: () => number,
     *   store?: { fresh(provider: string, options?: any): Promise<{ access: string, subject?: string, issuer?: string }>, block?: Function, accounts?: { activeSlot?: (provider: string) => Promise<string> } },
     *   tokenSource?: (provider: string, options?: any) => Promise<string | { access: string, subject?: string, issuer?: string } | undefined>,
     *   claudeThinkingDisplay?: 'summarized'|'omitted', claudeCacheTtl?: 'auto'|'5m'|'1h',
     *   onRateLimit?: (provider: string, headers: Record<string, string>) => void,
     *   pools?: readonly import('./pool.js').Pool[],
     *   runtime?: { listProviders?: () => Array<{ id: string }>, prepareCall?: Function, stream?: Function, imageRequestTarget?: Function },
     *   onPoolEvent?: (pool: string, event: any) => void,
     *   onAlert?: (event: Record<string, any>) => unknown,
     *   onTurn?: (turn: any) => void,
   *   planUtilization?: (provider: string, model?: string) => number|undefined,
   *   planReading?: (provider: string) => any,
   *   onModelsChanged?: (provider: string) => void,
   *   signals?: { forecastMinutes?: (provider: string) => number|undefined,
   *     latencyP95?: (provider: string) => number|undefined,
   *     failureRate?: (provider: string) => number|undefined,
   *     costPerMTok?: (provider: string) => number|undefined },
   *   routing?: 'balanced'|'fastest'|'cheapest'|'quota'|'cheapest-adequate',
   *   decisions?: import('./pool.js').RoutingLedger,
   *   isKeyed?: (routeId: string) => boolean,
   *   apiSpendUsd?: (providers: string[]) => number|undefined,
   *   firstChunkTimeoutMs?: number,
   *   poolContinuation?: boolean,
   *   onCacheReport?: (account: string, report: any) => void,
   *   secondBreakpoint?: (account: string, model: string) => boolean,
   *   onSecondBreakpointRejected?: (account: string, model: string, reason: string) => void,
   *   planCallsLeft?: (account: string) => number|undefined,
   *   budgetCheck?: (input: { sessionId?: string, purpose?: string, account: string }) => { action: 'allow'|'warn'|'block', window?: string, resetAt?: string, spent?: number, budget?: { share: number } }|undefined,
   *   fitCheck?: (member: { provider: string, model: string, slot?: string, key: string }, options: any) => { action: 'allow'|'warn'|'block', window?: string, needed?: number, remaining?: number, resetAt?: string }|undefined,
   *   onFit?: (action: 'warn'|'block', count?: number) => void,
   *   onAttemptUsage?: (provider: string, model: string, usage: any, extra: Record<string, unknown>) => void,
   *   priceOf?: (input: { provider: string, model: string, usage: any, account: string }) => number|undefined,
   *   rescuePolicy?: 'always'|'tools'|'metered',
   *   rescueBudgetShare?: number,
   *   halfJson?: 'off'|'read-only'|'all',
   *   cacheSafe?: boolean,
   *   statusOf?: (provider: string, model: string) => { state: string }|undefined,
   *   sleep?: (ms: number) => Promise<void>,
   *   timers?: { setTimeout: (fn: () => void, ms: number) => any, clearTimeout: (timer: any) => void },
   *   onUsage?: (provider: string, model: string, usage: any, extra: { cacheTtl?: '5m'|'1h', cacheWriteSplit?: { m5: number, h1: number }, priceProvider?: string, account?: string, sessionId?: string, client?: string }) => void }} [options]
     */
    constructor(descriptors, options = {}) {
      super()
      /** @type {Map<string, any>} */
      this.descriptors = new Map((descriptors || []).map(descriptor => [descriptor.id, descriptor]))
      this.env = options.env || process.env
      this.keys = options.keys || createKeySource({ env: this.env })
      this.fetchImpl = options.fetchImpl || fetch
      // The edition travels with the adapter so a preset branch cannot outlive its gate.
      this.edition = options.edition
      this.config = options.config
      // `hub.prepaid` names the routes that are paid for outside the API; when
      // the row does not set it, the native DeepSeek route is the default.
      const prepaid = options.config?.hub?.prepaid
      /** @type {Set<string>} */
      this.prepaid = new Set(Array.isArray(prepaid) ? prepaid : DEFAULT_PREPAID_ROUTES)
      this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS
      this.now = options.now || Date.now
      this.store = options.store
      this.claudeThinkingDisplay = options.claudeThinkingDisplay
      this.claudeCacheTtl = options.claudeCacheTtl
      this.onRateLimit = options.onRateLimit
      /** @type {((account: string, report: any) => void) | undefined} */
      this.onCacheReport = options.onCacheReport
      /** @type {((account: string, model: string) => boolean) | undefined} */
      this.secondBreakpoint = options.secondBreakpoint
      /** @type {((account: string, model: string, reason: string) => void) | undefined} */
      this.onSecondBreakpointRejected = options.onSecondBreakpointRejected
      this.tokenSource = typeof options.tokenSource === 'function'
        ? options.tokenSource
        : options.store && typeof options.store.fresh === 'function'
          // Hand over the whole grant: the adapter needs the account id beside
          // the access token for the thinking-prefix binding.
          ? async (provider, request) => options.store.fresh(provider, request)
          : undefined
      /** @type {Map<string, { at: number, raw: any[], infos: any[] }>} */
      this.catalogCache = new Map()
      /** @type {Map<string, import('./pool.js').Pool>} */
      this.pools = new Map((options.pools || []).map(pool => [pool.id, pool]))
      this.runtime = options.runtime
      this.onPoolEvent = options.onPoolEvent
      this.onAlert = options.onAlert
      this.onTurn = options.onTurn
      this.planUtilization = options.planUtilization
      this.planReading = options.planReading
      this.onModelsChanged = options.onModelsChanged
      this.signals = options.signals
      this.routing = options.routing
      this.decisions = options.decisions
      this.isKeyed = options.isKeyed
      this.apiSpendUsd = options.apiSpendUsd
      this.onUsage = options.onUsage
      this.firstChunkTimeoutMs = options.firstChunkTimeoutMs ?? FIRST_CHUNK_TIMEOUT_MS
      // A pool call cut after its output started goes on on the next member.
      this.poolContinuation = options.poolContinuation !== false
      /** Calls of the recent size left in an account's plan, once its rate is learned. */
      this.planCallsLeft = typeof options.planCallsLeft === 'function' ? options.planCallsLeft : undefined
      /** Per-agent plan budgets; absent means every member stays eligible. */
      this.budgetCheck = typeof options.budgetCheck === 'function' ? options.budgetCheck : undefined
      /** The prompt fit check; absent (mode off) means it is never asked. */
      this.fitCheck = typeof options.fitCheck === 'function' ? options.fitCheck : undefined
      this.onFit = typeof options.onFit === 'function' ? options.onFit : undefined
      /** The usage of a failed pool attempt, booked apart from the served call. */
      this.onAttemptUsage = typeof options.onAttemptUsage === 'function' ? options.onAttemptUsage : undefined
      /** A call's share of its account's plan window, for the rescue cost on the turn. */
      this.priceOf = typeof options.priceOf === 'function' ? options.priceOf : undefined
      /** When a cut answer may continue on another member; always is the 1.9 behaviour. */
      /** @type {'always'|'tools'|'metered'} */
      this.rescuePolicy = options.rescuePolicy === 'tools' || options.rescuePolicy === 'metered' ? options.rescuePolicy : 'always'
      /** Keep a tool loop on its warm member although its plan is nearly spent; on by default. */
      this.cacheSafe = options.cacheSafe !== false
      /** Announced incidents per provider and model; absent when the feed is off. */
      this.statusOf = typeof options.statusOf === 'function' ? options.statusOf : undefined
      /** Which cut tool calls the pool closes or regenerates; read-only by default. */
      /** @type {'off'|'read-only'|'all'} */
      this.halfJson = options.halfJson === 'off' || options.halfJson === 'all' ? options.halfJson : 'read-only'
      this.rescueBudgetShare = typeof options.rescueBudgetShare === 'number' && Number.isFinite(options.rescueBudgetShare) && options.rescueBudgetShare >= 0 ? options.rescueBudgetShare : undefined
      // The pool's one short re-walk waits through this; tests inject a no-op.
      this.sleep = options.sleep
      // The pool badge re-check runs on these; tests inject a manual clock.
      this.timers = options.timers || { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer) }
      /** @type {any} */
      this.poolBadgeTimer = undefined
      this.disposed = false
      this.cooldowns = new CooldownBook({ now: this.now })
      // The badge state per provider route; the pool route seeds from the pools
      // it starts with, so the first served call is not mistaken for a change.
      /** @type {Map<string, { band: string|undefined, at: number }>} */
      this.badgeNotify = new Map()
      // At construction no member can be cooling yet, and the route set is not
      // known, so the seed names every pool as ready.
      this.badgeNotify.set(POOL_PROVIDER, { band: [...this.pools.keys()].map(id => `${id}:0`).join(','), at: 0 })
      this.sticky = new StickyBook({ now: this.now })
      /** Hub route ids currently registered; pool members on them are called directly. */
      /** @type {Set<string>} */
      this.activeRoutes = new Set()
      /** Route ids this adapter's registration holds; never foreign. */
      /** @type {Set<string>} */
      this.ownedRoutes = new Set()
    }

    /**
     * The hub route ids currently registered with the harness.
     * @param {Iterable<string>} ids
     */
    setActiveRoutes(ids) {
      this.activeRoutes = new Set(ids)
    }

    /** @param {readonly any[]} pools */
    setPools(pools) {
      this.pools = new Map((pools || []).map(pool => [pool.id, pool]))
      this.badgeNotify.set(POOL_PROVIDER, { band: this.poolCoolingSignature(), at: 0 })
    }

    /** @param {string} model */
    poolFor(model) {
      const pool = this.pools.get(model)
      if (!pool) throw new ProviderError(`unknown pool ${model}; configured: ${[...this.pools.keys()].join(', ') || '(none)'}`, code.UNSUPPORTED)
      return pool
    }

    /** Route ids another adapter serves, as the harness lists them. */
    foreignRoutes() {
      try {
        const listed = this.runtime?.listProviders?.() || []
        return new Set(listed.map(entry => entry?.id).filter(id => typeof id === 'string' && id !== POOL_PROVIDER && !this.activeRoutes.has(id) && !this.ownedRoutes.has(id)))
      } catch {
        return new Set()
      }
    }

    /**
     * `hub` when this adapter serves the member's route, `foreign` when another
     * harness adapter does, undefined while nobody serves it.
     * @param {{ provider: string }} member
     * @param {Set<string>} [foreign]
     */
    memberRoute(member, foreign = this.foreignRoutes()) {
      if (member.provider === POOL_PROVIDER) return undefined
      if (this.activeRoutes.has(member.provider)) return 'hub'
      if (foreign.has(member.provider) && typeof this.runtime?.stream === 'function') return 'foreign'
      return undefined
    }

    /**
     * How a member's calls are paid, for cost routing and the monthly cap:
     * `subscription` (a plan grant), `prepaid` (a route whose calls are already
     * paid for outside the API, named by `hub.prepaid`), `api` (an API key, or
     * another adapter's route, which bills per token) or `local` (a keyless
     * loopback server). A keyed route is `api` even when it also has a preset,
     * because a resolving key wins in `authFor`; a pinned account is always its
     * grant. Without `isKeyed` a route with a preset counts as a subscription.
     * Undefined while nobody serves the member.
     * @param {{ provider: string, slot?: string }} member
     * @returns {import('./pool.js').Billing|undefined}
     */
    billingOf(member) {
      const route = this.memberRoute(member)
      if (route === undefined) return undefined
      if (this.prepaid.has(member.provider)) return 'prepaid'
      if (route === 'foreign') return 'api'
      if (route !== 'hub') return undefined
      const descriptor = this.descriptors.get(member.provider)
      if (!descriptor) return undefined
      if (member.slot) return 'subscription'
      if (descriptor.auth?.type === 'none') return 'local'
      let keyed = false
      try {
        keyed = typeof this.isKeyed === 'function' ? this.isKeyed(descriptor.id) === true : !descriptor.preset
      } catch {
        keyed = !descriptor.preset
      }
      if (keyed) return 'api'
      return descriptor.preset ? 'subscription' : 'api'
    }

    /**
     * The badge input of a subscription route: the fullest plan window of the
     * account and whether its reading says the plan draws on extra usage.
     * @param {string} account
     * @returns {import('../badges.js').BadgeInput}
     */
    planBadgeInput(account) {
      let reading
      try {
        reading = typeof this.planReading === 'function' ? this.planReading(account) : undefined
      } catch {
        reading = undefined
      }
      if (!reading) return {}
      const utilization = planUtilizationOf(reading, this.now())
      const window = Array.isArray(reading.windows) ? reading.windows[0]?.window : undefined
      return {
        ...(Number.isFinite(utilization) ? { planUtilization: utilization } : {}),
        ...(typeof window === 'string' && window ? { planWindow: window } : {}),
        ...(reading.claim === 'overage' ? { overage: true } : {})
      }
    }

    /**
     * A plan reading arrived: refresh every active subscription route of that
     * account when its band changed. A pinned account (`provider@slot`) serves
     * a member, not the route listing, so it never invalidates the route.
     * @param {string} account
     */
    notePlanReading(account) {
      if (typeof account !== 'string' || !account || account.includes('@')) return
      for (const [id, descriptor] of this.descriptors) {
        if (descriptor?.preset?.transport !== 'subscription' || descriptor.preset.provider !== account) continue
        if (!this.activeRoutes.has(id)) continue
        const band = planBand({ ...this.planBadgeInput(account), prepaid: this.prepaid.has(id) })
        this.noteBadgeChange(id, band, () => this.catalogCache.delete(id))
      }
    }

    /**
     * The cooling pattern of every pool, as a compact signature. `order` treats
     * every member as unavailable while it cools, so a pool whose members all
     * cool shows no way to serve a call.
     * @returns {string}
     */
    poolCoolingSignature() {
      const parts = []
      for (const [id, pool] of this.pools) {
        const available = this.availableMembers(pool)
        const cooling = available.length > 0 && available.every(member => this.cooldowns.remaining(member) > 0)
        parts.push(`${id}:${cooling ? '1' : '0'}`)
      }
      return parts.join(',')
    }

    /**
     * A pool event happened: refresh the pool listing when the cooling pattern
     * changed. Cooling ends without an event of its own, so a timer re-checks
     * when the first member of a paused pool recovers, or when the 30 s window
     * that held back a change ends; an idle pool still loses its `paused` badge.
     */
    notePoolCooling() {
      this.noteBadgeChange(POOL_PROVIDER, this.poolCoolingSignature(), () => {})
      this.schedulePoolBadgeCheck()
    }

    /**
     * Milliseconds until the pool listing may change on its own, undefined
     * when nothing is pending.
     * @returns {number|undefined}
     */
    poolBadgeWakeMs() {
      const state = this.badgeNotify.get(POOL_PROVIDER)
      if (state && state.band !== this.poolCoolingSignature()) {
        // A change the 30 s window held back is reported when the window ends.
        return Math.max(0, state.at + BADGE_NOTIFY_MIN_INTERVAL_MS - this.now())
      }
      let wake
      for (const pool of this.pools.values()) {
        const waits = this.availableMembers(pool).map(member => this.cooldowns.remaining(member))
        if (waits.length === 0 || waits.some(ms => ms === 0)) continue
        const first = Math.min(...waits)
        wake = wake === undefined ? first : Math.min(wake, first)
      }
      return wake
    }

    /** Arm (or re-arm) the one timer that re-checks the pool badge. */
    schedulePoolBadgeCheck() {
      this.cancelPoolBadgeCheck()
      if (this.disposed || typeof this.onModelsChanged !== 'function') return
      const wait = this.poolBadgeWakeMs()
      if (wait === undefined) return
      // A small margin so the cooldown has really expired when the check runs.
      const timer = this.timers.setTimeout(() => {
        this.poolBadgeTimer = undefined
        this.notePoolCooling()
      }, wait + POOL_BADGE_MARGIN_MS)
      timer?.unref?.()
      this.poolBadgeTimer = timer
    }

    cancelPoolBadgeCheck() {
      if (this.poolBadgeTimer === undefined) return
      this.timers.clearTimeout(this.poolBadgeTimer)
      this.poolBadgeTimer = undefined
    }

    /**
     * Stop the pending timers for good; the plugin calls this when it is
     * disposed. A stream still running past the reload may report pool events,
     * but none of them arms a timer again.
     */
    dispose() {
      this.disposed = true
      this.cancelPoolBadgeCheck()
    }

    /**
     * Invalidate a provider's listing and ask the host to re-read it, at most
     * once per 30 s per provider. A suppressed change leaves the stored band
     * alone, so a later reading still reports the difference.
     * @param {string} provider
     * @param {string|undefined} band
     * @param {() => void} invalidate
     * @returns {boolean} whether the host was notified
     */
    noteBadgeChange(provider, band, invalidate) {
      const state = this.badgeNotify.get(provider)
      if (state?.band === band) return false
      const now = this.now()
      if (state && now - state.at < BADGE_NOTIFY_MIN_INTERVAL_MS) return false
      this.badgeNotify.set(provider, { band, at: now })
      invalidate()
      if (typeof this.onModelsChanged !== 'function') return false
      try {
        this.onModelsChanged(provider)
      } catch {
        // The host re-lists on its own next event.
      }
      return true
    }

    /** @param {import('./pool.js').Pool} pool */
    availableMembers(pool) {
      const foreign = this.foreignRoutes()
      return pool.members.filter(member => this.memberRoute(member, foreign) !== undefined)
    }

    /** Whether any configured pool has a member that can serve it right now. */
    poolsAvailable() {
      for (const pool of this.pools.values()) if (this.availableMembers(pool).length > 0) return true
      return false
    }

    /**
     * The input modalities a pool may advertise: the union of its available
     * members, the same rule `mergeModelInfo` applies to `resolveModel`. A
     * text-only member is no reason to withhold images, because it gets image
     * placeholders at call time; only a pool whose available members are all
     * text-only lists text alone.
     * @param {readonly import('./pool.js').PoolMember[]} available
     * @returns {Promise<Array<'text'|'image'>>}
     */
    async poolInputModalities(available) {
      /** @type {Set<'text'|'image'>} */
      const modalities = new Set(['text'])
      const infos = []
      for (const member of available) infos.push(await this.memberInfo(member))
      if (infos.some(info => Array.isArray(info?.inputModalities) && info.inputModalities.includes('image'))) {
        modalities.add('image')
      }
      return [...modalities]
    }

    /**
     * Metadata for one member, or undefined when it cannot be described.
     * @param {import('./pool.js').PoolMember} member
     * @param {AbortSignal} [signal]
     */
    async memberInfo(member, signal) {
      const route = this.memberRoute(member)
      try {
        if (route === 'hub') return await this.resolveModel(member.provider, member.model, signal)
        if (route === 'foreign' && typeof this.runtime?.prepareCall === 'function') {
          const prepared = await this.runtime.prepareCall({ provider: member.provider, model: member.model }, signal)
          return {
            provider: member.provider,
            id: member.model,
            name: member.model,
            ...(prepared?.inputModalities ? { inputModalities: [...prepared.inputModalities] } : {}),
            ...(Number.isFinite(prepared?.context?.contextWindow) ? { context: { contextWindow: prepared.context.contextWindow } } : {}),
            ...(Number.isFinite(prepared?.config?.maxTokens) ? { defaultMaxTokens: prepared.config.maxTokens } : {}),
            ...(prepared?.systemPromptUpdate ? { systemPromptUpdate: prepared.systemPromptUpdate } : {}),
            ...(prepared?.toolUpdate ? { toolUpdate: prepared.toolUpdate } : {})
          }
        }
      } catch {
        return undefined
      }
      return undefined
    }

    /**
     * @param {import('./pool.js').PoolMember} member
     * @param {any} options the pool call's options
     */
    async *streamPoolMember(member, options) {
      const route = this.memberRoute(member)
      if (!route) {
        throw llmError(LlmError, `${member.provider} is not registered`, 'NO_ADAPTER')
      }
      const info = await this.memberInfo(member, options.signal)
      const limit = Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : undefined
      const maxTokens = Number.isFinite(options.maxTokens) && limit ? Math.min(options.maxTokens, limit) : options.maxTokens
      // Another adapter's route has no way to take a grant from this store, so
      // it could only answer with its own account: refuse instead of serving
      // from an account the member did not name.
      if (member.slot && route !== 'hub') {
        throw llmError(LlmError, `${member.key}: a pinned account needs a subscription route of this plugin`, 'NO_ADAPTER')
      }
      if (route === 'foreign') {
        const { reasoningEffort: _effort, onWriteSplit: _split, ...rest } = options
        yield* this.runtime.stream({ ...rest, provider: member.provider, model: member.model, ...(maxTokens !== undefined ? { maxTokens } : {}) })
        return
      }
      const efforts = info?.reasoning?.efforts?.map(effort => effort.id)
      const reasoningEffort = mapEffort(options.reasoningEffort, efforts)
      let messages = options.messages
      if (info?.inputModalities && !info.inputModalities.includes('image') && typeof projectImages === 'function') {
        messages = projectImages(messages)
      }
      // The inner route: the pool call reports one turn for the whole chain.
      yield* this.streamRoute({
        ...options,
        provider: member.provider,
        model: member.model,
        messages,
        reasoningEffort,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        // The pinned account rides along to the grant lookup; the active
        // account is never switched for it.
        ...(member.slot ? { accountSlot: member.slot } : {})
      })
    }

    /**
     * One error for a pool call that no member could serve, carrying the
     * shortest wait so the harness retry does not hammer cooling members.
     * @param {import('./pool.js').Pool} pool
     * @param {import('./pool.js').PoolFailure} failure
     * @param {Array<{ member: any, failure: any, cooldownMs: number }>} attempts
     * @param {{ exhausted?: boolean }} [info] exhausted: every member was unavailable or failed over
     */
    poolError(pool, failure, attempts, info = {}) {
      if (info.exhausted) {
        const waits = pool.members.map(member => this.cooldowns.remaining(member)).filter(ms => ms > 0)
        const wait = waits.length ? Math.min(...waits) : failure.retryAfterMs
        this.alert({ type: 'pool-exhausted', pool: pool.id, code: quotaCode(failure.code || 'TRANSPORT', wait, failure.planClaim) })
      }
      const tried = attempts.map(({ member, failure: reason, cooldownMs }) =>
        `${member.key} ${reason.code}${reason.status ? ` ${reason.status}` : ''}${cooldownMs ? ` (cooling ${Math.round(cooldownMs / 1000)} s)` : ''}`)
      const waits = pool.members.map(member => this.cooldowns.remaining(member)).filter(ms => ms > 0)
      const message = `pool ${pool.id}: no member could serve the request${tried.length ? `; tried ${tried.join(', ')}` : ''}: ${sanitizeSecrets(failure.message || '', 200)}`
      const wait = waits.length ? Math.min(...waits) : failure.retryAfterMs
      // A vendor hint short enough to retry is what the pool repeats once; a
      // locally computed cooldown is not, or every 30 s server failure would
      // walk the pool twice. Only a failure another member could have served
      // donates a hint, and a final failure nobody can fail over from (a 400)
      // is never re-walked.
      const eligible = shouldFailover(failure)
      const hints = attempts
        .filter(attempt => shouldFailover(attempt.failure))
        .map(attempt => attempt.failure.retryAfterMs)
        .filter(ms => Number.isFinite(ms) && /** @type {number} */ (ms) > 0)
      const retryHintMs = eligible && hints.length ? Math.min(...hints) : undefined
      const error = llmError(LlmError, message, quotaCode(failure.code || 'TRANSPORT', wait, failure.planClaim), {
        ...(failure.status ? { status: failure.status } : {}),
        ...(wait ? { providerRetryAfterMs: wait } : {})
      })
      if (retryHintMs !== undefined && retryHintMs <= SHORT_RETRY_MAX_MS) error.retryHintMs = retryHintMs
      return error
    }

    /**
     * The members a call's plan budgets leave eligible. A check is made once per
     * account; a block removes every member on that account, a warn keeps it.
     * A missing or throwing check allows: only the budget book may stop a call.
     * When every member is blocked, `stop` is the quota error to throw.
     * @param {any[]} members
     * @param {any} options
     * @returns {{ members: any[], warns: Map<string, any>, stop?: any }}
     */
    budgetFilter(members, options) {
      /** @type {Map<string, any>} */
      const warns = new Map()
      if (typeof this.budgetCheck !== 'function' || members.length === 0) return { members, warns }
      const sessionId = options.sessionId || options.session_id || options.conversationId
      const purpose = typeof options.purpose === 'string' && options.purpose ? options.purpose : undefined
      /** @type {Map<string, any>} */
      const checks = new Map()
      const kept = []
      /** @type {Array<{ account: string, check: any }>} */
      const blocked = []
      for (const member of members) {
        const account = memberAccount(member)
        if (!checks.has(account)) {
          let check
          try {
            check = this.budgetCheck({
              ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
              ...(purpose ? { purpose } : {}),
              account
            })
          } catch {
            check = undefined
          }
          checks.set(account, check)
        }
        const check = checks.get(account)
        if (check?.action === 'block') {
          blocked.push({ account, check })
          continue
        }
        if (check?.action === 'warn') warns.set(member.key, check)
        kept.push(member)
      }
      if (kept.length === 0 && blocked.length > 0) {
        const kind = typeof sessionId === 'string' && sessionId ? 'session' : purpose ? `purpose ${purpose}` : 'call'
        return { members: kept, warns, stop: this.budgetStop(blocked, kind) }
      }
      return { members: kept, warns }
    }

    /**
     * The quota error for a call every eligible member's budget refused. It
     * names the budget and the nearest reset and carries that wait, so the
     * harness shows its quota notice instead of retrying.
     * @param {Array<{ account: string, check: any }>} blocked
     * @param {string} kind
     */
    budgetStop(blocked, kind) {
      const now = this.now()
      const pct = (/** @type {number} */ value) => `${Math.round(value * 1000) / 10}%`
      const waits = blocked
        .map(({ check }) => (typeof check?.resetAt === 'string' ? Date.parse(check.resetAt) - now : Number.NaN))
        .filter(ms => Number.isFinite(ms) && ms > 0)
      const wait = waits.length ? Math.min(...waits) : undefined
      const window = blocked.find(({ check }) => typeof check?.window === 'string')?.check.window
      const detail = blocked.map(({ account, check }) => {
        const share = check?.budget?.share
        return typeof check?.spent === 'number' && typeof share === 'number' ? `${account} ${pct(check.spent)} of ${pct(share)}` : account
      }).join(', ')
      const message = `plan budget of this ${kind}${window ? ` for the ${window} window` : ''} is spent on ${detail}${wait !== undefined ? `; resets ${new Date(now + wait).toISOString()}` : ''}`
      try {
        rethrowLlm(new ProviderError(message, code.BUDGET, wait !== undefined ? { retryAfterMs: wait } : {}), LlmError)
      } catch (error) {
        return error
      }
      return undefined
    }

    /**
     * The members whose prompt fits in their plan window. A block removes the
     * member (enforce), a warn keeps it; one note per call goes to onFit. A
     * missing or throwing check allows. When every member is blocked, `stop`
     * is the quota error to throw.
     * @param {any[]} members
     * @param {any} options
     * @returns {{ members: any[], stop?: any }}
     */
    fitFilter(members, options) {
      if (typeof this.fitCheck !== 'function' || members.length === 0) return { members }
      const kept = []
      /** @type {Array<{ member: any, decision: any }>} */
      const blocked = []
      let warned = false
      for (const member of members) {
        let decision
        try {
          decision = this.fitCheck(member, options)
        } catch {
          decision = undefined
        }
        if (decision?.action === 'block') {
          blocked.push({ member, decision })
          continue
        }
        if (decision?.action === 'warn') warned = true
        kept.push(member)
      }
      // One warn per call; a block counts every member the gate skipped.
      try {
        if (warned) this.onFit?.('warn', 1)
        if (blocked.length > 0) this.onFit?.('block', blocked.length)
      } catch {
        // statistics only
      }
      if (kept.length === 0 && blocked.length > 0) return { members: kept, stop: this.fitStop(blocked) }
      return { members: kept }
    }

    /**
     * The quota error for a request no member's window has room for. It names
     * shares and the reset only, never the prompt.
     * @param {Array<{ member: any, decision: any }>} blocked
     */
    fitStop(blocked) {
      const now = this.now()
      const pct = (/** @type {number} */ value) => `${Math.round(value * 1000) / 10}%`
      const waits = blocked
        .map(({ decision }) => (typeof decision?.resetAt === 'string' ? Date.parse(decision.resetAt) - now : Number.NaN))
        .filter(ms => Number.isFinite(ms) && ms > 0)
      const wait = waits.length ? Math.min(...waits) : undefined
      const detail = blocked.map(({ member, decision }) => (typeof decision?.needed === 'number' && typeof decision?.remaining === 'number' && typeof decision?.window === 'string'
        ? `${member.key} needs ${pct(decision.needed)} of the ${decision.window} window, ${pct(decision.remaining)} left`
        : member.key)).join('; ')
      const message = `the prompt does not fit: ${detail}${wait !== undefined ? `; resets ${new Date(now + wait).toISOString()}` : ''}`
      try {
        rethrowLlm(new ProviderError(message, code.FIT, wait !== undefined ? { retryAfterMs: wait } : {}), LlmError)
      } catch (error) {
        return error
      }
      return undefined
    }

    /**
     * The price of continuing a cut answer on `member`: the plan share of
     * re-sending the request's prompt there, and whether its window has room
     * (the fit check does not warn or block). Undefined without a price.
     * @param {any} member
     * @param {any} request
     * @returns {{ share: number, headroom: boolean }|undefined}
     */
    rescuePriceOf(member, request) {
      let share
      try {
        share = this.priceOf?.({ provider: member.provider, model: member.model, usage: { inputTokens: estimateRequestTokens(request) }, account: memberAccount(member) })
      } catch {
        share = undefined
      }
      if (typeof share !== 'number' || !Number.isFinite(share) || share < 0) return undefined
      let headroom = true
      if (typeof this.fitCheck === 'function') {
        try {
          const action = this.fitCheck(member, request)?.action
          headroom = action !== 'warn' && action !== 'block'
        } catch {
          headroom = true
        }
      }
      return { share, headroom }
    }

    /**
     * What a failed attempt used: its own usage report, or, when it had started
     * to answer and sent none, its prompt alone (the output it produced is never
     * guessed). An attempt refused before any output used nothing.
     * @param {{ used?: any, started?: boolean }} attempt
     * @param {any} request
     */
    attemptUsage(attempt, request) {
      if (attempt.used) return attempt.used
      // Priced as cache reads, the cheapest prompt class: an estimate must not
      // charge a budget more than the attempt can have used.
      return attempt.started ? { cacheReadTokens: estimateRequestTokens(request) } : undefined
    }

    /**
     * Close or regenerate the one tool call a cut left open. Only a named call
     * the half-JSON mode allows (a read-only tool under read-only) is touched. A
     * cut after the last complete member of the root object, with arguments that
     * fit the tool's schema, is closed as it stands; otherwise the next member gets one short request for the
     * arguments, and its answer must be JSON, fit the schema and keep every
     * member that was complete before the cut. Anything else returns undefined
     * and the pool goes on as before.
     * @param {any} options the request
     * @param {{ calls: any[], next?: any, signal?: AbortSignal, mayRegenerate?: () => boolean }} input
     * @param {((event: any) => void)|undefined} sink
     * @returns {Promise<{ call: { name: string, id?: string }, argsJson: string }|undefined>}
     */
    async repairCut(options, { calls, next, signal, mayRegenerate }, sink) {
      if (!Array.isArray(calls) || calls.length !== 1) return undefined
      const call = calls[0]
      if (typeof call?.name !== 'string' || !call.name) return undefined
      const tools = Array.isArray(options.tools) ? options.tools : undefined
      if (this.halfJson === 'read-only' && !isReadOnlyTool(call.name, tools)) return undefined
      const schema = tools?.find((/** @type {any} */ tool) => tool && tool.name === call.name)?.parameters
      const fixed = repairJson(call.json)
      if (fixed.ok && !fixed.lossy && validateArgs(schema, fixed.value).ok) return { call, argsJson: JSON.stringify(fixed.value) }
      // A regeneration re-sends the prompt: the rescue policy must allow it.
      if (!next || (typeof mayRegenerate === 'function' && !mayRegenerate())) return undefined
      const known = fixed.ok ? (fixed.lossy ? fixed.prefix : fixed.value) : undefined
      const messages = [...options.messages, regenerationMessage({ partial: call.json, tool: { name: call.name, ...(schema ? { parameters: schema } : {}) } })]
      let text = ''
      /** Any chunk besides usage and finish: the member answered something. */
      let answered = false
      /** @type {any} */
      let used
      let failed = false
      try {
        for await (const chunk of this.streamPoolMember(next, { ...options, messages, tools: undefined, toolChoice: undefined, reasoningEffort: undefined, maxTokens: REPAIR_MAX_TOKENS, ...(signal ? { signal } : {}) })) {
          if (chunk && chunk.type !== 'usage' && chunk.type !== 'finish') answered = true
          if (chunk?.type === 'text-delta') text += String(chunk.text ?? '')
          else if (chunk?.type === 'usage' && chunk.usage) used = chunk.usage
          else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') failed = true
        }
      } catch {
        failed = true
      }
      // A request that brought neither usage nor text (refused, timed out or
      // cancelled before any output) is not booked, like any other attempt.
      if (used || answered) {
        try {
          sink?.({ type: 'repair-attempt', member: next, ...(used ? { used } : {}) })
        } catch {
          // statistics only
        }
      }
      if (failed) return undefined
      const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
      let value
      try {
        value = JSON.parse((fenced ? fenced[1] : text).trim())
      } catch {
        return undefined
      }
      if (!validateArgs(schema, value).ok || !mergeRegenerated(known, value)) return undefined
      return { call, argsJson: JSON.stringify(value) }
    }

    /**
     * What a rescue cost: the plan share of every failed attempt (estimated
     * from the prompt alone when the attempt reported no usage) and, after a
     * mid-stream continuation, the share of the member that finished. Shares
     * are rounded to four places; without priceOf only the counts remain.
     * @param {Array<{ member: any, used?: any, started?: boolean, kind?: 'repair' }>} failed
     * @param {{ continued: boolean, salvaged: boolean, repaired?: boolean, ok: boolean, usage: any, servedBy?: string, options: any, refused?: string, fallback?: string }} info
     */
    rescueOf(failed, info) {
      const price = typeof this.priceOf === 'function' ? this.priceOf : undefined
      const share = (/** @type {any} */ member, /** @type {any} */ usage) => {
        try {
          const value = price?.({ provider: member.provider, model: member.model, usage, account: memberAccount(member) })
          return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
        } catch {
          return undefined
        }
      }
      const round = (/** @type {number} */ value) => Math.round(value * 10000) / 10000
      let failedShare = 0
      let priced = false
      let estimated = false
      if (price) {
        for (const attempt of failed) {
          const usage = this.attemptUsage(attempt, info.options)
          if (!usage) continue
          const { member, used } = attempt
          const value = share(member, usage)
          if (value === undefined) continue
          failedShare += value
          priced = true
          if (!used) estimated = true
        }
      }
      const served = info.continued && info.usage && info.servedBy ? parseMember(info.servedBy) : undefined
      const continuationShare = price && served ? share(served, info.usage) : undefined
      const any = priced || continuationShare !== undefined
      return {
        attempts: failed.length,
        ...(priced ? { failedShare: round(failedShare) } : {}),
        ...(continuationShare !== undefined ? { continuationShare: round(continuationShare) } : {}),
        ...(any ? { totalShare: round((priced ? failedShare : 0) + (continuationShare ?? 0)) } : {}),
        outcome: info.repaired ? 'repaired' : info.salvaged ? 'salvaged' : info.refused || !info.ok ? 'cut' : 'completed',
        ...(estimated ? { estimated: true } : {}),
        ...(info.refused ? { refused: info.refused } : {}),
        ...(info.fallback ? { fallback: info.fallback } : {})
      }
    }

    /**
     * @param {any} options
     * @param {(event: any) => void} [sink] per-call listener, beside the shared onPoolEvent
     */
    async *streamPool(options, sink) {
      const pool = this.poolFor(options.model)
      const ordered = typeof this.planUtilization === 'function'
        ? planAwareOrder(this.availableMembers(pool), (provider, model) => this.planUtilization(provider, model), {
            background: typeof options.purpose === 'string',
            ...(this.planCallsLeft ? { callsLeftOf: this.planCallsLeft } : {})
          })
        : this.availableMembers(pool)
      const budget = this.budgetFilter(ordered, options)
      if (budget.stop) throw budget.stop
      if (budget.warns.size > 0) sink?.({ type: 'budget', warns: budget.warns })
      const fit = this.fitFilter(budget.members, options)
      if (fit.stop) throw fit.stop
      const members = fit.members
      const sessionId = options.sessionId || options.session_id || options.conversationId
      // Who signed the conversation's latest thinking, if any: members of that
      // provider go first behind the first choice, and a turn served by another
      // one records that the thinking was dropped.
      const thinking = thinkingSource(options.messages)
      // Each member is judged by the account it would use (see activeSlots).
      const active = await this.activeSlots(members)
      /** @param {any} member */
      const accountOf = (member) => (member.slot ? member : { ...member, slot: active.get(member.provider) ?? '' })
      /** A member's replay envelope names its account slot. @param {any} member @param {AsyncIterable<any>} source */
      const stamped = async function * (member, source) {
        const account = accountOf(member)
        for await (const chunk of source) yield stampThinking(chunk, account)
      }
      const input = {
        pool,
        members,
        book: this.cooldowns,
        ...(this.signals !== undefined ? { signals: this.signals } : {}),
        ...(this.routing !== undefined ? { routing: this.routing } : {}),
        ...(this.decisions !== undefined ? { decisions: this.decisions } : {}),
        ...(typeof this.planUtilization === 'function' ? { utilizationOf: (provider, model) => this.planUtilization(provider, model) } : {}),
        ...(this.planCallsLeft ? { callsLeftOf: this.planCallsLeft } : {}),
        billingOf: (member) => this.billingOf(member),
        // The cap is held against what this pool's API-key members cost this month.
        ...(typeof this.apiSpendUsd === 'function' && pool.monthlyCapUsd !== undefined
          ? { spendUsd: () => this.apiSpendUsd([...new Set(members.filter(member => this.billingOf(member) === 'api').map(member => member.provider))]) }
          : {}),
        signal: options.signal,
        ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
        ...(typeof options.purpose === 'string' ? { purpose: options.purpose } : {}),
        sticky: this.sticky,
        cacheSafe: this.cacheSafe,
        ...(this.statusOf ? { statusOf: (/** @type {any} */ member) => this.statusOf?.(member.provider, member.model)?.state } : {}),
        // Routes of other adapters (the harness's own DeepSeek route) bill per
        // token; a session that fell back there returns to the plans next turn.
        stickable: (member) => this.memberRoute(member) !== 'foreign',
        ...(typeof this.planUtilization === 'function'
          ? { isSpent: (key) => {
              const member = pool.members.find(entry => entry.key === key)
              if (!member) return false
              const account = memberAccount(member)
              return planNearlySpent(this.planUtilization(account, member.model), this.planCallsLeft?.(account), false)
            } }
          : {}),
        firstChunkTimeoutMs: this.firstChunkTimeoutMs,
        stream: (member, signal) => stamped(member, this.streamPoolMember(member, { ...options, signal })),
        ...(thinking ? { canRead: (/** @type {any} */ member) => canReadThinking(thinking, accountOf(member)) } : {}),
        ...(this.rescuePolicy !== 'always'
          ? {
              rescuePolicy: this.rescuePolicy,
              ...(this.rescueBudgetShare !== undefined ? { rescueBudgetShare: this.rescueBudgetShare } : {}),
              rescuePrice: (/** @type {any} */ member, /** @type {any} */ messages) => this.rescuePriceOf(member, { ...options, messages })
            }
          : {}),
        ...(this.poolContinuation && Array.isArray(options.messages)
          ? {
              messages: options.messages,
              // A continuation's replayState is dropped by the tracker, so no stamp.
              resume: (member, signal, messages) => this.streamPoolMember(member, { ...options, messages, signal }),
              ...(this.halfJson !== 'off' ? { repair: (/** @type {any} */ input) => this.repairCut(options, input, sink) } : {})
            }
          : {}),
        toError: (failure, attempts, info) => this.poolError(pool, failure, attempts, info),
        onEvent: (event) => {
          sink?.(event)
          // The member that served could not replay the conversation's thinking.
          if (event.type === 'served' && thinking && !canReadThinking(thinking, accountOf(event.member))) sink?.({ type: 'reasoning-drop', member: event.member })
          this.onPoolEvent?.(pool.id, event)
        }
      }
      let rewalked = false
      for (;;) {
        try {
          yield* runPool(input)
          return
        } catch (error) {
          // With continuation on runPool never throws after output; without it
          // a failure after output is thrown only when it is no failover (a
          // malformed request), which carries no retry hint. So one more walk
          // cannot replay half an answer. The pool repeats the walk once, and
          // only when a member itself asked to be retried within 30 s.
          const hint = error && typeof error === 'object' ? error.retryHintMs : undefined
          if (rewalked || !(Number.isFinite(hint) && hint > 0)) throw error
          rewalked = true
          await waitForRetryHint(hint, options.signal, this.sleep)
        }
      }
    }

    /**
     * The active account slot of each account-bound provider among unpinned
     * members: such a member serves the provider's active account
     * (GrantStore.keyOf), and signed thinking is bound to the account. Read
     * once per call; a failure counts as no named account.
     * @param {ReadonlyArray<{ provider: string, slot?: string }>} members
     * @returns {Promise<Map<string, string>>}
     */
    async activeSlots(members) {
      /** @type {Map<string, string>} */
      const active = new Map()
      for (const provider of new Set(members.filter(member => !member.slot && ACCOUNT_BOUND.has(member.provider)).map(member => member.provider))) {
        try {
          const slot = await this.store?.accounts?.activeSlot?.(provider)
          active.set(provider, typeof slot === 'string' ? slot : '')
        } catch {
          active.set(provider, '')
        }
      }
      return active
    }

    /**
     * The last routing decision of one pool, or undefined when none ran yet.
     * @param {string} poolId
     */
    poolDecision(poolId) {
      return this.decisions?.poolDecision?.(poolId)
    }

    /** @param {string} provider */
    descriptorFor(provider) {
      const descriptor = this.descriptors.get(provider)
      if (!descriptor) throw new ProviderError(`unknown hub provider ${provider}`, code.UNSUPPORTED)
      return descriptor
    }

    /** @param {any} descriptor */
    subscriptionHandler(descriptor) {
      if (descriptor?.preset?.transport !== 'subscription') return undefined
      const handler = subscriptionHandlers[descriptor.preset.provider]
      if (!handler) {
        throw new ProviderError(
          `no subscription transport for preset provider ${descriptor.preset.provider}`,
          code.UNSUPPORTED
        )
      }
      return handler
    }

    /**
     * BYOK wins when its key is set; otherwise the descriptor's OAuth preset
     * uses the stored grant. Presets that use the subscription transport do not
     * need a BYOK header at all.
     *
     * A request with `slot` (a pool member pinned to one account) takes that
     * account's grant and never an API key: the member named an account.
     *
     * @param {any} descriptor
     * @param {{ force?: boolean, rejectedAccess?: string, slot?: string, signal?: AbortSignal }} [request]
     * @returns {Promise<{ descriptor: any, access: string, mode: 'api-key'|'oauth'|'none', subject?: string, issuer?: string }>}
     */
    async authFor(descriptor, request = {}) {
      if (request.slot && !descriptor.preset) {
        throw new ProviderError(`${descriptor.id} has no OAuth preset, so account "${request.slot}" cannot be pinned`, code.NO_CREDENTIAL)
      }
      if (descriptor.auth?.type === 'none' && !request.slot) {
        return { descriptor, access: '', mode: 'none' }
      }
      const envName = descriptor.auth?.env
      const resolved = envName && !request.slot ? await this.keys.resolve(envName) : undefined
      if (resolved?.value) {
        return { descriptor, access: resolved.value, mode: 'api-key' }
      }
      // A preset whose gate is closed must never lend a stored grant.
      if (descriptor.preset && typeof this.tokenSource === 'function' && presetEnabled(descriptor, this.config || {})) {
        let token
        try {
          token = await this.tokenSource(descriptor.preset.provider, request)
        } catch (error) {
          throw new ProviderError(
            `${descriptor.id}: no usable ${descriptor.preset.provider} grant (${sanitizeSecrets(error instanceof Error ? error.message : String(error), 200)})`,
            code.AUTH,
            { cause: error }
          )
        }
        // A token source may hand over the grant (account id included) or only
        // the access string; both are accepted.
        const access = typeof token === 'string'
          ? token
          : token && typeof token === 'object'
            ? token.access
            : undefined
        const subject = token && typeof token === 'object' && typeof token.subject === 'string' && token.subject.trim()
          ? token.subject.trim()
          : undefined
        // The issuer the sign-in validated: a ChatGPT grant uses the loopback
        // endpoint override only for the grant that stand-in issued, and the
        // hub route must decide that exactly like the direct AboAdapter.
        const issuer = token && typeof token === 'object' && typeof token.issuer === 'string' && token.issuer.trim()
          ? token.issuer.trim()
          : undefined
        if (access && String(access).trim()) {
          return {
            descriptor: descriptor.auth
              ? { ...descriptor, auth: { ...descriptor.auth, header: 'authorization', scheme: 'Bearer' } }
              : descriptor,
            access: String(access).trim(),
            mode: 'oauth',
            ...(subject ? { subject } : {}),
            ...(issuer ? { issuer } : {})
          }
        }
      }
      const base = descriptor.auth
        ? `${descriptor.id} has no API key; set ${descriptor.auth.env} with "node bin/providers.mjs key set ${descriptor.id}" or in the environment`
        : `${descriptor.id} has no OAuth credential`
      const hint = descriptor.preset
        ? ` and no ${descriptor.preset.provider} grant; run "node bin/login.mjs login ${descriptor.preset.provider}"`
        : ''
      throw new ProviderError(`${base}${hint}`, code.NO_CREDENTIAL)
    }

    /** @param {string} provider */
    providerInfo(provider) {
      if (provider === POOL_PROVIDER) return { id: provider, name: POOL_DISPLAY_NAME }
      const descriptor = this.descriptors.get(provider)
      if (!descriptor) return { id: provider, name: provider }
      const handler = descriptor.preset?.transport === 'subscription'
        ? subscriptionHandlers[descriptor.preset.provider]
        : undefined
      return { id: provider, name: handler?.displayName || descriptor.name }
    }

    /** @param {string} provider */
    providerRetryPolicy(provider) {
      if (provider === POOL_PROVIDER) {
        // The pool is the only retry owner: it walks every member once and
        // adds at most one short re-walk. A harness retry would repeat the
        // whole walk (up to 3x the upstream calls) for the same failure.
        return Object.freeze({ ...retryPolicyFor(provider), maxRetries: 0, retryableCodes: RETRYABLE_CODES })
      }
      const descriptor = this.descriptors.get(provider)
      const base = descriptor?.preset?.transport === 'subscription' ? descriptor.preset.provider : provider
      return Object.freeze({ ...retryPolicyFor(base), retryableCodes: RETRYABLE_CODES })
    }

    /**
     * @param {string} provider
     * @param {string} model
     * @param {{ width: number, height: number, bytes: number }} image
     */
    imageRequestTarget(provider, model, image) {
      if (provider === POOL_PROVIDER) {
        // The host resolves one image target per registered route, before any
        // member is chosen, so the pool cannot answer for the member that will
        // actually be attempted: a later failover may hand the image to a
        // different member. It therefore gives the smallest target every
        // available member accepts. That target is valid on all of them, while
        // the first member's budget could be too large for a smaller one.
        const pool = this.pools.get(model)
        const foreign = this.foreignRoutes()
        const available = pool ? pool.members.filter(member => this.memberRoute(member, foreign) !== undefined) : []
        /** @type {Array<{ width: number, height: number, maxBytes: number }>} */
        const targets = []
        for (const member of available) {
          if (this.memberRoute(member, foreign) === 'hub') {
            targets.push(this.imageRequestTarget(member.provider, member.model, image))
            continue
          }
          if (typeof this.runtime?.imageRequestTarget !== 'function') continue
          try {
            targets.push(this.runtime.imageRequestTarget(member.provider, member.model, image))
          } catch {
            // Fall back to the conservative default below.
          }
        }
        const usable = targets.filter(target => target
          && Number.isFinite(target.width) && target.width > 0
          && Number.isFinite(target.height) && target.height > 0
          && Number.isFinite(target.maxBytes) && target.maxBytes > 0)
        if (usable.length === 0) return imageTargetFor(provider, model, image)
        return {
          width: Math.min(...usable.map(target => target.width)),
          height: Math.min(...usable.map(target => target.height)),
          maxBytes: Math.min(...usable.map(target => target.maxBytes))
        }
      }
      const descriptor = this.descriptors.get(provider)
      return imageTargetFor(descriptor?.preset?.provider || provider, model, image)
    }

    /**
     * Per-request image limits hydration must respect on the route this call
     * will use, including whether its wire carries the images a tool result
     * holds. A pool call hydrates inside each member's own route, so this only
     * answers for one concrete route.
     * @param {string} provider
     * @param {string} model
     * @param {'hub'|'subscription'} [transport] the transport the call takes
     * @returns {{ maxImageBytes?: number, maxDimension?: number, minImageSize?: { side: number, area: number },
     *   maxImages?: number, maxRequestBase64Bytes?: number, manyImages?: { count: number, dimension: number },
     *   toolMessageImages: boolean, toolResultImages: boolean }}
     */
    imageRequestLimits(provider, model, transport = 'hub') {
      const descriptor = this.descriptors.get(provider)
      const subscription = transport === 'subscription' ? descriptor?.preset?.provider : undefined
      const carriers = toolImageCarriers(subscription || descriptor?.protocol || provider)
      return {
        ...imageRequestLimitsFor(descriptor?.preset?.provider || provider, model),
        toolMessageImages: carriers.messages,
        toolResultImages: carriers.results
      }
    }

    /**
     * List the models a candidate API key unlocks, without storing the key or
     * touching the catalog cache. The cockpit runs this before it saves a key.
     * @param {string} provider
     * @param {string} key
     * @param {AbortSignal} [signal]
     * @returns {Promise<{ ids: string[], live: boolean }>} model ids, and whether the provider itself answered
     */
    async checkKey(provider, key, signal) {
      const descriptor = this.descriptorFor(provider)
      if (descriptor.auth?.type !== 'api-key') throw new ProviderError(`${provider} does not take an API key`, code.UNSUPPORTED)
      const protocol = protocols[descriptor.protocol]
      const result = await protocol.listModels({ descriptor, apiKey: key, fetchImpl: this.fetchImpl, signal })
      return { ids: (result.models || []).map(model => model.id), live: result.source !== 'static' }
    }

    /**
     * The live catalog, read again instead of from the cache.
     * @param {string} provider
     * @param {AbortSignal} [signal]
     */
    async refreshModels(provider, signal) {
      this.catalogCache.delete(provider)
      return this.listModels(provider, signal)
    }

    /**
     * @param {string} provider
     * @param {AbortSignal} [signal]
     */
    async listModels(provider, signal) {
      if (provider === POOL_PROVIDER) {
        signal?.throwIfAborted?.()
        /** @type {any[]} */
        const infos = []
        for (const pool of this.pools.values()) {
          const available = this.availableMembers(pool)
          if (available.length === 0) continue
          const missing = pool.members.length - available.length
          const cooling = available.every(member => this.cooldowns.remaining(member) > 0)
          const badge = badgeFor({ policy: pool.routing || 'balanced', cooling })
          infos.push({
            provider,
            id: pool.id,
            name: pool.name,
            description: `Failover: ${available.map(member => member.key).join(' -> ')}${missing ? ` (${missing} member${missing === 1 ? '' : 's'} without a route)` : ''}`,
            inputModalities: await this.poolInputModalities(available),
            ...(badge ? { badge } : {})
          })
        }
        return infos
      }
      let descriptor
      try {
        descriptor = this.descriptorFor(provider)
      } catch (error) {
        rethrowLlm(error, LlmError)
      }
      signal?.throwIfAborted?.()
      const cached = this.catalogCache.get(provider)
      if (cached && this.now() - cached.at < this.catalogTtlMs) return cached.infos
      try {
        const auth = await this.authFor(descriptor, { signal })
        const handler = auth.mode === 'oauth' ? this.subscriptionHandler(descriptor) : undefined
        /** @type {any[]} */
        let raw
        if (handler) {
          raw = await handler.listModels(auth.access, this.fetchImpl, { signal, ...(this.edition ? { edition: this.edition } : {}), ...(auth.issuer ? { issuer: auth.issuer } : {}) })
        } else {
          const protocol = protocols[descriptor.protocol]
          const result = await protocol.listModels({
            descriptor: auth.descriptor,
            apiKey: auth.access,
            fetchImpl: this.fetchImpl,
            signal
          })
          raw = result.models
        }
        // A subscription route carries the plan badge of the account it uses;
        // a keyed route or a route of another adapter has no plan reading here.
        const plan = descriptor.preset?.transport === 'subscription'
          ? { ...this.planBadgeInput(descriptor.preset.provider), prepaid: this.prepaid.has(provider) }
          : undefined
        const infos = raw.map(model => {
          const declared = declaredModel(descriptor, model.id)
          const name = model.name || declared?.name || model.id
          const description = model.description || declared?.description
          const badge = plan ? badgeFor(plan) : undefined
          return {
            provider,
            id: model.id,
            name,
            ...(description ? { description } : {}),
            inputModalities: declared?.input || ['text', 'image'],
            ...(badge ? { badge } : {})
          }
        })
        this.catalogCache.set(provider, { at: this.now(), raw, infos })
        return infos
      } catch (error) {
        if (cached && !signal?.aborted) return cached.infos
        rethrowLlm(error, LlmError)
      }
    }

    /**
     * @param {string} provider
     * @param {string} model
     * @param {AbortSignal} [signal]
     */
    async resolveModel(provider, model, signal) {
      if (provider === POOL_PROVIDER) {
        try {
          const pool = this.poolFor(model)
          const available = this.availableMembers(pool)
          const infos = []
          for (const member of available) infos.push(await this.memberInfo(member, signal))
          return mergeModelInfo({ ...pool, members: available.length ? available : pool.members }, infos)
        } catch (error) {
          rethrowLlm(error, LlmError)
        }
      }
      try {
        const descriptor = this.descriptorFor(provider)
        signal?.throwIfAborted?.()
        const cached = this.catalogCache.get(provider)
        const live = cached?.raw?.find(entry => entry.id === model)
        const handler = descriptor.preset?.transport === 'subscription'
          ? subscriptionHandlers[descriptor.preset.provider]
          : undefined
        if (handler) {
          return { ...resolvedModelInfo(descriptor.preset.provider, model, live?.name, live || {}), provider }
        }
        const declared = declaredModel(descriptor, model)
        // A key route at Anthropic's own host serves the same Claude models as the
        // plan route, so it describes them the same way. Without this the window,
        // output limit, efforts and in-history prompt updates fall back to generic
        // defaults, and a pool takes the minimum of them. Gateways keep the defaults.
        if (descriptor.protocol === 'anthropic-messages' && priceProviderOf(descriptor) === 'anthropic') {
          return {
            ...resolvedModelInfo('anthropic', model, live?.name || declared?.name, live || {}),
            ...(declared?.input ? { inputModalities: declared.input } : {}),
            provider
          }
        }
        const contextWindow = live?.contextWindow || declared?.contextWindow || DEFAULT_CONTEXT_WINDOW
        const maxOutputTokens = live?.maxOutputTokens || declared?.maxOutputTokens || DEFAULT_MAX_OUTPUT_TOKENS
        const efforts = declared?.reasoning
        return {
          provider,
          id: model,
          name: live?.name || declared?.name || model,
          inputModalities: declared?.input || ['text', 'image'],
          context: { contextWindow },
          defaultMaxTokens: maxOutputTokens,
          ...(efforts && efforts.length
            ? {
                reasoning: {
                  efforts: efforts.map(effort => ({ id: effort, name: effort })),
                  defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0]
                }
              }
            : {})
        }
      } catch (error) {
        rethrowLlm(error, LlmError)
      }
    }

    /**
     * @param {string} provider
     * @param {ProviderError} error
     */
    async recordBlock(provider, error, slot) {
      if (!(error instanceof ProviderError) || !error.blockReason) return
      try {
        // A pinned account blocks that account only.
        if (slot) await this.store?.block?.(provider, { reason: error.blockReason }, { slot })
        else await this.store?.block?.(provider, { reason: error.blockReason })
      } catch {
        // The request already failed with the provider's own explanation.
      }
    }

    /**
     * @param {any} descriptor
     * @param {{ access: string, subject?: string, issuer?: string }} auth
     * @param {any} options
     * @param {readonly any[]} messages
     */
    subscriptionRequest(descriptor, auth, options, messages, edition) {
      const provider = descriptor.preset.provider
      // Plan readings belong to the account that answered: a pinned account
      // reports as `provider@slot`, the active account as the bare provider.
      const account = options.accountSlot ? `${provider}@${options.accountSlot}` : provider
      const sessionId = options.sessionId || options.session_id || options.conversationId
      return {
        ...(edition ? { edition } : {}),
        access: auth.access,
        ...(auth.subject ? { accountId: auth.subject } : {}),
        ...(auth.issuer ? { issuer: auth.issuer } : {}),
        model: options.model,
        system: options.system,
        messages,
        tools: options.tools,
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        stop: options.stop,
        reasoningEffort: options.reasoningEffort,
        signal: options.signal,
        fetchImpl: this.fetchImpl,
        ...(sessionId ? { sessionId } : {}),
        ...(options.purpose ? { purpose: options.purpose } : {}),
        ...(provider === 'anthropic' ? {
          ...(this.claudeThinkingDisplay ? { thinkingDisplay: this.claudeThinkingDisplay } : {}),
          ...(this.claudeCacheTtl ? { cacheTtl: resolveCacheTtl(this.claudeCacheTtl, options.purpose) } : {})
        } : {}),
        ...(this.onRateLimit ? { onRateLimit: (headers) => this.onRateLimit(account, headers) } : {}),
        ...(provider === 'anthropic' && this.onCacheReport
          ? {
              onCacheReport: (/** @type {any} */ report) => {
                options.onWriteSplit?.(report?.writeSplit)
                this.onCacheReport?.(account, { ...report, ...(sessionId ? { sessionId } : {}), ...(options.purpose ? { purpose: options.purpose } : {}) })
              }
            }
          : {}),
        ...(provider === 'anthropic' && typeof this.secondBreakpoint === 'function'
          ? {
              secondBreakpoint: this.secondBreakpoint(account, options.model) === true,
              ...(typeof this.onSecondBreakpointRejected === 'function'
                ? { onSecondBreakpointRejected: (/** @type {string} */ reason) => this.onSecondBreakpointRejected?.(account, options.model, reason) }
                : {})
            }
          : {})
      }
    }

    /**
     * @param {any} descriptor
     * @param {{ access: string, subject?: string, descriptor: any }} auth
     * @param {any} options
     * @param {readonly any[]} messages
     */
    async *streamSubscription(descriptor, auth, options, messages) {
      const provider = descriptor.preset.provider
      const handler = this.subscriptionHandler(descriptor)
      const slot = options.accountSlot
      let current = auth
      let rejectedAccess
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) {
          try {
            current = await this.authFor(descriptor, { force: true, rejectedAccess, ...(slot ? { slot } : {}), signal: options.signal })
          } catch (error) {
            rethrowLlm(error, LlmError)
          }
        }
        let yielded = false
        try {
          for await (const chunk of handler.stream(this.subscriptionRequest(descriptor, current, options, messages, this.edition))) {
            yielded = true
            yield chunk
          }
          return
        } catch (error) {
          if (
            attempt === 0
            && !yielded
            && !options.signal?.aborted
            && error instanceof ProviderError
            && error.status === 401
            && typeof this.tokenSource === 'function'
          ) {
            rejectedAccess = current.access
            continue
          }
          await this.recordBlock(provider, error, slot)
          rethrowLlm(error, LlmError)
        }
      }
    }

    /**
     * One model call. Reports a turn record through onTurn when it ends:
     * session, route, the member that served and any failovers on the way.
     * Ids and timestamps only, never prompt or answer text.
     * @param {any} options
     */
    async *stream(options) {
      const startedAt = this.now()
      /** @type {{ from: string, code?: string }[]} */
      const failovers = []
      /** @type {string|undefined} */
      let servedBy = options.provider === POOL_PROVIDER ? undefined : `${options.provider}/${options.model}`
      let ok = false
      /** @type {number|undefined} */
      let firstChunkAt
      /** @type {any} */
      let usage
      // The provider's own 5m/1h split of the cache write, for the statistics;
      // it never enters the harness usage chunk.
      /** @type {{ m5: number, h1: number } | undefined} */
      let writeSplit
      const noteWriteSplit = (/** @type {any} */ split) => {
        if (split) writeSplit = split
      }
      /** @type {Map<string, any>|undefined} budget warnings by member key */
      let budgetWarns
      /** Failed pool attempts with the usage they reported, for the rescue cost. */
      /** @type {Array<{ member: any, used?: any, started?: boolean, kind?: 'repair' }>} */
      const failedAttempts = []
      let continued = false
      let salvaged = false
      let repaired = false
      let cacheSafeKept = false
      let cacheSafeEvent = false
      let reasoningDrop = false
      /** @type {{ provider: string, slot?: string }|undefined} the account a direct route uses */
      let directAccount
      /** @type {string|undefined} why the rescue policy refused a continuation */
      let refused
      /** @type {string|undefined} */
      let fallback
      try {
        // A direct route is checked once here; pool members in streamPool.
        if (options.provider !== POOL_PROVIDER) {
          const key = `${options.provider}/${options.model}`
          const gate = this.budgetFilter([{ provider: options.provider, model: options.model, key }], options)
          if (gate.stop) throw gate.stop
          budgetWarns = gate.warns
          const fitGate = this.fitFilter([{ provider: options.provider, model: options.model, key, ...(options.accountSlot ? { slot: options.accountSlot } : {}) }], options)
          if (fitGate.stop) throw fitGate.stop
          // The account this route uses, for the replay stamp and the drop.
          const route = { provider: options.provider, ...(options.accountSlot ? { slot: options.accountSlot } : {}) }
          directAccount = route.slot ? route : { ...route, slot: (await this.activeSlots([route])).get(route.provider) ?? '' }
        }
        const source = options.provider === POOL_PROVIDER
          ? tapUsage(this.streamPool({ ...options, onWriteSplit: noteWriteSplit }, (event) => {
              if (event.type === 'served') servedBy = event.member.key
              else if (event.type === 'failover') {
                // The split of a member that failed over belongs to no answer:
                // the serving member reports its own or none.
                writeSplit = undefined
                failovers.push({ from: event.member.key, ...(event.failure?.code ? { code: event.failure.code } : {}) })
                failedAttempts.push({ member: event.member, ...(event.used ? { used: event.used } : {}), ...(event.started ? { started: true } : {}) })
                if (event.continued) continued = true
              } else if (event.type === 'cut-ended') {
                failedAttempts.push({ member: event.member, ...(event.used ? { used: event.used } : {}), started: true })
              } else if (event.type === 'repair-attempt') {
                failedAttempts.push({ member: event.member, ...(event.used ? { used: event.used } : {}), started: true, kind: 'repair' })
              } else if (event.type === 'repaired') repaired = true
              else if (event.type === 'cache-safe-kept') cacheSafeEvent = true
              else if (event.type === 'reasoning-drop') reasoningDrop = true
              else if (event.type === 'salvaged') salvaged = true
              else if (event.type === 'rescue-refused') refused = event.reason
              else if (event.type === 'rescue-fallback') fallback = event.reason
              else if (event.type === 'budget') budgetWarns = event.warns
            }), (value) => { usage = value })
          : tapUsage(stampedRoute(this.streamRoute({ ...options, onWriteSplit: noteWriteSplit }), directAccount), (value) => { usage = value })
        try {
          for await (const chunk of source) {
            if (firstChunkAt === undefined) firstChunkAt = this.now()
            yield chunk
          }
        } catch (error) {
          if (options.provider === POOL_PROVIDER) rethrowLlm(error, LlmError)
          throw error
        }
        ok = true
        // A direct route that answered could not replay the conversation's thinking.
        if (directAccount && !canReadThinking(thinkingSource(options.messages), directAccount)) reasoningDrop = true
      } finally {
        if (!ok && options.provider !== POOL_PROVIDER) servedBy = undefined
        const sessionId = options.sessionId || options.session_id || options.conversationId
        // The warning of the member that answered: how much of its budget is used.
        const warned = servedBy ? budgetWarns?.get(servedBy) : undefined
        const warnShare = warned?.budget?.share
        const budgetWarn = warned && typeof warned.window === 'string' && typeof warned.spent === 'number' && typeof warnShare === 'number' && warnShare > 0
          ? { window: warned.window, used: Math.round((warned.spent / warnShare) * 1000) / 1000 }
          : undefined
        // Without a price there is nothing to add to the failover list, and the
        // turn record stays as it was.
        const rescue = typeof this.priceOf === 'function' && (failedAttempts.length > 0 || salvaged || repaired || refused || fallback)
          ? this.rescueOf(failedAttempts, { continued, salvaged, repaired, ok, usage, ...(servedBy ? { servedBy } : {}), options, ...(refused ? { refused } : {}), ...(fallback ? { fallback } : {}) })
          : undefined
        try {
          this.onTurn?.({
            ...(typeof sessionId === 'string' ? { sessionId } : {}),
            ...(typeof options.purpose === 'string' ? { purpose: options.purpose } : {}),
            provider: options.provider,
            model: options.model,
            ...(servedBy ? { servedBy } : {}),
            failovers,
            ok,
            startedAt,
            ...(firstChunkAt !== undefined ? { ttftMs: Math.max(0, firstChunkAt - startedAt) } : {}),
            // Token counts only, for the plan share the host puts on the turn tag,
            // plus the provider's own cache write split (never a usage field).
            ...(usage ? { usage } : {}),
            ...(writeSplit ? { cacheWriteSplit: writeSplit } : {}),
            ...(budgetWarn ? { budgetWarn } : {}),
            ...(rescue ? { rescue } : {}),
            ...(reasoningDrop ? { reasoningDrop: true } : {}),
            // The pool kept the warm member for the turn (see the event above).
            ...(cacheSafeEvent && servedBy ? { cacheSafeKept: true } : {}),
            endedAt: this.now()
          })
        } catch {
          // a ledger problem never touches the conversation
        }
        // Usage counts on the route; a pinned member's `@slot` is not part of it.
        const served = servedBy ? parseMember(servedBy) : undefined
        const provider = served ? served.provider : ''
        const descriptor = provider ? this.descriptors.get(provider) : undefined
        // A route the price table does not name by id is priced by the vendor its
        // endpoint bills at, so a credit route at Anthropic's host is not free.
        const priceProvider = priceProviderOf(descriptor)
        const cacheTtl = askedCacheTtl(descriptor, this.claudeCacheTtl, options.purpose)
        // A member on a foreign route was served (and counted) by its own adapter.
        const foreign = Boolean(provider) && this.memberRoute({ provider }) === 'foreign'
        if (usage && served && !foreign) {
          try {
            this.onUsage?.(provider, served.model, usage, {
              ...(priceProvider ? { priceProvider } : {}),
              ...(cacheTtl ? { cacheTtl } : {}),
              ...(writeSplit ? { cacheWriteSplit: writeSplit } : {}),
              // The plan rate is learned per account, `provider@slot` for a pinned member.
              ...(served.slot ? { account: memberAccount(served) } : {}),
              ...(sessionId ? { sessionId } : {}),
              client: options.client || 'dsh',
              ...(typeof options.purpose === 'string' && options.purpose ? { purpose: options.purpose } : {})
            })
          } catch {
            // statistics only
          }
        }
        // Each failed attempt is its own ledger row, apart from the served call:
        // it used plan quota the served row does not carry.
        for (const attempt of failedAttempts) {
          const used = this.attemptUsage(attempt, options)
          const member = attempt.member
          if (!used || !member?.provider || this.memberRoute({ provider: member.provider }) === 'foreign') continue
          const attemptPriceProvider = priceProviderOf(this.descriptors.get(member.provider))
          try {
            this.onAttemptUsage?.(member.provider, member.model, used, {
              ...(attemptPriceProvider ? { priceProvider: attemptPriceProvider } : {}),
              ...(member.slot ? { account: memberAccount(member) } : {}),
              ...(sessionId ? { sessionId } : {}),
              client: options.client || 'dsh',
              ...(typeof options.purpose === 'string' && options.purpose ? { purpose: options.purpose } : {}),
              attempt: attempt.kind === 'repair' ? 'repair' : 'failed',
              ...(attempt.used ? {} : { estimated: true })
            })
          } catch {
            // statistics only
          }
        }
      }
    }

    /** @param {any} options */
    async *streamRoute(options) {
      /** @type {any} */
      let descriptor
      try {
        descriptor = this.descriptorFor(options.provider)
        const auth = await this.authFor(descriptor, { ...(options.accountSlot ? { slot: options.accountSlot } : {}), signal: options.signal })
        const subscription = Boolean(auth.mode === 'oauth' && descriptor.preset?.transport === 'subscription')
        const attachments = typeof resolveAttachments === 'function' ? resolveAttachments() : undefined
        const messages = await hydrateAttachmentImages(
          options.messages,
          attachments,
          options.signal,
          (attachment) => this.imageRequestTarget(options.provider, options.model, attachment),
          this.imageRequestLimits(options.provider, options.model, subscription ? 'subscription' : 'hub')
        )
        if (subscription) {
          yield* this.streamSubscription(descriptor, auth, options, messages)
          return
        }
        const protocol = protocols[descriptor.protocol]
        // The plan route asks for the model's whole output limit when the caller
        // names none, so the key route at Anthropic's host does the same instead
        // of the protocol's small default. A 400 still teaches a lower ceiling.
        let maxTokens = options.maxTokens
        if (maxTokens === undefined && descriptor.protocol === 'anthropic-messages' && priceProviderOf(descriptor) === 'anthropic') {
          const info = await this.resolveModel(options.provider, options.model, options.signal)
          if (Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) maxTokens = info.defaultMaxTokens
        }
        for await (const chunk of protocol.stream({
          descriptor: auth.descriptor,
          apiKey: auth.access,
          model: options.model,
          system: options.system,
          messages,
          tools: options.tools,
          maxTokens,
          temperature: options.temperature,
          stop: options.stop,
          reasoningEffort: options.reasoningEffort,
          ...(descriptor.protocol === 'anthropic-messages' && this.claudeThinkingDisplay ? { thinkingDisplay: this.claudeThinkingDisplay } : {}),
          signal: options.signal,
          fetchImpl: this.fetchImpl,
          // The cache write split a protocol read from the answer, so the ledger
          // prices the write at the lifetime it was written with.
          ...(typeof options.onWriteSplit === 'function' ? { onWriteSplit: options.onWriteSplit } : {}),
          // A serve client's protocol headers travel unchanged; only the
          // Anthropic module reads them, and only these two are accepted.
          ...(options.headers && descriptor.protocol === 'anthropic-messages'
            ? {
                ...(typeof options.headers['anthropic-beta'] === 'string' ? { anthropicBeta: options.headers['anthropic-beta'] } : {}),
                ...(typeof options.headers['anthropic-version'] === 'string' ? { anthropicVersion: options.headers['anthropic-version'] } : {})
              }
            : {})
        })) {
          yield chunk
        }
      } catch (error) {
        try {
          rethrowLlm(error, LlmError)
        } catch (failure) {
          // A spent subscription window: the same QUOTA the harness shows its notice for.
          if (descriptor?.preset && failure && typeof failure === 'object' && failure.code === 'QUOTA') {
            const wait = failure.providerRetryAfterMs ?? failure.failure?.providerRetryAfterMs
            this.alert({
              type: 'quota',
              provider: descriptor.preset.provider,
              ...(options.accountSlot ? { account: options.accountSlot } : {}),
              model: options.model,
              ...(Number.isFinite(wait) ? { retryAfterMs: wait } : {})
            })
          }
          throw failure
        }
      }
    }

    /**
     * Hand one event to the optional alert hook; it never touches the request.
     * @param {Record<string, any>} event
     */
    alert(event) {
      if (typeof this.onAlert !== 'function') return
      try {
        Promise.resolve(this.onAlert(event)).catch(() => {})
      } catch {
        // alerts are best effort
      }
    }
  }

  return HubAdapter
}
