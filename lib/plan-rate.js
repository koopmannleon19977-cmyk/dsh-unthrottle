/**
 * What one percent of a plan window is worth, learned from the plan's own
 * answers.
 *
 * A subscription reports how full each window is (anthropic-ratelimit-unified-*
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
 *
 * Two files, on purpose. Format 1 of unthrottle-plan-rates.json - three numbers
 * per interval: reading time, window growth, list-price dollars - is what
 * 1.5.0 writes and it stays exactly that. The token classes of the same
 * intervals live beside it in $DSH_HOME/unthrottle-plan-features.json, keyed by
 * the same account|window and joined on the interval timestamp, so a process on
 * 1.5.0 can keep writing rates without losing anything and without seeing
 * anything new: it overwrites the rates file it knows, and the features file
 * with its extra rows is simply not joined for the intervals it dropped.
 *
 * A features entry is [at, features, listed, price]: features are the five
 * token-class sums of the interval's calls weighted by the model's list INPUT
 * price (input, cache read, 5m write, 1h write, output), listed the same five
 * sums at the classes' own list rates (so the class's list multiplier is listed
 * over features), and price the input price per token of the dominant family.
 * lib/meter.js turns the joined rows into what the plan's meter weighs per
 * class. An interval gets features only when every priced call in it supplied
 * its classes.
 *
 * A version 2 plan-rates file from an earlier build of this branch - three
 * numbers plus the class sums and the input price - is read and split into the
 * two files on the next flush. Format 2 did not record the per-class list
 * dollars, so the migration scales its class sums with the list multipliers the
 * current Anthropic families share (see MIGRATED_LIST_MULTIPLIERS); that
 * approximation is the only trace the old layout leaves.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { CLASSES, estimateMeter } from './meter.js'
import { withFileLock, writeFileAtomic } from './vendor/dsh-atomic-write.js'

/** @param {string} [home] */
export function planRatePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-plan-rates.json')
}

/** @param {string} [home] */
export function planFeaturePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-plan-features.json')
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
/**
 * List multipliers of an Anthropic 5.x call, used only to split a version 2
 * plan-rates file: that format kept the class sums without their list dollars.
 */
export const MIGRATED_LIST_MULTIPLIERS = Object.freeze([1, 0.05, 1.25, 2, 5])

const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,40}(@[a-z0-9][a-z0-9-]{0,23})?$/
const WINDOW = /^[a-z0-9_-]{1,24}$/
/**
 * How long a flush waits for the writer lock. The holder reads, merges and
 * rewrites the file, and that rewrite retries transient Windows rename
 * interference for about a second (`writeFileAtomic`), so a shorter wait turns
 * a normal write by another process into a deferred one: the flush re-queues its
 * intervals and the file stays short until the next flush. Measured with a
 * holder inside its write: a 500 ms wait lost the intervals outright.
 */
const FLUSH_LOCK_WAIT_MS = 2_500
/**
 * Failed writes in a row that a live learner retries before it stops. The retry
 * suits a lock that is held for a moment. A path that stays unwritable, such as
 * a lock whose recorded PID a live process reused or a directory that is gone,
 * must not turn it into a loop for as long as the host runs. The intervals stay
 * pending, so the next flush asks for the write again.
 */
export const FLUSH_RETRY_LIMIT = 5

/**
 * @typedef {[at: number, share: number, usd: number]} Interval
 * @typedef {[at: number, features: number[], listed: number[], price: number]} FeatureEntry
 * @typedef {{ window: string, utilization: number }} PlanWindow
 * @typedef {{ windows?: readonly PlanWindow[], at?: number, claim?: string, source?: string }} Reading
 * @typedef {{ window: string, learning: boolean, intervals: number, observed: number, usdPerPercent?: number, leftUsd?: number, callsLeft?: number, meter?: import('./meter.js').MeterReport }} WindowRate
 * @typedef {{ price: number, weighted: readonly number[], listed: readonly number[] }} TokenClasses
 */

/** @param {unknown} value */
const positive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0

/** @param {unknown} value */
const nonNegativeVector = (value) =>
  Array.isArray(value) && value.length === CLASSES.length &&
  value.every(entry => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0)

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
 * @param {unknown} entry
 * @returns {entry is FeatureEntry}
 */
function validFeatureEntry(entry) {
  if (!Array.isArray(entry) || entry.length !== 4) return false
  if (!(typeof entry[0] === 'number' && Number.isFinite(entry[0]) && entry[0] > 0)) return false
  return nonNegativeVector(entry[1]) && entry[1].some(value => value > 0) &&
    nonNegativeVector(entry[2]) && entry[2].some(value => value > 0) &&
    positive(entry[3])
}
/**
 * Merge two interval lists: one entry per reading time, oldest first, the
 * newest INTERVALS_KEPT that are not too old.
 * @param {readonly Interval[]} a
 * @param {readonly Interval[]} b
 * @param {number} now
 * @returns {Interval[]}
 */
function mergeIntervals(a, b, now) {
  /** @type {Map<number, Interval>} */
  const byAt = new Map()
  for (const entry of [...a, ...b]) {
    if (!validInterval(entry)) continue
    byAt.set(entry[0], entry)
  }
  return [...byAt.values()]
    .filter(entry => now - entry[0] <= INTERVAL_MAX_AGE_MS)
    .sort((x, y) => x[0] - y[0])
    .slice(-INTERVALS_KEPT)
}

/**
 * Merge two feature lists the same way, one entry per interval timestamp.
 * @param {readonly FeatureEntry[]} a
 * @param {readonly FeatureEntry[]} b
 * @param {number} now
 * @returns {FeatureEntry[]}
 */
function mergeFeatures(a, b, now) {
  /** @type {Map<number, FeatureEntry>} */
  const byAt = new Map()
  for (const entry of [...a, ...b]) {
    if (!validFeatureEntry(entry)) continue
    byAt.set(entry[0], entry)
  }
  return [...byAt.values()]
    .filter(entry => now - entry[0] <= INTERVAL_MAX_AGE_MS)
    .sort((x, y) => x[0] - y[0])
    .slice(-INTERVALS_KEPT)
}

/**
 * The rows lib/meter.js wants: a rate interval and a feature entry of the same
 * timestamp, otherwise the interval has no class sums and is skipped.
 * @param {readonly Interval[]} rates
 * @param {readonly FeatureEntry[]} entries
 * @returns {any[][]}
 */
function joinRows(rates, entries) {
  if (!entries.length) return []
  /** @type {Map<number, FeatureEntry>} */
  const byAt = new Map(entries.map(entry => [entry[0], entry]))
  /** @type {any[][]} */
  const rows = []
  for (const [at, share, usd] of rates) {
    const entry = byAt.get(at)
    if (entry) rows.push([at, share, usd, entry[1], entry[2], entry[3]])
  }
  return rows
}

/**
 * The input price of the family with the most feature mass in an interval.
 * @param {ReadonlyMap<number, number>} mass input price per token -> weighted tokens
 */
function dominantPrice(mass) {
  return [...mass].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]
}

/** A features entry of a version 2 interval: the class sums scaled to list dollars. */
const migratedEntry = (/** @type {any[]} */ entry) =>
  /** @type {FeatureEntry} */ ([
    entry[0],
    entry[3],
    entry[3].map((/** @type {number} */ value, /** @type {number} */ c) => value * MIGRATED_LIST_MULTIPLIERS[c]),
    entry[4]
  ])

/** A plan kept back gets no new readings; an older reading no longer parks it. */
export const PARK_MAX_MS = 30 * 60 * 1000

/**
 * The fewest calls of the recent size left in any window of a reading, for the
 * pool. Nothing when the reading says nothing about now (usable false: reset
 * passed, overage, a per-minute budget) or is older than PARK_MAX_MS, so the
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
 * The rates file as stored: format 1 as 1.5.0 writes it, plus format 2 of this
 * branch's earlier builds, whose class sums are split into feature entries.
 * Reads only: no lock, no write.
 * @param {string|undefined} path
 * @returns {Promise<{ intervals: Map<string, Interval[]>, migrated: Map<string, FeatureEntry[]>, present: boolean }>}
 */
async function readRatesFileAt(path) {
  /** @type {Map<string, Interval[]>} */
  const intervals = new Map()
  /** @type {Map<string, FeatureEntry[]>} */
  const migrated = new Map()
  if (!path) return { intervals, migrated, present: false }
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { intervals, migrated, present: false }
  }
  if (!raw || (raw.version !== 1 && raw.version !== 2) || !raw.intervals || typeof raw.intervals !== 'object') {
    return { intervals, migrated, present: false }
  }
  for (const [key, list] of Object.entries(raw.intervals)) {
    const [account, window, extra] = key.split('|')
    if (extra !== undefined || !ACCOUNT.test(account || '') || !WINDOW.test(window || '') || !Array.isArray(list)) continue
    if (raw.version === 1) {
      intervals.set(key, list.filter(validInterval))
      continue
    }
    /** @type {Interval[]} */
    const rates = []
    /** @type {FeatureEntry[]} */
    const split = []
    for (const entry of list) {
      if (validInterval(entry)) {
        rates.push(entry)
      } else if (Array.isArray(entry) && entry.length === 5 && validInterval(entry.slice(0, 3)) &&
        nonNegativeVector(entry[3]) && entry[3].some(value => value > 0) && positive(entry[4])) {
        rates.push([entry[0], entry[1], entry[2]])
        split.push(migratedEntry(entry))
      }
    }
    intervals.set(key, rates)
    if (split.length) migrated.set(key, split)
  }
  return { intervals, migrated, present: true }
}

/**
 * The features file as stored. Reads only: no lock, no write.
 * @param {string|undefined} featurePath
 * @returns {Promise<{ features: Map<string, FeatureEntry[]>, present: boolean }>}
 */
async function readFeatureFileAt(featurePath) {
  /** @type {Map<string, FeatureEntry[]>} */
  const features = new Map()
  if (!featurePath) return { features, present: false }
  let raw
  try {
    raw = JSON.parse(await readFile(featurePath, 'utf8'))
  } catch {
    return { features, present: false }
  }
  if (!raw || raw.version !== 1 || !raw.features || typeof raw.features !== 'object') return { features, present: false }
  for (const [key, list] of Object.entries(raw.features)) {
    const [account, window, extra] = key.split('|')
    if (extra !== undefined || !ACCOUNT.test(account || '') || !WINDOW.test(window || '') || !Array.isArray(list)) continue
    features.set(key, list.filter(validFeatureEntry))
  }
  return { features, present: true }
}

/**
 * Reads both plan files without a lock and without writing, and reports the
 * meter of every window of one account the way the status route computes it.
 * The twin uses the report to price a replay with what the plan really weighs
 * instead of the API list price. A plugin that writes is not involved: a
 * format 2 rates file is split in memory only.
 * @param {{ home?: string, path?: string, featurePath?: string, account?: string, now?: number, meter?: Parameters<typeof estimateMeter>[1] }} [options]
 * @returns {Promise<{
 *   account: string,
 *   ratesPath: string,
 *   featurePath: string,
 *   present: { rates: boolean, features: boolean },
 *   windows: Array<{ window: string, intervals: number, observed: number, meter: import('./meter.js').MeterReport }>
 * }>}
 */
export async function readPlanMeter(options = {}) {
  const now = options.now ?? Date.now()
  const account = String(options.account ?? 'anthropic')
  const ratesPath = options.path ?? planRatePath(options.home)
  const featurePath = options.featurePath ?? planFeaturePath(options.home)
  const rates = await readRatesFileAt(ratesPath)
  const stored = await readFeatureFileAt(featurePath)
  if (rates.migrated.size) {
    for (const [key, list] of rates.migrated) {
      stored.features.set(key, mergeFeatures(stored.features.get(key) || [], list, now))
    }
  }
  /** @type {Array<{ window: string, intervals: number, observed: number, meter: import('./meter.js').MeterReport }>} */
  const windows = []
  for (const [key, list] of rates.intervals) {
    const [keyAccount, window, extra] = key.split('|')
    if (extra !== undefined || keyAccount !== account) continue
    const rows = list.filter(entry => now - entry[0] <= INTERVAL_MAX_AGE_MS)
    const entries = (stored.features.get(key) || []).filter(entry => now - entry[0] <= INTERVAL_MAX_AGE_MS)
    const joined = joinRows(rows, entries)
    if (joined.length === 0) continue
    windows.push({
      window: /** @type {string} */ (window),
      intervals: rows.length,
      observed: rows.reduce((sum, entry) => sum + entry[1], 0),
      meter: estimateMeter(joined, options.meter)
    })
  }
  windows.sort((a, b) => (a.window < b.window ? -1 : a.window > b.window ? 1 : 0))
  return { account, ratesPath, featurePath, present: { rates: rates.present, features: stored.present }, windows }
}
/**
 * @param {{ path?: string, featurePath?: string, now?: () => number, writeDelayMs?: number, meter?: Parameters<typeof estimateMeter>[1], routing?: 'auto'|'off' }} [options]
 */
export function createPlanRateLearner(options = {}) {
  const path = options.path
  const featurePath = options.featurePath ??
    (path ? join(dirname(path), 'unthrottle-plan-features.json') : undefined)
  const now = options.now || Date.now
  // The meter always measures; this switch decides whether it also steers the
  // plan share, the calls-left count and with them pool parking.
  const routing = options.routing === 'off' ? 'off' : 'auto'
  /** @type {Map<string, { last?: { at: number, windows: Map<string, number> }, pendingUsd: number, pendingX: number[], pendingL: number[], pendingMass: Map<number, number>, classGap: boolean, classed: boolean, recent: number[], lastCostAt: number, unpriced: boolean }>} */
  const accounts = new Map()
  /** @type {Map<string, Interval[]>} intervals by account|window */
  let intervals = new Map()
  /** @type {Map<string, FeatureEntry[]>} feature entries by account|window */
  let features = new Map()
  /** @type {Map<string, Interval[]>} this process's intervals since the last write */
  let pending = new Map()
  /** @type {Map<string, FeatureEntry[]>} this process's feature entries since the last write */
  let pendingFeatures = new Map()
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** Set by close(): a disposed learner schedules no further write. */
  let closed = false
  /** Failed writes in a row, cleared by a write that lands. */
  let failedWrites = 0
  /** @type {Map<string, { signature: string, report: import('./meter.js').MeterReport }>} */
  const meters = new Map()

  /** @param {string} account */
  const stateOf = (account) => {
    let state = accounts.get(account)
    if (!state) {
      state = {
        pendingUsd: 0,
        pendingX: CLASSES.map(() => 0),
        pendingL: CLASSES.map(() => 0),
        pendingMass: new Map(),
        classGap: false,
        classed: false,
        recent: [],
        lastCostAt: 0,
        unpriced: false
      }
      accounts.set(account, state)
    }
    return state
  }

  /** @param {Map<string, Interval[]>} into @param {Map<string, Interval[]>} from */
  const mergeInto = (into, from) => {
    const at = now()
    for (const [key, list] of from) into.set(key, mergeIntervals(into.get(key) || [], list, at))
  }

  /** @param {Map<string, FeatureEntry[]>} into @param {Map<string, FeatureEntry[]>} from */
  const mergeFeaturesInto = (into, from) => {
    const at = now()
    for (const [key, list] of from) into.set(key, mergeFeatures(into.get(key) || [], list, at))
  }

  const schedule = () => {
    if (!path || timer || closed) return
    /** @type {any} */
    const handle = setTimeout(() => { void flush() }, options.writeDelayMs ?? 10_000)
    handle.unref?.()
    timer = handle
  }

  /** Reads both files and keeps what this process learned before they arrived. */
  async function load() {
    const rates = await readRatesFileAt(path)
    mergeInto(rates.intervals, intervals)
    intervals = rates.intervals
    if (rates.migrated.size) {
      // Format 2 knew the class sums; they belong in the features file now.
      mergeFeaturesInto(features, rates.migrated)
      mergeFeaturesInto(pendingFeatures, rates.migrated)
      schedule()
    }
    const stored = await readFeatureFileAt(featurePath)
    mergeFeaturesInto(stored.features, features)
    features = stored.features
  }

  /** The write in flight, if any: a flush that finds one waits for it instead of starting a second. */
  /** @type {Promise<void> | undefined} */
  let flushing

  /**
   * Adds this process's new intervals and feature entries to the files as they
   * are now, each under that file's shared writer lock. A failed attempt keeps
   * them for the next flush and schedules that attempt, because the next plan
   * reading can be minutes away and an exit loses them.
   */
  async function writePending() {
    const deltaRates = pending
    const deltaFeatures = pendingFeatures
    pending = new Map()
    pendingFeatures = new Map()
    try {
      await mkdir(dirname(path), { recursive: true })
      // Features first. The rates file of a migration is still format 2 until
      // this flush rewrites it as format 1; converting it before the class sums
      // are on disk would drop them when the features write fails.
      if (featurePath) {
        /** @type {Map<string, FeatureEntry[]>} */
        let mergedFeatures = new Map()
        await withFileLock(featurePath, async () => {
          const next = (await readFeatureFileAt(featurePath)).features
          mergeFeaturesInto(next, deltaFeatures)
          mergedFeatures = next
          await writeFileAtomic(featurePath, JSON.stringify({ version: 1, features: Object.fromEntries(next) }), { mode: 0o600 })
        }, { waitMs: FLUSH_LOCK_WAIT_MS })
        mergeFeaturesInto(mergedFeatures, features)
        features = mergedFeatures
      }
      /** @type {Map<string, Interval[]>} */
      let merged = new Map()
      await withFileLock(path, async () => {
        const next = (await readRatesFileAt(path)).intervals
        mergeInto(next, deltaRates)
        merged = next
        await writeFileAtomic(path, JSON.stringify({ version: 1, intervals: Object.fromEntries(next) }), { mode: 0o600 })
      }, { waitMs: FLUSH_LOCK_WAIT_MS })
      mergeInto(merged, intervals)
      intervals = merged
      failedWrites = 0
    } catch {
      mergeInto(pending, deltaRates)
      mergeFeaturesInto(pendingFeatures, deltaFeatures)
      // The retry the next plan reading would have started, started now: without
      // a timer the re-queued intervals wait for a reading that may never come.
      // A few tries cover a lock that is held for a moment, and then they stop.
      failedWrites += 1
      if (failedWrites <= FLUSH_RETRY_LIMIT) schedule()
    }
  }

  /**
   * Writes what is pending, once the flush already in flight is done with its
   * own. That flush took its intervals out of the pending map, so a second flush
   * that reported an empty map would let the process exit while they are still
   * being written; waiting for it, then writing what arrived in the meantime, is
   * what keeps them.
   */
  async function flush() {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!path) return
    while (flushing) await flushing
    if (pending.size === 0 && pendingFeatures.size === 0) return
    const run = writePending()
    flushing = run
    try {
      await run
    } finally {
      flushing = undefined
    }
  }

  /**
   * Stops the learner: no write it starts from here arms a timer, so a disposed
   * one leaves nothing behind in a host that keeps running. What is pending gets
   * one more write, which is allowed to fail; it just does not get a retry.
   */
  async function close() {
    closed = true
    await flush()
  }

  /**
   * @param {string} account
   * @param {string} window
   * @returns {{ intervals: number, observed: number, usd: number, usdPerPercent?: number }}
   */
  function rateOf(account, window) {
    const at = now()
    const list = (intervals.get(account + '|' + window) || []).filter(entry => at - entry[0] <= INTERVAL_MAX_AGE_MS)
    let observed = 0
    let usd = 0
    for (const entry of list) {
      observed += entry[1]
      usd += entry[2]
    }
    const ready = list.length >= MIN_INTERVALS && observed >= MIN_OBSERVED && usd > 0
    return { intervals: list.length, observed, usd, ...(ready ? { usdPerPercent: (usd / observed) / 100 } : {}) }
  }

  /**
   * The meter of one window, or nothing while no interval of the window carries
   * the token classes (a per-minute rate-limit window, or a window that never
   * saw a reading): there is nothing to report then. The report is a function of
   * the joined rows alone - lib/meter.js derives its reference scale from their
   * training blocks - so the row count and the two endpoints are the whole cache
   * key; the previous model rides along so the meter switch keeps its hysteresis.
   * @param {string} account
   * @param {string} window
   * @returns {import('./meter.js').MeterReport|undefined}
   */
  function meterOf(account, window) {
    const at = now()
    const key = account + '|' + window
    const rates = (intervals.get(key) || []).filter(entry => at - entry[0] <= INTERVAL_MAX_AGE_MS)
    const entries = (features.get(key) || []).filter(entry => at - entry[0] <= INTERVAL_MAX_AGE_MS)
    const rows = joinRows(rates, entries)
    if (rows.length === 0) return undefined
    const signature = String(rows.length) + '|' + rows[0][0] + '|' + rows[rows.length - 1][0]
    const cached = meters.get(key)
    if (cached && cached.signature === signature) return cached.report
    const report = estimateMeter(rows, {
      ...options.meter,
      // The model of the previous report decides which side of the hysteresis
      // band applies; a restart starts from the list price.
      ...(cached?.report.model === 'meter' ? { inUse: true } : {})
    })
    meters.set(key, { signature, report })
    return report
  }

  /**
   * The share (0..1) of one list-price dollar for the meter's typical mix: 1
   * while the plan meters like the list, below 1 when it discounts what this
   * account does.
   * @param {import('./meter.js').MeterReport|undefined} meter
   * @returns {number}
   */
  const sharePerListOf = (meter) => {
    // With the routing switch off the meter is shown only: every routing figure
    // stays on the API list price.
    if (routing === 'off') return 1
    const ratio = /** @type {any} */ (meter)?.ratio
    return meter?.model === 'meter' && positive(ratio) ? /** @type {number} */ (ratio) : 1
  }

  return {
    load,
    flush,
    close,
    /**
     * One plan reading of an account, as the usage tracker keeps it.
     * @param {string} account provider or provider@slot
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
        // Classes only when every priced call of the interval gave them.
        const featured = !state.classGap && state.pendingX.some(value => value > 0)
        const featuresX = featured ? state.pendingX.map(value => Number(value.toPrecision(7))) : undefined
        const featuresL = featured ? state.pendingL.map(value => Number(value.toPrecision(7))) : undefined
        const price = featured ? dominantPrice(state.pendingMass) : undefined
        for (const [window, utilization] of windows) {
          const before = last.windows.get(window)
          if (before === undefined) continue
          const share = utilization - before
          if (share < -RESET_DROP) continue
          const entry = /** @type {Interval} */ ([at, Math.max(0, share), usd])
          const key = account + '|' + window
          intervals.set(key, mergeIntervals(intervals.get(key) || [], [entry], at))
          pending.set(key, [...(pending.get(key) || []), entry])
          if (featuresX && featuresL && price !== undefined) {
            const featureEntry = /** @type {FeatureEntry} */ ([at, featuresX, featuresL, price])
            features.set(key, mergeFeatures(features.get(key) || [], [featureEntry], at))
            pendingFeatures.set(key, [...(pendingFeatures.get(key) || []), featureEntry])
          }
        }
        schedule()
      }
      state.last = { at, windows }
      state.pendingUsd = 0
      state.pendingX = CLASSES.map(() => 0)
      state.pendingL = CLASSES.map(() => 0)
      state.pendingMass.clear()
      state.classGap = false
      state.unpriced = false
    },
    /**
     * The list-price value of one finished call of an account. A background
     * call counts toward the rate but not toward the recent call size.
     * @param {string} account
     * @param {number|undefined} usd
     * @param {{ background?: boolean, classes?: TokenClasses }} [options] classes: the call's token classes
     *   weighted by its input price (tokenClasses in lib/cockpit/prices.js), for the meter calibration
     */
    cost(account, usd, options = {}) {
      if (!ACCOUNT.test(String(account))) return
      const state = stateOf(account)
      state.lastCostAt = now()
      if (!positive(usd)) return
      state.pendingUsd += /** @type {number} */ (usd)
      const classes = options.classes
      if (classes && positive(classes.price) && nonNegativeVector(classes.weighted) &&
        classes.weighted.some(value => value > 0) && nonNegativeVector(classes.listed) &&
        classes.listed.some(value => value > 0)) {
        classes.weighted.forEach((value, index) => { state.pendingX[index] += value })
        classes.listed.forEach((value, index) => { state.pendingL[index] += value })
        state.pendingMass.set(classes.price, (state.pendingMass.get(classes.price) ?? 0) + classes.weighted.reduce((sum, value) => sum + value, 0))
        state.classed = true
      } else {
        state.classGap = true
      }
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
     * window in list-price dollars and in calls of the recent average size. The
     * calls-left count follows the meter's share of a list-price dollar while
     * the meter is in use, so a plan that discounts this account's mix shows
     * the number of calls it really has.
     * @param {string} account
     * @param {Reading|undefined} reading
     * @returns {WindowRate[]}
     */
    estimate(account, reading) {
      if (!reading || !Array.isArray(reading.windows)) return []
      // A standard rate-limit reading is dropped by `reading()`, so no window of
      // it will ever carry an interval: reporting "learning" there would promise
      // a rate that cannot arrive.
      if (reading.source === 'rate-limit') return []
      const recent = accounts.get(account)?.recent || []
      const average = recent.length >= 3 ? recent.reduce((sum, value) => sum + value, 0) / recent.length : undefined
      return reading.windows
        .filter(entry => entry && WINDOW.test(String(entry.window)))
        .map(entry => {
          const rate = rateOf(account, String(entry.window))
          const meter = meterOf(account, String(entry.window))
          if (rate.usdPerPercent === undefined) {
            return { window: String(entry.window), learning: true, intervals: rate.intervals, observed: rate.observed, ...(meter ? { meter } : {}) }
          }
          const leftUsd = Math.max(0, 1 - Math.min(1, Math.max(0, entry.utilization))) * 100 * rate.usdPerPercent
          const cost = average === undefined ? undefined : average * sharePerListOf(meter)
          return {
            window: String(entry.window),
            learning: false,
            intervals: rate.intervals,
            observed: rate.observed,
            usdPerPercent: rate.usdPerPercent,
            leftUsd,
            ...(cost !== undefined && cost > 0 ? { callsLeft: Math.floor(leftUsd / cost) } : {}),
            ...(meter ? { meter } : {})
          }
        })
    },
    /**
     * The share (0..1) of a window that a call used, or undefined while the
     * window is still being learned. With the meter in use and the call's token
     * classes at hand, the meter weighs the call itself; without them its list
     * price counts at the meter's average share.
     * @param {string} account
     * @param {string} window
     * @param {number} usd
     * @param {TokenClasses} [classes]
     */
    shareOf(account, window, usd, classes) {
      const rate = rateOf(account, window)
      if (rate.usdPerPercent === undefined) return undefined
      const perUsd = 1 / (rate.usdPerPercent * 100)
      const meter = meterOf(account, window)
      // Only a meter that is in use steers the share, and only while routing is
      // on; otherwise the call's list price counts.
      if (routing !== 'off' && meter?.model === 'meter' && Array.isArray(meter.weights)) {
        if (classes && positive(classes.price) && nonNegativeVector(classes.weighted)) {
          const weights = /** @type {number[]} */ (meter.weights)
          const share = CLASSES.reduce((sum, _, c) => sum + weights[c] * classes.weighted[c], 0)
          if (share > 0) return share
        }
        return positive(usd) ? usd * perUsd * sharePerListOf(meter) : undefined
      }
      return positive(usd) ? usd * perUsd : undefined
    },
    /** @param {string} account @param {string} window */
    rate(account, window) {
      return rateOf(account, window)
    },
    /**
     * What the plan's meter weighs per token class for one window (lib/meter.js):
     * ready with the class weights relative to their own list price, or with the
     * model in use instead and the reason. Undefined while no interval of the
     * window carries token classes.
     * @param {string} account
     * @param {string} window
     */
    meter(account, window) {
      return meterOf(account, window)
    },
    /** Drop an account's live state, e.g. after switching accounts; learned intervals stay. */
    forget(account) {
      accounts.delete(account)
    }
  }
}



