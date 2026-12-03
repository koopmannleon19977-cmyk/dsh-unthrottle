/**
 * What one percent of a plan window is worth, learned from the plan's own
 * answers.
 *
 * A subscription reports how full each window is (`anthropic-ratelimit-unified-*`
 * headers, two decimals), never what a call cost. Between two readings of the
 * same account the window grows by the calls that finished in between; their
 * list-price value is known (lib/cockpit/prices.js). Summing both over many
 * intervals gives a ratio estimator: list-price dollars per percent of the
 * window. The rounding of single readings averages out, and intervals that
 * cannot be attributed are skipped:
 *
 * - a drop of the window (a reset) or a gap of more than 15 minutes, which
 *   likely holds use from another client on the same account;
 * - growth without any cost of this process in between (outside use);
 * - per-minute rate-limit budgets (xAI, ChatGPT) and overage readings, which say
 *   nothing about the plan share.
 *
 * It assumes the plan weighs calls roughly by their list price; a plan that
 * meters models differently shows up as a rate that moves when the model mix
 * does. Only counts and dollars are kept, in $DSH_HOME/unthrottle-plan-rates.json,
 * so a restart keeps what was learned; intervals older than 14 days are dropped
 * because a plan's limits change.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from './vendor/dsh-atomic-write.js'

/** @param {string} [home] */
export function planRatePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-plan-rates.json')
}

/** Intervals kept per account and window. */
export const INTERVALS_KEPT = 400
/** A longer gap between two readings likely holds use from another client. */
export const MAX_GAP_MS = 15 * 60 * 1000
/** Window share (0..1) that must have been observed before a rate is offered. */
export const MIN_OBSERVED = 0.03
/** Attributed intervals needed before a rate is offered. */
export const MIN_INTERVALS = 5
/** A window that shrinks by more than this was reset. */
export const RESET_DROP = 0.005
/** Recent call values kept per account for the "calls left" estimate. */
export const RECENT_CALLS = 20
/** Older intervals may describe a plan whose limits have changed since. */
export const INTERVAL_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,40}(@[a-z0-9][a-z0-9-]{0,23})?$/
const WINDOW = /^[a-z0-9_-]{1,24}$/
const FLUSH_LOCK_WAIT_MS = 500

/**
 * @typedef {[at: number, share: number, usd: number]} Interval
 * @typedef {{ window: string, utilization: number }} PlanWindow
 * @typedef {{ windows?: readonly PlanWindow[], at?: number, claim?: string, source?: string }} Reading
 * @typedef {{ window: string, learning: boolean, intervals: number, observed: number, usdPerPercent?: number, leftUsd?: number, callsLeft?: number }} WindowRate
 */

/** @param {unknown} value */
const positive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0

/**
 * @param {unknown} entry
 * @returns {entry is Interval}
 */
function validInterval(entry) {
  return Array.isArray(entry) && entry.length === 3 &&
    entry.every(value => typeof value === 'number' && Number.isFinite(value)) &&
    entry[0] > 0 && entry[1] >= 0 && entry[1] <= 1 && entry[2] > 0
}

/**
 * Merge two interval lists: one entry per reading time, oldest first, the
 * newest `INTERVALS_KEPT` that are not too old.
 * @param {readonly Interval[]} a
 * @param {readonly Interval[]} b
 * @param {number} now
 * @returns {Interval[]}
 */
function mergeIntervals(a, b, now) {
  /** @type {Map<number, Interval>} */
  const byAt = new Map()
  for (const entry of [...a, ...b]) if (validInterval(entry)) byAt.set(entry[0], entry)
  return [...byAt.values()]
    .filter(entry => now - entry[0] <= INTERVAL_MAX_AGE_MS)
    .sort((x, y) => x[0] - y[0])
    .slice(-INTERVALS_KEPT)
}

/** A plan kept back gets no new readings; an older reading no longer parks it. */
export const PARK_MAX_MS = 30 * 60 * 1000

/**
 * The fewest calls of the recent size left in any window of a reading, for the
 * pool. Nothing when the reading says nothing about now (`usable` false: reset
 * passed, overage, a per-minute budget) or is older than `PARK_MAX_MS`, so the
 * next call refreshes it.
 * @param {{ at?: number } | undefined} reading
 * @param {boolean} usable
 * @param {ReadonlyArray<{ callsLeft?: number }>} rates
 * @param {number} now
 * @returns {number|undefined}
 */
export function callsLeftOf(reading, usable, rates, now) {
  if (!usable || !reading || !Number.isFinite(reading.at) || now - /** @type {number} */ (reading.at) > PARK_MAX_MS) return undefined
  const left = rates.map(rate => rate.callsLeft).filter(value => Number.isInteger(value))
  return left.length ? Math.min(.../** @type {number[]} */ (left)) : undefined
}

/**
 * @param {{ path?: string, now?: () => number, writeDelayMs?: number }} [options]
 */
export function createPlanRateLearner(options = {}) {
  const path = options.path
  const now = options.now || Date.now
  /** @type {Map<string, { last?: { at: number, windows: Map<string, number> }, pendingUsd: number, recent: number[], lastCostAt: number, unpriced: boolean }>} */
  const accounts = new Map()
  /** @type {Map<string, Interval[]>} intervals by `account|window` */
  let intervals = new Map()
  /** @type {Map<string, Interval[]>} this process's intervals since the last write */
  let pending = new Map()
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer

  /** @param {string} account */
  const stateOf = (account) => {
    let state = accounts.get(account)
    if (!state) {
      state = { pendingUsd: 0, recent: [], lastCostAt: 0, unpriced: false }
      accounts.set(account, state)
    }
    return state
  }

  /** @returns {Promise<Map<string, Interval[]>>} */
  async function readFileIntervals() {
    if (!path) return new Map()
    try {
      const raw = JSON.parse(await readFile(path, 'utf8'))
      if (!raw || raw.version !== 1 || !raw.intervals || typeof raw.intervals !== 'object') return new Map()
      /** @type {Map<string, Interval[]>} */
      const out = new Map()
      for (const [key, list] of Object.entries(raw.intervals)) {
        const [account, window, extra] = key.split('|')
        if (extra !== undefined || !ACCOUNT.test(account || '') || !WINDOW.test(window || '') || !Array.isArray(list)) continue
        out.set(key, list.filter(validInterval))
      }
      return out
    } catch {
      return new Map()
    }
  }

  /** @param {Map<string, Interval[]>} into @param {Map<string, Interval[]>} from */
  const mergeInto = (into, from) => {
    const at = now()
    for (const [key, list] of from) into.set(key, mergeIntervals(into.get(key) || [], list, at))
  }

  const schedule = () => {
    if (!path || timer) return
    /** @type {any} */
    const handle = setTimeout(() => { void flush() }, options.writeDelayMs ?? 10_000)
    handle.unref?.()
    timer = handle
  }

  /** Reads the file and keeps what this process learned before it arrived. */
  async function load() {
    const next = await readFileIntervals()
    mergeInto(next, intervals)
    intervals = next
  }

  /**
   * Adds this process's new intervals to the file as it is now, under the
   * shared writer lock; a failed attempt keeps them for the next flush.
   */
  async function flush() {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!path || pending.size === 0) return
    const delta = pending
    pending = new Map()
    try {
      await mkdir(dirname(path), { recursive: true })
      /** @type {Map<string, Interval[]>} */
      let merged = new Map()
      await withFileLock(path, async () => {
        const next = await readFileIntervals()
        mergeInto(next, delta)
        merged = next
        await writeFileAtomic(path, JSON.stringify({ version: 1, intervals: Object.fromEntries(next) }), { mode: 0o600 })
      }, { waitMs: FLUSH_LOCK_WAIT_MS })
      mergeInto(merged, intervals)
      intervals = merged
    } catch {
      mergeInto(pending, delta)
    }
  }

  /**
   * @param {string} account
   * @param {string} window
   * @returns {{ intervals: number, observed: number, usd: number, usdPerPercent?: number }}
   */
  function rateOf(account, window) {
    const at = now()
    const list = (intervals.get(`${account}|${window}`) || []).filter(entry => at - entry[0] <= INTERVAL_MAX_AGE_MS)
    let observed = 0
    let usd = 0
    for (const entry of list) {
      observed += entry[1]
      usd += entry[2]
    }
    const ready = list.length >= MIN_INTERVALS && observed >= MIN_OBSERVED && usd > 0
    return { intervals: list.length, observed, usd, ...(ready ? { usdPerPercent: (usd / observed) / 100 } : {}) }
  }

  return {
    load,
    flush,
    /**
     * One plan reading of an account, as the usage tracker keeps it.
     * @param {string} account `provider` or `provider@slot`
     * @param {Reading|undefined} reading
     */
    reading(account, reading) {
      if (!ACCOUNT.test(String(account)) || !reading || !Array.isArray(reading.windows)) return
      if (reading.source === 'rate-limit' || reading.claim === 'overage') return
      const at = positive(reading.at) ? /** @type {number} */ (reading.at) : now()
      /** @type {Map<string, number>} */
      const windows = new Map()
      for (const entry of reading.windows) {
        if (entry && WINDOW.test(String(entry.window)) && Number.isFinite(entry.utilization)) {
          windows.set(String(entry.window), Math.min(1, Math.max(0, entry.utilization)))
        }
      }
      if (windows.size === 0) return
      const state = stateOf(account)
      const last = state.last
      // A reading in the same millisecond or out of order adds nothing; the
      // costs pending since the last one still belong to the next interval.
      if (last && at <= last.at) return
      const usd = state.pendingUsd
      // The pause that counts is one without own activity: a long call of this
      // process ends with its cost, so the gap it leaves is no idle gap.
      const idle = last ? at - Math.max(last.at, state.lastCostAt) : Number.POSITIVE_INFINITY
      // Growth without an own cost in between is another client's use, and a
      // call without a list price cannot be weighed. When responses overlap, a
      // reading may arrive before the cost of the call it already counts; the
      // growth and the cost then pair up one interval later, which shifts
      // single pairs but keeps the pooled sums.
      if (last && idle <= MAX_GAP_MS && usd > 0 && !state.unpriced) {
        for (const [window, utilization] of windows) {
          const before = last.windows.get(window)
          if (before === undefined) continue
          const share = utilization - before
          if (share < -RESET_DROP) continue
          /** @type {Interval} */
          const entry = [at, Math.max(0, share), usd]
          const key = `${account}|${window}`
          intervals.set(key, mergeIntervals(intervals.get(key) || [], [entry], at))
          pending.set(key, [...(pending.get(key) || []), entry])
        }
        schedule()
      }
      state.last = { at, windows }
      state.pendingUsd = 0
      state.unpriced = false
    },
    /**
     * The list-price value of one finished call of an account. A background
     * call counts toward the rate but not toward the recent call size.
     * @param {string} account
     * @param {number|undefined} usd
     * @param {{ background?: boolean }} [options]
     */
    cost(account, usd, options = {}) {
      if (!ACCOUNT.test(String(account))) return
      const state = stateOf(account)
      state.lastCostAt = now()
      if (!positive(usd)) return
      state.pendingUsd += /** @type {number} */ (usd)
      if (options.background === true) return
      state.recent.push(/** @type {number} */ (usd))
      if (state.recent.length > RECENT_CALLS) state.recent.splice(0, state.recent.length - RECENT_CALLS)
    },
    /**
     * A finished call of an account that has no list price: the window growth
     * of its interval cannot be attributed and is skipped.
     * @param {string} account
     */
    unpriced(account) {
      if (!ACCOUNT.test(String(account))) return
      const state = stateOf(account)
      state.lastCostAt = now()
      state.unpriced = true
    },
    /**
     * Learned rates for each window of a reading, with what is left of the
     * window in list-price dollars and in calls of the recent average size.
     * @param {string} account
     * @param {Reading|undefined} reading
     * @returns {WindowRate[]}
     */
    estimate(account, reading) {
      if (!reading || !Array.isArray(reading.windows)) return []
      const recent = accounts.get(account)?.recent || []
      const average = recent.length >= 3 ? recent.reduce((sum, value) => sum + value, 0) / recent.length : undefined
      return reading.windows
        .filter(entry => entry && WINDOW.test(String(entry.window)))
        .map(entry => {
          const rate = rateOf(account, String(entry.window))
          if (rate.usdPerPercent === undefined) {
            return { window: String(entry.window), learning: true, intervals: rate.intervals, observed: rate.observed }
          }
          const leftUsd = Math.max(0, 1 - Math.min(1, Math.max(0, entry.utilization))) * 100 * rate.usdPerPercent
          return {
            window: String(entry.window),
            learning: false,
            intervals: rate.intervals,
            observed: rate.observed,
            usdPerPercent: rate.usdPerPercent,
            leftUsd,
            ...(average !== undefined ? { callsLeft: Math.floor(leftUsd / average) } : {})
          }
        })
    },
    /**
     * The share (0..1) of a window that a call of this list-price value used,
     * or undefined while the window is still being learned.
     * @param {string} account
     * @param {string} window
     * @param {number} usd
     */
    shareOf(account, window, usd) {
      const rate = rateOf(account, window)
      if (rate.usdPerPercent === undefined || !positive(usd)) return undefined
      return usd / (rate.usdPerPercent * 100)
    },
    /** @param {string} account @param {string} window */
    rate(account, window) {
      return rateOf(account, window)
    },
    /** Drop an account's live state, e.g. after switching accounts; learned intervals stay. */
    forget(account) {
      accounts.delete(account)
    }
  }
}
