/**
 * The Claude plan's usage windows, read from the `anthropic-ratelimit-unified-*`
 * response headers.
 *
 * A subscription answers every successful Messages call with these headers, so a
 * single one-token request reports the state of the five-hour and seven-day
 * windows, which is what `node bin/login.mjs usage` prints. The adapter also
 * consumes them for its log warning (lib/adapter.js `rateLimitWarning`); this
 * module is the machine-readable form for the CLI.
 */

import { ACCOUNT_SCOPE, bandLabel, bandUtilization, windowLengthMs, windowScope } from './windows.js'

/** @type {string} */
export const PLAN_HEADER_PREFIX = 'anthropic-ratelimit-unified-'

/**
 * @typedef {{ window: string, utilization: number }} PlanWindow
 * @typedef {import('./windows.js').Band} Band
 * @typedef {{ status?: string, windows: PlanWindow[], bands?: Band[], resetAt: string|undefined,
 *   claim?: string, billingResetAt?: string, fallbackPercentage?: number,
 *   overageStatus?: string, overageReason?: string, raw: Record<string, string> }} PlanUsage
 */

/**
 * The `representative-claim` value that means the plan windows are spent and
 * calls draw from extra usage. Its `reset` header is then the billing boundary,
 * not the moment the plan window frees up (CLIProxyAPI #6465, #7197).
 */
export const OVERAGE_CLAIM = 'overage'

/**
 * Read the plan headers of one response. Header names differ by plan state, so
 * every `*-utilization` value is collected and the overall `status` is kept.
 *
 * @param {Record<string, string> | Headers | undefined} headers
 * @returns {PlanUsage}
 */
export function parsePlanUsage(headers) {
  /** @type {Record<string, string>} */
  const raw = {}
  if (headers && typeof headers.forEach === 'function') {
    headers.forEach((value, name) => { raw[String(name).toLowerCase()] = String(value) })
  } else if (headers && typeof headers === 'object') {
    for (const [name, value] of Object.entries(headers)) raw[name.toLowerCase()] = String(value)
  }
  /** @type {PlanWindow[]} */
  const windows = []
  /** @type {Band[]} */
  const bands = []
  for (const [name, value] of Object.entries(raw)) {
    if (!name.startsWith(PLAN_HEADER_PREFIX) || !name.endsWith('-utilization')) continue
    const utilization = Number(value)
    if (!Number.isFinite(utilization)) continue
    const window = name.slice(PLAN_HEADER_PREFIX.length, -'-utilization'.length) || 'plan'
    const scope = windowScope(window, raw[PLAN_HEADER_PREFIX + window + '-usage-scope'])
    if (scope === ACCOUNT_SCOPE) windows.push({ window, utilization })
    else bands.push(bandOf(raw, window, scope, utilization))
  }
  windows.sort((a, b) => b.utilization - a.utilization)
  bands.sort((a, b) => b.utilization - a.utilization)
  // xAI and the ChatGPT plan describe their window with standard rate-limit
  // headers instead of Claude's unified set; use them only as a fallback.
  let genericReset
  let genericWindow = false
  if (!windows.length) {
    for (const suffix of ['requests', 'tokens']) {
      const limit = Number(raw[`x-ratelimit-limit-${suffix}`] ?? raw[`ratelimit-limit-${suffix}`] ?? raw['x-ratelimit-limit'] ?? raw['ratelimit-limit'])
      const remaining = Number(raw[`x-ratelimit-remaining-${suffix}`] ?? raw[`ratelimit-remaining-${suffix}`] ?? raw['x-ratelimit-remaining'] ?? raw['ratelimit-remaining'])
      if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
        windows.push({ window: suffix, utilization: Math.min(1, Math.max(0, (limit - remaining) / limit)) })
        genericWindow = true
        genericReset = raw[`x-ratelimit-reset-${suffix}`] ?? raw[`ratelimit-reset-${suffix}`] ?? raw['x-ratelimit-reset'] ?? raw['ratelimit-reset'] ?? genericReset
        break
      }
    }
    windows.sort((a, b) => b.utilization - a.utilization)
  }
  const resetRaw = raw[`${PLAN_HEADER_PREFIX}reset`]
  const resetSeconds = resetRaw === undefined || resetRaw === '' ? Number.NaN : Number(resetRaw)
  const reset = Number.isFinite(resetSeconds)
    ? new Date(resetSeconds * 1000).toISOString()
    : instantFromHeader(genericReset)
  const claim = raw[`${PLAN_HEADER_PREFIX}representative-claim`] || undefined
  const overage = claim === OVERAGE_CLAIM
  const fallbackRaw = raw[`${PLAN_HEADER_PREFIX}fallback-percentage`]
  const fallback = fallbackRaw === undefined || fallbackRaw === '' ? Number.NaN : Number(fallbackRaw)
  return {
    ...(raw[`${PLAN_HEADER_PREFIX}status`] ? { status: raw[`${PLAN_HEADER_PREFIX}status`] } : {}),
    windows,
    ...(bands.length ? { bands } : {}),
    // On the overage claim the reset is when extra usage is billed, never when
    // the plan frees up, so it must not read as "back at".
    resetAt: overage ? undefined : reset,
    ...(claim ? { claim } : {}),
    ...(overage && reset ? { billingResetAt: reset } : {}),
    ...(Number.isFinite(fallback) ? { fallbackPercentage: fallback } : {}),
    ...(raw[`${PLAN_HEADER_PREFIX}overage-status`] ? { overageStatus: raw[`${PLAN_HEADER_PREFIX}overage-status`] } : {}),
    ...(raw[`${PLAN_HEADER_PREFIX}overage-reason`] ? { overageReason: raw[`${PLAN_HEADER_PREFIX}overage-reason`] } : {}),
    ...(genericWindow ? { source: 'rate-limit' } : {}),
    raw
  }
}

/**
 * One model-scoped window of a response. Its own reset header ends it; without
 * one it holds for a full window length, the longest it can last.
 *
 * @param {Record<string, string>} raw
 * @param {string} window
 * @param {string} scope
 * @param {number} utilization
 * @returns {Band}
 */
function bandOf(raw, window, scope, utilization) {
  const prefix = PLAN_HEADER_PREFIX + window + '-'
  const resetAt = instantFromHeader(raw[prefix + 'reset']) ?? new Date(Date.now() + windowLengthMs(window)).toISOString()
  const status = raw[prefix + 'status']
  const atLimit = String(raw[prefix + 'at-limit']).trim().toLowerCase() === 'true'
  return { window, utilization: atLimit ? 1 : utilization, scope, resetAt, ...(status ? { status } : {}) }
}

/**
 * Parse a rate-limit reset header: epoch seconds, seconds from now, or a
 * duration such as `1m30s` / `500ms`.
 * @param {unknown} raw
 * @returns {string|undefined}
 */
function instantFromHeader(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const text = String(raw).trim()
  if (/^\d+(\.\d+)?$/.test(text)) {
    const value = Number(text)
    const ms = value > 1e9 ? value * 1000 : Date.now() + value * 1000
    return new Date(ms).toISOString()
  }
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)]
  if (!parts.length) return undefined
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }
  const total = parts.reduce((sum, part) => sum + Number(part[1]) * unit[part[2]], 0)
  return new Date(Date.now() + total).toISOString()
}

/** How long an overage reading counts before the pool tries the plan again. */
export const OVERAGE_READING_TTL_MS = 60 * 60 * 1000

/**
 * The fullest plan window of a remembered reading, for pool ordering: 1 for a
 * spent or rejected plan, undefined when the reading says nothing about now.
 * An overage reading carries no plan reset, so it expires at its billing
 * boundary or after an hour; otherwise a member kept at the back would never
 * be asked again and never refresh its reading.
 *
 * @param {{ status?: string, claim?: string, source?: string, windows?: PlanWindow[], bands?: Band[], resetAt?: string, billingResetAt?: string, at?: number } | undefined} seen
 * @param {number} [now]
 * @param {string} [model] the model of the member asking; a model-scoped band counts only for it
 * @returns {number | undefined}
 */
export function planUtilizationOf(seen, now = Date.now(), model) {
  if (!seen) return undefined
  // A standard rate-limit window is a per-minute budget, not the plan share.
  if (seen.source === 'rate-limit') return undefined
  const band = bandUtilization(seen, model, now)
  const account = accountUtilizationOf(seen, now)
  return band === undefined ? account : Math.max(band, account ?? 0)
}

/**
 * The fullest account-wide window of a reading, 1 when the plan is spent.
 * @param {NonNullable<Parameters<typeof planUtilizationOf>[0]>} seen
 * @param {number} now
 * @returns {number | undefined}
 */
function accountUtilizationOf(seen, now) {
  const resetAt = typeof seen.resetAt === 'string' ? Date.parse(seen.resetAt) : NaN
  if (Number.isFinite(resetAt) && resetAt <= now) return undefined
  if (seen.claim === OVERAGE_CLAIM) {
    const billing = typeof seen.billingResetAt === 'string' ? Date.parse(seen.billingResetAt) : NaN
    if (Number.isFinite(billing) && billing <= now) return undefined
    if (Number.isFinite(seen.at) && now - Number(seen.at) >= OVERAGE_READING_TTL_MS) return undefined
    return 1
  }
  if (seen.status && seen.status !== 'allowed' && seen.status !== 'allowed_warning') return 1
  return seen.windows?.[0]?.utilization
}

/**
 * Human-readable lines for the CLI. Empty when the response carried no plan
 * headers at all, which is what the OAuth identity gate and plain API keys do.
 *
 * @param {PlanUsage} usage
 * @returns {string[]}
 */
export function formatPlanUsage(usage) {
  if (!usage || (usage.windows.length === 0 && !usage.bands?.length && !usage.status && !usage.resetAt && !usage.claim && !usage.overageStatus && !usage.overageReason)) {
    return ['no plan headers on this response (identity gate, API key route, or unsupported endpoint)']
  }
  const lines = []
  if (usage.status) lines.push(`plan status: ${usage.status}`)
  if (usage.claim) lines.push(`binding:     ${usage.claim}${usage.claim === OVERAGE_CLAIM ? ' (plan spent, drawing from extra usage)' : ''}`)
  for (const { window, utilization } of usage.windows) {
    lines.push(`${window.padEnd(10)} ${String(Math.round(utilization * 100)).padStart(3)} % used`)
  }
  for (const band of usage.bands ?? []) {
    // The raw usage-scope value is printed on purpose: its wording is not yet
    // measured, and the next live call shows it here.
    const scope = usage.raw?.[`${PLAN_HEADER_PREFIX}${band.window}-usage-scope`]
    const tail = [bandLabel(band), scope ? `usage-scope ${scope}` : undefined].filter(Boolean).join(', ')
    lines.push(`${band.window.padEnd(10)} ${String(Math.round(band.utilization * 100)).padStart(3)} % used (${tail})`)
  }
  if (usage.resetAt) lines.push(`resets:      ${usage.resetAt}`)
  if (usage.billingResetAt) lines.push(`billing:     ${usage.billingResetAt} (extra-usage boundary, not a plan reset)`)
  if (usage.fallbackPercentage !== undefined) lines.push(`fallback:    ${usage.fallbackPercentage}`)
  if (usage.overageStatus || usage.overageReason) {
    lines.push(`overage:     ${[usage.overageStatus, usage.overageReason].filter(Boolean).join(' / ')}`)
  }
  return lines
}

/** Readings a tracker keeps per provider, and the fewest a forecast may fit. */
export const FORECAST_HISTORY_LIMIT = 12
export const FORECAST_MIN_SPAN_MS = 2 * 60 * 1000

/**
 * @typedef {{ at: number, window: string, utilization: number, resetAt?: string }} UsageReading
 */

/**
 * Project when the fullest plan window will be full, from a provider's recent
 * readings. Only readings of the latest window date; a drop in utilization
 * starts a new series, because that drop is a session-window reset rather than
 * slower spending. A projection that lands after the window resets never
 * happens and yields nothing.
 *
 * @param {ReadonlyArray<UsageReading> | undefined} history oldest reading first
 * @param {number} [now] anchor of the projection, defaults to the current time
 * @returns {{ window: string, fullAt: string, minutes: number } | undefined}
 */
export function forecastFull(history, now = Date.now()) {
  const points = (Array.isArray(history) ? history : [])
    .filter(entry => entry && typeof entry.window === 'string' && Number.isFinite(entry.at) && Number.isFinite(entry.utilization))
    .sort((a, b) => a.at - b.at)
  if (points.length < 2) return undefined
  const latest = points[points.length - 1]
  const sameWindow = points.filter(entry => entry.window === latest.window)
  let start = 0
  for (let index = 1; index < sameWindow.length; index += 1) {
    if (sameWindow[index].utilization < sameWindow[index - 1].utilization) start = index
  }
  const series = sameWindow.slice(start)
  if (series.length < 2) return undefined
  const first = series[0]
  const last = series[series.length - 1]
  if (last.at - first.at < FORECAST_MIN_SPAN_MS) return undefined
  const count = series.length
  let sumX = 0
  let sumY = 0
  let sumXY = 0
  let sumXX = 0
  for (const entry of series) {
    const x = entry.at - first.at
    sumX += x
    sumY += entry.utilization
    sumXY += x * entry.utilization
    sumXX += x * x
  }
  const denominator = count * sumXX - sumX * sumX
  if (!(denominator > 0)) return undefined
  const slope = (count * sumXY - sumX * sumY) / denominator
  if (!(slope > 0)) return undefined
  if (last.utilization >= 1) return undefined
  const minutes = (1 - last.utilization) / slope / 60000
  const fullAt = now + minutes * 60000
  const resetAt = typeof last.resetAt === 'string' ? Date.parse(last.resetAt) : NaN
  if (Number.isFinite(resetAt) && fullAt >= resetAt) return undefined
  return { window: last.window, fullAt: new Date(fullAt).toISOString(), minutes: Math.round(minutes) }
}
