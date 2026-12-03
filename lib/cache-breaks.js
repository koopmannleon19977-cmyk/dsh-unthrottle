/**
 * Why a Claude prompt cache missed, named per request.
 *
 * Anthropic caches the request prefix in the order tools, system, messages. A
 * hit reads what the previous request of the same conversation wrote; a miss
 * rewrites everything behind the first byte that changed. The response only
 * says how many tokens were read and written. This module keeps a fingerprint
 * of every segment of the last request per conversation (one hash per tool
 * list, system block and message, cache markers left out) and, when a request
 * reads far less than the previous one wrote, names the first segment that
 * differs:
 *
 * - `tools`: the tool schemas changed (a plugin added or changed a tool);
 * - `system`: a system block changed, with the nearest heading above the
 *   first changed line when the block has headings (`## Repo map`), so the
 *   section that broke the cache can be found;
 * - `message`: the history was rewritten at that message (compaction, dropped
 *   thinking, an edited turn);
 * - `expired`: nothing changed but the pause was longer than the cache lifetime;
 * - `evicted`: nothing changed within the lifetime; the provider dropped it.
 *
 * Hashes, sizes and the last system texts of a few conversations stay in
 * memory only; an event carries a heading of at most 60 characters, never a
 * message text.
 */

import { createHash } from 'node:crypto'

/** A previous prompt smaller than this is not worth a break event. */
export const MIN_PROMPT_TOKENS = 4096
/** A request that reads less than this share of what the last one wrote missed. */
export const HIT_SHARE = 0.8
/** Conversations remembered at once; the oldest is forgotten first. */
export const MAX_CONVERSATIONS = 40
/** Break events kept, newest first. */
export const MAX_EVENTS = 20

/**
 * The value without `cache_control` markers, which move with every request.
 * @param {any} value
 * @returns {any}
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  /** @type {Record<string, any>} */
  const out = {}
  for (const [key, item] of Object.entries(value)) if (key !== 'cache_control') out[key] = canonical(item)
  return out
}

/** @param {any} value */
function fingerprint(value) {
  const text = JSON.stringify(canonical(value)) ?? ''
  return { hash: createHash('sha256').update(text).digest('hex').slice(0, 16), size: text.length }
}

/**
 * @typedef {{ kind: 'tools'|'system'|'message', index?: number, role?: string, hash: string, size: number }} Segment
 * @typedef {{ segments: Segment[], system: string[] }} Shape
 */

/**
 * The segments of one Messages request in cache order.
 * @param {{ tools?: readonly any[], system?: readonly any[], messages?: readonly any[] }} body
 * @returns {Shape}
 */
export function requestShape(body) {
  /** @type {Segment[]} */
  const segments = []
  if (Array.isArray(body.tools) && body.tools.length) segments.push({ kind: 'tools', ...fingerprint(body.tools) })
  const system = Array.isArray(body.system) ? body.system : []
  system.forEach((block, index) => segments.push({ kind: 'system', index, ...fingerprint(block) }))
  const messages = Array.isArray(body.messages) ? body.messages : []
  messages.forEach((message, index) => segments.push({ kind: 'message', index, role: String(message?.role || ''), ...fingerprint(message) }))
  return { segments, system: system.map(block => (typeof block?.text === 'string' ? block.text : '')) }
}

const HEADING = /^\s{0,3}(#{1,6}\s+\S.*|<[A-Za-z][\w.-]*(\s[^>]*)?>)\s*$/

/**
 * The nearest heading above the first line that differs between two texts of
 * a system block, or the line number when the block has no headings above it.
 * @param {string} before
 * @param {string} after
 * @returns {string|undefined}
 */
export function changedSection(before, after) {
  const a = String(before).split('\n')
  const b = String(after).split('\n')
  let line = 0
  while (line < a.length && line < b.length && a[line] === b[line]) line += 1
  if (line >= a.length && line >= b.length) return undefined
  for (let index = Math.min(line, b.length - 1); index >= 0; index -= 1) {
    if (HEADING.test(b[index])) return b[index].trim().slice(0, 60)
  }
  return `line ${line + 1}`
}

/**
 * @typedef {{ inputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} Usage
 * @typedef {{
 *   at: string, account: string, model: string, kind: string, index?: number, role?: string, section?: string,
 *   readTokens: number, rewrittenTokens: number, expectedTokens: number, pauseS: number, writeTtl?: string
 * }} BreakEvent
 */

/**
 * The conversation a report belongs to, or undefined without a session id:
 * two conversations sharing one comparison would read every interleaving as a
 * break.
 * @param {string} account
 * @param {{ sessionId?: string, purpose?: string, model?: string } | undefined} report
 */
export function conversationKey(account, report) {
  if (!report || typeof report.sessionId !== 'string' || !report.sessionId) return undefined
  return `${account}|${report.sessionId}|${report.purpose || ''}|${report.model || ''}`
}

/** @param {unknown} value */
const tokens = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

const FIVE_MINUTES_MS = 5 * 60 * 1000
const ONE_HOUR_MS = 60 * 60 * 1000

/** Write tokens a lifetime verdict needs before it is given. */
export const TTL_VERDICT_TOKENS = 20_000
/** Reported requests a lifetime verdict needs, so one odd response cannot decide it. */
export const TTL_VERDICT_REQUESTS = 3
/** Share of the write tokens one lifetime needs to name the write. */
const DOMINANT_SHARE = 0.9

/**
 * The lifetime the provider wrote: '1h', '5m', 'mixed', or undefined when the
 * response wrote nothing or did not say.
 * @param {{ m5?: number, h1?: number } | undefined} split
 * @returns {'1h'|'5m'|'mixed'|undefined}
 */
export function writtenTtl(split) {
  if (!split || typeof split !== 'object') return undefined
  const m5 = tokens(split.m5)
  const h1 = tokens(split.h1)
  if (m5 === 0 && h1 === 0) return undefined
  const total = m5 + h1
  if (h1 / total >= DOMINANT_SHARE) return '1h'
  if (m5 / total >= DOMINANT_SHARE) return '5m'
  return 'mixed'
}

/**
 * Whether a provider writes the requested lifetime: 'honored' from 95 % of the
 * write tokens, 'not-honored' up to 5 %, 'mixed' between; 'learning' until
 * enough was written in enough reported requests; 'unreported' when no
 * response said.
 * @param {{ requests: number, reported: number, writeTokens: number, honoredTokens: number }} entry
 */
export function ttlVerdict(entry) {
  if (entry.requests > 0 && entry.reported === 0) return 'unreported'
  if (entry.writeTokens < TTL_VERDICT_TOKENS || entry.reported < TTL_VERDICT_REQUESTS) return 'learning'
  const share = entry.honoredTokens / entry.writeTokens
  if (share >= 0.95) return 'honored'
  if (share <= 0.05) return 'not-honored'
  return 'mixed'
}

/**
 * @param {{ now?: () => number }} [options]
 */
export function createCacheBreakBook(options = {}) {
  const now = options.now || Date.now
  /** @type {Map<string, { shape: Shape, prompt: number, at: number, writeTtl?: string }>} */
  const last = new Map()
  /** @type {Map<string, { account: string, requested: '1h'|'5m', model: string, requests: number, unreported: number, m5: number, h1: number }>} */
  const writes = new Map()
  /** @type {BreakEvent[]} */
  const events = []
  /** @type {Map<string, Record<string, number>>} */
  const counts = new Map()

  return {
    /**
     * One finished request of a conversation. Returns the break event when the
     * request missed what the previous one wrote.
     * `startedAt` is when the request was sent: the cache a request reads was
     * last used when the previous request was sent, so the pause that decides
     * "expired" runs from start to start, not from one response's end.
     * The lifetime the provider actually wrote (`writeSplit`) decides "expired"
     * over the requested one: a 1-hour request written as 5-minute entries
     * expires after 5 minutes.
     * @param {{ key: string, account: string, model: string, shape: Shape, usage: Usage, ttlMs: number, startedAt?: number, writeSplit?: { m5: number, h1: number } }} report
     * @returns {BreakEvent|undefined}
     */
    observe(report) {
      if (!report || typeof report.key !== 'string' || !report.shape || !Array.isArray(report.shape.segments)) return undefined
      const at = Number.isFinite(report.startedAt) && /** @type {number} */ (report.startedAt) > 0 ? /** @type {number} */ (report.startedAt) : now()
      const usage = report.usage || {}
      const read = tokens(usage.cacheReadTokens)
      const prompt = tokens(usage.inputTokens) + read + tokens(usage.cacheWriteTokens)
      const previous = last.get(report.key)
      // A pure hit writes nothing: the lifetime of the entries it read stays known.
      const writeTtl = writtenTtl(report.writeSplit) ?? previous?.writeTtl
      last.delete(report.key)
      last.set(report.key, { shape: report.shape, prompt, at, ...(writeTtl ? { writeTtl } : {}) })
      while (last.size > MAX_CONVERSATIONS) {
        const oldest = last.keys().next().value
        if (oldest === undefined) break
        last.delete(oldest)
      }
      if (!previous || previous.prompt < MIN_PROMPT_TOKENS || read >= previous.prompt * HIT_SHARE) return undefined
      const before = previous.shape.segments
      const after = report.shape.segments
      let first = 0
      while (first < before.length && first < after.length &&
        before[first].kind === after[first].kind && before[first].index === after[first].index && before[first].hash === after[first].hash) first += 1
      const pause = at - previous.at
      /** @type {BreakEvent} */
      const event = {
        at: new Date(now()).toISOString(),
        account: String(report.account || ''),
        model: String(report.model || ''),
        kind: 'evicted',
        readTokens: read,
        rewrittenTokens: tokens(usage.inputTokens) + tokens(usage.cacheWriteTokens),
        expectedTokens: previous.prompt,
        pauseS: Math.round(pause / 1000),
        ...(previous.writeTtl ? { writeTtl: previous.writeTtl } : {})
      }
      if (first < before.length) {
        // Segments run tools, system, messages: on a kind mismatch the earlier
        // kind is the one that was added or removed (a dropped tool list is a
        // tool change, not a changed system block).
        const rank = (/** @type {Segment|undefined} */ segment) => (segment ? ['tools', 'system', 'message'].indexOf(segment.kind) : 3)
        const changed = first < after.length && rank(after[first]) < rank(before[first]) ? after[first] : before[first]
        event.kind = changed.kind
        if (changed.index !== undefined) event.index = changed.index
        if (changed.kind === 'message' && changed.role) event.role = changed.role
        if (changed.kind === 'system' && changed.index !== undefined) {
          const section = changedSection(previous.shape.system[changed.index] ?? '', report.shape.system[changed.index] ?? '')
          if (section) event.section = section
        }
      } else {
        const ttlMs = previous.writeTtl === '1h' ? ONE_HOUR_MS
          : previous.writeTtl === '5m' || previous.writeTtl === 'mixed' ? FIVE_MINUTES_MS
            : report.ttlMs
        if (Number.isFinite(ttlMs) && pause > ttlMs) event.kind = 'expired'
      }
      events.unshift(event)
      if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
      const byKind = counts.get(event.account) || {}
      byKind[event.kind] = (byKind[event.kind] || 0) + 1
      counts.set(event.account, byKind)
      return event
    },
    /**
     * Every Claude request, with or without a session: which lifetime was
     * requested and how many write tokens the provider wrote with which one.
     * @param {{ account?: string, requested?: string, model?: string, split?: { m5?: number, h1?: number } }} report
     */
    noteWrites(report) {
      if (!report || typeof report.account !== 'string' || !report.account) return
      const requested = report.requested === '1h' ? '1h' : '5m'
      const model = typeof report.model === 'string' ? report.model : ''
      const key = `${report.account}|${requested}|${model}`
      const entry = writes.get(key) || { account: report.account, requested, model, requests: 0, unreported: 0, m5: 0, h1: 0 }
      entry.requests += 1
      if (!report.split || typeof report.split !== 'object') entry.unreported += 1
      else {
        entry.m5 += tokens(report.split.m5)
        entry.h1 += tokens(report.split.h1)
      }
      writes.set(key, entry)
    },
    /**
     * Per account and requested lifetime: the share of write tokens written as
     * requested and a verdict once enough was written.
     */
    ttlSummary() {
      return [...writes.values()].map(entry => {
        const total = entry.m5 + entry.h1
        const summary = {
          account: entry.account,
          model: entry.model,
          requested: entry.requested,
          requests: entry.requests,
          reported: entry.requests - entry.unreported,
          writeTokens: total,
          honoredTokens: entry.requested === '1h' ? entry.h1 : entry.m5
        }
        return { ...summary, ...(total > 0 ? { honoredShare: summary.honoredTokens / total } : {}), verdict: ttlVerdict(summary) }
      })
    },
    /** Break events, newest first. */
    recent() {
      return events.map(event => ({ ...event }))
    },
    /** Break counts per account and kind since the plugin started. */
    counts() {
      return new Map([...counts].map(([account, byKind]) => [account, { ...byKind }]))
    }
  }
}

/** @param {string|undefined} ttl */
function lifetime(ttl) {
  if (ttl === '1h') return ' (1-hour entries)'
  if (ttl === '5m') return ' (5-minute entries)'
  if (ttl === 'mixed') return ' (mixed 1-hour and 5-minute entries)'
  return ''
}

/**
 * One line for a person or a model: where the cache broke and what it cost.
 * @param {BreakEvent} event
 */
export function describeBreak(event) {
  const cost = `~${Math.round(event.rewrittenTokens / 1000)}k tokens rewritten`
  switch (event.kind) {
    case 'tools': return `tool schemas changed (${cost})`
    case 'system': return `system block ${(event.index ?? 0) + 1} changed${event.section ? ` near "${event.section}"` : ''} (${cost})`
    case 'message': return `history rewritten at message ${(event.index ?? 0) + 1}${event.role ? ` (${event.role})` : ''} (${cost})`
    case 'expired': return `cache expired${lifetime(event.writeTtl)}, ${Math.round(event.pauseS / 60)} min after the previous request (${cost})`
    default: return `provider dropped the cache${lifetime(event.writeTtl)} after ${Math.round(event.pauseS / 60)} min, nothing changed (${cost})`
  }
}
