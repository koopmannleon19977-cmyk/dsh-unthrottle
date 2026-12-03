/**
 * The replay: which prompt-cache and context policy would have cost the least
 * on the requests a session log already recorded.
 *
 * The model is Anthropic's prefix cache as far as the logs measure it. A
 * conversation keeps one cache entry at a time; the entry holds the cacheable
 * part of the prompt of the last request: everything except the uncached input
 * tokens (`inputTokens`), which are never written to the cache and are priced
 * at the input weight in every policy. The next request reads the shorter of
 * the two cacheable prompts when the entry is still alive and writes the rest,
 * which is what a growing conversation does. An entry dies after its TTL (5
 * minutes or 1 hour); every read and write refreshes it. A changed tool list, a
 * compaction or a model switch rewrites the prefix behind the first difference,
 * so those requests write their whole prompt and read nothing.
 *
 * Two effects the naive model misses are learned from the logs on one half of
 * the sessions and applied to the other half:
 *
 * - Cross-session static prefix. A session's first request can read the prefix
 *   the provider caches first — the tool schemas plus the system prompt — when
 *   another session with the same digest, provider and model wrote it within the
 *   TTL. The size of that prefix is learned from the first requests that hit:
 *   their measured `cacheReadTokens`.
 * - Partial read after a compaction. DSH compaction keeps a share of the cached
 *   prompt; the first request after `compaction/end` reads it. The retained
 *   share is learned from the measured `cacheReadTokens` of those requests.
 *
 * Two more facts the logs carry decide a request without a learned parameter. A
 * background call with a purpose (a compaction summary) is a fresh prompt: it
 * shares the static prefix at most, never the conversation entry. A prompt that
 * shrank by more than two percent was rewritten without a `compaction/end`
 * event (a context reset); its cached prefix is gone and only the static prefix
 * can still be read.
 *
 * The sessions are split deterministically by id hash: parameters are learned
 * on the learn half, calibration is reported on the holdout half and overall,
 * and only a calibrated holdout lets the report recommend a policy.
 *
 * P0 is the router as it runs today: one hour for turns, five minutes for a
 * background call with a purpose (`resolveCacheTtl('auto', purpose)`). The other
 * policies move one lever each and are priced with the same weights:
 * input-token equivalents, by default the API list multipliers (read 0.1,
 * 5-minute write 1.25, 1-hour write 2, output 5, input 1). A policy that adds
 * work pays for it: P4 charges a summary call for every compaction it
 * simulates, and P5 prices the tool union it needs (or is labelled an upper
 * bound when no static prefix size could be learned).
 *
 * Known limit: the Anthropic prompt cache looks back at most 20 content blocks
 * before a cache breakpoint, and a write happens only at the breakpoint
 * (https://docs.claude.com/en/docs/build-with-claude/prompt-caching). The logs
 * carry token counts, not blocks, so a breakpoint that lags the prompt cannot be
 * modelled; the residual is reported per cause and origin instead of being
 * explained away.
 */

import { createHash } from 'node:crypto'

/** Cache lifetimes in milliseconds. */
export const TTL_MS = Object.freeze({ '5m': 5 * 60 * 1000, '1h': 60 * 60 * 1000 })
/** Above this relative error on reads or writes the run is not calibrated. */
export const CALIBRATION_LIMIT = 0.05
/** A policy must save at least this share on the holdout half to be recommended. */
export const MIN_HOLDOUT_SAVING = 0.02
/** Compaction prompt thresholds P4 tests. */
export const COMPACTION_THRESHOLDS = Object.freeze([300_000, 400_000])
/** API list multipliers relative to one input token. */
export const DEFAULT_WEIGHTS = Object.freeze({ input: 1, read: 0.1, write5m: 1.25, write1h: 2, output: 5 })

/**
 * @typedef {{ input: number, read: number, write5m: number, write1h: number, output: number,
 *   inputPricePerMTok: number | null, percentRate: number | null }} Weights
 * @typedef {{ id: string, label: string, detail: string }} Policy
 * @typedef {{ readTokens: number, write5mTokens: number, write1hTokens: number, outputTokens: number,
 *   inputTokens: number, promptTokens: number, requests: number }} TokenTotals
 * @typedef {{ readTokens: number, write5mTokens: number, write1hTokens: number, outputTokens: number,
 *   inputTokens: number }} WeekTokens
 * @typedef {{ compactions: number, prefixReadTokens: number, retainedReadTokens: number,
 *   summaryReadTokens: number, summaryWrite5mTokens: number, summaryWrite1hTokens: number,
 *   summaryOutputTokens: number }} Components
 * @typedef {{ ttl: 'p0' | '5m' | '1h', freezeToolset?: boolean, unionTools?: boolean, compactionAt?: number, spawnRetention?: boolean }} PolicySettings
 * @typedef {{
 *   compactionSize: number, retainedShare?: number, summaryOutput?: number,
 *   summaryReadShare?: number, extendRetention?: Set<number>, unionExtra?: number,
 *   parameters?: Parameters
 * }} PolicyContext
 * @typedef {{
 *   prefixSizes: Map<string, number>, prefixFallback: number, prefixMax: number,
 *   retainedShare: number, retainedSamples: number, summaryOutput: number,
 *   summarySamples: number, summaryReadShare: number, summaryReadSamples: number,
 *   p5Priced: boolean
 * }} Parameters
 * @typedef {{ prompt: number, expiresAt: number }} CacheEntry
 * @typedef {{ entry: CacheEntry | null, drop: number, compactions: number }} ReplayState
 */

/** The policies the twin compares, in the order the router would consider them. */
export const POLICIES = Object.freeze([
  Object.freeze({ id: 'P0', label: 'current', detail: '1h for turns, 5m for background calls with a purpose' }),
  Object.freeze({ id: 'P1', label: 'all 1h', detail: 'a 1h cache for every Claude call' }),
  Object.freeze({ id: 'P2', label: 'all 5m', detail: 'a 5m cache for every Claude call' }),
  Object.freeze({ id: 'P3', label: 'retention on spawn', detail: 'the request directly before a child starts gets 1h, else P0' }),
  Object.freeze({ id: 'P4a', label: 'compact at 300k', detail: 'P0 plus an earlier compaction at 300k prompt tokens' }),
  Object.freeze({ id: 'P4b', label: 'compact at 400k', detail: 'P0 plus an earlier compaction at 400k prompt tokens' }),
  Object.freeze({ id: 'P5', label: 'toolset freeze (upper)', detail: 'P0 without the breaks a toolset change causes, plus the union tool cost' }),
  Object.freeze({ id: 'P5b', label: 'freeze, no union cost', detail: 'the same freeze without the union tool cost: the later tools are simply dropped' })
])

/** @type {Record<string, PolicySettings>} */
const SETTINGS = {
  P0: { ttl: 'p0' },
  P1: { ttl: '1h' },
  P2: { ttl: '5m' },
  P3: { ttl: 'p0', spawnRetention: true },
  P4a: { ttl: 'p0', compactionAt: COMPACTION_THRESHOLDS[0] },
  P4b: { ttl: 'p0', compactionAt: COMPACTION_THRESHOLDS[1] },
  P5: { ttl: 'p0', freezeToolset: true, unionTools: true },
  P5b: { ttl: 'p0', freezeToolset: true }
}

/**
 * @param {string} id
 * @returns {Policy}
 */
export function policyById(id) {
  const policy = POLICIES.find(candidate => candidate.id === id)
  if (!policy) throw new RangeError(`unknown twin policy: ${JSON.stringify(String(id)).slice(0, 32)}`)
  return policy
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function multiplier(value, name) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) {
    throw new TypeError(`weight ${name} must be a non-negative number, got ${JSON.stringify(value)}`)
  }
  return number
}

/**
 * Normalizes a weights document. Accepts the flat shape the CLI documents, the
 * `multipliers` / `classes` wrapper M1 writes and the common aliases; every
 * missing class keeps its list multiplier.
 *
 * @param {any} [source]
 * @returns {Weights}
 */
export function normalizeWeights(source) {
  const root = source && typeof source === 'object' && !Array.isArray(source) ? source : {}
  const nested = root.multipliers && typeof root.multipliers === 'object' ? root.multipliers
    : root.classes && typeof root.classes === 'object' ? root.classes
      : root.weights && typeof root.weights === 'object' ? root.weights
        : {}
  /** @param {string[]} keys @param {number} fallback */
  const pick = (keys, fallback) => {
    for (const key of keys) {
      if (root[key] !== undefined) return multiplier(root[key], key)
      if (nested[key] !== undefined) return multiplier(nested[key], key)
    }
    return fallback
  }
  const input = pick(['input', 'inputToken', 'inputMultiplier'], DEFAULT_WEIGHTS.input)
  if (!(input > 0)) throw new TypeError('weight input must be greater than 0')
  const read = pick(['read', 'cacheRead', 'readMultiplier'], DEFAULT_WEIGHTS.read)
  const write5m = pick(['write5m', 'write5', 'cacheWrite5m', 'write5mMultiplier'], DEFAULT_WEIGHTS.write5m)
  const write1h = pick(['write1h', 'cacheWrite1h', 'write1hMultiplier'], DEFAULT_WEIGHTS.write1h)
  const output = pick(['output', 'outputMultiplier'], DEFAULT_WEIGHTS.output)
  /** @param {string[]} keys */
  const optional = (keys) => {
    for (const key of keys) {
      if (root[key] === undefined || root[key] === null) continue
      const value = root[key]
      const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) {
        throw new TypeError(`weight ${key} must be a non-negative number, got ${JSON.stringify(value)}`)
      }
      return number
    }
    return null
  }
  return {
    input, read, write5m, write1h, output,
    inputPricePerMTok: optional(['inputPricePerMTok', 'inputPricePerMillion', 'inputPrice', 'usdPerMTok']),
    percentRate: optional(['percentRate', 'usdPerPercent'])
  }
}

/**
 * The weighted cost of a token mix, in input-token equivalents.
 * @param {{ readTokens: number, write5mTokens: number, write1hTokens: number, outputTokens: number,
 *   inputTokens?: number }} totals
 * @param {Weights} weights
 * @returns {number}
 */
export function costOf(totals, weights) {
  return totals.readTokens * weights.read
    + totals.write5mTokens * weights.write5m
    + totals.write1hTokens * weights.write1h
    + totals.outputTokens * weights.output
    + (Number(totals.inputTokens) || 0) * weights.input
}

/**
 * The plan share of a cost delta, when the caller supplied both an input price
 * and a rate per percent. Returns null otherwise.
 * @param {number} units
 * @param {Weights} weights
 * @returns {number | null}
 */
export function planPercent(units, weights) {
  if (weights.inputPricePerMTok === null || weights.percentRate === null || weights.percentRate === 0) return null
  return (units * weights.inputPricePerMTok / 1_000_000) / weights.percentRate
}

/**
 * The ISO-8601 week of a timestamp, as `YYYY-Www`, in UTC. Week 1 is the week
 * that holds January 4th, so December days can belong to the next year.
 * @param {number} time
 * @returns {string}
 */
export function isoWeek(time) {
  const date = new Date(time)
  const weekday = (date.getUTCDay() + 6) % 7
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - weekday + 3))
  const year = thursday.getUTCFullYear()
  const january4 = new Date(Date.UTC(year, 0, 4))
  const week1Monday = january4.getTime() - ((january4.getUTCDay() + 6) % 7) * 24 * 60 * 60 * 1000
  const week = 1 + Math.floor((thursday.getTime() - week1Monday) / (7 * 24 * 60 * 60 * 1000))
  return `${year}-W${String(week).padStart(2, '0')}`
}

/**
 * @param {number[]} values
 * @returns {number}
 */
export function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}

/**
 * The prompt size the logs show right after a compaction: the median of the
 * first request after a compaction. Without one, half of the median prompt is
 * used and the result is flagged as estimated.
 * @param {{ requests: { compacted?: boolean, priming?: boolean, promptTokens: number }[] }[]} sessions
 * @returns {{ tokens: number, samples: number, source: 'measured' | 'estimated' }}
 */
export function compactionSize(sessions) {
  /** @type {number[]} */
  const after = []
  /** @type {number[]} */
  const all = []
  for (const session of sessions) {
    for (const request of session.requests) {
      if (request.priming) continue
      if (request.promptTokens > 0) all.push(request.promptTokens)
      if (request.compacted && request.promptTokens > 0) after.push(request.promptTokens)
    }
  }
  if (after.length > 0) return { tokens: median(after), samples: after.length, source: 'measured' }
  return { tokens: Math.round(median(all) / 2), samples: 0, source: 'estimated' }
}

/**
 * For every parent session, the windows in which one of its children was live.
 * @param {{ id: string, parentId: string | null, start: number | null, end: number | null }[]} sessions
 * @returns {Map<string, [number, number][]>}
 */
export function spawnWindows(sessions) {
  /** @type {Map<string, [number, number][]>} */
  const windows = new Map()
  for (const session of sessions) {
    if (!session.parentId) continue
    const start = typeof session.start === 'number' ? session.start : 0
    const end = typeof session.end === 'number' ? Math.max(session.end, start) : start
    const list = windows.get(session.parentId)
    if (list) list.push([start, end])
    else windows.set(session.parentId, [[start, end]])
  }
  return windows
}

/**
 * The indices of the requests P3 extends: for every child start, the request
 * directly before it, when it is at most five minutes earlier. A request inside
 * the child window is not the one that keeps the parent's entry alive.
 * @param {{ time: number }[]} requests
 * @param {[number, number][]} windows
 * @returns {Set<number>}
 */
export function retentionIndices(requests, windows) {
  /** @type {Set<number>} */
  const indices = new Set()
  for (const [start] of windows) {
    let last = -1
    for (let index = 0; index < requests.length; index += 1) {
      if (requests[index].time <= start) last = index
    }
    if (last >= 0 && start - requests[last].time <= TTL_MS['5m']) indices.add(last)
  }
  return indices
}

/**
 * @param {PolicySettings} settings
 * @param {{ time: number, purpose?: string | null }} request
 * @param {PolicyContext} context
 * @param {number} [index]
 * @returns {'5m' | '1h'}
 */
export function ttlFor(settings, request, context, index = -1) {
  if (settings.spawnRetention && index >= 0 && context.extendRetention && context.extendRetention.has(index)) return '1h'
  if (settings.ttl === '1h') return '1h'
  if (settings.ttl === '5m') return '5m'
  return request.purpose ? '5m' : '1h'
}

/**
 * @returns {TokenTotals}
 */
function emptyTotals() {
  return { readTokens: 0, write5mTokens: 0, write1hTokens: 0, outputTokens: 0, inputTokens: 0, promptTokens: 0, requests: 0 }
}

/**
 * @returns {Components}
 */
function emptyComponents() {
  return {
    compactions: 0, prefixReadTokens: 0, retainedReadTokens: 0,
    summaryReadTokens: 0, summaryWrite5mTokens: 0, summaryWrite1hTokens: 0, summaryOutputTokens: 0
  }
}

/**
 * @returns {Parameters}
 */
export function emptyParameters() {
  return {
    prefixSizes: new Map(), prefixFallback: 0, prefixMax: 0,
    retainedShare: 0, retainedSamples: 0, summaryOutput: 0, summarySamples: 0,
    summaryReadShare: 0, summaryReadSamples: 0, p5Priced: false
  }
}

/**
 * The learned size of a static prefix. A digest that never hit on the learn
 * half falls back to the median of the prefixes that did, so a writer that
 * appears only in the holdout can still be read.
 * @param {Parameters} parameters
 * @param {string | null | undefined} key
 * @returns {number}
 */
export function prefixSizeFor(parameters, key) {
  if (!key) return 0
  const exact = parameters.prefixSizes.get(key)
  if (exact !== undefined) return exact
  return parameters.prefixFallback
}

/**
 * The deterministic half of a session. The id hash makes the split stable
 * across runs, so a report can be replayed.
 * @param {string} id
 * @returns {'learn' | 'holdout'}
 */
export function sessionHalf(id) {
  const byte = createHash('sha1').update(String(id)).digest()[0]
  return byte % 2 === 1 ? 'holdout' : 'learn'
}

/**
 * @param {{ id: string }[]} sessions
 * @returns {{ learn: any[], holdout: any[], holdoutIds: Set<string> }}
 */
export function splitSessions(sessions) {
  const learn = []
  const holdout = []
  /** @type {Set<string>} */
  const holdoutIds = new Set()
  for (const session of sessions) {
    if (sessionHalf(session.id) === 'holdout') {
      holdout.push(session)
      holdoutIds.add(session.id)
    } else {
      learn.push(session)
    }
  }
  return { learn, holdout, holdoutIds }
}

/**
 * Learns the parameters the replay cannot derive per request: the static prefix
 * sizes (from the first request of a session that hit), the retained share after
 * a compaction and the median summary output. Only requests that are not
 * priming count as evidence.
 * @param {{ requests: import('./trace.js').TraceRequest[] }[]} sessions
 * @returns {Parameters}
 */
export function learnParameters(sessions) {
  /** @type {Map<string, number[]>} */
  const prefixSamples = new Map()
  /** @type {number[]} */
  const firstHits = []
  let retainedRead = 0
  let retainedPrompt = 0
  let retainedSamples = 0
  let summaryRead = 0
  let summaryPrompt = 0
  let summaryReadSamples = 0
  /** @type {number[]} */
  const summaryOutputs = []
  for (const session of sessions) {
    const first = session.requests[0]
    if (first && !first.priming && first.prefixKey && first.cacheReadTokens > 0) {
      const list = prefixSamples.get(first.prefixKey)
      if (list) list.push(first.cacheReadTokens)
      else prefixSamples.set(first.prefixKey, [first.cacheReadTokens])
      firstHits.push(first.cacheReadTokens)
    }
    for (const request of session.requests) {
      if (request.priming) continue
      // A compaction without a measured read is evidence too: its retained
      // share is zero, not a missing sample.
      if (request.compacted === true && request.promptTokens > 0) {
        retainedRead += request.cacheReadTokens
        retainedPrompt += request.promptTokens
        retainedSamples += 1
      }
      if (request.purpose === 'compaction' && request.promptTokens > 0) {
        summaryRead += request.cacheReadTokens
        summaryPrompt += request.promptTokens
        summaryReadSamples += 1
      }
      if (request.purpose === 'compaction' && request.outputTokens > 0) summaryOutputs.push(request.outputTokens)
    }
  }
  /** @type {Map<string, number>} */
  const prefixSizes = new Map()
  for (const [key, samples] of prefixSamples) prefixSizes.set(key, median(samples))
  const sizes = [...prefixSizes.values()]
  return {
    prefixSizes,
    prefixFallback: median(firstHits),
    prefixMax: sizes.length > 0 ? Math.max(...sizes) : (firstHits.length > 0 ? Math.max(...firstHits) : 0),
    // The share is the token-weighted ratio, not the median of per-request
    // ratios: it is the fraction of the replayed tokens that a compaction kept.
    retainedShare: retainedPrompt > 0 ? Math.min(1, retainedRead / retainedPrompt) : 0,
    retainedSamples,
    summaryOutput: summaryOutputs.length > 0 ? median(summaryOutputs) : 0,
    summarySamples: summaryOutputs.length,
    // How much of its own prompt a real compaction summary read from the cache;
    // a simulated summary reads exactly this share instead of the conversation
    // entry.
    summaryReadShare: summaryPrompt > 0 ? Math.min(1, summaryRead / summaryPrompt) : 0,
    summaryReadSamples,
    p5Priced: prefixSizes.size > 0
  }
}

/**
 * One request of the replay. Returns what the request read and wrote, the TTL
 * that priced the write and the modeled components the attribution reports.
 * @param {ReplayState} state
 * @param {import('./trace.js').TraceRequest} request
 * @param {PolicySettings} settings
 * @param {PolicyContext} context
 * @param {number} index
 * @param {Map<string, { expiresAt: number }>} prefixTable
 * @returns {{ hit: number, written: number, ttl: '5m' | '1h', promptTokens: number,
 *   inputTokens: number, outputTokens: number, components: Components }}
 */
function stepRequest(state, request, settings, context, index, prefixTable) {
  const time = Number(request.time) || 0
  const input = Math.max(0, request.inputTokens || 0)
  let prompt = Math.max(0, request.promptTokens || 0)
  const ttl = ttlFor(settings, request, context, index)
  const components = emptyComponents()
  let forced = request.compacted === true
  // A real compaction replaced the conversation: a drop the replay simulated
  // before it no longer applies, or the replay would shrink the real prompts.
  if (request.compacted === true) state.drop = 0
  if (settings.compactionAt !== undefined) {
    const size = Math.max(0, context.compactionSize)
    // The compaction floor only applies once a simulated compaction happened; a
    // fresh small conversation must not be inflated to the learned size.
    const reduced = Math.min(prompt, Math.max(size, prompt - state.drop))
    if (reduced >= settings.compactionAt) {
      const large = prompt
      state.drop = prompt - size
      prompt = size
      forced = true
      components.compactions = 1
      state.compactions += 1
      // The simulated compaction needs a summary call over the large prompt.
      // How much of its own prompt the provider caches is measured on the learn
      // half from the real summary calls; the rest is a write at the summary's
      // TTL, plus the median measured summary output.
      const summaryTtl = ttlFor(settings, { time, purpose: 'compaction' }, context)
      const largeCacheable = Math.max(0, large - input)
      const summaryShare = clamp(context.summaryReadShare ?? 0, 1)
      const summaryHit = Math.min(largeCacheable, Math.round(largeCacheable * summaryShare))
      const summaryWrite = Math.max(0, largeCacheable - summaryHit)
      components.summaryReadTokens = summaryHit
      if (summaryTtl === '5m') components.summaryWrite5mTokens = summaryWrite
      else components.summaryWrite1hTokens = summaryWrite
      components.summaryOutputTokens = Math.max(0, context.summaryOutput || 0)
      state.entry = { prompt: largeCacheable, expiresAt: time + TTL_MS[summaryTtl] }
    } else {
      prompt = reduced
    }
  }

  // P5 adds the union of the tools a frozen toolset would have to keep; P5b
  // prices only the break it removes, so it is the lower bound of the change.
  const unionExtra = settings.unionTools ? Math.max(0, context.unionExtra || 0) : 0
  prompt += unionExtra
  const cacheable = Math.max(0, prompt - input)
  const key = request.prefixKey ?? null
  const prefixEntry = key !== null ? prefixTable.get(key) : undefined
  const prefixAlive = prefixEntry !== undefined && time <= prefixEntry.expiresAt
  const parameters = context.parameters ?? emptyParameters()
  const prefixSize = prefixAlive ? Math.max(0, Math.min(cacheable, prefixSizeFor(parameters, key))) : 0

  if (request.priming) {
    state.entry = { prompt: cacheable, expiresAt: time + TTL_MS[ttl] }
    if (key !== null) prefixTable.set(key, { expiresAt: time + TTL_MS[ttl] })
    return { hit: 0, written: 0, ttl, promptTokens: 0, inputTokens: 0, outputTokens: 0, components }
  }

  const expired = state.entry === null || time > state.entry.expiresAt
  // A background call with a purpose (a compaction summary) is a fresh prompt:
  // it shares the static prefix at most, never the conversation entry. A prompt
  // that shrank was rewritten without a compaction event, so the entry is gone.
  const standalone = request.purpose === 'compaction'
  const rewrite = request.shrank === true && request.compacted !== true
  let invalid = expired || forced || request.modelChanged === true || standalone || rewrite
  if (!invalid && request.toolsetChanged === true && !settings.freezeToolset) invalid = true
  let hit = 0
  if (!invalid && state.entry !== null) {
    hit = Math.min(state.entry.prompt, cacheable)
  } else if (invalid && prefixAlive) {
    hit = prefixSize
    components.prefixReadTokens = prefixSize
  }
  if (request.compacted === true && (context.retainedShare ?? 0) > 0) {
    const base = state.entry !== null ? Math.min(state.entry.prompt, cacheable) : cacheable
    const retained = Math.min(cacheable, Math.round(base * (context.retainedShare ?? 0)))
    if (retained > hit) {
      components.retainedReadTokens += retained - hit
      hit = retained
    }
  }
  const written = Math.max(0, cacheable - hit)
  state.entry = { prompt: cacheable, expiresAt: time + TTL_MS[ttl] }
  if (key !== null) prefixTable.set(key, { expiresAt: time + TTL_MS[ttl] })
  return {
    hit,
    written,
    ttl,
    promptTokens: prompt,
    inputTokens: input,
    outputTokens: Math.max(0, request.outputTokens || 0) + components.summaryOutputTokens,
    components
  }
}

/**
 * Adds one replayed request to the totals and the week bucket.
 * @param {TokenTotals} totals
 * @param {Map<string, WeekTokens>} byWeek
 * @param {number} time
 * @param {ReturnType<typeof stepRequest>} result
 */
function accumulate(totals, byWeek, time, result) {
  const read = result.hit + result.components.summaryReadTokens
  const write5m = (result.ttl === '5m' ? result.written : 0) + result.components.summaryWrite5mTokens
  const write1h = (result.ttl === '1h' ? result.written : 0) + result.components.summaryWrite1hTokens
  totals.readTokens += read
  totals.write5mTokens += write5m
  totals.write1hTokens += write1h
  totals.outputTokens += result.outputTokens
  totals.inputTokens += result.inputTokens
  totals.promptTokens += result.promptTokens
  totals.requests += 1
  const week = isoWeek(time)
  const bucket = byWeek.get(week) ?? { readTokens: 0, write5mTokens: 0, write1hTokens: 0, outputTokens: 0, inputTokens: 0 }
  bucket.readTokens += read
  bucket.write5mTokens += write5m
  bucket.write1hTokens += write1h
  bucket.outputTokens += result.outputTokens
  bucket.inputTokens += result.inputTokens
  byWeek.set(week, bucket)
}

/**
 * Replays one session under one policy, alone: no other session can share its
 * static prefix. `simulateAll` is the cross-session replay.
 *
 * @param {{ requests: import('./trace.js').TraceRequest[] }} session
 * @param {string} policy
 * @param {PolicyContext} context
 * @returns {{ totals: TokenTotals, byWeek: Map<string, WeekTokens>, components: Components }}
 */
export function simulateSession(session, policy, context) {
  const settings = SETTINGS[policy]
  if (!settings) throw new RangeError(`unknown twin policy: ${JSON.stringify(String(policy)).slice(0, 32)}`)
  const totals = emptyTotals()
  /** @type {Map<string, WeekTokens>} */
  const byWeek = new Map()
  const components = emptyComponents()
  const state = { entry: null, drop: 0, compactions: 0 }
  const parameters = context.parameters ?? emptyParameters()
  const first = session.requests[0]
  const ownPrefix = first ? prefixSizeFor(parameters, first.prefixKey) : 0
  const replayContext = {
    compactionSize: Math.max(0, context.compactionSize || 0),
    retainedShare: context.retainedShare ?? parameters.retainedShare,
    summaryOutput: context.summaryOutput ?? parameters.summaryOutput,
    summaryReadShare: context.summaryReadShare ?? parameters.summaryReadShare,
    extendRetention: context.extendRetention,
    unionExtra: context.unionExtra ?? (settings.unionTools ? Math.max(0, parameters.prefixMax - ownPrefix) : 0),
    parameters
  }
  const prefixTable = new Map()
  session.requests.forEach((request, index) => {
    const result = stepRequest(state, request, settings, replayContext, index, prefixTable)
    if (request.priming) return
    accumulate(totals, byWeek, request.time, result)
    components.compactions += result.components.compactions
    components.prefixReadTokens += result.components.prefixReadTokens
    components.retainedReadTokens += result.components.retainedReadTokens
    components.summaryReadTokens += result.components.summaryReadTokens
    components.summaryWrite5mTokens += result.components.summaryWrite5mTokens
    components.summaryWrite1hTokens += result.components.summaryWrite1hTokens
    components.summaryOutputTokens += result.components.summaryOutputTokens
  })
  return { totals, byWeek, components }
}

/**
 * The requests of every session in one time-ordered stream. The ordering is what
 * lets a static prefix written by one session be read by the next.
 * @param {{ id: string, parentId: string | null, start: number | null, end: number | null, requests: import('./trace.js').TraceRequest[] }[]} sessions
 * @param {PolicySettings} settings
 * @param {Map<string, [number, number][]>} windows
 * @param {PolicyContext} base
 * @param {Parameters} parameters
 * @returns {{ events: { session: any, index: number, request: import('./trace.js').TraceRequest, context: PolicyContext }[], states: Map<string, ReplayState> }}
 */
function replayStream(sessions, settings, windows, base, parameters) {
  const events = []
  /** @type {Map<string, ReplayState>} */
  const states = new Map()
  for (const session of sessions) {
    states.set(session.id, { entry: null, drop: 0, compactions: 0 })
    const list = windows.get(session.id) ?? []
    const first = session.requests[0]
    const ownPrefix = first ? prefixSizeFor(parameters, first.prefixKey) : 0
    const unionExtra = settings.unionTools ? Math.max(0, parameters.prefixMax - ownPrefix) : 0
    const context = {
      compactionSize: base.compactionSize,
      retainedShare: parameters.retainedShare,
      summaryOutput: parameters.summaryOutput,
      summaryReadShare: parameters.summaryReadShare,
      extendRetention: settings.spawnRetention ? retentionIndices(session.requests, list) : undefined,
      unionExtra,
      parameters
    }
    for (let index = 0; index < session.requests.length; index += 1) {
      events.push({ session, index, request: session.requests[index], context })
    }
  }
  events.sort((left, right) => left.request.time - right.request.time
    || String(left.session.id).localeCompare(String(right.session.id))
    || left.index - right.index)
  return { events, states }
}

/**
 * Replays every request of every session in one time-ordered stream, so a static
 * prefix can cross sessions. Returns one record per request, including the
 * priming requests the aggregation skips.
 * @param {{ id: string, parentId: string | null, start: number | null, end: number | null, requests: import('./trace.js').TraceRequest[] }[]} sessions
 * @param {string} policy
 * @param {{ windows?: Map<string, [number, number][]>, compactionSize?: number,
 *   parameters?: Parameters }} [options]
 * @returns {{ session: any, index: number, request: import('./trace.js').TraceRequest,
 *   result: ReturnType<typeof stepRequest> }[]}
 */
export function replayRequests(sessions, policy, options = {}) {
  const settings = SETTINGS[policy]
  if (!settings) throw new RangeError('unknown twin policy: ' + JSON.stringify(String(policy)).slice(0, 32))
  const windows = options.windows ?? spawnWindows(sessions)
  const parameters = options.parameters ?? emptyParameters()
  const size = typeof options.compactionSize === 'number' ? options.compactionSize : 0
  const { events, states } = replayStream(sessions, settings, windows, { compactionSize: size }, parameters)
  /** @type {Map<string, { expiresAt: number }>} */
  const prefixTable = new Map()
  const records = []
  for (const event of events) {
    const state = states.get(event.session.id)
    if (!state) continue
    records.push({
      session: event.session,
      index: event.index,
      request: event.request,
      result: stepRequest(state, event.request, settings, event.context, event.index, prefixTable)
    })
  }
  return records
}

/**
 * Replays every session under one policy and aggregates the counted requests.
 * in one time-ordered stream, so a
 * static prefix can cross sessions. Sessions the `counted` predicate rejects
 * still replay (they prime the global prefix) but their tokens are not counted.
 * @param {{ id: string, parentId: string | null, start: number | null, end: number | null, requests: import('./trace.js').TraceRequest[] }[]} sessions
 * @param {string} policy
 * @param {{ windows?: Map<string, [number, number][]>, compactionSize?: number,
 *   parameters?: Parameters, counted?: (session: any) => boolean }} [options]
 * @returns {{ totals: TokenTotals, byWeek: Map<string, WeekTokens>, components: Components,
 *   byOrigin: Map<string, { totals: TokenTotals, components: Components }> }}
 */
export function simulateAll(sessions, policy, options = {}) {
  const settings = SETTINGS[policy]
  if (!settings) throw new RangeError(`unknown twin policy: ${JSON.stringify(String(policy)).slice(0, 32)}`)
  const windows = options.windows ?? spawnWindows(sessions)
  const parameters = options.parameters ?? emptyParameters()
  const counted = options.counted ?? (() => true)
  const size = typeof options.compactionSize === 'number' ? options.compactionSize : 0
  const totals = emptyTotals()
  /** @type {Map<string, WeekTokens>} */
  const byWeek = new Map()
  const components = emptyComponents()
  /** @type {Map<string, { totals: TokenTotals, components: Components }>} */
  const byOrigin = new Map()
  /** @type {Map<string, Map<string, WeekTokens>>} */
  const originWeeks = new Map()
  for (const { session: eventSession, request: eventRequest, result } of replayRequests(sessions, policy, { windows, compactionSize: size, parameters })) {
    if (eventRequest.priming || !counted(eventSession)) continue
    accumulate(totals, byWeek, eventRequest.time, result)
    components.compactions += result.components.compactions
    components.prefixReadTokens += result.components.prefixReadTokens
    components.retainedReadTokens += result.components.retainedReadTokens
    components.summaryReadTokens += result.components.summaryReadTokens
    components.summaryWrite5mTokens += result.components.summaryWrite5mTokens
    components.summaryWrite1hTokens += result.components.summaryWrite1hTokens
    components.summaryOutputTokens += result.components.summaryOutputTokens
    const group = originGroup(eventSession.origin)
    const bucket = byOrigin.get(group) ?? { totals: emptyTotals(), components: emptyComponents() }
    if (!originWeeks.has(group)) originWeeks.set(group, new Map())
    accumulate(bucket.totals, /** @type {Map<string, WeekTokens>} */ (originWeeks.get(group)), eventRequest.time, result)
    bucket.components.compactions += result.components.compactions
    bucket.components.prefixReadTokens += result.components.prefixReadTokens
    bucket.components.retainedReadTokens += result.components.retainedReadTokens
    bucket.components.summaryReadTokens += result.components.summaryReadTokens
    bucket.components.summaryWrite5mTokens += result.components.summaryWrite5mTokens
    bucket.components.summaryWrite1hTokens += result.components.summaryWrite1hTokens
    bucket.components.summaryOutputTokens += result.components.summaryOutputTokens
    byOrigin.set(group, bucket)
  }
  return { totals, byWeek, components, byOrigin }
}

/**
 * The origin group of a session: main, subagent, fork or the raw value's first
 * word for anything else.
 * @param {unknown} origin
 * @returns {string}
 */
export function originGroup(origin) {
  const text = String(origin ?? '').toLowerCase()
  if (text.includes('fork')) return 'fork'
  if (text.includes('subagent')) return 'subagent'
  if (text.includes('eval')) return 'eval'
  return 'main'
}

/**
 * What the logs measured over all Claude requests of the window.
 * @param {{ requests: import('./trace.js').TraceRequest[] }[]} sessions
 * @returns {{ readTokens: number, writeTokens: number, outputTokens: number, promptTokens: number,
 *   inputTokens: number, requests: number }}
 */
export function actualTotals(sessions) {
  const totals = { readTokens: 0, writeTokens: 0, outputTokens: 0, promptTokens: 0, inputTokens: 0, requests: 0 }
  for (const session of sessions) {
    for (const request of session.requests) {
      if (!request || request.priming) continue
      totals.readTokens += request.cacheReadTokens
      // The log does not say which TTL a measured write used; only the sum of
      // reads and writes is compared with the replay.
      totals.writeTokens += request.cacheWriteTokens
      totals.outputTokens += request.outputTokens
      totals.promptTokens += request.promptTokens
      totals.inputTokens += request.inputTokens
      totals.requests += 1
    }
  }
  return totals
}

/**
 * The measured totals per origin group.
 * @param {{ origin: string, requests: import('./trace.js').TraceRequest[] }[]} sessions
 * @returns {Map<string, { readTokens: number, writeTokens: number, outputTokens: number,
 *   promptTokens: number, inputTokens: number, requests: number }>}
 */
export function actualByOrigin(sessions) {
  /** @type {Map<string, { readTokens: number, writeTokens: number, outputTokens: number, promptTokens: number, inputTokens: number, requests: number }>} */
  const map = new Map()
  for (const session of sessions) {
    const group = originGroup(session.origin)
    const totals = map.get(group) ?? { readTokens: 0, writeTokens: 0, outputTokens: 0, promptTokens: 0, inputTokens: 0, requests: 0 }
    for (const request of session.requests) {
      if (request.priming) continue
      totals.readTokens += request.cacheReadTokens
      totals.writeTokens += request.cacheWriteTokens
      totals.outputTokens += request.outputTokens
      totals.promptTokens += request.promptTokens
      totals.inputTokens += request.inputTokens
      totals.requests += 1
    }
    map.set(group, totals)
  }
  return map
}

/**
 * @param {number} simulated
 * @param {number} actual
 * @returns {number} relative error, Infinity when nothing was measured
 */
function relativeError(simulated, actual) {
  if (actual === 0) return simulated === 0 ? 0 : Infinity
  return (simulated - actual) / actual
}

/**
 * Compares the P0 replay with the measured reads and writes.
 * @param {{ read: number, write: number }} simulated
 * @param {{ read: number, write: number }} actual
 * @returns {{ readError: number, writeError: number, limit: number, calibrated: boolean }}
 */
export function calibrationError(simulated, actual) {
  const readError = relativeError(simulated.read, actual.read)
  const writeError = relativeError(simulated.write, actual.write)
  return {
    readError,
    writeError,
    limit: CALIBRATION_LIMIT,
    calibrated: Math.abs(readError) <= CALIBRATION_LIMIT && Math.abs(writeError) <= CALIBRATION_LIMIT
  }
}

/**
 * The recommendation rule: rank by the holdout delta, and recommend only a policy
 * that saves on both halves with a holdout saving of at least two percentage
 * points. Anything else is not worth a router change on this data.
 *
 * @param {{ id: string, label: string, deltaUnits: number, deltaShare: number,
 *   planPercent: number | null, learn: { deltaUnits: number, deltaShare: number },
 *   holdout: { deltaUnits: number, deltaShare: number } }[]} policies
 * @param {{ calibrated: boolean, learnEmpty: boolean, holdoutEmpty: boolean }} state
 * @returns {{ recommendation: null | { policy: string, label: string, deltaUnits: number,
 *   deltaShare: number, planPercent: number | null, gatedBy: string,
 *   learn: { deltaUnits: number, deltaShare: number },
 *   holdout: { deltaUnits: number, deltaShare: number } }, reason: string | null }}
 */
export function chooseRecommendation(policies, state) {
  if (state.learnEmpty || state.holdoutEmpty) {
    return { recommendation: null, reason: 'the learn or holdout half is empty' }
  }
  if (!state.calibrated) {
    return { recommendation: null, reason: 'the holdout replay is not calibrated' }
  }
  // A tool policy is never recommended: it takes tools away mid-session. P5
  // is its upper bound (with the union tool cost), P5b its lower bound.
  const eligible = policies.filter(entry => entry.id !== 'P0' && entry.id !== 'P5' && entry.id !== 'P5b'
    && entry.learn.deltaShare < 0
    && entry.holdout.deltaShare < 0
    && entry.holdout.deltaShare <= -MIN_HOLDOUT_SAVING)
  if (eligible.length === 0) {
    return { recommendation: null, reason: 'no policy saves on both halves by at least 2 percentage points on the holdout' }
  }
  const best = [...eligible].sort((left, right) => left.holdout.deltaShare - right.holdout.deltaShare || left.id.localeCompare(right.id))[0]
  return {
    recommendation: {
      policy: best.id,
      label: best.label,
      deltaUnits: best.deltaUnits,
      deltaShare: best.deltaShare,
      planPercent: best.planPercent,
      gatedBy: 'holdout',
      learn: best.learn,
      holdout: best.holdout
    },
    reason: null
  }
}

/**
 * How the two learned shares move the two decisions they feed: the summary read
 * share moves the P4 ranking, the retained share moves the P0 calibration.
 * Both are estimates, so the report shows the extremes.
 *
 * @param {{ sessions: any[], windows: Map<string, [number, number][]>, compactionSize: number,
 *   parameters: Parameters, weights: Weights, actual: { readTokens: number, writeTokens: number },
 *   baselineCost: number }} input
 */
function sensitivityReport(input) {
  const p4Delta = (summaryReadShare) => {
    const parameters = { ...input.parameters, summaryReadShare }
    /** @type {Record<string, { deltaUnits: number, deltaShare: number, compactions: number }>} */
    const out = {}
    for (const id of ['P4a', 'P4b']) {
      const replay = simulateAll(input.sessions, id, {
        windows: input.windows, compactionSize: input.compactionSize, parameters
      })
      const deltaUnits = costOf(replay.totals, input.weights) - input.baselineCost
      out[id] = {
        deltaUnits,
        deltaShare: input.baselineCost === 0 ? 0 : deltaUnits / input.baselineCost,
        compactions: replay.components.compactions
      }
    }
    return out
  }
  const retentionError = (retainedShare) => {
    const parameters = { ...input.parameters, retainedShare }
    const replay = simulateAll(input.sessions, 'P0', {
      windows: input.windows, compactionSize: input.compactionSize, parameters
    })
    const error = calibrationError(
      { read: replay.totals.readTokens, write: replay.totals.write5mTokens + replay.totals.write1hTokens },
      { read: input.actual.readTokens, write: input.actual.writeTokens }
    )
    return { readError: error.readError, writeError: error.writeError }
  }
  return {
    summaryRead: {
      measured: input.parameters.summaryReadShare,
      samples: input.parameters.summaryReadSamples,
      at0: p4Delta(0),
      at1: p4Delta(1)
    },
    retainedShare: {
      measured: input.parameters.retainedShare,
      samples: input.parameters.retainedSamples,
      at0: retentionError(0),
      at1: retentionError(1)
    }
  }
}

/**
 * @param {Record<string, any>} stats
 * @returns {Record<string, number>}
 */
function plainStats(stats) {
  /** @type {Record<string, number>} */
  const plain = {}
  for (const key of [
    'files', 'sessions', 'events', 'unparsable', 'truncated', 'skippedFrames', 'unreadable',
    'excludedCwd', 'excludedOrigin', 'afterUntil', 'withoutHeader', 'empty', 'requests',
    'claudeRequests', 'duplicateMessages', 'duplicatePromptTokens',
    'backgroundWithUsage', 'backgroundWithoutUsage'
  ]) plain[key] = Number(stats[key]) || 0
  return plain
}

/**
 * @param {Components} components
 * @param {Weights} weights
 * @returns {number}
 */
function summaryCost(components, weights) {
  return costOf({
    readTokens: components.summaryReadTokens,
    write5mTokens: components.summaryWrite5mTokens,
    write1hTokens: components.summaryWrite1hTokens,
    outputTokens: components.summaryOutputTokens,
    inputTokens: 0
  }, weights)
}

/**
 * @param {number} value
 * @param {number} max
 * @returns {number}
 */
function clamp(value, max) {
  return Math.min(max, Math.max(0, value))
}

/**
 * The whole report: calibration (holdout and overall), one row per policy, the
 * weeks, the attribution and the recommendation (only when the holdout replay
 * is calibrated).
 *
 * @param {{ sessions: any[], stats?: any, weights?: any, sessionsDir?: string,
 *   since?: number | null, until?: number | null, generatedAt?: number }} input
 */
export function analyzeTwin(input) {
  const sessions = Array.isArray(input.sessions) ? input.sessions : []
  const weights = normalizeWeights(input.weights)
  const generatedAt = typeof input.generatedAt === 'number' ? input.generatedAt : Date.now()
  const split = splitSessions(sessions)
  // Only the learn half may teach the replay: an empty learn half leaves the
  // parameters at their defaults instead of learning them from the holdout.
  const learned = split.learn.length > 0
  const parameters = learnParameters(learned ? split.learn : [])
  const compaction = learned ? compactionSize(split.learn) : { tokens: 0, samples: 0, source: 'estimated' }
  const windows = spawnWindows(sessions)
  const actual = actualTotals(sessions)
  const actualOrigins = actualByOrigin(sessions)

  /** @type {Record<string, number>} */
  const byModel = {}
  /** @type {Record<string, number>} */
  const byPurpose = { turn: 0, compaction: 0 }
  /** @type {Record<string, number>} */
  const byOrigin = {}
  for (const session of sessions) {
    for (const request of session.requests) {
      if (!request || request.priming) continue
      byModel[request.model] = (byModel[request.model] ?? 0) + 1
      byPurpose[request.purpose ? 'compaction' : 'turn'] += 1
      byOrigin[originGroup(session.origin)] = (byOrigin[originGroup(session.origin)] ?? 0) + 1
    }
  }

  const learnIds = new Set(split.learn.map(session => session.id))
  const rows = POLICIES.map(policy => {
    const replay = simulateAll(sessions, policy.id, { windows, compactionSize: compaction.tokens, parameters })
    const learnReplay = simulateAll(sessions, policy.id, {
      windows, compactionSize: compaction.tokens, parameters, counted: session => learnIds.has(session.id)
    })
    const holdoutReplay = simulateAll(sessions, policy.id, {
      windows, compactionSize: compaction.tokens, parameters, counted: session => split.holdoutIds.has(session.id)
    })
    return { policy, replay, learnReplay, holdoutReplay, cost: costOf(replay.totals, weights) }
  })
  const baseline = rows[0]
  /**
   * The delta of one policy against P0 within one half of the split. The two
   * halves are priced separately because a policy can pay off on one and not on
   * the other.
   * @param {{ learnReplay: any, holdoutReplay: any }} row
   * @param {'learn' | 'holdout'} half
   */
  const halfDelta = (row, half) => {
    const replay = half === 'learn' ? row.learnReplay : row.holdoutReplay
    const base = half === 'learn' ? baseline.learnReplay : baseline.holdoutReplay
    const cost = costOf(replay.totals, weights)
    const baseCost = costOf(base.totals, weights)
    const deltaUnits = cost - baseCost
    return {
      costUnits: cost,
      deltaUnits,
      deltaShare: baseCost === 0 ? (deltaUnits === 0 ? 0 : Infinity) : deltaUnits / baseCost,
      requests: replay.totals.requests
    }
  }
  const weeks = [...new Set(rows.flatMap(row => [...row.replay.byWeek.keys()]))].sort()
  const policies = rows.map((row, index) => {
    const deltaUnits = row.cost - baseline.cost
    const byWeek = weeks.map(week => {
      const bucket = row.replay.byWeek.get(week) ?? { readTokens: 0, write5mTokens: 0, write1hTokens: 0, outputTokens: 0, inputTokens: 0 }
      const base = baseline.replay.byWeek.get(week) ?? { readTokens: 0, write5mTokens: 0, write1hTokens: 0, outputTokens: 0, inputTokens: 0 }
      const weekCost = costOf(bucket, weights)
      const weekBase = costOf(base, weights)
      const weekDelta = weekCost - weekBase
      return {
        week,
        costUnits: weekCost,
        deltaUnits: weekDelta,
        deltaShare: weekBase === 0 ? (weekDelta === 0 ? 0 : Infinity) : weekDelta / weekBase
      }
    })
    const totals = row.replay.totals
    return {
      id: row.policy.id,
      label: row.policy.label,
      detail: row.policy.detail,
      costUnits: row.cost,
      deltaUnits,
      deltaShare: baseline.cost === 0 ? (deltaUnits === 0 ? 0 : Infinity) : deltaUnits / baseline.cost,
      planPercent: planPercent(deltaUnits, weights),
      learn: halfDelta(row, 'learn'),
      holdout: halfDelta(row, 'holdout'),
      readTokens: totals.readTokens,
      write5mTokens: totals.write5mTokens,
      write1hTokens: totals.write1hTokens,
      outputTokens: totals.outputTokens,
      inputTokens: totals.inputTokens,
      promptTokens: totals.promptTokens,
      requests: totals.requests,
      compactions: row.replay.components.compactions,
      summaryUnits: summaryCost(row.replay.components, weights),
      summaryReadTokens: row.replay.components.summaryReadTokens,
      summaryWriteTokens: row.replay.components.summaryWrite5mTokens + row.replay.components.summaryWrite1hTokens,
      upperBound: row.policy.id === 'P5' && !parameters.p5Priced,
      proxy: row.policy.id === 'P5' && parameters.p5Priced,
      lowerBound: row.policy.id === 'P5b',
      inert: index > 0 && row.policy.id === 'P3' && totals.readTokens === baseline.replay.totals.readTokens
        && totals.write5mTokens === baseline.replay.totals.write5mTokens
        && totals.write1hTokens === baseline.replay.totals.write1hTokens
        && totals.outputTokens === baseline.replay.totals.outputTokens,
      identicalTo: index === 1 && row.policy.id === 'P1'
        && totals.readTokens === baseline.replay.totals.readTokens
        && totals.write5mTokens === baseline.replay.totals.write5mTokens
        && totals.write1hTokens === baseline.replay.totals.write1hTokens
        && totals.outputTokens === baseline.replay.totals.outputTokens ? 'P0' : null,
      byWeek
    }
  })

  const p0 = policies[0]
  const p0Replay = baseline.replay
  const overall = calibrationError(
    { read: p0.readTokens, write: p0.write5mTokens + p0.write1hTokens },
    { read: actual.readTokens, write: actual.writeTokens }
  )
  const holdoutSessions = sessions.filter(session => split.holdoutIds.has(session.id))
  const holdoutActual = actualTotals(holdoutSessions)
  const holdoutReplay = holdoutActual.requests > 0
    ? simulateAll(sessions, 'P0', {
      windows, compactionSize: compaction.tokens, parameters, counted: session => split.holdoutIds.has(session.id)
    })
    : null
  const holdout = holdoutReplay === null ? null : calibrationError(
    { read: holdoutReplay.totals.readTokens, write: holdoutReplay.totals.write5mTokens + holdoutReplay.totals.write1hTokens },
    { read: holdoutActual.readTokens, write: holdoutActual.writeTokens }
  )
  const gate = holdout ?? overall
  const gateName = holdout === null ? 'overall' : 'holdout'
  // Rank by the holdout delta, not by the overall replay: the two halves can
  // disagree, and the holdout is the half the parameters were not learned on.
  const ranking = [...policies].sort((a, b) => a.holdout.deltaShare - b.holdout.deltaShare || a.id.localeCompare(b.id))
  const decision = chooseRecommendation(policies, {
    calibrated: gate.calibrated,
    learnEmpty: split.learn.length === 0,
    holdoutEmpty: split.holdout.length === 0
  })
  const recommendation = decision.recommendation
  const recommendationReason = decision.reason
  const sensitivity = sensitivityReport({
    sessions,
    windows,
    compactionSize: compaction.tokens,
    parameters,
    weights,
    actual,
    baselineCost: baseline.cost
  })

  const attributionRows = ['main', 'subagent', 'fork'].map(origin => {
    const measured = actualOrigins.get(origin) ?? { readTokens: 0, writeTokens: 0, outputTokens: 0, promptTokens: 0, inputTokens: 0, requests: 0 }
    const replay = p0Replay.byOrigin.get(origin) ?? { totals: emptyTotals(), components: emptyComponents() }
    const write = replay.totals.write5mTokens + replay.totals.write1hTokens
    return {
      origin,
      requests: measured.requests,
      actualReadTokens: measured.readTokens,
      actualWriteTokens: measured.writeTokens,
      simulatedReadTokens: replay.totals.readTokens,
      simulatedWriteTokens: write,
      readError: relativeError(replay.totals.readTokens, measured.readTokens),
      writeError: relativeError(write, measured.writeTokens),
      prefixReadTokens: replay.components.prefixReadTokens,
      retainedReadTokens: replay.components.retainedReadTokens
    }
  })
  const modeled = {
    prefixReadTokens: p0Replay.components.prefixReadTokens,
    retainedReadTokens: p0Replay.components.retainedReadTokens,
    inputTokens: p0Replay.totals.inputTokens
  }
  const residual = {
    readTokens: p0Replay.totals.readTokens - actual.readTokens,
    writeTokens: (p0Replay.totals.write5mTokens + p0Replay.totals.write1hTokens) - actual.writeTokens,
    readError: overall.readError,
    writeError: overall.writeError
  }

  const notes = [
    'read-only: the session logs are decoded, never written',
    'routes other than anthropic and pool members served by anthropic are not replayed',
    `${actual.requests > 0 ? 'a' : 'no'} compaction summary is a background call; a replay charges P4 one summary call per simulated compaction`,
    'the log names a route, not its cache TTL: a real 5m cache replayed as 1h can only lower the simulated writes (the entry survives longer), so it cannot explain a positive write error',
    'a background call with a purpose (a compaction summary) is a fresh prompt: it reads the static prefix at most and writes its own prompt',
    'a prompt that shrank by more than two percent without a compaction event is a rewrite: the replay breaks the entry and reads only the static prefix',
    'the static prefix (tool schemas plus system prompt) is shared across sessions: a first request reads it when another session with the same digest and model wrote it within the TTL; the size is learned on the learn half',
    'after a real compaction the replay reads the retained share of the prompt and writes the rest; the share is learned on the learn half',
    'the logs carry tokens, not content blocks: the Anthropic cache looks back at most 20 blocks before a breakpoint and writes only at the breakpoint, so a breakpoint that lags the prompt is not modelled (https://docs.claude.com/en/docs/build-with-claude/prompt-caching)',
    'calibration is reported on the holdout half and overall; a policy is ranked by its holdout delta and recommended only when it saves on both halves and by at least 2 percentage points on the holdout',
    'a simulated compaction summary reads the measured share of its own prompt (cacheRead/prompt of real summary calls with usage on the learn half); the report shows that share and the P4 delta at 0 and 1',
    'compactions without a measured read count as a retained share of zero, not as a missing sample; the report shows the P0 calibration at retained shares 0 and 1',
    `parameters are learned on ${split.learn.length} learn sessions and checked on ${split.holdout.length} holdout sessions`,
    'the one request before --since is kept as priming context and not counted; --until is the snapshot time, so later events and files are ignored',
    'no model calls and no network: the replay is arithmetic over logged tokens'
  ]
  if (Number(input.stats?.backgroundWithUsage) > 0) {
    notes.push(`the ${Number(input.stats?.backgroundWithUsage)} background calls with usage are replayed; under P1 their writes are priced at 1h instead of 5m`)
  }
  if (parameters.summarySamples === 0) notes.push('no measured compaction summary output: a simulated compaction charges 0 output tokens, so P4 is a lower bound on the summary cost')
  if (!parameters.p5Priced) notes.push('P5 is an upper bound: no static prefix size was learned, so the union tool cost is not priced')
  else notes.push('P5 prices the tool union from the learned static prefix sizes; that is a proxy for tool tokens, not a measured count')
  notes.push('P5b is the lower bound of the same tool policy: later tools are dropped, so no union tool cost is added; the span P5b..P5 is what a tool policy could cost')
  notes.push('no tool policy is recommended: dropping later tools mid-session costs capability, which the twin cannot price')
  if (policies[1].identicalTo === 'P0') {
    const background = Number(input.stats?.backgroundWithUsage) || 0
    const without = Number(input.stats?.backgroundWithoutUsage) || 0
    notes.push(`P1 equals P0 here: the ${background} background calls with usage write no cache tokens, and the ${without} without usage cannot be replayed, so both policies price the same writes`)
  }
  if (!learned) notes.push('the learn half is empty: nothing was learned, the replay runs on the defaults and no recommendation is made')
  if (policies.find(entry => entry.id === 'P3')?.inert) {
    notes.push('P3 is inert on this data: no request directly before a subagent start within five minutes changed its TTL')
  }

  const p5 = policies.find(entry => entry.id === 'P5')
  const p5b = policies.find(entry => entry.id === 'P5b')
  const toolPolicy = p5 && p5b
    ? {
        upper: { id: p5.id, label: p5.label, deltaShare: p5.deltaShare, planPercent: p5.planPercent, proxy: p5.proxy, bound: 'upper' },
        lower: { id: p5b.id, label: p5b.label, deltaShare: p5b.deltaShare, planPercent: p5b.planPercent, bound: 'lower' },
        span: {
          deltaShare: [p5b.deltaShare, p5.deltaShare],
          holdout: [p5b.holdout.deltaShare, p5.holdout.deltaShare],
          learn: [p5b.learn.deltaShare, p5.learn.deltaShare]
        },
        recommend: false,
        reason: 'a tool policy drops tools mid-session (a capability loss); the twin only prices it'
      }
    : null

  return {
    version: 3,
    generatedAt,
    until: typeof input.until === 'number' ? new Date(input.until).toISOString() : null,
    sessionsDir: String(input.sessionsDir ?? ''),
    since: typeof input.since === 'number' ? new Date(input.since).toISOString() : null,
    weights,
    stats: plainStats(input.stats ?? {}),
    learn: {
      sessions: split.learn.length,
      holdout: split.holdout.length,
      parametersFrom: learned ? 'learn half' : 'none (the learn half is empty)',
      staticPrefixes: [...parameters.prefixSizes.entries()].map(([key, size]) => ({ key, size })),
      prefixFallback: parameters.prefixFallback,
      prefixMax: parameters.prefixMax,
      retainedShare: parameters.retainedShare,
      retainedSamples: parameters.retainedSamples,
      summaryOutput: parameters.summaryOutput,
      summarySamples: parameters.summarySamples,
      summaryReadShare: parameters.summaryReadShare,
      summaryReadSamples: parameters.summaryReadSamples,
      p5Priced: parameters.p5Priced,
      p5Proxy: parameters.p5Priced
    },
    requests: {
      claude: actual.requests,
      byModel,
      byPurpose,
      byOrigin,
      background: {
        withUsage: Number(input.stats?.backgroundWithUsage) || 0,
        withoutUsage: Number(input.stats?.backgroundWithoutUsage) || 0
      }
    },
    actual: {
      readTokens: actual.readTokens,
      writeTokens: actual.writeTokens,
      promptTokens: actual.promptTokens,
      outputTokens: actual.outputTokens,
      inputTokens: actual.inputTokens
    },
    calibration: {
      overall: { ...overall },
      holdout,
      limit: CALIBRATION_LIMIT,
      calibrated: gate.calibrated,
      gatedBy: gateName
    },
    attribution: { byOrigin: attributionRows, modeled, residual },
    compaction: {
      tokens: compaction.tokens,
      samples: compaction.samples,
      source: compaction.source,
      retainedShare: parameters.retainedShare,
      retainedSamples: parameters.retainedSamples,
      summaryOutput: parameters.summaryOutput,
      summarySamples: parameters.summarySamples,
      summaryReadShare: parameters.summaryReadShare,
      summaryReadSamples: parameters.summaryReadSamples
    },
    sensitivity,
    policies,
    weeks,
    ranking: ranking.map(row => row.id),
    recommendation,
    recommendationReason,
    toolPolicy,
    notes
  }
}
