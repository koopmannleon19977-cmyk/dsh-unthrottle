/**
 * Subscription ROI: what the tokens sent through each subscription would have
 * cost at API list prices, per calendar month. Token counts and money only,
 * never content. Kept in $DSH_HOME/unthrottle-roi.json so a restart keeps the
 * month's total.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '../vendor/dsh-atomic-write.js'
import { PRICES_CHECKED, listPrice } from './prices.js'

/** @param {string} [home] */
export function roiPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-roi.json')
}

const PROVIDER = /^[a-z0-9][a-z0-9-]{0,40}$/
const MONTHS_KEPT = 6
/** A contended write is one process's read-merge-rename cycle; a short wait covers it. */
const FLUSH_LOCK_WAIT_MS = 500

/** Calls kept per provider for the recent cache-hit rate; memory only, never written. */
export const RECENT_LIMIT = 50
/** A prompt above this size with no cache reads at all is a full-prefix miss. */
export const FULL_MISS_TOKENS = 4096

/** @param {unknown} value */
const tokenCount = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

/** @param {number} part @param {number} total */
const ratio = (part, total) => (total > 0 ? part / total : null)

/** @param {number} at */
const monthOf = (at) => {
  // Local calendar month: a plan bills by the month the user lives in.
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/**
 * @param {{ path?: string, now?: () => number, writeDelayMs?: number }} [options]
 */
export function createRoiLedger(options = {}) {
  const path = options.path
  const now = options.now || Date.now
  /** @typedef {{ calls: number, priced: number, valueUsd: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number }} Entry */
  /** @typedef {Record<string, Record<string, Entry>>} Months */
  const FIELDS = /** @type {const} */ (['calls', 'priced', 'valueUsd', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'])
  const blank = () => ({ calls: 0, priced: 0, valueUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
  /**
   * The part of `valueUsd` an API key was billed for (a pool's `monthlyCapUsd`
   * is held against it). Stored only once it is above zero, so entries without
   * API calls keep the shape older versions wrote and read.
   */
  const API_VALUE = 'apiValueUsd'
  /** What the file held when last read, plus everything this process added. */
  /** @type {Months} */
  let months = {}
  /** Only this process's additions since the last write, so parallel DSH processes add up instead of overwriting each other. */
  /** @type {Months} */
  let pending = {}
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** Last RECENT_LIMIT calls per provider, this process only: { input, cacheRead, cacheWrite }. */
  /** @type {Map<string, Array<{ input: number, cacheRead: number, cacheWrite: number }>>} */
  const recentCalls = new Map()

  /** @param {Months} into @param {Months} from */
  function add(into, from) {
    for (const [month, bucket] of Object.entries(from || {})) {
      if (!/^\d{4}-\d{2}$/.test(month) || !bucket || typeof bucket !== 'object') continue
      for (const [provider, entry] of Object.entries(bucket)) {
        if (!PROVIDER.test(provider) || !entry || typeof entry !== 'object') continue
        const target = ((into[month] ||= {})[provider] ||= blank())
        for (const field of FIELDS) {
          const value = /** @type {any} */ (entry)[field]
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) target[field] += value
        }
        const api = /** @type {any} */ (entry)[API_VALUE]
        if (typeof api === 'number' && Number.isFinite(api) && api > 0) {
          /** @type {any} */ (target)[API_VALUE] = (/** @type {any} */ (target)[API_VALUE] || 0) + api
        }
      }
    }
  }
  /** @param {Months} target */
  function trim(target) {
    const keep = Object.keys(target).sort().slice(-MONTHS_KEPT)
    for (const key of Object.keys(target)) if (!keep.includes(key)) delete target[key]
  }
  /** @returns {Promise<Months>} */
  async function readFileMonths() {
    if (!path) return {}
    try {
      const raw = JSON.parse(await readFile(path, 'utf8'))
      return raw && raw.version === 1 && raw.months && typeof raw.months === 'object' ? raw.months : {}
    } catch {
      return {}
    }
  }

  /** Reads the file and keeps whatever was recorded before it arrived. */
  async function load() {
    const fromFile = await readFileMonths()
    /** @type {Months} */
    const next = {}
    add(next, fromFile)
    add(next, pending)
    months = next
    trim(months)
  }

  /**
   * Adds this process's pending counts to the file as it is now. Two DSH
   * processes may flush at once, so the whole read-merge-write cycle runs under
   * the shared writer lock; a timed-out or failed attempt keeps the delta for
   * the next flush.
   */
  async function flush() {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!path || !Object.keys(pending).length) return
    const delta = pending
    pending = {}
    try {
      // withFileLock needs the directory for its `<file>.lock` sibling.
      await mkdir(dirname(path), { recursive: true })
      /** @type {Months} */
      let merged = {}
      await withFileLock(path, async () => {
        /** @type {Months} */
        const next = {}
        add(next, await readFileMonths())
        add(next, delta)
        trim(next)
        merged = next
        await writeFileAtomic(path, JSON.stringify({ version: 1, months: next }), { mode: 0o600 })
      }, { waitMs: FLUSH_LOCK_WAIT_MS })
      /** @type {Months} */
      const view = {}
      add(view, merged)
      add(view, pending)
      months = view
    } catch {
      // keep the counts for the next attempt
      add(pending, delta)
    }
  }

  return {
    load,
    flush,
    /**
     * @param {string} provider
     * @param {string} model
     * @param {import('./prices.js').Usage} usage
     * @param {{ cacheTtl?: '5m'|'1h', billing?: string }} [extra] `billing: 'api'` marks a call paid by an API key
     */
    record(provider, model, usage, extra = {}) {
      if (!PROVIDER.test(String(provider)) || !usage || typeof usage !== 'object') return
      const entry = blank()
      entry.calls = 1
      for (const key of /** @type {const} */ (['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'])) {
        const value = usage[key]
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) entry[key] = value
      }
      const value = listPrice(provider, model, usage, extra)
      if (value !== undefined) {
        entry.priced = 1
        entry.valueUsd = value
        if (extra.billing === 'api') /** @type {any} */ (entry)[API_VALUE] = value
      }
      const one = { [monthOf(now())]: { [provider]: entry } }
      add(months, one)
      add(pending, one)
      trim(months)
      // Memory only: after a restart the recent window starts empty and the month totals carry the file.
      const recent = recentCalls.get(provider) || []
      recent.push({
        input: tokenCount(usage.inputTokens),
        cacheRead: tokenCount(usage.cacheReadTokens),
        cacheWrite: tokenCount(usage.cacheWriteTokens)
      })
      if (recent.length > RECENT_LIMIT) recent.splice(0, recent.length - RECENT_LIMIT)
      recentCalls.set(provider, recent)
      if (path && !timer) {
        /** @type {any} */
        const handle = setTimeout(() => { void flush() }, options.writeDelayMs ?? 5000)
        handle.unref?.()
        timer = handle
      }
    },
    /**
     * This month's list-price value of calls billed to an API key, in USD,
     * summed over `providers` (every provider when omitted).
     * @param {Iterable<string>} [providers]
     */
    apiSpendUsd(providers) {
      const bucket = months[monthOf(now())] || {}
      const wanted = providers ? new Set(providers) : undefined
      let total = 0
      for (const [provider, entry] of Object.entries(bucket)) {
        if (wanted && !wanted.has(provider)) continue
        const value = /** @type {any} */ (entry)[API_VALUE]
        if (typeof value === 'number' && Number.isFinite(value)) total += value
      }
      return Math.round(total * 1_000_000) / 1_000_000
    },
    /**
     * This month's value per provider, with the plan price when one is set.
     * @param {Record<string, number>} [planPrices] USD per month
     */
    summary(planPrices = {}) {
      const month = monthOf(now())
      const bucket = months[month] || {}
      return {
        month,
        pricesChecked: PRICES_CHECKED,
        providers: Object.entries(bucket).map(([provider, entry]) => {
          const plan = planPrices[provider]
          const recent = recentCalls.get(provider) || []
          const recentInput = recent.reduce((sum, call) => sum + call.input, 0)
          const recentRead = recent.reduce((sum, call) => sum + call.cacheRead, 0)
          const recentWrite = recent.reduce((sum, call) => sum + call.cacheWrite, 0)
          return {
            provider,
            calls: entry.calls,
            unpriced: entry.calls - entry.priced,
            valueUsd: Math.round(entry.valueUsd * 100) / 100,
            tokens: entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens,
            // cacheRead / everything that entered the prompt cache; null without a prompt.
            cacheHitRate: ratio(entry.cacheReadTokens, entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens),
            recentCacheHitRate: ratio(recentRead, recentInput + recentRead + recentWrite),
            recentCalls: recent.length,
            // A recent call that read no cache at all sent a fresh, large prompt.
            cacheMisses: recent.filter(call => call.cacheRead === 0 && call.input + call.cacheWrite > FULL_MISS_TOKENS).length,
            ...(typeof plan === 'number' && plan > 0
              ? { planUsd: plan, multiple: Math.round((entry.valueUsd / plan) * 100) / 100 }
              : {})
          }
        })
      }
    }
  }
}
