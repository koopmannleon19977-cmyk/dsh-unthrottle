/**
 * The plan-unit ledger: one row per served call, priced in the plan's own unit.
 *
 * A subscription reports how full a window is, never what a call cost. The
 * ledger books the call's token classes and its learned share, keeps the
 * account headers as the bank statement, and records the difference between
 * what the headers grew by and what this process booked as `unattributed`.
 * It stores ids, timestamps, counters and shares only: no prompt, answer or
 * tool argument ever reaches the file.
 */

import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { windowLengthMs } from './windows.js'
import { withFileLock, writeFileAtomic } from './vendor/dsh-atomic-write.js'

export const LEDGER_VERSION = 1
export const LEDGER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const LEDGER_MAX_ENTRIES = 5000
export const LEDGER_FLUSH_DELAY_MS = 1000
export const RECONCILIATION_LIMIT = 2000
export const RECONCILIATION_EPSILON = 0.001
export const RESET_DROP = 0.005
/** How far back the summary lists calls. */
export const LEDGER_VIEW_MS = 7 * 24 * 60 * 60 * 1000

const FLUSH_LOCK_WAIT_MS = 500
const ID = /^[A-Za-z0-9_.:@/-]{1,160}$/
const WINDOW = /^[a-z0-9_-]{1,24}$/
const CLASS_NAMES = Object.freeze(['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'])

/** @param {string} [home] */
export function ledgerPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-ledger.json')
}

/** @param {unknown} value @param {number} [fallback] */
const number = (value, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

/** @param {unknown} value @returns {number|undefined} */
const nonNegative = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

/** @param {unknown} value @returns {string|undefined} */
const ident = (value) => (typeof value === 'string' && ID.test(value) ? value : undefined)

/** @param {number} value @param {number} [digits] */
const round = (value, digits = 6) => Math.round(value * 10 ** digits) / 10 ** digits

/** @param {Record<string, number>} share */
function roundShare(share) {
  const out = {}
  for (const [window, value] of Object.entries(share)) out[window] = round(value, 6)
  return out
}

/** @param {any} raw */
function normalizeClasses(raw) {
  const classes = {}
  for (const name of CLASS_NAMES) classes[name] = Math.max(0, Math.round(number(raw?.[name])))
  return classes
}

/** @param {any} raw */
function normalizeShare(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const window = typeof raw.window === 'string' && WINDOW.test(raw.window) ? raw.window : undefined
  const value = nonNegative(raw.value)
  // An out-of-range share is dropped, not clamped: a clamped 1.0 would book a
  // false 100 % of the window. The call still books its USD, unshared.
  if (!window || value === undefined || value > 1) return undefined
  return { window, value: round(value, 6) }
}

const SHARE_WINDOWS_MAX = 4

/**
 * Every window a call has a share of, the primary one first; one share per
 * window, the first valid one wins.
 * @param {any} primary a normalized share or undefined
 * @param {unknown} list raw shares
 * @returns {Array<{ window: string, value: number }>}
 */
function normalizeShares(primary, list) {
  /** @type {Map<string, { window: string, value: number }>} */
  const byWindow = new Map()
  if (primary) byWindow.set(primary.window, primary)
  if (Array.isArray(list)) {
    for (const raw of list) {
      const share = normalizeShare(raw)
      if (share && !byWindow.has(share.window)) byWindow.set(share.window, share)
    }
  }
  return [...byWindow.values()].slice(0, SHARE_WINDOWS_MAX)
}

/**
 * The shares of a stored entry: `shares` when it spans several windows, else
 * its one `share`.
 * @param {any} entry
 * @returns {ReadonlyArray<{ window: string, value: number }>}
 */
function sharesOf(entry) {
  if (Array.isArray(entry.shares)) return entry.shares
  return entry.share ? [entry.share] : []
}

/** @param {any} raw @param {number} now */
function normalizeEntry(raw, now) {
  if (!raw || typeof raw !== 'object') return undefined
  const provider = ident(raw.provider)
  const account = ident(raw.account)
  const model = ident(raw.model)
  const client = ident(raw.client)
  if (!provider || !account || !model || !client) return undefined
  const at = number(raw.at, now)
  if (!(at > 0)) return undefined
  const sessionId = ident(raw.sessionId)
  const purpose = ident(raw.purpose)
  const shares = normalizeShares(normalizeShare(raw.share), raw.shares)
  const share = shares[0]
  const usd = nonNegative(raw.usd)
  return {
    at,
    provider,
    account,
    model,
    client,
    ...(sessionId ? { sessionId } : {}),
    ...(purpose ? { purpose } : {}),
    classes: normalizeClasses(raw.classes),
    usd: usd === undefined ? 0 : round(usd, 9),
    ...(share ? { share } : {}),
    // The fullest window is `share`; the others ride along only when present.
    ...(shares.length > 1 ? { shares } : {}),
    basis: raw.basis === 'meter' ? 'meter' : 'list',
    // A failed pool attempt, booked apart from the call that was served.
    ...(raw.attempt === 'failed' || raw.attempt === 'repair' ? { attempt: raw.attempt } : {}),
    ...(raw.estimated === true ? { estimated: true } : {})
  }
}

/** @param {any} raw */
function normalizeReconciliation(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const account = ident(raw.account)
  const window = typeof raw.window === 'string' && WINDOW.test(raw.window) ? raw.window : undefined
  const at = number(raw.at)
  if (!account || !window || !(at > 0)) return undefined
  const delta = number(raw.delta)
  const booked = number(raw.booked)
  const unattributed = number(raw.unattributed)
  if (!Number.isFinite(delta) || !Number.isFinite(booked) || !Number.isFinite(unattributed)) return undefined
  return { at, account, window, delta: round(delta, 4), booked: round(booked, 4), unattributed: round(unattributed, 4) }
}

/** @param {ReadonlyArray<any>} list */
function normalizeReconciliations(list) {
  if (!Array.isArray(list)) return []
  return list.map(normalizeReconciliation).filter(Boolean).sort((a, b) => a.at - b.at)
}

/**
 * The persisted window state of one account window, keyed `account|window`:
 * the last reading every process saw and the last reset any of them saw.
 * @param {unknown} key
 */
function windowKeyOk(key) {
  if (typeof key !== 'string') return false
  const cut = key.lastIndexOf('|')
  return cut > 0 && ID.test(key.slice(0, cut)) && WINDOW.test(key.slice(cut + 1))
}

/** @param {any} raw @returns {Map<string, { at: number, utilization: number }>} */
function normalizeSeen(raw) {
  const out = new Map()
  if (!raw || typeof raw !== 'object') return out
  for (const [key, value] of Object.entries(raw)) {
    if (!windowKeyOk(key) || !Array.isArray(value)) continue
    const [at, utilization] = value
    if (typeof at === 'number' && at > 0 && typeof utilization === 'number' && utilization >= 0 && utilization <= 1) {
      out.set(key, { at, utilization })
    }
  }
  return out
}

/** @param {any} raw @returns {Map<string, number>} */
function normalizeResets(raw) {
  const out = new Map()
  if (!raw || typeof raw !== 'object') return out
  for (const [key, at] of Object.entries(raw)) {
    if (windowKeyOk(key) && typeof at === 'number' && at > 0) out.set(key, at)
  }
  return out
}

/** The later reading per window wins. @param {Map<string, { at: number, utilization: number }>} into @param {Map<string, { at: number, utilization: number }>} from */
function mergeSeenInto(into, from) {
  for (const [key, value] of from) {
    const have = into.get(key)
    if (!have || value.at > have.at) into.set(key, value)
  }
}

/** The later reset per window wins. @param {Map<string, number>} into @param {Map<string, number>} from */
function mergeResetsInto(into, from) {
  for (const [key, at] of from) if (!(into.get(key) >= at)) into.set(key, at)
}

/** @param {ReadonlyArray<any>} lists */
function mergeEntries(...lists) {
  const map = new Map()
  for (const list of lists) {
    for (const entry of list) map.set(JSON.stringify(entry), entry)
  }
  return [...map.values()].sort((a, b) => a.at - b.at)
}

/** @param {ReadonlyArray<any>} lists */
function mergeReconciliations(...lists) {
  const map = new Map()
  for (const list of lists) {
    for (const row of list) map.set(JSON.stringify(row), row)
  }
  return [...map.values()].sort((a, b) => a.at - b.at)
}

/**
 * @param {{
 *   path?: string,
 *   now?: () => number,
 *   maxAgeMs?: number,
 *   maxEntries?: number,
 *   flushDelayMs?: number
 * }} [options]
 */
export function createLedger(options = {}) {
  const path = options.path
  const now = options.now || Date.now
  const maxAgeMs = number(options.maxAgeMs, LEDGER_MAX_AGE_MS)
  const maxEntries = Math.max(1, Math.floor(number(options.maxEntries, LEDGER_MAX_ENTRIES)))
  const flushDelayMs = Math.max(0, number(options.flushDelayMs, LEDGER_FLUSH_DELAY_MS))

  /** @type {Array<any>} */
  let entries = []
  /** @type {Array<any>} */
  let reconciliations = []
  /** @type {Map<string, number>} last utilization by account|window */
  const readings = new Map()
  /** @type {Map<string, number>} booked share since the last reading */
  const booked = new Map()
  /** @type {Map<string, number>} when a window was last seen to reset, by account|window; shared through the file */
  const resets = new Map()
  /** @type {Map<string, { at: number, utilization: number }>} the last reading any process saw; shared through the file */
  const seen = new Map()
  /** @type {any} */
  let timer
  /** @type {Promise<void>|undefined} */
  let flushing

  /** @param {string} account @param {string} window */
  const keyOf = (account, window) => account + '|' + window

  /** @param {ReadonlyArray<any>} list @returns {Array<any>} */
  const trim = (list) => {
    const at = now()
    const fresh = list.filter(entry => at - entry.at <= maxAgeMs)
    return fresh.length > maxEntries ? fresh.slice(fresh.length - maxEntries) : fresh
  }

  const schedule = () => {
    if (!path || timer) return
    /** @type {any} */
    const handle = setTimeout(() => { void flush() }, flushDelayMs)
    handle.unref?.()
    timer = handle
  }

  /** @param {string} file */
  async function readState(file) {
    try {
      const text = await readFile(file, 'utf8')
      const data = JSON.parse(text)
      if (!data || data.version !== LEDGER_VERSION) return { entries: [], reconciliations: [], seen: new Map(), resets: new Map() }
      const storedEntries = Array.isArray(data.entries)
        ? data.entries.map(entry => normalizeEntry(entry, now())).filter(Boolean)
        : []
      const storedRows = normalizeReconciliations(data.reconciliations)
      return { entries: storedEntries, reconciliations: storedRows, seen: normalizeSeen(data.readings), resets: normalizeResets(data.resets) }
    } catch {
      // A missing or corrupt file is an empty ledger; the meter file stays the
      // authority for what a percent is worth.
      return { entries: [], reconciliations: [], seen: new Map(), resets: new Map() }
    }
  }

  async function load() {
    if (!path) return
    const stored = await readState(path)
    entries = trim(mergeEntries(entries, stored.entries))
    reconciliations = mergeReconciliations(reconciliations, stored.reconciliations).slice(-RECONCILIATION_LIMIT)
    // The last reading before a restart lets the first one after it see a
    // reset; it is no baseline for unattributed growth, which stays per process.
    // A reading that arrived while the file was read is compared here.
    for (const [key, stale] of stored.seen) {
      const fresh = seen.get(key)
      if (fresh && fresh.at > stale.at && fresh.utilization < stale.utilization - RESET_DROP && !(resets.get(key) >= fresh.at)) {
        resets.set(key, fresh.at)
        schedule()
      }
    }
    mergeSeenInto(seen, stored.seen)
    mergeResetsInto(resets, stored.resets)
  }

  /**
   * Writes the ledger as it is when this flush gets its turn. A flush that
   * finds one in flight waits for it and then writes again: the one in flight
   * serialised its entries when it started, so returning its promise would
   * report a call booked after that as written while it is in memory only.
   */
  async function flush() {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!path) return
    while (flushing) await flushing
    flushing = (async () => {
      try {
        await mkdir(dirname(path), { recursive: true })
        /** @type {Array<any>} */
        let mergedEntries = entries
        /** @type {Array<any>} */
        let mergedRows = reconciliations
        await withFileLock(path, async () => {
          const stored = await readState(path)
          mergedEntries = trim(mergeEntries(stored.entries, entries))
          mergedRows = mergeReconciliations(stored.reconciliations, reconciliations).slice(-RECONCILIATION_LIMIT)
          mergeSeenInto(seen, stored.seen)
          mergeResetsInto(resets, stored.resets)
          await writeFileAtomic(path, JSON.stringify({
            version: LEDGER_VERSION,
            entries: mergedEntries,
            reconciliations: mergedRows,
            readings: Object.fromEntries([...seen].map(([key, value]) => [key, [value.at, value.utilization]])),
            resets: Object.fromEntries(resets)
          }), { mode: 0o600 })
        }, { waitMs: FLUSH_LOCK_WAIT_MS })
        // A call booked while the file was written is in the live list, not in
        // the merged one: keep both, so the next flush writes it.
        entries = trim(mergeEntries(mergedEntries, entries))
        reconciliations = mergeReconciliations(mergedRows, reconciliations).slice(-RECONCILIATION_LIMIT)
      } catch {
        // Keep the entries in memory; the next flush retries against the file.
      } finally {
        flushing = undefined
      }
    })()
    return flushing
  }

  /**
   * Book one served call. Unknown fields are dropped; an invalid share is
   * dropped but the call's USD still books.
   * @param {any} raw
   */
  function book(raw) {
    const entry = normalizeEntry(raw, now())
    if (!entry) return undefined
    entries.push(entry)
    if (entries.length > maxEntries) entries = entries.slice(entries.length - maxEntries)
    for (const share of sharesOf(entry)) {
      const key = keyOf(entry.account, share.window)
      booked.set(key, (booked.get(key) || 0) + share.value)
    }
    schedule()
    return entry
  }

  /**
   * One plan reading: reconcile the header growth against what was booked
   * since the previous reading.
   * @param {string} account
   * @param {{ at?: number, windows?: ReadonlyArray<{ window: string, utilization: number }>, bands?: ReadonlyArray<{ window: string, utilization: number }> }|undefined} observed
   */
  function reading(account, observed) {
    const id = ident(account)
    if (!id || !observed) return
    const at = number(observed.at, now())
    const listed = [
      ...(Array.isArray(observed.windows) ? observed.windows : []).map(raw => ({ raw, band: false })),
      ...(Array.isArray(observed.bands) ? observed.bands : []).map(raw => ({ raw, band: true }))
    ]
    for (const { raw, band } of listed) {
      const window = typeof raw?.window === 'string' && WINDOW.test(raw.window) ? raw.window : undefined
      const utilization = nonNegative(raw?.utilization)
      if (!window || utilization === undefined) continue
      const value = Math.min(1, utilization)
      const key = keyOf(id, window)
      // Utilization only grows inside a window: a drop against the last reading
      // any process saw, this one or one before a restart, is a reset.
      const last = seen.get(key)
      if (!last || at > last.at) {
        if (last && value < last.utilization - RESET_DROP) {
          resets.set(key, at)
          schedule()
        }
        seen.set(key, { at, utilization: value })
      }
      const previous = readings.get(key)
      readings.set(key, value)
      if (previous === undefined) continue
      const delta = value - previous
      if (delta < -RESET_DROP) {
        booked.delete(key)
        continue
      }
      // A model-scoped band is observed for its resets, but the ledger books only
      // account-wide shares, so its growth has no booked side to reconcile against.
      if (band) {
        booked.delete(key)
        continue
      }
      const bookedShare = booked.get(key) || 0
      const unattributed = delta - bookedShare
      if (Math.abs(unattributed) >= RECONCILIATION_EPSILON) {
        reconciliations.push({
          at,
          account: id,
          window,
          delta: round(delta, 4),
          booked: round(bookedShare, 4),
          unattributed: round(unattributed, 4)
        })
        if (reconciliations.length > RECONCILIATION_LIMIT) {
          reconciliations = reconciliations.slice(reconciliations.length - RECONCILIATION_LIMIT)
        }
        schedule()
      }
      booked.delete(key)
    }
  }

  /**
   * The share one session, purpose or account spent in a window.
   * @param {{ sessionId?: string, purpose?: string, account?: string, window?: string, since?: number, excludePurpose?: boolean }} [filter]
   */
  function spent(filter = {}) {
    const since = number(filter.since, 0)
    let total = 0
    for (const entry of entries) {
      if (entry.at < since || !entry.share) continue
      if (filter.sessionId && entry.sessionId !== filter.sessionId) continue
      if (filter.purpose && entry.purpose !== filter.purpose) continue
      if (filter.excludePurpose && entry.purpose) continue
      if (filter.account && entry.account !== filter.account) continue
      if (filter.window) {
        const share = sharesOf(entry).find(item => item.window === filter.window)
        if (share) total += share.value
        continue
      }
      total += entry.share.value
    }
    return round(total, 6)
  }

  /**
   * Where the current window of an account starts: the window length back
   * from now, or the last reset seen, whichever is later.
   * @param {string} account
   * @param {string} window
   */
  function windowSince(account, window) {
    const reset = resets.get(keyOf(account, window))
    return Math.max(now() - windowLengthMs(window), reset ?? Number.NEGATIVE_INFINITY)
  }

  /** The shares of an entry that fall inside their window's current span. @param {any} entry */
  function currentShares(entry) {
    return sharesOf(entry).filter(share => entry.at >= windowSince(entry.account, share.window))
  }

  /**
   * Window shares are summed per account and never across accounts: two plans
   * each at 60 % are not one at 120 %. A row keeps the sums by account; its
   * share of a window is the fullest account's.
   * @param {Map<string, Record<string, number>>} byAccount
   * @param {string} account
   * @param {ReadonlyArray<{ window: string, value: number }>} shares
   */
  function addShares(byAccount, account, shares) {
    let sums = byAccount.get(account)
    if (!sums) {
      sums = {}
      byAccount.set(account, sums)
    }
    for (const share of shares) sums[share.window] = (sums[share.window] || 0) + share.value
  }

  /** @param {Map<string, Record<string, number>>} byAccount @returns {Record<string, number>} */
  function fullestShares(byAccount) {
    /** @type {Record<string, number>} */
    const out = {}
    for (const sums of byAccount.values()) {
      for (const [window, value] of Object.entries(sums)) if (!(out[window] >= value)) out[window] = value
    }
    return out
  }

  /** @param {Map<string, any>} map @param {string} key @param {any} entry @param {ReadonlyArray<{ window: string, value: number }>} shares */
  function addGroup(map, key, entry, shares) {
    let row = map.get(key)
    if (!row) {
      row = { key, calls: 0, usd: 0, byAccount: new Map() }
      map.set(key, row)
    }
    row.calls += 1
    row.usd += entry.usd
    addShares(row.byAccount, entry.account, shares)
  }

  /** @param {Map<string, any>} map */
  function groupRows(map) {
    const rows = [...map.values()].map(row => ({
      key: row.key,
      calls: row.calls,
      usd: round(row.usd, 6),
      share: roundShare(fullestShares(row.byAccount))
    }))
    const total = row => Object.values(row.share).reduce((sum, value) => sum + value, 0) + row.usd / 1e6
    return rows.sort((a, b) => total(b) - total(a) || a.key.localeCompare(b.key))
  }

  /**
   * The calls of the last seven days by client, session, model and account,
   * each with its share of the current window only: a share booked before the
   * window's last reset or start belongs to an earlier window and is left out.
   * @param {{ since?: number, until?: number }} [options]
   */
  function summary(options = {}) {
    const at = now()
    const since = number(options.since, at - LEDGER_VIEW_MS)
    const until = number(options.until, Number.POSITIVE_INFINITY)
    const withAge = options.until === undefined
    const list = entries.filter(entry => {
      if (entry.at < since || entry.at > until) return false
      if (withAge && at - entry.at > maxAgeMs) return false
      return true
    })
    let usd = 0
    /** @type {Map<string, Record<string, number>>} */
    const totalsByAccount = new Map()
    const groups = {
      byClient: new Map(),
      bySession: new Map(),
      byModel: new Map(),
      byAccount: new Map()
    }
    let unbooked = 0
    for (const entry of list) {
      usd += entry.usd
      const shares = currentShares(entry)
      if (entry.share) {
        addShares(totalsByAccount, entry.account, shares)
      } else {
        unbooked += 1
      }
      addGroup(groups.byClient, entry.client, entry, shares)
      if (entry.sessionId) addGroup(groups.bySession, entry.sessionId, entry, shares)
      addGroup(groups.byModel, entry.model, entry, shares)
      addGroup(groups.byAccount, entry.account, entry, shares)
    }
    const rows = reconciliations.filter(row => row.at >= since && row.at <= until && row.at >= windowSince(row.account, row.window))
    return {
      entries: list.length,
      // With several plan accounts the totals are the fullest account's.
      totals: { usd: round(usd, 6), share: roundShare(fullestShares(totalsByAccount)) },
      byClient: groupRows(groups.byClient),
      bySession: groupRows(groups.bySession),
      byModel: groupRows(groups.byModel),
      byAccount: groupRows(groups.byAccount),
      unbooked,
      unattributed: {
        total: round(rows.reduce((sum, row) => sum + row.unattributed, 0), 6),
        rows: rows.slice(-20).map(row => ({ ...row }))
      }
    }
  }

  /** @param {number} [count] */
  function recent(count = 20) {
    return entries.slice(-Math.max(1, Math.floor(number(count, 20)))).map(entry => ({
      ...entry,
      classes: { ...entry.classes },
      ...(entry.share ? { share: { ...entry.share } } : {}),
      ...(Array.isArray(entry.shares) ? { shares: entry.shares.map(share => ({ ...share })) } : {})
    }))
  }

  /**
   * When this process last saw the window of an account reset, or undefined:
   * spend before it belongs to the previous window.
   * @param {string} account
   * @param {string} window
   * @returns {number|undefined}
   */
  function windowStart(account, window) {
    return resets.get(keyOf(account, window))
  }

  /**
   * The accounts with a call since a time, sorted.
   * @param {{ since?: number }} [filter]
   * @returns {string[]}
   */
  function accounts(filter = {}) {
    const since = number(filter.since, 0)
    return [...new Set(entries.filter(entry => entry.at >= since).map(entry => entry.account))].sort()
  }

  return { load, flush, book, reading, spent, windowStart, summary, recent, accounts, size: () => entries.length }
}
