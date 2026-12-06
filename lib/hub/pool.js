/**
 * Provider pool: one harness route (`pool`) whose models are ordered member
 * lists such as `anthropic/claude-opus-5-5 -> xai/grok-4.7`. A call goes to the
 * first available member; when that member fails before any output with a
 * failure another member can fix (rate limit, exhausted quota, auth, an outage,
 * a missing model), the same request moves to the next member. A member that
 * failed cools down for a while, so the next call skips it without paying the
 * failed round-trip again.
 *
 * The module is transport-agnostic: the hub adapter supplies how a member is
 * streamed and described. Nothing here touches the network.
 */

import { estimateCallUsd } from '../cockpit/prices.js'
import { CREDIT_EMPTY, isOverloadCode, isStreamCut, normalizeCode } from '../errors.js'
import { CLAUDE_FAMILIES, familyOf } from '../status-feed.js'
import { MAX_CONTINUATIONS, OutputTracker } from './continuation.js'

export const POOL_PROVIDER = 'pool'

/** Whether a member serves a Claude model (the only vendor a refusal may move to). */
const isClaude = (/** @type {{model: string}} */ member) => CLAUDE_FAMILIES.includes(familyOf(member.model) ?? '')

/** The plan share a metered rescue may cost when the config names none. */
export const DEFAULT_RESCUE_BUDGET_SHARE = 0.01

/**
 * Whether the rescue policy lets a cut answer continue on `next`. always: yes.
 * tools: only when the cut fell inside a tool call's JSON (a complete tool call
 * is salvaged before this is asked). metered: only when the priced
 * continuation fits the budget and `next` has room; without a price it falls
 * back to always and says so.
 * @param {any} input runPool's input
 * @param {{ inToolCall: boolean }} tracker
 * @param {PoolMember} member the cut member
 * @param {PoolMember} next
 */
function rescueAllowed(input, tracker, member, next) {
  if (input.rescuePolicy === 'tools') {
    if (tracker.inToolCall) return true
    input.onEvent?.({ type: 'rescue-refused', member, reason: 'tools' })
    return false
  }
  if (input.rescuePolicy === 'metered') {
    let price
    try {
      price = input.rescuePrice?.(next, input.messages)
    } catch {
      price = undefined
    }
    if (!price || typeof price.share !== 'number' || !Number.isFinite(price.share)) {
      input.onEvent?.({ type: 'rescue-fallback', member, reason: 'no-estimate' })
      return true
    }
    const budget = typeof input.rescueBudgetShare === 'number' && input.rescueBudgetShare >= 0 ? input.rescueBudgetShare : DEFAULT_RESCUE_BUDGET_SHARE
    if (price.share <= budget && price.headroom !== false) return true
    input.onEvent?.({ type: 'rescue-refused', member, reason: 'budget' })
    return false
  }
  return true
}
export const POOL_DISPLAY_NAME = 'Provider pool'

/** Shipped pools; members without a credential are simply skipped. */
export const DEFAULT_POOLS = Object.freeze([
  Object.freeze({
    id: 'auto',
    name: 'Auto (Claude, Grok, Kimi, GLM, DeepSeek)',
    // The harness's own DeepSeek route closes the chain: no plan window, so a
    // pool whose subscriptions are spent still has a member that answers.
    members: Object.freeze([
      'anthropic/claude-opus-5-5',
      'xai/grok-4.7',
      'kimi-code/kimi-for-coding',
      'zai-coding/glm-5.4',
      'deepseek-account/deepseek-v4-pro'
    ])
  }),
  Object.freeze({
    id: 'fast',
    name: 'Fast (Claude Haiku, Grok, Kimi, DeepSeek)',
    members: Object.freeze([
      'anthropic/claude-haiku-5-5',
      'xai/grok-4.7',
      'kimi-code/kimi-for-coding',
      'deepseek-account/deepseek-flash'
    ])
  })
])

const POOL_ID = /^[a-z][a-z0-9-]{0,31}$/
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/
/**
 * Account slot of a pinned member (`provider@slot/model`). The same rule as
 * `SLOT` in lib/accounts.js, repeated here so this module stays free of file
 * system imports; a test keeps the two equal.
 */
export const MEMBER_SLOT = /^[a-z0-9][a-z0-9-]{0,23}$/
const MAX_MEMBERS = 12

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
export const MAX_COOLDOWN_MS = 6 * HOUR
/**
 * How long one model stays out after the provider reports "overloaded"
 * (HTTP 529 or an `overloaded_error` body). It is a server condition of that
 * model, not a plan-wide rate limit, so the pause is short and model-scoped.
 */
export const OVERLOAD_COOLDOWN_MS = 15 * SECOND
/**
 * The longest vendor retry hint the pool repeats itself after a failed walk.
 * A `Retry-After` beyond this is left to the caller; a longer local cooldown
 * (the 30 s a plain server failure earns) is not a reason to walk twice.
 */
export const SHORT_RETRY_MAX_MS = 30 * SECOND

/** Routing policies a pool may use; the default keeps the configured order unless signals say otherwise. */
export const ROUTING_POLICIES = Object.freeze(['balanced', 'fastest', 'cheapest', 'quota', 'cheapest-adequate'])
export const DEFAULT_ROUTING = 'balanced'
/** Signal callbacks a pool accepts, each `(provider) => number|undefined`. */
export const SIGNAL_NAMES = Object.freeze(['forecastMinutes', 'latencyP95', 'failureRate', 'costPerMTok'])
/**
 * Weights of the `balanced` policy. A plan that is about to be spent loses the
 * most turns, a slow member loses more than an unreliable one, and money is the
 * tie-breaker: most members are subscriptions that bill no per-token rate.
 */
export const BALANCED_WEIGHTS = Object.freeze({
  forecastMinutes: 0.35,
  latencyP95: 0.3,
  failureRate: 0.25,
  costPerMTok: 0.1
})
/** @type {Record<string, number>} */
const BALANCED_WEIGHT_BY_NAME = BALANCED_WEIGHTS
/** Which signals each policy ranks by. */
/** @type {Record<string, readonly string[]>} */
const POLICY_DIMENSIONS = {
  balanced: SIGNAL_NAMES,
  fastest: ['latencyP95'],
  cheapest: ['costPerMTok'],
  quota: ['forecastMinutes'],
  // Ranked by the estimated cost per call instead of a signal, see `routeOrder`.
  'cheapest-adequate': []
}

/** How long a session stays on the member that last served it. */
export const STICKY_TTL_MS = HOUR
/** Upper bound of remembered sessions, so the book cannot grow without end. */
export const MAX_STICKY_SESSIONS = 500
/**
 * Default wait for the first chunk of any kind from a member attempt. Any chunk
 * counts as a sign of life, so a reasoning model that streams a thinking block
 * without visible deltas is not mistaken for a hung one.
 */
export const FIRST_CHUNK_TIMEOUT_MS = 60 * SECOND

/** Codes a different member can plausibly serve. */
const FAILOVER_CODES = new Set([
  'RATE_LIMIT', 'QUOTA', 'AUTH', 'INVALID_CREDENTIAL', 'NO_CREDENTIAL',
  'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'NO_ADAPTER'
])

/** Codes that describe the account or the provider rather than one model. */
const PROVIDER_WIDE_CODES = new Set(['RATE_LIMIT', 'QUOTA', 'AUTH', 'INVALID_CREDENTIAL', 'NO_CREDENTIAL', 'NO_ADAPTER'])

const OUTPUT_CHUNKS = new Set(['text-delta', 'reasoning-delta', 'tool-call-delta'])

/** Effort ids from lightest to heaviest, for mapping a request onto a member. */
const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * `slot` is set only on a member that pins a named account (`provider@slot/model`).
 * @typedef {{ provider: string, model: string, key: string, slot?: string }} PoolMember
 * @typedef {(provider: string) => number|undefined} PoolSignal
 * @typedef {{ forecastMinutes?: PoolSignal, latencyP95?: PoolSignal, failureRate?: PoolSignal, costPerMTok?: PoolSignal }} PoolSignals
 * @typedef {{ id: string, name: string, members: PoolMember[], routing?: string, signals?: PoolSignals, monthlyCapUsd?: number }} Pool
 * @typedef {{ code: string, message: string, status?: number, retryAfterMs?: number, planClaim?: string, overload?: boolean, reason?: string }} PoolFailure
 * @typedef {{ key: string, score: number, reason: string }} RoutingDecisionEntry
 * @typedef {{ monthlyCapUsd: number, spentUsd?: number, reached: boolean }} CapState
 * @typedef {{ routing: string, order: RoutingDecisionEntry[], cap?: CapState }} RoutingDecision
 * @typedef {'subscription'|'prepaid'|'api'|'local'} Billing
 * @typedef {{ member: PoolMember, index: number, raw: Record<string, number>, score: number, share?: number, keptBack: boolean, callsLeft?: number,
 *   cost?: number, billing?: string }} RoutingRow
 */

/**
 * `provider/model` or `provider@slot/model`, split at the first slash so model
 * ids that contain one (OpenRouter's `vendor/model`) stay intact. The `@slot`
 * part pins the member to one named account of the provider; without it the
 * provider's active account serves, as before.
 * @param {unknown} text
 * @returns {PoolMember|undefined}
 */
export function parseMember(text) {
  if (typeof text !== 'string') return undefined
  const value = text.trim()
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  const head = value.slice(0, slash)
  const model = value.slice(slash + 1)
  const at = head.indexOf('@')
  const provider = at === -1 ? head : head.slice(0, at)
  const slot = at === -1 ? undefined : head.slice(at + 1)
  if (!PROVIDER_ID.test(provider) || provider === POOL_PROVIDER || !MODEL_ID.test(model)) return undefined
  if (slot === undefined) return { provider, model, key: `${provider}/${model}` }
  if (!MEMBER_SLOT.test(slot)) return undefined
  return { provider, model, key: `${provider}@${slot}/${model}`, slot }
}

/**
 * The account a member's provider-wide state belongs to: `provider@slot` for a
 * pinned member, the bare provider (its active account) otherwise. Cooldowns,
 * plan utilization and health signals are looked up under this key, so one
 * account running dry never cools another account of the same provider.
 * @param {{ provider: string, slot?: string }} member
 */
export function memberAccount(member) {
  return member.slot ? `${member.provider}@${member.slot}` : member.provider
}

/**
 * The routing policy of a pool. An unknown value falls back to `balanced`
 * instead of failing: the pool keeps working, only its order stays configured.
 * @param {unknown} value
 * @returns {{ routing: string, explicit: boolean, invalid: boolean }}
 */
export function resolveRouting(value) {
  if (value === undefined || value === null) return { routing: DEFAULT_ROUTING, explicit: false, invalid: false }
  if (typeof value === 'string' && ROUTING_POLICIES.includes(value.trim())) {
    return { routing: value.trim(), explicit: true, invalid: false }
  }
  return { routing: DEFAULT_ROUTING, explicit: false, invalid: true }
}

/**
 * @param {unknown} value
 * @returns {string} one of `ROUTING_POLICIES`, `balanced` for anything else
 */
export function normalizeRouting(value) {
  return resolveRouting(value).routing
}

/**
 * Keep only known signal callbacks. An unknown name or a non-function is
 * reported and dropped, so a typo cannot silently disable the routing.
 * @param {unknown} value
 * @param {string} where
 * @param {string[]} issues
 * @returns {Record<string, (provider: string) => number|undefined>|undefined}
 */
function resolveSignals(value, where, issues) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    issues.push(`${where}.signals must be a mapping of ${SIGNAL_NAMES.join(', ')} callbacks`)
    return undefined
  }
  /** @type {Record<string, (provider: string) => number|undefined>} */
  const signals = {}
  let valid = 0
  for (const [name, callback] of Object.entries(value)) {
    if (!SIGNAL_NAMES.includes(name)) {
      issues.push(`${where}.signals.${name} is not a known signal (${SIGNAL_NAMES.join(', ')})`)
      continue
    }
    if (typeof callback !== 'function') {
      issues.push(`${where}.signals.${name} must be a function`)
      continue
    }
    signals[name] = /** @type {(provider: string) => number|undefined} */ (callback)
    valid += 1
  }
  return valid > 0 ? signals : undefined
}

/**
 * Validate configured pools. Invalid entries are reported, never fatal: one
 * typo must not take the other pools down.
 * @param {unknown} input
 * @returns {{ pools: Pool[], issues: string[] }}
 */
export function normalizePools(input) {
  /** @type {Pool[]} */
  const pools = []
  /** @type {string[]} */
  const issues = []
  if (!Array.isArray(input)) return { pools, issues: input === undefined ? [] : ['pools must be a list'] }
  const seen = new Set()
  input.forEach((entry, index) => {
    const where = `pools[${index}]`
    if (!entry || typeof entry !== 'object') {
      issues.push(`${where} must be a mapping with id and members`)
      return
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!POOL_ID.test(id)) {
      issues.push(`${where}.id must be a lower-case slug such as "auto"`)
      return
    }
    if (seen.has(id)) {
      issues.push(`${where}: duplicate pool id "${id}"`)
      return
    }
    const rawMembers = Array.isArray(entry.members) ? entry.members : []
    /** @type {PoolMember[]} */
    const members = []
    const memberKeys = new Set()
    rawMembers.forEach((raw, memberIndex) => {
      const member = parseMember(raw)
      if (!member) {
        const head = typeof raw === 'string' ? raw.trim().split('/')[0] : ''
        const named = head.split('@')[0]
        issues.push(head.includes('@') && PROVIDER_ID.test(named) && named !== POOL_PROVIDER
          ? `${where}.members[${memberIndex}] has an invalid account slot; use "provider@slot/model" with a lower-case slot such as "work"`
          : `${where}.members[${memberIndex}] must be "provider/model" and must not name the pool route`)
        return
      }
      if (memberKeys.has(member.key)) return
      memberKeys.add(member.key)
      members.push(member)
    })
    if (members.length === 0) {
      issues.push(`${where} ("${id}") has no valid member`)
      return
    }
    if (members.length > MAX_MEMBERS) {
      issues.push(`${where} ("${id}") has more than ${MAX_MEMBERS} members; the rest are ignored`)
      members.length = MAX_MEMBERS
    }
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 120) : `Pool ${id}`
    const routing = resolveRouting(entry.routing)
    if (routing.invalid) issues.push(`${where}.routing must be one of ${ROUTING_POLICIES.join(', ')}`)
    const signals = resolveSignals(entry.signals, where, issues)
    // 0 or an absent value means no cap; anything else must be a positive amount.
    const cap = entry.monthlyCapUsd
    const monthlyCapUsd = typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? cap : undefined
    if (cap !== undefined && cap !== null && cap !== 0 && monthlyCapUsd === undefined) {
      issues.push(`${where}.monthlyCapUsd must be a positive number of USD; the cap is ignored`)
    }
    seen.add(id)
    pools.push({
      id,
      name,
      members,
      ...(routing.explicit ? { routing: routing.routing } : {}),
      ...(signals ? { signals } : {}),
      ...(monthlyCapUsd !== undefined ? { monthlyCapUsd } : {})
    })
  })
  return { pools, issues }
}

/**
 * The harness facts of a failure, whether it arrived as a thrown `LlmError`
 * (own `failure` snapshot or flat fields), a `ProviderError`, or a terminal
 * finish chunk of another adapter.
 * @param {any} error
 * @returns {PoolFailure}
 */
export function failureOf(error) {
  const snapshot = error && typeof error === 'object' && error.failure && typeof error.failure === 'object'
    ? error.failure
    : error
  const rawCode = typeof snapshot?.code === 'string' && snapshot.code ? snapshot.code : 'UNKNOWN'
  // A foreign or older adapter may forward the vendor's own `error.type`; map
  // the ones this project knows so failover, cooldown and repair still act.
  const code = normalizeCode(rawCode) || 'UNKNOWN'
  const message = typeof snapshot?.message === 'string' && snapshot.message
    ? snapshot.message
    : (error instanceof Error ? error.message : String(error))
  const status = Number.isInteger(snapshot?.status) ? snapshot.status : (Number.isInteger(error?.status) ? error.status : undefined)
  const retry = snapshot?.providerRetryAfterMs ?? snapshot?.retryAfterMs ?? error?.providerRetryAfterMs ?? error?.retryAfterMs
  const planClaim = typeof snapshot?.planClaim === 'string'
    ? snapshot.planClaim
    : (typeof error?.planClaim === 'string' ? error.planClaim : undefined)
  const overload = snapshot?.overload === true || isOverloadCode(rawCode)
  // Only the empty-balance tag is carried; 'budget' and 'fit' stay on the error.
  const creditEmpty = snapshot?.reason === CREDIT_EMPTY || error?.reason === CREDIT_EMPTY
  return {
    code,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(overload ? { overload: true } : {}),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfterMs: retry } : {}),
    ...(planClaim ? { planClaim } : {}),
    ...(creditEmpty ? { reason: CREDIT_EMPTY } : {})
  }
}

/**
 * Whether the next member may serve the request that this failure stopped.
 * A malformed request would fail everywhere, so it returns at once.
 * @param {PoolFailure} failure
 */
export function shouldFailover(failure) {
  const failureCode = normalizeCode(failure.code)
  if (FAILOVER_CODES.has(failureCode)) return true
  const status = failure.status
  if (status === undefined) return false
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 429 || status >= 500
}

/**
 * How long a failed member stays out of rotation.
 * @param {PoolFailure} failure
 */
export function cooldownFor(failure) {
  const failureCode = normalizeCode(failure.code)
  if (failure.retryAfterMs && failure.retryAfterMs > 0) return Math.min(failure.retryAfterMs, MAX_COOLDOWN_MS)
  const status = failure.status
  if (failureCode === 'QUOTA') return 15 * MINUTE
  if (failureCode === 'RATE_LIMIT' || status === 429) return MINUTE
  if (status === 529 || failure.overload === true || /overloaded/i.test(failure.message || '')) return OVERLOAD_COOLDOWN_MS
  if (['AUTH', 'INVALID_CREDENTIAL', 'NO_CREDENTIAL'].includes(failureCode) || status === 401 || status === 403) return 5 * MINUTE
  if (failureCode === 'NO_ADAPTER') return 5 * MINUTE
  if (status === 404) return HOUR
  return 30 * SECOND
}

/**
 * Whether a cooldown applies to the whole provider (account-level limits) or
 * only to the one model (a model id the provider does not know).
 * @param {PoolFailure} failure
 */
export function cooldownScope(failure) {
  const failureCode = normalizeCode(failure.code)
  if (PROVIDER_WIDE_CODES.has(failureCode)) return 'provider'
  if (failure.status === 401 || failure.status === 403 || failure.status === 429) return 'provider'
  return 'model'
}

/**
 * Symmetric jitter around every computed cooldown, so a pool does not send all
 * its callers at the same instant once a cooldown ends. A vendor-provided
 * `retryAfterMs` is a floor instead: it is only jittered upward, by at most the
 * same share, because waiting less than the provider asked would just fail
 * again.
 */
export const COOLDOWN_JITTER = 0.2

/**
 * After this long without a failure the escalation streak starts over: a route
 * that failed once a day is not "failing again", it is a fresh failure.
 */
export const STREAK_DECAY_MS = 15 * MINUTE

/**
 * In-memory cooldown book keyed by account (`provider`, or `provider@slot` for
 * a pinned member, see `memberAccount`) and by the member key.
 *
 * A failure while the entry still cools belongs to the same episode: it
 * extends the wait to at least the new base wait but does not escalate again,
 * so three concurrent 429s are one episode, not three doublings. A failure
 * after the episode ended doubles the base wait, up to `MAX_COOLDOWN_MS`; a
 * 15-minute quiet period or a served call resets that streak. A vendor
 * `retryAfterMs` is used as a floor and never doubled or jittered down.
 */
export class CooldownBook {
  /** @param {{ now?: () => number, random?: () => number }} [options] */
  constructor(options = {}) {
    this.now = options.now || Date.now
    this.random = typeof options.random === 'function' ? options.random : Math.random
    /** @type {Map<string, { until: number, reason: string }>} */
    this.entries = new Map()
    /** @type {Map<string, number>} consecutive failure episodes per account/member key */
    this.streaks = new Map()
    /** @type {Map<string, number>} when each key last failed, for the decay */
    this.last = new Map()
  }

  /**
   * The applied wait for one failure: a vendor hint is a floor with upward-only
   * jitter, anything else gets the symmetric jitter.
   * @param {number} base
   * @param {number|undefined} vendor
   * @returns {number}
   */
  waitFor(base, vendor) {
    const factor = vendor === undefined
      ? 1 - COOLDOWN_JITTER + 2 * COOLDOWN_JITTER * this.random()
      : 1 + COOLDOWN_JITTER * this.random()
    return Math.max(1, Math.min(MAX_COOLDOWN_MS, Math.round((vendor ?? base) * factor)))
  }

  /**
   * @param {PoolMember} member
   * @param {PoolFailure|number} failureOrMs the failure, or a base wait in milliseconds
   * @param {{ escalate?: boolean, reason?: string }} [options] `escalate: false` disables the doubling
   * @returns {number} the applied cooldown in milliseconds
   */
  cool(member, failureOrMs, options = {}) {
    const numeric = typeof failureOrMs === 'number'
    /** @type {PoolFailure|undefined} */
    const failure = numeric ? undefined : /** @type {PoolFailure} */ (failureOrMs)
    const base = numeric ? /** @type {number} */ (failureOrMs) : cooldownFor(/** @type {PoolFailure} */ (failure))
    // A numeric wait names no scope; it cools the member, not the account.
    const scope = numeric ? 'model' : cooldownScope(/** @type {PoolFailure} */ (failure))
    const key = scope === 'provider' ? memberAccount(member) : member.key
    const now = this.now()
    // A vendor hint outranks the local ladder: it is what the provider said to
    // wait, so it is used as a floor and never doubled by the streak.
    const vendor = !numeric && Number.isFinite(failure?.retryAfterMs) && /** @type {number} */ (failure.retryAfterMs) > 0
      ? Math.min(/** @type {number} */ (failure.retryAfterMs), MAX_COOLDOWN_MS)
      : undefined
    const current = this.entries.get(key)
    /** @type {number} */
    let ms
    if (current && current.until > now) {
      // Same episode: keep the existing wait and extend it to the base wait at
      // most, never escalate, so concurrent callers share one cooldown.
      ms = Math.max(current.until - now, this.waitFor(base, vendor))
    } else {
      const last = this.last.get(key)
      if (last !== undefined && now - last >= STREAK_DECAY_MS) this.streaks.delete(key)
      const streak = (this.streaks.get(key) || 0) + 1
      this.streaks.set(key, streak)
      const escalate = options.escalate !== false && vendor === undefined
      const wait = escalate ? Math.min(base * 2 ** (streak - 1), MAX_COOLDOWN_MS) : base
      ms = this.waitFor(wait, vendor)
    }
    this.last.set(key, now)
    const until = now + ms
    // An empty prepaid balance keeps the QUOTA code for failover, but the
    // serving status names it so the UI does not call it a spent plan window.
    const reason = numeric
      ? (options.reason || 'COOLDOWN')
      : (failure?.reason === CREDIT_EMPTY ? 'CREDIT_EMPTY' : /** @type {PoolFailure} */ (failure).code)
    if (!current || current.until < until) this.entries.set(key, { until, reason })
    return ms
  }

  /**
   * Whether a member (or a raw account key such as `provider@slot`) is cooling
   * right now. A member key is resolved like `remaining`, so a provider-wide
   * cooldown counts for every member of that account.
   * @param {PoolMember|string} memberOrKey
   */
  isCooling(memberOrKey) {
    if (typeof memberOrKey !== 'string') return this.remaining(memberOrKey) > 0
    const member = parseMember(memberOrKey)
    if (member) return this.remaining(member) > 0
    const entry = this.entries.get(memberOrKey)
    return Boolean(entry && entry.until > this.now())
  }

  /**
   * Milliseconds until the member is usable again, 0 when it is usable now.
   * @param {PoolMember} member
   */
  remaining(member) {
    const now = this.now()
    let until = 0
    for (const key of [memberAccount(member), member.key]) {
      const entry = this.entries.get(key)
      if (!entry) continue
      if (entry.until <= now) this.entries.delete(key)
      else until = Math.max(until, entry.until)
    }
    return until > now ? until - now : 0
  }

  /**
   * A served call: drop the cooldown and reset the failure streak, so the next
   * failure starts at the base wait again.
   * @param {PoolMember} member
   */
  clear(member) {
    for (const key of [memberAccount(member), member.key]) {
      this.entries.delete(key)
      this.streaks.delete(key)
      this.last.delete(key)
    }
  }

  /**
   * Forget every cooldown and every failure streak, e.g. for the cockpit's
   * "reset cooldowns" action: the next failure of any route starts at the base
   * wait, not at the escalation an old episode left behind.
   */
  reset() {
    this.entries.clear()
    this.streaks.clear()
    this.last.clear()
  }
}

/**
 * Which member served a conversation session last, so the next turn of that
 * session starts there instead of on the configured first member. The entry
 * expires after `ttlMs` and the book keeps at most `max` sessions, dropping the
 * oldest one first.
 */
const TOOL_RESULT_PARTS = new Set(['tool-result', 'tool_result'])

/**
 * Where a request sits in its conversation. A tool loop (the last message is a
 * tool result, or an assistant message follows the last user turn) is mid-turn:
 * its prompt cache was written by the member that served the step before, so a
 * switch there pays for a cold cache write. A new user turn and a session start
 * are boundaries where the order may change as before.
 * @param {ReadonlyArray<any>|undefined} messages
 * @returns {'session-start'|'turn-start'|'mid-turn'}
 */
export function turnBoundary(messages) {
  if (!Array.isArray(messages) || messages.length <= 1) return 'session-start'
  const last = messages[messages.length - 1]
  if (last?.role === 'tool') return 'mid-turn'
  if (Array.isArray(last?.content) && last.content.some((/** @type {any} */ part) => TOOL_RESULT_PARTS.has(part?.type))) return 'mid-turn'
  let lastUser = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      lastUser = index
      break
    }
  }
  return messages.slice(lastUser + 1).some(message => message?.role === 'assistant') ? 'mid-turn' : 'turn-start'
}

export class StickyBook {
  /** @param {{ now?: () => number, ttlMs?: number, max?: number }} [options] */
  constructor(options = {}) {
    this.now = options.now || Date.now
    this.ttlMs = options.ttlMs ?? STICKY_TTL_MS
    this.max = options.max ?? MAX_STICKY_SESSIONS
    /** @type {Map<string, { member: string, at: number }>} */
    this.entries = new Map()
  }

  /**
   * The member that last served this session, unless the entry expired.
   * @param {string} poolId
   * @param {string} sessionId
   */
  get(poolId, sessionId) {
    const key = `${poolId}\n${sessionId}`
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry.member
  }

  /**
   * Remember the serving member. Re-remembering refreshes the entry and its
   * position, so the oldest forgotten session is the one idle longest.
   * @param {string} poolId
   * @param {string} sessionId
   * @param {string} memberKey
   */
  remember(poolId, sessionId, memberKey) {
    const key = `${poolId}\n${sessionId}`
    this.entries.delete(key)
    this.entries.set(key, { member: memberKey, at: this.now() })
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear() {
    this.entries.clear()
  }
}

/**
 * One signal value, or undefined. A callback that throws, returns a
 * non-finite or negative value, or is not a callback at all is ignored:
 * telemetry must never break a call.
 * @param {PoolSignals|undefined} signals
 * @param {string} name
 * @param {string} provider
 * @returns {number|undefined}
 */
export function readSignal(signals, name, provider) {
  if (!signals || typeof signals !== 'object') return undefined
  const callback = /** @type {Record<string, unknown>} */ (signals)[name]
  if (typeof callback !== 'function') return undefined
  try {
    const value = /** @type {unknown} */ (/** @type {(provider: string) => unknown} */ (callback)(provider))
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The signal values of one member, keyed by signal name; missing readings are
 * simply absent.
 * @param {PoolSignals|undefined} signals
 * @param {string} provider
 * @returns {Record<string, number>}
 */
function signalValues(signals, provider) {
  /** @type {Record<string, number>} */
  const values = {}
  for (const name of SIGNAL_NAMES) {
    const value = readSignal(signals, name, provider)
    if (value !== undefined) values[name] = value
  }
  return values
}

/** @param {number} value */
function formatAmount(value) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100)
}

/**
 * A short, human-readable signal reading. It carries a number only, never a
 * prompt, an answer or a token.
 * @param {string} name
 * @param {number} value
 */
function describeSignal(name, value) {
  if (name === 'forecastMinutes') return `forecast ${Math.round(value)}m`
  if (name === 'latencyP95') return `p95 ${Math.round(value)}ms`
  if (name === 'failureRate') return `failure ${Math.round(value * 100)}%`
  return `cost $${formatAmount(value)}/MTok`
}

/** @param {number} value */
function formatCost(value) {
  return String(Math.round(value * 10000) / 10000)
}

/** @param {number} value */
function roundCents(value) {
  return Math.round(value * 100) / 100
}

/** @param {number} value */
function roundScore(value) {
  return Math.round(value * 10000) / 10000
}

/**
 * Why one member ended up where it did: the normalized scores stay in the
 * ledger, the reason names the raw readings a human can check.
 * @param {string} routing
 * @param {RoutingRow} row
 */
function decisionReason(routing, row) {
  /** @type {string[]} */
  const parts = []
  if (row.keptBack) parts.push(`plan ${Math.round((row.share ?? 0) * 100)}%${row.callsLeft !== undefined ? `, ~${row.callsLeft} ${row.callsLeft === 1 ? 'call' : 'calls'} left` : ''} (kept back)`)
  if (routing === 'cheapest-adequate') {
    if (row.billing === 'subscription' && !row.keptBack) parts.push('subscription $0 (plan room)')
    else if (row.billing === 'prepaid' && !row.keptBack) parts.push('prepaid $0')
    else if (row.cost !== undefined) parts.push(`$${formatCost(row.cost)}/call`)
    else parts.push('unpriced')
    return `${routing}: ${parts.join(', ')}`
  }
  for (const name of POLICY_DIMENSIONS[routing]) {
    if (Number.isFinite(row.raw[name])) parts.push(describeSignal(name, row.raw[name]))
  }
  if (parts.length === 0) return `${routing}: no signal data`
  return `${routing}: ${parts.join(', ')}`
}

/**
 * Order members by the injected signals. Every dimension is normalized over
 * the candidates (lowest value = 0, the best), a member without a reading
 * scores the neutral 0.5, and its score is the weighted mean of its
 * dimensions. Ties keep the configured order, so the result is deterministic.
 * A member whose plan window is at or above the plan limit stays behind the
 * fresh ones in configured order, exactly as `planAwareOrder` puts it.
 *
 * Without signals the configured order is returned unchanged and no decision
 * is produced, so a pool that is not configured for routing behaves as before.
 *
 * `cheapest-adequate` needs no signals. Among the members that are adequate
 * (not cooling, which `order` filters, and plan below the limit above) it
 * sorts by the estimated list-price cost of one call (`estimateCallUsd`, a
 * fixed 20k-in/2k-out mix); members without a list price follow the priced
 * ones in configured order. A subscription member whose plan window still has
 * room counts as cost 0: the plan is paid for in advance, so another call on
 * it costs nothing extra until the window runs full and the member is kept
 * back. A subscription without any plan reading counts as having room.
 *
 * @param {readonly PoolMember[]} members
 * @param {{
 *   signals?: PoolSignals,
 *   routing?: string,
 *   utilizationOf?: (provider: string, model?: string) => number|undefined,
 *   background?: boolean,
 *   callsLeftOf?: (account: string) => number|undefined,
 *   billingOf?: (member: PoolMember) => string|undefined,
 *   costOf?: (member: PoolMember) => number|undefined
 * }} [options]
 * @returns {{ routing: string, ordered: PoolMember[], decision: RoutingDecisionEntry[] }}
 */
export function routeOrder(members, options = {}) {
  const list = Array.isArray(members) ? [...members] : []
  const routing = normalizeRouting(options.routing)
  const signals = options.signals
  const byCost = routing === 'cheapest-adequate'
  if ((!signals || typeof signals !== 'object') && !byCost) return { routing, ordered: list, decision: [] }
  /** @type {RoutingRow[]} */
  // Signals and plan readings are asked per account, so a pinned member is
  // judged by its own account's numbers (`memberAccount`).
  const rows = list.map((member, index) => ({ member, index, raw: signalValues(signals, memberAccount(member)), score: 0.5, keptBack: false }))
  /** @type {Record<string, { min: number, max: number }|undefined>} */
  const scales = {}
  for (const name of SIGNAL_NAMES) {
    const values = rows.map(row => row.raw[name]).filter(value => Number.isFinite(value))
    scales[name] = values.length ? { min: Math.min(...values), max: Math.max(...values) } : undefined
  }
  const dims = POLICY_DIMENSIONS[routing]
  for (const row of rows) {
    let weighted = 0
    let total = 0
    for (const name of dims) {
      const weight = routing === 'balanced' ? BALANCED_WEIGHT_BY_NAME[name] : 1
      const value = row.raw[name]
      const scale = scales[name]
      let normalized = 0.5
      if (Number.isFinite(value) && scale) normalized = scale.max === scale.min ? 0.5 : (value - scale.min) / (scale.max - scale.min)
      weighted += normalized * weight
      total += weight
    }
    row.score = total > 0 ? weighted / total : 0.5
    if (byCost) {
      let billing
      try {
        billing = options.billingOf?.(row.member)
      } catch {
        billing = undefined
      }
      if (typeof billing === 'string') row.billing = billing
      let cost
      try {
        cost = typeof options.costOf === 'function' ? options.costOf(row.member) : estimateCallUsd(row.member.provider, row.member.model)
      } catch {
        cost = undefined
      }
      // A plan call and a prepaid route cost nothing extra per call until the
      // plan window runs full, so both count as $0 for cheapest-adequate.
      row.cost = billing === 'subscription' || billing === 'prepaid' ? 0 : (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined)
      row.score = row.cost ?? 0
    }
  }
  /** @type {RoutingRow[]} */
  let fresh = rows
  /** @type {RoutingRow[]} */
  let full = []
  if (typeof options.utilizationOf === 'function' || typeof options.callsLeftOf === 'function') {
    fresh = []
    full = []
    for (const row of rows) {
      const account = memberAccount(row.member)
      let share
      let left
      try {
        share = options.utilizationOf?.(account, row.member.model)
      } catch {
        share = undefined
      }
      try {
        left = options.callsLeftOf?.(account)
      } catch {
        left = undefined
      }
      row.share = Number.isFinite(share) ? /** @type {number} */ (share) : undefined
      if (Number.isInteger(left)) row.callsLeft = /** @type {number} */ (left)
      // The same test planAwareOrder applies, so a signal sort cannot pull a
      // plan back to the front that its share or its learned calls left keep back.
      row.keptBack = planNearlySpent(row.share, row.callsLeft, options.background === true)
      ;(row.keptBack ? full : fresh).push(row)
    }
    // Every plan that full: the configured order stays, as planAwareOrder does.
    if (full.length === rows.length) {
      fresh = []
      full = rows
    }
  }
  const sorted = byCost
    // Priced members by cost, then the unpriced ones; ties keep the configured order.
    ? [...fresh].sort((a, b) => Number(a.cost === undefined) - Number(b.cost === undefined) || (a.cost ?? 0) - (b.cost ?? 0) || a.index - b.index)
    : [...fresh].sort((a, b) => a.score - b.score || a.index - b.index)
  const finalRows = [...sorted, ...full]
  return {
    routing,
    ordered: finalRows.map(row => row.member),
    decision: finalRows.map(row => ({
      key: row.member.key,
      score: roundScore(row.score),
      reason: decisionReason(routing, row)
    }))
  }
}

/**
 * Members in the order to try: ready ones ordered by the pool's signals when
 * any are configured, otherwise in configured order; when every member is
 * cooling, all of them ordered by who recovers first, so a call is never
 * refused without an attempt. Ordering never changes a cooldown.
 *
 * With `monthlyCapUsd` set and `spendUsd()` at or above it, members billed to
 * an API key (`billingOf` says `api`) move behind every other ready member,
 * whatever the policy: they are tried only as the last resort, when nothing
 * else is ready or everything before them failed. An unknown spend never
 * trips the cap.
 *
 * @param {readonly PoolMember[]} members available members
 * @param {CooldownBook} book
 * @param {{
 *   signals?: PoolSignals,
 *   routing?: string,
 *   utilizationOf?: (provider: string, model?: string) => number|undefined,
 *   background?: boolean,
 *   callsLeftOf?: (account: string) => number|undefined,
 *   billingOf?: (member: PoolMember) => string|undefined,
 *   costOf?: (member: PoolMember) => number|undefined,
 *   monthlyCapUsd?: number,
 *   spendUsd?: () => number|undefined,
 *   onDecision?: (decision: RoutingDecision) => void
 * }} [options]
 * @returns {PoolMember[]}
 */
export function order(members, book, options = {}) {
  const list = Array.isArray(members) ? members : []
  const ready = list.filter(member => book.remaining(member) === 0)
  if (ready.length === 0) return [...list].sort((a, b) => book.remaining(a) - book.remaining(b))
  const routed = routeOrder(ready, options)
  const cap = capState(options)
  let ordered = routed.ordered
  let decision = routed.decision
  if (cap) {
    if (decision.length === 0) decision = ordered.map(member => ({ key: member.key, score: 0, reason: `${routed.routing}: configured order` }))
    if (cap.reached) {
      const isApi = (/** @type {PoolMember} */ member) => {
        try {
          return options.billingOf?.(member) === 'api'
        } catch {
          return false
        }
      }
      const api = new Set(ordered.filter(isApi).map(member => member.key))
      ordered = [...ordered.filter(member => !api.has(member.key)), ...ordered.filter(member => api.has(member.key))]
      decision = [
        ...decision.filter(entry => !api.has(entry.key)),
        ...decision.filter(entry => api.has(entry.key)).map(entry => ({ ...entry, reason: `${entry.reason}; monthly cap reached (last resort)` }))
      ]
    }
  }
  if (decision.length > 0 && typeof options.onDecision === 'function') {
    options.onDecision({ routing: routed.routing, order: decision, ...(cap ? { cap } : {}) })
  }
  return ordered
}

/**
 * The cap state of one routing pass, or undefined without a cap.
 * @param {{ monthlyCapUsd?: number, spendUsd?: () => number|undefined }} options
 * @returns {CapState|undefined}
 */
function capState(options) {
  const cap = options.monthlyCapUsd
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return undefined
  let spent
  try {
    spent = typeof options.spendUsd === 'function' ? options.spendUsd() : undefined
  } catch {
    spent = undefined
  }
  const known = typeof spent === 'number' && Number.isFinite(spent) && spent >= 0
  return {
    monthlyCapUsd: cap,
    ...(known ? { spentUsd: roundCents(/** @type {number} */ (spent)) } : {}),
    reached: known && /** @type {number} */ (spent) >= cap
  }
}

/**
 * The older name of `order`; kept for callers and tests that phrase the pool
 * as "which member to attempt". Without signals it is the old behavior.
 * @param {readonly PoolMember[]} members available members
 * @param {CooldownBook} book
 * @param {Parameters<typeof order>[2]} [options]
 * @returns {PoolMember[]}
 */
export function attemptOrder(members, book, options) {
  return order(members, book, options)
}

/**
 * The last routing decision per pool, for `hub.poolDecision(id)` and the
 * cockpit. It holds member keys, scores and the reason line only, never a
 * prompt, an answer or a token. Bounded, so a long-lived process cannot grow
 * it without end.
 */
export class RoutingLedger {
  /** @param {{ now?: () => number, max?: number }} [options] */
  constructor(options = {}) {
    this.now = options.now || Date.now
    this.max = Number.isInteger(options.max) && options.max > 0 ? /** @type {number} */ (options.max) : 64
    /** @type {Map<string, { routing: string, at: number, order: RoutingDecisionEntry[], cap?: CapState }>} */
    this.entries = new Map()
  }

  /**
   * @param {string} poolId
   * @param {{ routing?: string, order?: ReadonlyArray<{ key?: unknown, score?: unknown, reason?: unknown }>,
   *   cap?: { monthlyCapUsd?: unknown, spentUsd?: unknown, reached?: unknown } }} decision
   */
  record(poolId, decision) {
    if (typeof poolId !== 'string' || !poolId) return
    const routing = normalizeRouting(decision?.routing)
    const order = Array.isArray(decision?.order)
      ? decision.order.map(entry => ({
          key: typeof entry?.key === 'string' ? entry.key.slice(0, 128) : '',
          score: typeof entry?.score === 'number' && Number.isFinite(entry.score) ? roundScore(entry.score) : 0,
          reason: typeof entry?.reason === 'string' ? entry.reason.slice(0, 200) : ''
        }))
      : []
    const rawCap = decision?.cap
    /** @type {CapState|undefined} */
    const cap = rawCap && typeof rawCap.monthlyCapUsd === 'number' && Number.isFinite(rawCap.monthlyCapUsd) && rawCap.monthlyCapUsd > 0
      ? {
          monthlyCapUsd: rawCap.monthlyCapUsd,
          ...(typeof rawCap.spentUsd === 'number' && Number.isFinite(rawCap.spentUsd) ? { spentUsd: roundCents(rawCap.spentUsd) } : {}),
          reached: rawCap.reached === true
        }
      : undefined
    this.entries.delete(poolId)
    this.entries.set(poolId, { routing, at: this.now(), order, ...(cap ? { cap } : {}) })
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  /**
   * The last decision of one pool, or undefined when it has none yet.
   * @param {string} poolId
   * @returns {{ routing: string, at: number, order: RoutingDecisionEntry[], cap?: CapState }|undefined}
   */
  poolDecision(poolId) {
    const entry = this.entries.get(poolId)
    if (!entry) return undefined
    return { routing: entry.routing, at: entry.at, order: entry.order.map(item => ({ ...item })), ...(entry.cap ? { cap: { ...entry.cap } } : {}) }
  }

  /** @returns {Record<string, { routing: string, at: number, order: RoutingDecisionEntry[], cap?: CapState }>} */
  get lastDecision() {
    /** @type {Record<string, { routing: string, at: number, order: RoutingDecisionEntry[], cap?: CapState }>} */
    const out = {}
    for (const [poolId, entry] of this.entries) {
      out[poolId] = { routing: entry.routing, at: entry.at, order: entry.order.map(item => ({ ...item })), ...(entry.cap ? { cap: { ...entry.cap } } : {}) }
    }
    return out
  }

  clear() {
    this.entries.clear()
  }
}

/** Plan-window share from which background work (titles, compaction) moves to another member. */
export const BACKGROUND_SHIFT_AT = 0.8
/** Share from which even conversation turns prefer another member. */
export const NEARLY_SPENT_AT = 0.95

/** Calls of the recent size a plan must still hold before background work may use it. */
export const BACKGROUND_MIN_CALLS = 10
/** Calls of the recent size a plan must still hold before a conversation turn may use it. */
export const TURN_MIN_CALLS = 2

/**
 * Whether a plan is too close to its limit for this kind of call: by share of
 * the fullest window, or, once the plan rate is learned, by how many calls of
 * the recent size are left. Large calls (an Opus turn of 2 % each) leave a 90 %
 * window nearly spent although the share alone says otherwise.
 * @param {number|undefined} share
 * @param {number|undefined} callsLeft
 * @param {boolean} background
 */
export function planNearlySpent(share, callsLeft, background) {
  const limit = background ? BACKGROUND_SHIFT_AT : NEARLY_SPENT_AT
  const minCalls = background ? BACKGROUND_MIN_CALLS : TURN_MIN_CALLS
  return (Number.isFinite(share) && /** @type {number} */ (share) >= limit) ||
    (Number.isInteger(callsLeft) && /** @type {number} */ (callsLeft) < minCalls)
}

/**
 * Members whose subscription window is nearly spent go to the back, so the
 * window is kept for the conversation instead of being burnt by side work.
 * Without plan data, or when every member is that full, the configured order
 * stays. Cooldowns are applied afterwards by attemptOrder.
 * @param {readonly PoolMember[]} members
 * @param {(provider: string, model?: string) => number|undefined} utilizationOf share 0..1 of the fullest window, a model-scoped window only for its model
 * @param {{ background?: boolean, callsLeftOf?: (account: string) => number|undefined }} [options]
 */
export function planAwareOrder(members, utilizationOf, options = {}) {
  /** @type {PoolMember[]} */
  const fresh = []
  /** @type {PoolMember[]} */
  const full = []
  for (const member of members) {
    const account = memberAccount(member)
    const spent = planNearlySpent(utilizationOf(account, member.model), options.callsLeftOf?.(account), options.background === true)
    ;(spent ? full : fresh).push(member)
  }
  return fresh.length > 0 && full.length > 0 ? [...fresh, ...full] : [...members]
}

/**
 * The effort a member should receive for the requested one: the same id when
 * it supports it, otherwise the nearest supported one (lighter on a tie), or
 * none when the member exposes no efforts.
 * @param {string|undefined} requested
 * @param {readonly string[]|undefined} supported
 */
export function mapEffort(requested, supported) {
  if (!requested || !supported || supported.length === 0) return undefined
  if (supported.includes(requested)) return requested
  const target = EFFORT_ORDER.indexOf(requested)
  if (target < 0) return undefined
  let best
  let bestDistance = Infinity
  for (const effort of supported) {
    const rank = EFFORT_ORDER.indexOf(effort)
    if (rank < 0) continue
    const distance = Math.abs(rank - target)
    if (distance < bestDistance || (distance === bestDistance && rank < EFFORT_ORDER.indexOf(best))) {
      best = effort
      bestDistance = distance
    }
  }
  return best
}

/** @param {any} chunk */
export function isOutputChunk(chunk) {
  return Boolean(chunk && OUTPUT_CHUNKS.has(chunk.type))
}

/**
 * A terminal finish chunk another adapter used to report a failure.
 * @param {any} chunk
 */
function finishFailure(chunk) {
  if (!chunk || chunk.type !== 'finish' || !chunk.reason || typeof chunk.reason !== 'object') return undefined
  if (chunk.reason.kind === 'error') return { kind: 'error', failure: memberFailure(chunk.reason.failure || {}) }
  if (chunk.reason.kind === 'aborted') return { kind: 'aborted', failure: chunk.reason.failure || {} }
  return undefined
}

/**
 * A member's finish failure as the pool acts on it. A cut stream (the body
 * closed before the protocol's terminal event) is transport trouble of that
 * member, so it becomes `TRANSPORT`: the member cools and one more walk may
 * reach another member. A documented `INCOMPLETE` outcome keeps its code.
 * @param {any} failure
 */
function memberFailure(failure) {
  return isStreamCut(failure) ? { ...failure, code: 'TRANSPORT' } : failure
}

class MemberFailure extends Error {
  /** @param {any} failure */
  constructor(failure) {
    super(typeof failure?.message === 'string' && failure.message ? failure.message : 'pool member failed')
    this.name = 'PoolMemberFailure'
    this.failure = failure
  }
}

/** The member produced no output chunk within the first-chunk deadline. */
class FirstChunkTimeout extends Error {
  /** @param {number} ms */
  constructor(ms) {
    super(`no output within ${ms} ms`)
    this.name = 'PoolFirstChunkTimeout'
    this.failure = { code: 'TIMEOUT', message: this.message }
  }
}

/** @param {AbortSignal|undefined} signal */
function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * One iterator step. Without a deadline or caller signal this is a plain
 * `next()`; otherwise it settles with the earlier of the caller abort and the
 * first-output deadline. The abandoned `next()` keeps its rejection handled.
 *
 * @param {AsyncIterator<any>} iterator
 * @param {{ remainingMs?: number, signal?: AbortSignal, onTimeout: () => void }} options
 */
function nextChunk(iterator, options) {
  const next = iterator.next()
  const { remainingMs, signal } = options
  if (!(Number.isFinite(remainingMs) && /** @type {number} */ (remainingMs) > 0) && !signal) return next
  return new Promise((resolve, reject) => {
    let settled = false
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer
    /** @type {(() => void)|undefined} */
    let onAbort
    const finish = (settle, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      settle(value)
    }
    next.then(value => finish(resolve, value), error => finish(reject, error))
    if (Number.isFinite(remainingMs) && /** @type {number} */ (remainingMs) > 0) {
      timer = setTimeout(() => {
        options.onTimeout()
        finish(reject, new FirstChunkTimeout(/** @type {number} */ (remainingMs)))
      }, /** @type {number} */ (remainingMs))
    }
    if (signal) {
      onAbort = () => finish(reject, abortError(signal))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/**
 * Merge member metadata into the pool's model metadata. The pool must not
 * promise more than its weakest member: the smallest context window and output
 * limit win, `systemPromptUpdate` and `toolUpdate` survive only when every
 * member reports the same value, and the first member's reasoning efforts are
 * exposed (each member gets the nearest one it supports at call time).
 *
 * @param {Pool} pool
 * @param {Array<any>} infos member metadata in pool order (an undefined entry suppresses the update capabilities)
 */
export function mergeModelInfo(pool, infos) {
  const known = infos.filter(Boolean)
  const first = known[0] || {}
  const windows = known.map(info => info?.context?.contextWindow).filter(value => Number.isFinite(value) && value > 0)
  const outputs = known.map(info => info?.defaultMaxTokens).filter(value => Number.isFinite(value) && value > 0)
  const modalities = new Set(['text'])
  for (const info of known) for (const modality of info?.inputModalities || ['text']) modalities.add(modality)
  // A member whose metadata could not be read may lack the capability, so an
  // undescribed member keeps the pool from promising it.
  const described = known.length === infos.length && known.length > 0
  const systemPromptUpdate = described && known.every(info => info?.systemPromptUpdate === known[0].systemPromptUpdate)
    ? known[0].systemPromptUpdate
    : undefined
  const toolUpdate = described && known.every(info => info?.toolUpdate === known[0].toolUpdate)
    ? known[0].toolUpdate
    : undefined
  const chain = pool.members.map(member => member.key).join(' -> ')
  return {
    provider: POOL_PROVIDER,
    id: pool.id,
    name: pool.name,
    description: `Failover pool: ${chain}`,
    inputModalities: [...modalities],
    context: { contextWindow: windows.length ? Math.min(...windows) : 128_000 },
    defaultMaxTokens: outputs.length ? Math.min(...outputs) : 16_384,
    ...(first.reasoning ? { reasoning: first.reasoning } : {}),
    ...(systemPromptUpdate ? { systemPromptUpdate } : {}),
    ...(toolUpdate ? { toolUpdate } : {})
  }
}

/**
 * Stream one pool call.
 *
 * Chunks are held back until the first text, reasoning or tool delta, so a
 * member that fails before any output leaves nothing in the transcript and the
 * next member answers the same request. After output has started, a caller
 * that passes `messages` and `resume` gets a continuation (lib/hub/continuation.js):
 * complete tool calls end the step, otherwise the next ready member goes on
 * from the shown text. Without them a failure after output is the call's
 * failure, as the harness has already shown part of the answer.
 *
 * A member that produced no output chunk within `firstChunkTimeoutMs` is
 * abandoned as a `TIMEOUT` failure and the call fails over. A conversation
 * session is remembered on the member that served it, so its next turn starts
 * there while that member is available and not cooling. Background calls
 * (`purpose` set) neither read nor write that memory.
 *
 * `signals`/`routing` default to the pool's own configuration, so a pool can
 * carry its policy and `decisions` records the resulting order for the caller.
 *
 * @param {{
 *   pool: Pool,
 *   members: readonly PoolMember[],
 *   book: CooldownBook,
 *   signal?: AbortSignal,
 *   sessionId?: string,
 *   purpose?: string,
 *   sticky?: StickyBook,
 *   isSpent?: (memberKey: string) => boolean,
 *   stickable?: (member: PoolMember) => boolean,
 *   firstChunkTimeoutMs?: number,
 *   signals?: PoolSignals,
 *   routing?: string,
 *   utilizationOf?: (provider: string, model?: string) => number|undefined,
 *   callsLeftOf?: (account: string) => number|undefined,
 *   billingOf?: (member: PoolMember) => string|undefined,
 *   spendUsd?: () => number|undefined,
 *   decisions?: RoutingLedger,
 *   stream: (member: PoolMember, signal: AbortSignal) => AsyncIterable<any>,
 *   messages?: readonly any[],
 *   resume?: (member: PoolMember, signal: AbortSignal, messages: any[]) => AsyncIterable<any>,
 *   toError: (failure: PoolFailure, attempts: Array<{ member: PoolMember, failure: PoolFailure, cooldownMs: number }>, info?: { exhausted?: boolean }) => Error,
 *   onEvent?: (event: { type: 'failover'|'served'|'late-failure'|'salvaged'|'repaired'|'rescue-refused'|'rescue-fallback'|'cut-ended'|'cache-safe-kept', member: PoolMember, boundary?: string, failure?: PoolFailure, cooldownMs?: number, next?: PoolMember, continued?: boolean, started?: boolean, used?: any, reason?: string }) => void,
 *   rescuePolicy?: 'always'|'tools'|'metered',
 *   rescuePrice?: (next: PoolMember, messages: any) => { share: number, headroom?: boolean }|undefined,
 *   rescueBudgetShare?: number,
 *   repair?: (input: { calls: any[], member: PoolMember, next?: PoolMember, signal?: AbortSignal, mayRegenerate?: () => boolean }) => Promise<{ call: { name: string, id?: string }, argsJson: string }|undefined>,
 *   canRead?: (member: PoolMember) => boolean,
 *   cacheSafe?: boolean,
 *   statusOf?: (member: PoolMember) => string|undefined
 * }} input
 */
export async function* runPool(input) {
  const { pool, book, signal } = input
  const timeoutMs = Number.isFinite(input.firstChunkTimeoutMs) && /** @type {number} */ (input.firstChunkTimeoutMs) >= 0
    ? /** @type {number} */ (input.firstChunkTimeoutMs)
    : FIRST_CHUNK_TIMEOUT_MS
  const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : undefined
  const background = typeof input.purpose === 'string'
  const remembered = sessionId && input.sticky && !background ? input.sticky.get(pool.id, sessionId) : undefined
  // A nearly spent plan was moved back on purpose; keeping the session there
  // would only delay the switch until it fails with a rate limit. Inside a
  // tool loop (cacheSafe) the remembered member stays anyway: its prompt cache
  // is warm, a switch rewrites the whole prompt, and a real rate limit still
  // fails over. A cooling member is never pinned (below).
  const boundary = input.cacheSafe === true && remembered ? turnBoundary(input.messages) : undefined
  const spent = Boolean(remembered) && input.isSpent?.(remembered) === true
  const keptMidTurn = spent && boundary === 'mid-turn'
  const sticky = remembered && (!spent || keptMidTurn) ? remembered : undefined
  // The pool may carry its own signals and policy; an explicit argument wins.
  const signals = input.signals !== undefined ? input.signals : pool.signals
  const routing = input.routing !== undefined ? input.routing : pool.routing
  const decisions = input.decisions
  // A policy or a cap that decides without signals still reports its order.
  const explains = signals !== undefined || routing === 'cheapest-adequate' || pool.monthlyCapUsd !== undefined
  let order = attemptOrder(input.members, book, {
    ...(signals !== undefined ? { signals } : {}),
    ...(routing !== undefined ? { routing } : {}),
    ...(typeof input.utilizationOf === 'function' ? { utilizationOf: input.utilizationOf } : {}),
    ...(typeof input.callsLeftOf === 'function' ? { callsLeftOf: input.callsLeftOf } : {}),
    ...(background ? { background: true } : {}),
    ...(typeof input.billingOf === 'function' ? { billingOf: input.billingOf } : {}),
    ...(pool.monthlyCapUsd !== undefined ? { monthlyCapUsd: pool.monthlyCapUsd } : {}),
    ...(typeof input.spendUsd === 'function' ? { spendUsd: input.spendUsd } : {}),
    ...(decisions !== undefined && explains
      ? { onDecision: (decision) => decisions.record(pool.id, decision) }
      : {})
  })
  // A reached monthly cap made API members the last resort; a remembered
  // session must not pull one of them back to the front.
  const capReached = capState({
    ...(pool.monthlyCapUsd !== undefined ? { monthlyCapUsd: pool.monthlyCapUsd } : {}),
    ...(typeof input.spendUsd === 'function' ? { spendUsd: input.spendUsd } : {})
  })?.reached === true
  const stickyIsCappedApi = (/** @type {PoolMember} */ member) => {
    if (!capReached) return false
    try {
      return input.billingOf?.(member) === 'api'
    } catch {
      return false
    }
  }
  if (sticky) {
    const preferred = order.findIndex(member => member.key === sticky && !stickyIsCappedApi(member))
    // A cooling member is not in `order` unless every member is cooling; never
    // pin the session to a member that cannot serve it right now.
    if (preferred > 0 && book.remaining(order[preferred]) === 0) {
      order = [order[preferred], ...order.slice(0, preferred), ...order.slice(preferred + 1)]
    }
    if (keptMidTurn && order[0]?.key === sticky && book.remaining(order[0]) === 0) {
      input.onEvent?.({ type: 'cache-safe-kept', member: order[0], boundary: 'mid-turn' })
    }
  }
  // The conversation carries signed thinking: behind the first choice, the
  // members that can replay it go before those that cannot. The first choice
  // stays (a session is never pulled off it), and nobody is dropped, so a hard
  // failure still walks the whole list.
  if (typeof input.canRead === 'function' && order.length > 2) {
    const readable = (/** @type {PoolMember} */ member) => {
      try {
        return input.canRead?.(member) !== false
      } catch {
        return true
      }
    }
    const [head, ...rest] = order
    order = [head, ...rest.filter(readable), ...rest.filter(member => !readable(member))]
  }
  // An announced incident: outage members go behind degraded ones, which go
  // behind the rest; the order within each group stays. Nobody is removed.
  // A warm mid-turn member and a member that can read the signed thinking are
  // kept where the rules above put them, so the status cannot undo them.
  // The announcement sorts inside a tier only; the tiers the order already set
  // (a warm mid-turn member, the head that cannot replay the thinking, API
  // members at the cap, plans already kept back) stay where they are.
  if (typeof input.statusOf === 'function' && order.length > 1) {
    /** @param {PoolMember} member */
    const rank = (member) => {
      try {
        const state = input.statusOf?.(member)
        return state === 'outage' ? 2 : state === 'degraded' ? 1 : 0
      } catch {
        return 0
      }
    }
    /** @param {PoolMember} member */
    const tier = (member) => {
      if (keptMidTurn && member.key === sticky) return 0
      if (typeof input.canRead === 'function' && order[0]?.key === member.key && input.canRead(member) === false) return 0
      if (capReached && stickyIsCappedApi(member)) return 2
      return 1
    }
    const tiers = [[], [], []]
    for (const member of order) tiers[tier(member)].push(member)
    order = tiers.flatMap((group, at) => (at === 0 ? group : group
      .map((member, index) => ({ member, index, rank: rank(member) }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(entry => entry.member)))
  }
  /** @type {Array<{ member: PoolMember, failure: PoolFailure, cooldownMs: number }>} */
  const attempts = []
  if (order.length === 0) {
    throw input.toError({ code: 'NO_ADAPTER', message: `pool ${pool.id} has no available member` }, attempts, { exhausted: true })
  }
  // Mid-stream continuation needs the request messages and a way to stream a
  // member with other messages; without both a cut stays the call's failure.
  const resume = typeof input.resume === 'function' && Array.isArray(input.messages) ? input.resume : undefined
  const tracker = resume ? new OutputTracker() : undefined
  /** @type {{ messages: any[], merge: number|string|undefined } | undefined} */
  let continuation
  /** The finish chunk the harness gets when no member can go on after a cut. */
  /** @type {any} */
  let cutFinish
  /** The next member after `index` that is not cooling, for a continuation. */
  const readyAfter = (/** @type {number} */ index) => order.slice(index + 1).find(candidate => book.remaining(candidate) === 0)
  for (let index = 0; index < order.length; index += 1) {
    const member = order[index]
    signal?.throwIfAborted?.()
    // A continuation only goes to a member that can answer now; a sibling the
    // cut just cooled (an account-wide limit) would only fail again.
    if (continuation && book.remaining(member) > 0) continue
    const attempt = new AbortController()
    const relay = () => attempt.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) attempt.abort(signal.reason)
      else signal.addEventListener('abort', relay, { once: true })
    }
    /** @type {any[]} */
    const held = []
    let started = false
    /** Any chunk arrived: the member is alive and the first-chunk deadline is off. */
    let alive = false
    /** A terminal error chunk another adapter sent after output had started. */
    let lateFailure
    /** A failure after this member's output reached the harness, which the pool may continue. */
    /** @type {PoolFailure|undefined} */
    let cutFailure
    const deadlineAt = timeoutMs > 0 ? Date.now() + timeoutMs : 0
    let deadlineFired = false
    tracker?.beginAttempt(continuation ? { continuing: true, merge: continuation.merge } : { continuing: false })
    const source = continuation && resume ? resume(member, attempt.signal, continuation.messages) : input.stream(member, attempt.signal)
    const iterator = source[Symbol.asyncIterator]()
    let finished = false
    /** The last usage this attempt reported, for pricing a failed attempt. */
    /** @type {any} */
    let attemptUsage
    try {
      while (true) {
        if (signal?.aborted) throw abortError(signal)
        /** @type {IteratorResult<any>} */
        let step
        try {
          step = await nextChunk(iterator, {
            remainingMs: alive || deadlineAt === 0 ? undefined : Math.max(1, deadlineAt - Date.now()),
            signal,
            onTimeout: () => {
              deadlineFired = true
              attempt.abort()
            }
          })
        } catch (error) {
          // The member's own abort may win the race with the deadline; the
          // deadline is still the reason this attempt failed.
          if (deadlineFired && !signal?.aborted) throw new FirstChunkTimeout(timeoutMs)
          throw error
        }
        if (step.done) {
          finished = true
          break
        }
        const chunk = step.value
        alive = true
        if (chunk && chunk.type === 'usage' && chunk.usage) attemptUsage = chunk.usage
        if (started) {
          const late = finishFailure(chunk)
          if (late?.kind === 'error') {
            lateFailure = failureOf({ failure: late.failure })
            // The member cools before the harness sees the error chunk, so a
            // repair walk triggered by that chunk already skips it.
            const cooldownMs = shouldFailover(lateFailure) ? book.cool(member, lateFailure) : 0
            input.onEvent?.({ type: 'late-failure', member, failure: lateFailure, cooldownMs })
            // The harness sees the code the pool acts on, so the repair hook
            // can retry a cut stream like any other transport failure.
            const forwarded = isStreamCut(chunk.reason.failure)
              ? { ...chunk, reason: { ...chunk.reason, failure: late.failure } }
              : chunk
            if (tracker && shouldFailover(lateFailure)) {
              cutFailure = lateFailure
              cutFinish = forwarded
              break
            }
            for (const out of tracker ? tracker.admit(forwarded) : [forwarded]) yield out
            continue
          }
          for (const out of tracker ? tracker.admit(chunk) : [chunk]) yield out
          continue
        }
        const terminal = finishFailure(chunk)
        if (terminal?.kind === 'error') throw new MemberFailure(terminal.failure)
        if (terminal?.kind === 'aborted') {
          for (const pending of held) yield pending
          for (const out of tracker ? tracker.admit(chunk) : [chunk]) yield out
          return
        }
        for (const out of tracker ? tracker.admit(chunk) : [chunk]) {
          if (started) {
            yield out
            continue
          }
          if (isOutputChunk(out)) {
            started = true
            for (const pending of held) yield pending
            held.length = 0
            yield out
            continue
          }
          held.push(out)
        }
      }
      // A continuation that only reasoned or only repeated the tail added
      // nothing; ending it as a stop would pass a truncated answer as complete.
      if (!cutFailure && tracker?.emptyContinuation) {
        throw new MemberFailure({ code: 'EMPTY_RESPONSE', message: 'the continuation added nothing to the cut answer' })
      }
      if (!cutFailure) {
        for (const pending of held) yield pending
        // The harness saw the error chunk itself and the member already cools.
        if (lateFailure) return
        book.clear(member)
        // A member the caller marks as not stickable (a paid fallback route) is
        // not remembered: the next turn starts on the subscriptions again.
        if (input.sticky && sessionId && !background && input.stickable?.(member) !== false) input.sticky.remember(pool.id, sessionId, member.key)
        input.onEvent?.({ type: 'served', member })
        return
      }
    } catch (error) {
      if (signal?.aborted || (error && typeof error === 'object' && error.name === 'AbortError')) throw error
      const failure = failureOf(error)
      if (failure.code === 'ABORTED') throw error
      const eligible = shouldFailover(failure)
      const cooldownMs = eligible ? book.cool(member, failure) : 0
      attempts.push({ member, failure, cooldownMs })
      if (started && tracker && eligible) {
        cutFailure = failure
        cutFinish = { type: 'finish', reason: { kind: 'error', failure: harnessFailure(failure) } }
        input.onEvent?.({ type: 'late-failure', member, failure, cooldownMs })
      } else if (started && tracker) {
        // Output reached the harness and the failure is no failover (a
        // malformed request): it ends the call as a finish chunk, never as a
        // throw a caller could answer with a replay of the whole request.
        yield* tracker.release({ type: 'finish', reason: { kind: 'error', failure: harnessFailure(failure) } })
        return
      } else if (!started && failure.code === 'REFUSAL') {
        // A classifier refusal is about the request, not the member: only
        // another Claude member may answer it, never a different vendor. It
        // cools nothing, and with no Claude member left the turn ends with
        // the refusal as an error.
        const twin = isClaude(member) ? order.findIndex((other, at) => at > index && isClaude(other)) : -1
        if (twin < 0) {
          if (continuation && tracker) {
            // Text of an earlier attempt already reached the harness: end the
            // call with a finish chunk, as a malformed continuation does.
            yield* tracker.release({ type: 'finish', reason: { kind: 'error', failure: harnessFailure(failure) } })
            return
          }
          if (error instanceof MemberFailure) throw input.toError(failure, attempts)
          throw error
        }
        tracker?.rollback()
        input.onEvent?.({ type: 'failover', member, failure, cooldownMs, next: order[twin], ...(continuation ? { continued: true } : {}), ...(attemptUsage ? { used: attemptUsage } : {}) })
        index = twin - 1
        continue
      } else if (continuation && !started) {
        // Nothing of this attempt reached the harness; the next member tries
        // the same continuation. The continuation request is not the one the
        // caller made, so a member that refuses it (even as malformed) does
        // not end the call while another one may accept it.
        tracker?.rollback()
        const next = readyAfter(index)
        input.onEvent?.({ type: 'failover', member, failure, cooldownMs, ...(next ? { next } : {}), continued: true, ...(attemptUsage ? { used: attemptUsage } : {}) })
        continue
      } else if (started || !eligible) {
        if (error instanceof MemberFailure) throw input.toError(failure, attempts)
        throw error
      } else {
        tracker?.rollback()
        const next = order[index + 1]
        input.onEvent?.({ type: 'failover', member, failure, cooldownMs, ...(next ? { next } : {}), ...(attemptUsage ? { used: attemptUsage } : {}) })
      }
    } finally {
      signal?.removeEventListener?.('abort', relay)
      if (!finished) void Promise.resolve(iterator.return?.()).catch(() => {})
    }
    if (cutFailure && tracker) {
      // A cancelled call ends as cancelled, not with the cut or a continuation.
      signal?.throwIfAborted?.()
      const next = readyAfter(index)
      // The rescue policy is asked once per cut: a regeneration re-sends the
      // prompt like a continuation, so it obeys the same decision.
      /** @type {boolean|undefined} */
      let rescueOk
      const mayRescue = () => {
        if (rescueOk === undefined) rescueOk = Boolean(next) && rescueAllowed(input, tracker, member, /** @type {PoolMember} */ (next))
        return rescueOk
      }
      // A cut inside a tool call's JSON: the caller may close or regenerate the
      // call, and the step ends with it whole instead of losing it.
      if (typeof input.repair === 'function' && tracker.inToolCall) {
        let repaired
        try {
          repaired = await input.repair({ calls: tracker.pendingToolCalls(), member, ...(next ? { next } : {}), ...(signal ? { signal } : {}), mayRegenerate: mayRescue })
        } catch {
          repaired = undefined
        }
        signal?.throwIfAborted?.()
        if (repaired) {
          for (const out of tracker.repaired(repaired)) yield out
          input.onEvent?.({ type: 'repaired', member, failure: cutFailure })
          input.onEvent?.({ type: 'served', member })
          return
        }
      }
      if (tracker.toolCalls > 0 || (next && tracker.continuations < MAX_CONTINUATIONS && mayRescue())) {
        const cut = tracker.cut(/** @type {any[]} */ (input.messages))
        for (const out of cut.chunks) yield out
        if ('messages' in cut) {
          continuation = { messages: cut.messages, merge: cut.merge }
          // `started`: this member's output reached the harness before the cut.
          input.onEvent?.({ type: 'failover', member, failure: cutFailure, cooldownMs: book.remaining(member), next, continued: true, started: true, ...(attemptUsage ? { used: attemptUsage } : {}) })
          continue
        }
        // Complete tool calls end the step; the harness runs them and the
        // next step starts on a member that is not cooling. The cut member
        // served this call, so its usage and the pool count stay with it.
        input.onEvent?.({ type: 'salvaged', member, failure: cutFailure })
        input.onEvent?.({ type: 'served', member })
        return
      }
      // Nobody can go on: the harness sees the cut as it came. The member
      // still used quota for what it streamed.
      input.onEvent?.({ type: 'cut-ended', member, failure: cutFailure, started: true, ...(attemptUsage ? { used: attemptUsage } : {}) })
      yield* tracker.release(cutFinish)
      return
    }
  }
  // Output already reached the harness, so the call must not end in a thrown
  // error that a caller could answer with a replay of the whole request.
  if (continuation && cutFinish && tracker) {
    yield* tracker.release(cutFinish)
    return
  }
  const last = attempts[attempts.length - 1]
  throw input.toError(last.failure, attempts, { exhausted: true })
}

/**
 * The failure fields a finish chunk carries to the harness.
 * @param {PoolFailure} failure
 */
function harnessFailure(failure) {
  return {
    code: failure.code,
    message: failure.message || 'pool member failed',
    ...(failure.status ? { status: failure.status } : {}),
    ...(Number.isFinite(failure.retryAfterMs) && /** @type {number} */ (failure.retryAfterMs) > 0 ? { providerRetryAfterMs: failure.retryAfterMs } : {})
  }
}
