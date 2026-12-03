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
 *   readTokens: number, rewrittenTokens: number, expectedTokens: number, pauseS: number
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

/**
 * @param {{ now?: () => number }} [options]
 */
export function createCacheBreakBook(options = {}) {
  const now = options.now || Date.now
  /** @type {Map<string, { shape: Shape, prompt: number, at: number }>} */
  const last = new Map()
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
     * @param {{ key: string, account: string, model: string, shape: Shape, usage: Usage, ttlMs: number, startedAt?: number }} report
     * @returns {BreakEvent|undefined}
     */
    observe(report) {
      if (!report || typeof report.key !== 'string' || !report.shape || !Array.isArray(report.shape.segments)) return undefined
      const at = Number.isFinite(report.startedAt) && /** @type {number} */ (report.startedAt) > 0 ? /** @type {number} */ (report.startedAt) : now()
      const usage = report.usage || {}
      const read = tokens(usage.cacheReadTokens)
      const prompt = tokens(usage.inputTokens) + read + tokens(usage.cacheWriteTokens)
      const previous = last.get(report.key)
      last.delete(report.key)
      last.set(report.key, { shape: report.shape, prompt, at })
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
        pauseS: Math.round(pause / 1000)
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
      } else if (Number.isFinite(report.ttlMs) && pause > report.ttlMs) {
        event.kind = 'expired'
      }
      events.unshift(event)
      if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
      const byKind = counts.get(event.account) || {}
      byKind[event.kind] = (byKind[event.kind] || 0) + 1
      counts.set(event.account, byKind)
      return event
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
    case 'expired': return `cache expired, ${Math.round(event.pauseS / 60)} min after the previous request (${cost})`
    default: return `provider dropped the cache, nothing changed (${cost})`
  }
}
