/**
 * The rate-limit windows a Claude plan reports, as one table.
 *
 * A window has an id (the `anthropic-ratelimit-unified-<id>-*` header family), a
 * length, and a scope: the whole account, or one model family. Fable answers
 * with a third window, `7d_oi`, that only Fable calls draw from. Everything that
 * needs a window's length, label or reach reads this table instead of naming
 * windows. Account windows stay in a reading's `windows`; a model-scoped window
 * is a band in `bands`, so no account-wide loop ever sees it.
 */

import { familyOf } from './status-feed.js'

const HOUR = 60 * 60 * 1000

/**
 * @typedef {{ id: string, lengthMs: number, span: string, scope: string }} WindowSpec
 * @typedef {{ window: string, utilization: number, scope: string, resetAt?: string, status?: string }} Band
 */

/** The scope of a window that every model draws from. */
export const ACCOUNT_SCOPE = 'account'

/** @type {readonly WindowSpec[]} */
export const WINDOW_TABLE = Object.freeze([
  { id: '5h', lengthMs: 5 * HOUR, span: '5h', scope: ACCOUNT_SCOPE },
  { id: '7d', lengthMs: 168 * HOUR, span: '7d', scope: ACCOUNT_SCOPE },
  { id: '7d_oi', lengthMs: 168 * HOUR, span: '7d', scope: 'fable' }
])

/** Length of a window nobody told us about: the shortest one. */
const DEFAULT_LENGTH_MS = WINDOW_TABLE[0].lengthMs

/** @param {string} id */
const specOf = id => WINDOW_TABLE.find(spec => spec.id === id)

/** @param {string} id @returns {number} */
export function windowLengthMs(id) {
  return specOf(id)?.lengthMs ?? DEFAULT_LENGTH_MS
}

/**
 * Whose calls a window counts: the family the response's `usage-scope` header
 * names, else the table's, else the family the id itself names (`7d_sonnet`),
 * else the whole account. A header that names no family ("account") does not
 * override the table: `7d_oi` shows up on Fable responses only (measured).
 *
 * @param {string} id
 * @param {string|undefined} [scopeHeader]
 * @returns {string}
 */
export function windowScope(id, scopeHeader) {
  return familyOf(scopeHeader) ?? specOf(id)?.scope ?? familyOf(id) ?? ACCOUNT_SCOPE
}

/** Does a band count for a call to this model? @param {string} scope @param {string|undefined} model */
export function scopeCovers(scope, model) {
  return typeof model === 'string' && model.toLowerCase().includes(scope)
}

/** A band's display name, e.g. `Fable 7d`. @param {{ window: string, scope: string }} band */
export function bandLabel(band) {
  const family = band.scope.charAt(0).toUpperCase() + band.scope.slice(1)
  return `${family} ${specOf(band.window)?.span ?? band.window}`
}

/** @param {Band} band @param {number} now */
const holds = (band, now) => !(Date.parse(band.resetAt ?? '') <= now)

/**
 * The last readings of the bands the new response did not repeat, and whose
 * reset has not passed. A call to another model leaves its band out, yet the
 * band still holds until its own reset.
 *
 * @param {{ bands?: Band[] }|undefined} previous
 * @param {{ bands?: Band[] }} usage
 * @param {number} now
 * @returns {Band[]}
 */
export function mergeBands(previous, usage, now) {
  const fresh = usage.bands ?? []
  const kept = (previous?.bands ?? []).filter(band => !fresh.some(entry => entry.window === band.window) && holds(band, now))
  return [...fresh, ...kept]
}

/** Drop the bands that reset. @param {ReadonlyArray<Band>|undefined} bands @param {number} now */
export function liveBands(bands, now) {
  return (bands ?? []).filter(band => holds(band, now))
}

/**
 * The fullest band that covers this model and has not reset. A band whose own
 * status is not allowed counts as spent.
 *
 * @param {{ bands?: Band[] }} reading
 * @param {string|undefined} model
 * @param {number} now
 * @returns {number|undefined}
 */
export function bandUtilization(reading, model, now) {
  let level
  for (const band of liveBands(reading.bands, now)) {
    if (!scopeCovers(band.scope, model)) continue
    const value = band.status && band.status !== 'allowed' && band.status !== 'allowed_warning' ? 1 : band.utilization
    if (level === undefined || value > level) level = value
  }
  return level
}
