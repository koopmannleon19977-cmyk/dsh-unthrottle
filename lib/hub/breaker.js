/**
 * Windowed failure health per route.
 *
 * The pool's `failureRate` signal used to count from process start, so an
 * outage that ended hours ago kept a healthy member ranked as unreliable. This
 * book keeps only the last `windowMs` of readings, bounded to `maxSamples`, and
 * reports a rate only once at least four readings fall inside the window: one
 * failure is not a failure rate.
 *
 * The module is transport-agnostic and clock-injectable; `index.js` feeds it
 * from the same turn ledger that already classifies a turn's route and failed
 * members, and hands `failureRate` to the pool as a routing signal.
 */

const MINUTE = 60_000

/** Default window: the last 15 minutes of model calls per route. */
export const HEALTH_WINDOW_MS = 15 * MINUTE
/** Default cap of remembered readings per route. */
export const MAX_HEALTH_SAMPLES = 50
/** Fewer readings inside the window than this yield no rate. */
export const MIN_HEALTH_SAMPLES = 4

/**
 * @typedef {{ at: number, ok: boolean }} HealthSample
 * @typedef {{ record: (key: string, ok: boolean) => void, failureRate: (key: string) => number|undefined }} Health
 */

/**
 * Create the windowed health book.
 *
 * @param {{ windowMs?: number, maxSamples?: number, now?: () => number }} [options]
 * @returns {Health}
 */
export function createHealth({ windowMs = HEALTH_WINDOW_MS, maxSamples = MAX_HEALTH_SAMPLES, now = Date.now } = {}) {
  /** @type {Map<string, HealthSample[]>} */
  const samples = new Map()

  /**
   * Drop readings older than the window; delete the entry when nothing is left.
   * @param {string} key
   * @returns {HealthSample[]|undefined}
   */
  const prune = (key) => {
    const list = samples.get(key)
    if (!list) return undefined
    const kept = list.filter(sample => now() - sample.at < windowMs)
    if (kept.length === list.length) return list
    if (kept.length === 0) {
      samples.delete(key)
      return undefined
    }
    samples.set(key, kept)
    return kept
  }

  return {
    /**
     * One finished call. A write failure or an abort still counts as a
     * failure, exactly as `turn.ok` reports it.
     * @param {string} key
     * @param {boolean} ok
     */
    record(key, ok) {
      if (typeof key !== 'string' || !key) return
      const list = samples.get(key) || []
      list.push({ at: now(), ok: ok === true })
      if (list.length > maxSamples) list.splice(0, list.length - maxSamples)
      samples.set(key, list)
    },

    /**
     * The share of failures inside the window, or `undefined` while fewer than
     * `MIN_HEALTH_SAMPLES` readings are in it.
     * @param {string} key
     * @returns {number|undefined}
     */
    failureRate(key) {
      if (typeof key !== 'string' || !key) return undefined
      const list = prune(key)
      if (!list || list.length < MIN_HEALTH_SAMPLES) return undefined
      let failed = 0
      for (const sample of list) if (!sample.ok) failed += 1
      return failed / list.length
    }
  }
}
