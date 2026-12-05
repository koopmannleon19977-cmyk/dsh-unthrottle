/**
 * Reports when a plan changes how it weighs a token class. The meter (see
 * meter.js) refits the plan's class weights from plan readings; this book keeps
 * a thin history of its ready fits per account and window and compares the
 * newest one with the one about a day older. A class whose multiplier moved
 * more than a tenth and more than the older fit's interval half-width is
 * drift. Only multipliers a meter report already carries are stored, never
 * token counts, prompts or answers.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

import { METER_MIN_INTERVALS } from './meter.js'
import { withFileLock, writeFileAtomic } from './vendor/dsh-atomic-write.js'

/** How far back the baseline fit lies. */
export const DRIFT_SPAN_MS = 24 * 3_600_000
/** Fits closer together than this replace the newest snapshot. */
export const DRIFT_SPACING_MS = 3_600_000
/** The smallest relative move that counts, besides the interval half-width. */
export const DRIFT_MIN_RELATIVE = 0.1
/** One alert per account, window and class within this time. */
export const DRIFT_ALERT_MS = 24 * 3_600_000

const DRIFT_VERSION = 1
const DRIFT_CLASSES = Object.freeze(['cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'])
const FLUSH_LOCK_WAIT_MS = 2_000

/** @param {string} [home] */
export function driftPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-meter-drift.json')
}

/**
 * @typedef {{ estimate: number, halfWidth: number }} DriftMultiplier
 * @typedef {{ at: number, intervals: number, multipliers: Record<string, DriftMultiplier> }} DriftSnapshot
 */

/** @param {any} report @returns {Record<string, DriftMultiplier>|undefined} */
function multipliersOf(report) {
  if (!report || report.status !== 'ready' || report.model !== 'meter' || !report.multipliers) return undefined
  /** @type {Record<string, DriftMultiplier>} */
  const out = {}
  for (const name of DRIFT_CLASSES) {
    const entry = report.multipliers[name]
    const estimate = Number(entry?.estimate)
    if (!Number.isFinite(estimate) || estimate <= 0) continue
    const lo = Number(entry.lo)
    const hi = Number(entry.hi)
    const halfWidth = Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo ? (hi - lo) / 2 : 0
    out[name] = { estimate, halfWidth }
  }
  return Object.keys(out).length ? out : undefined
}

/** @param {any} raw @returns {DriftSnapshot|undefined} */
function normalizeSnapshot(raw) {
  const at = Number(raw?.at)
  const intervals = Number(raw?.intervals)
  if (!(at > 0) || !Number.isInteger(intervals) || intervals < 0) return undefined
  const multipliers = multipliersOf({ status: 'ready', model: 'meter', multipliers: Object.fromEntries(Object.entries(raw?.multipliers || {}).map(([name, value]) => {
    const entry = /** @type {any} */ (value)
    return [name, { estimate: entry?.estimate, lo: Number(entry?.estimate) - Number(entry?.halfWidth), hi: Number(entry?.estimate) + Number(entry?.halfWidth) }]
  })) })
  return multipliers ? { at, intervals, multipliers } : undefined
}

/** @param {number} value */
const rounded = (value) => Math.round(value * 100) / 100

/**
 * @param {{ path?: string, now?: () => number, maxAgeMs?: number, maxSnapshots?: number }} [options]
 */
export function createDriftBook(options = {}) {
  const path = options.path
  const now = options.now || Date.now
  const maxAgeMs = options.maxAgeMs ?? 30 * 24 * 3_600_000
  const maxSnapshots = options.maxSnapshots ?? 120
  /** @type {Map<string, DriftSnapshot[]>} keyed account + window */
  let series = new Map()
  /** @type {Map<string, number>} last alert per account, window and class */
  const alerted = new Map()

  /** @param {string} account @param {string} window */
  const keyOf = (account, window) => `${account}\u0000${window}`

  /** @param {DriftSnapshot[]} list */
  const trim = (list) => {
    const at = now()
    const fresh = list.filter(snapshot => at - snapshot.at <= maxAgeMs)
    return fresh.length > maxSnapshots ? fresh.slice(fresh.length - maxSnapshots) : fresh
  }

  /** Fits stored since the last flush that opened a new hourly snapshot. */
  let added = 0

  /**
   * Store a ready meter fit. Returns whether it was stored.
   * @param {{ account: string, window: string, report: any }} input
   */
  function observe({ account, window, report }) {
    const multipliers = multipliersOf(report)
    if (!multipliers || typeof account !== 'string' || !account || typeof window !== 'string' || !window) return false
    const key = keyOf(account, window)
    const list = trim(series.get(key) || [])
    const snapshot = { at: now(), intervals: Number.isInteger(report.intervals) ? report.intervals : 0, multipliers }
    const last = list[list.length - 1]
    if (last && snapshot.at - last.at < DRIFT_SPACING_MS) list[list.length - 1] = { ...snapshot, at: last.at }
    else {
      list.push(snapshot)
      added += 1
    }
    series.set(key, trim(list))
    return true
  }

  /**
   * The newest fit against the latest one at least a day older.
   * @param {{ account: string, window: string }} input
   * @returns {{ changed: false } | { changed: true, class: string, from: number, to: number, intervals: number, direction: 'up'|'down' }}
   */
  function drift({ account, window }) {
    const list = trim(series.get(keyOf(account, window)) || [])
    const newest = list[list.length - 1]
    if (!newest || newest.intervals < METER_MIN_INTERVALS) return { changed: false }
    let baseline
    for (let index = list.length - 2; index >= 0; index -= 1) {
      if (newest.at - list[index].at >= DRIFT_SPAN_MS) {
        baseline = list[index]
        break
      }
    }
    if (!baseline) return { changed: false }
    /** @type {{ class: string, from: number, to: number, relative: number }|undefined} */
    let best
    for (const name of DRIFT_CLASSES) {
      const before = baseline.multipliers[name]
      const after = newest.multipliers[name]
      if (!before || !after) continue
      const move = Math.abs(after.estimate - before.estimate)
      if (!(move > Math.max(DRIFT_MIN_RELATIVE * before.estimate, before.halfWidth))) continue
      const relative = move / before.estimate
      if (!best || relative > best.relative) best = { class: name, from: before.estimate, to: after.estimate, relative }
    }
    if (!best) return { changed: false }
    return { changed: true, class: best.class, from: rounded(best.from), to: rounded(best.to), intervals: newest.intervals, direction: best.to > best.from ? 'up' : 'down' }
  }

  /** Every account and window whose plan weights drifted. */
  function status() {
    /** @type {Array<{ account: string, window: string, class: string, from: number, to: number, intervals: number, direction: string }>} */
    const rows = []
    for (const key of [...series.keys()].sort()) {
      const [account, window] = key.split('\u0000')
      const result = drift({ account, window })
      if (result.changed) {
        const { changed: _changed, ...rest } = result
        rows.push({ account, window, ...rest })
      }
    }
    return rows
  }

  /**
   * Whether a drift alert for this account, window and class is due; marks it.
   * @param {{ account: string, window: string, class: string }} input
   */
  function alertDue({ account, window, class: name }) {
    const key = `${keyOf(account, window)}\u0000${name}`
    const at = now()
    const last = alerted.get(key)
    if (last !== undefined && at - last < DRIFT_ALERT_MS) return false
    alerted.set(key, at)
    return true
  }

  /** @param {{ account: string, window: string }} input */
  function snapshots({ account, window }) {
    return trim(series.get(keyOf(account, window)) || []).map(snapshot => ({ ...snapshot }))
  }

  /** @param {string} file @returns {Promise<Map<string, DriftSnapshot[]>>} */
  async function readSeries(file) {
    try {
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (!data || data.version !== DRIFT_VERSION || !data.series || typeof data.series !== 'object') return new Map()
      /** @type {Map<string, DriftSnapshot[]>} */
      const out = new Map()
      for (const [key, list] of Object.entries(data.series)) {
        if (!Array.isArray(list)) continue
        const snapshots = /** @type {DriftSnapshot[]} */ (list.map(normalizeSnapshot).filter(Boolean))
        if (snapshots.length) out.set(key, snapshots)
      }
      return out
    } catch {
      return new Map()
    }
  }

  /** @param {Map<string, DriftSnapshot[]>} stored */
  const mergeInto = (stored) => {
    for (const [key, list] of stored) {
      const live = series.get(key) || []
      const seen = new Set(live.map(snapshot => snapshot.at))
      series.set(key, trim([...list.filter(snapshot => !seen.has(snapshot.at)), ...live].sort((a, b) => a.at - b.at)))
    }
  }

  async function load() {
    if (!path) return
    mergeInto(await readSeries(path))
  }

  /** Whether a new hourly snapshot waits to be written. */
  const pending = () => added > 0

  async function flush() {
    const waiting = added
    added = 0
    if (!path) return
    try {
      await mkdir(dirname(path), { recursive: true })
      await withFileLock(path, async () => {
        mergeInto(await readSeries(path))
        await writeFileAtomic(path, JSON.stringify({ version: DRIFT_VERSION, series: Object.fromEntries(series) }), { mode: 0o600 })
      }, { waitMs: FLUSH_LOCK_WAIT_MS })
    } catch {
      // The history stays in memory and stays pending, so the next reading retries.
      added += Math.max(1, waiting)
    }
  }

  return { observe, drift, status, alertDue, snapshots, load, flush, pending }
}
