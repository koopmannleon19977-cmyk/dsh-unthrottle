/**
 * Optional push alerts when a route locks: a spent subscription plan window,
 * calls drawing from billed extra usage, an account-level block, a sign-in that
 * can no longer be refreshed, or a pool call no member could serve.
 *
 * Delivery is one ntfy-compatible HTTP POST (plain-text body, `Title`,
 * `Priority` and `Tags` headers, `Authorization: Bearer` when a token exists),
 * which a generic webhook accepts as well. The notifier is off unless a target
 * URL is configured (or `DSH_NTFY_URL` is set while the config leaves it
 * empty). It never throws into the request path, retries a failed POST at most
 * once and logs a failure once until the next success.
 *
 * Messages carry ids only: provider or pool id, model id, window name, reset
 * time and error code. Every value is checked against a plain-id pattern, so a
 * prompt, token, grant field, account id or e-mail address cannot slip in.
 */

import { OVERAGE_CLAIM } from './usage.js'

/** @typedef {'quota'|'overage'|'blocked'|'auth'|'pool-exhausted'|'meter-drift'} AlertType */

/** @type {readonly AlertType[]} */
export const ALERT_EVENTS = Object.freeze(['quota', 'overage', 'blocked', 'auth', 'pool-exhausted', 'meter-drift'])

/** What a drifted token class is called in an alert. */
const DRIFT_LABELS = Object.freeze({ cacheRead: 'cache reads', cacheWrite5m: '5m cache writes', cacheWrite1h: '1h cache writes', output: 'output' })

/** How long one POST may take before it counts as failed. */
export const ALERT_TIMEOUT_MS = 5_000

/** Default spacing between two alerts with the same (event, provider/pool) key. */
export const DEFAULT_MIN_INTERVAL_MINUTES = 30

const LOG_PREFIX = '[unthrottle]'

/** Letters, digits and `._:/-`; no spaces, no `@`, no quotes. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/

/** Long opaque strings look like tokens even when their characters are plain. */
const TOKEN_LIKE = /[A-Za-z0-9_-]{33,}/

/**
 * @typedef {{
 *   type: AlertType | string,
 *   provider?: string,
 *   account?: string,
 *   pool?: string,
 *   model?: string,
 *   window?: string,
 *   resetAt?: string | number,
 *   billingResetAt?: string | number,
 *   retryAfterMs?: number,
 *   reason?: string,
 *   code?: string,
 *   class?: string,
 *   from?: number,
 *   to?: number
 * }} AlertEvent
 *
 * @typedef {{ url?: string, token?: string, minIntervalMinutes?: number | string | null, events?: readonly string[] }} AlertConfig
 */

/**
 * A value that may appear in a message, or undefined.
 * @param {unknown} value
 */
function plainId(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!PLAIN_ID.test(text) || TOKEN_LIKE.test(text)) return undefined
  return text
}

/**
 * An ISO instant, or undefined.
 * @param {unknown} value
 */
function instant(value) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/**
 * Whether a URL host name is this machine.
 * @param {string} hostname
 */
function isLoopback(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/**
 * The delivery target of an alert config: the configured URL, else
 * `DSH_NTFY_URL` (with `DSH_NTFY_TOKEN`) while the config leaves it empty.
 * Undefined when nothing usable is set.
 *
 * @param {AlertConfig | undefined} config
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ url: string, tokenRef: string, envToken: string } | undefined}
 */
export function alertTarget(config, env = process.env) {
  const configured = typeof config?.url === 'string' ? config.url.trim() : ''
  const fromEnv = !configured
  const raw = configured || String(env?.DSH_NTFY_URL || '').trim()
  if (!raw) return undefined
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  const tokenRef = fromEnv ? '' : (typeof config?.token === 'string' ? config.token.trim() : '')
  const envToken = fromEnv ? String(env?.DSH_NTFY_TOKEN || '').trim() : ''
  // A bearer token never travels in clear text off this machine.
  if (parsed.protocol === 'http:' && (tokenRef || envToken) && !isLoopback(parsed.hostname)) return undefined
  return { url: raw, tokenRef, envToken }
}

/**
 * Why a set alert URL was refused, or undefined when it was not: today only
 * `insecure-http`, a bearer token over plain http to another machine.
 *
 * @param {AlertConfig | undefined} config
 * @param {Record<string, string|undefined>} [env]
 * @returns {'insecure-http' | undefined}
 */
export function alertRefusal(config, env = process.env) {
  if (alertTarget(config, env)) return undefined
  const configured = typeof config?.url === 'string' ? config.url.trim() : ''
  const raw = configured || String(env?.DSH_NTFY_URL || '').trim()
  const hasToken = configured
    ? Boolean(typeof config?.token === 'string' && config.token.trim())
    : Boolean(String(env?.DSH_NTFY_TOKEN || '').trim())
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' && hasToken && !isLoopback(parsed.hostname)) return 'insecure-http'
  } catch {
    // not a URL: off, as before
  }
  return undefined
}

/**
 * The message of one event, or undefined for an unknown event.
 *
 * @param {AlertEvent} event
 * @returns {{ key: string, title: string, body: string, priority: 'high'|'default', tags: string } | undefined}
 */
export function formatAlert(event) {
  const type = event?.type
  // A pinned account names itself, so two accounts of one provider neither
  // share a rate-limit key nor read alike; a slot is a plain id by construction.
  const account = plainId(event?.account)
  const provider = `${plainId(event?.provider) || 'unknown'}${account ? `@${account}` : ''}`
  const model = plainId(event?.model)
  const failure = plainId(event?.code)
  if (type === 'quota') {
    const window = plainId(event.window)
    const resetAt = instant(event.resetAt)
    const parts = [`${provider} plan window${window ? ` ${window}` : ''} is spent`]
    if (model) parts.push(`model ${model}`)
    parts.push(resetAt ? `resets ${resetAt}` : 'reset time unknown')
    return { key: `quota:${provider}`, title: `Unthrottle: ${provider} quota spent`, body: `${parts.join('; ')}.`, priority: 'default', tags: 'hourglass,unthrottle' }
  }
  if (type === 'overage') {
    const boundary = instant(event.billingResetAt)
    const parts = [`${provider} plan is spent; calls now draw from billed extra usage`]
    if (model) parts.push(`model ${model}`)
    parts.push(boundary ? `billed until the boundary at ${boundary}` : 'billing boundary unknown')
    return { key: `overage:${provider}`, title: `Unthrottle: ${provider} extra usage`, body: `${parts.join('; ')}.`, priority: 'high', tags: 'money_with_wings,unthrottle' }
  }
  if (type === 'blocked') {
    const reason = plainId(event.reason)
    return {
      key: `blocked:${provider}`,
      title: `Unthrottle: ${provider} blocked`,
      body: `${provider} route is disabled after an account-level block${reason ? ` (${reason})` : ''}; sign in again once the provider lifted it.`,
      priority: 'high',
      tags: 'no_entry,unthrottle'
    }
  }
  if (type === 'auth') {
    return {
      key: `auth:${provider}`,
      title: `Unthrottle: ${provider} sign-in needed`,
      body: `${provider} refresh failed${failure ? ` (${failure})` : ''}; sign in again to restore the route.`,
      priority: 'high',
      tags: 'key,unthrottle'
    }
  }
  if (type === 'meter-drift') {
    const window = plainId(event.window)
    const name = typeof event.class === 'string' && Object.hasOwn(DRIFT_LABELS, event.class) ? event.class : undefined
    const from = Number(event.from)
    const to = Number(event.to)
    if (!window || !name || !Number.isFinite(from) || !Number.isFinite(to)) return undefined
    const label = DRIFT_LABELS[/** @type {keyof typeof DRIFT_LABELS} */ (name)]
    return {
      key: `meter-drift:${provider}:${window}:${name}`,
      title: `Unthrottle: ${provider} plan weights changed`,
      body: `${provider} plan window ${window} now weighs ${label} at ${to.toFixed(2)}x their list price instead of ${from.toFixed(2)}x.`,
      priority: 'default',
      tags: 'chart_with_upwards_trend,unthrottle'
    }
  }
  if (type === 'pool-exhausted') {
    const pool = plainId(event.pool) || 'unknown'
    return {
      key: `pool-exhausted:${pool}`,
      title: `Unthrottle: pool/${pool} exhausted`,
      body: `No member of pool/${pool} could serve the request${failure ? ` (${failure})` : ''}.`,
      priority: 'high',
      tags: 'warning,unthrottle'
    }
  }
  return undefined
}

/**
 * One `overage` alert per billing boundary. Plan headers arrive on every
 * successful call, so the same "the plan is spent" reading would otherwise be
 * announced again for every turn. Only a reading that names a different
 * extra-usage boundary counts as news; a reading without a boundary is
 * announced once and stays quiet until one appears.
 *
 * The key is the reading's provider key: a plain provider id for the active
 * account, `provider@slot` for a pinned one, so two accounts of one provider
 * each announce their own boundary.
 *
 * @returns {{ event: (key: string, usage?: { claim?: string, billingResetAt?: string, account?: string }) =>
 *   ({ type: 'overage', provider: string, account?: string, billingResetAt?: string } | undefined) }}
 */
export function createOverageGate() {
  /** @type {Map<string, string>} */
  const announced = new Map()
  return {
    event(key, usage) {
      if (typeof key !== 'string' || !key || !usage || usage.claim !== OVERAGE_CLAIM) return undefined
      const boundary = typeof usage.billingResetAt === 'string' ? usage.billingResetAt : ''
      if (announced.has(key) && announced.get(key) === boundary) return undefined
      announced.set(key, boundary)
      const at = key.indexOf('@')
      const provider = at === -1 ? key : key.slice(0, at)
      const account = at === -1 ? undefined : key.slice(at + 1)
      return {
        type: 'overage',
        provider,
        ...(account ? { account } : {}),
        ...(boundary ? { billingResetAt: boundary } : {})
      }
    }
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function failureCode(error) {
  if (error && typeof error === 'object') {
    const name = /** @type {{ name?: unknown }} */ (error).name
    if (name === 'TimeoutError' || name === 'AbortError') return 'timeout'
  }
  return 'network'
}

/**
 * @param {{
 *   config?: AlertConfig,
 *   env?: Record<string, string|undefined>,
 *   resolveToken?: (ref: string) => Promise<string|undefined>,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   log?: (message: string) => void,
 *   timeoutMs?: number
 * }} [options]
 */
export function createNotifier(options = {}) {
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const target = alertTarget(config, options.env || process.env)
  const fetchImpl = options.fetchImpl || fetch
  const now = options.now || Date.now
  const log = options.log || (() => {})
  const timeoutMs = options.timeoutMs ?? ALERT_TIMEOUT_MS
  // Only a number or a numeric string counts; Number(null) and Number('') are 0
  // and would switch the rate limit off.
  const rawMinutes = config.minIntervalMinutes
  const minutes = typeof rawMinutes === 'number' || (typeof rawMinutes === 'string' && rawMinutes.trim() !== '')
    ? Number(rawMinutes)
    : Number.NaN
  const intervalMs = (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_MIN_INTERVAL_MINUTES) * 60_000
  const events = new Set(Array.isArray(config.events) ? config.events : ALERT_EVENTS)
  const refused = target ? undefined : alertRefusal(config, options.env || process.env)
  if (refused) log('alerts off: an http URL with a token is refused unless it is loopback; use https')
  let host = ''
  if (target) {
    try {
      host = new URL(target.url).host
    } catch {
      host = ''
    }
  }
  /** @type {Map<string, number>} */
  const lastByKey = new Map()
  /** @type {number|undefined} */
  let lastSentAt
  /** @type {string|undefined} */
  let lastError
  /** @type {string|undefined} the failure already in the log */
  let loggedError
  /** @type {Set<Promise<void>>} */
  const pending = new Set()

  /** @returns {Promise<string>} */
  async function token() {
    if (!target) return ''
    if (target.envToken) return target.envToken
    if (!target.tokenRef || typeof options.resolveToken !== 'function') return ''
    try {
      const value = await options.resolveToken(target.tokenRef)
      return typeof value === 'string' ? value.trim() : ''
    } catch {
      return ''
    }
  }

  /**
   * One POST; resolves to an error code or undefined on success.
   * @param {Record<string, string>} headers
   * @param {string} body
   * @returns {Promise<{ error?: string, retry: boolean }>}
   */
  async function post(headers, body) {
    try {
      const response = await fetchImpl(/** @type {string} */ (target?.url), {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs)
      })
      try {
        await response.body?.cancel?.()
      } catch {
        // the status is all that matters
      }
      if (response.ok) return { retry: false }
      return { error: `http-${response.status}`, retry: response.status >= 500 || response.status === 429 }
    } catch (error) {
      return { error: failureCode(error), retry: true }
    }
  }

  /** @param {NonNullable<ReturnType<typeof formatAlert>>} alert */
  async function deliver(alert) {
    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': 'text/plain; charset=utf-8',
      Title: alert.title,
      Priority: alert.priority,
      Tags: alert.tags
    }
    const secret = await token()
    if (secret) headers.Authorization = `Bearer ${secret}`
    let outcome = await post(headers, alert.body)
    if (outcome.error && outcome.retry) outcome = await post(headers, alert.body)
    if (!outcome.error) {
      lastSentAt = now()
      lastError = undefined
      loggedError = undefined
      return
    }
    lastError = outcome.error
    if (loggedError !== outcome.error) {
      loggedError = outcome.error
      log(`${LOG_PREFIX} alert delivery to ${host || 'the alert target'} failed: ${outcome.error}`)
    }
  }

  return {
    enabled: Boolean(target),
    /**
     * Send one event unless it is off, unknown or inside its rate limit.
     * Never rejects.
     * @param {AlertEvent} event
     * @returns {Promise<void>}
     */
    notify(event) {
      try {
        if (!target || !event || !events.has(String(event.type))) return Promise.resolve()
        const alert = formatAlert(event)
        if (!alert) return Promise.resolve()
        const at = now()
        const previous = lastByKey.get(alert.key)
        if (previous !== undefined && at - previous < intervalMs) return Promise.resolve()
        lastByKey.set(alert.key, at)
        const running = deliver(alert).catch(() => {}).finally(() => pending.delete(running))
        pending.add(running)
        return running
      } catch {
        return Promise.resolve()
      }
    },
    /** Wait for every delivery in flight (tests, shutdown). */
    async idle() {
      await Promise.all([...pending])
    },
    /** What the cockpit may show: the target host, never its path, query or token. */
    status() {
      if (!target) return refused ? { enabled: false, reason: refused } : { enabled: false }
      return {
        enabled: true,
        host,
        ...(lastSentAt !== undefined ? { lastSentAt: new Date(lastSentAt).toISOString() } : {}),
        ...(lastError ? { lastError } : {})
      }
    }
  }
}
