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
 * - `params`: every segment matched but a request setting changed (thinking,
 *   effort, tool choice, images present or absent), which invalidates the
 *   message cache without changing a byte of it;
 * - `lookback`: nothing changed within the lifetime, but more lookback
 *   positions were appended than Anthropic's automatic prefix check reaches
 *   back from a breakpoint, so the provider could not read the entries it still
 *   had;
 * - `lookback-unknown`: nothing changed within the lifetime and more blocks than
 *   a lookback were appended, but not more positions. If the plan route counts
 *   blocks this was a lookback miss, if it counts positions the provider dropped
 *   the cache; the event names both counts instead of claiming either;
 * - `expired`: nothing changed but the pause was longer than the cache lifetime;
 * - `evicted`: nothing changed within the lifetime; the provider dropped it.
 *
 * A lookback position is one content block that is not a tool call or a tool
 * result, or one run of consecutive `tool_use` blocks, or one run of
 * consecutive `tool_result` blocks: "a run of consecutive tool_use blocks
 * counts as one position, and so does a run of consecutive tool_result blocks"
 * (https://docs.claude.com/en/docs/build-with-claude/prompt-caching). A turn of
 * eight parallel tool calls and its eight results is two positions, not
 * sixteen blocks. The docs describe that run inside one turn and say nothing
 * about a run crossing a message boundary or continuing from the previous
 * request, so this counter is conservative: a run ends at each message start and
 * nothing carries over. Whether the plan route counts the same way is not
 * documented, so every note carries the block count beside the position count
 * and a later measurement can settle it.
 *
 * The book also owns the fourth ("second") breakpoint the Claude provider may
 * stamp and counts what it saves: a hit after more than LOOKBACK_POSITIONS
 * appended positions with the marker on is a request that would have rewritten
 * the warm history without it.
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
/** Anthropic's automatic prefix lookback, in lookback positions. */
export const LOOKBACK_POSITIONS = 20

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
 * Whether a request setting view differs from the previous one, and which
 * names differ. Only the four settings Anthropic documents as cache-invalidating
 * are compared; everything else about a request changes a segment.
 * @param {any} before
 * @param {any} after
 * @returns {string[]}
 */
function changedParams(before, after) {
  /** @type {string[]} */
  const changed = []
  if (String(before?.effort || '') !== String(after?.effort || '')) changed.push('effort')
  if (JSON.stringify(before?.thinking || null) !== JSON.stringify(after?.thinking || null)) changed.push('thinking')
  if (JSON.stringify(before?.toolChoice || null) !== JSON.stringify(after?.toolChoice || null)) changed.push('toolChoice')
  if (Boolean(before?.images) !== Boolean(after?.images)) changed.push('images')
  return changed
}

/**
 * Whether any content block of the request is an image, including images nested
 * in a tool result. Bounded recursion: message content, tool-result content and
 * system blocks are at most a few levels deep.
 * @param {any} value
 * @param {number} [depth]
 * @returns {boolean}
 */
function hasImage(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return false
  if (Array.isArray(value)) return value.some(item => hasImage(item, depth + 1))
  if (value.type === 'image') return true
  if ('content' in value && hasImage(value.content, depth + 1)) return true
  if ('source' in value && hasImage(value.source, depth + 1)) return true
  return false
}

/**
 * The kinds of content blocks of one message, in block order. Only the two
 * kinds the lookback counts differently are named; everything else is `other`.
 * A plain string content counts as one block, like before.
 * @param {any} message
 * @returns {BlockKind[]}
 */
function blockKinds(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ['other']
  return content.map(block => (block?.type === 'tool_use' || block?.type === 'tool_result' ? block.type : 'other'))
}

/**
 * The list-price share of the prompt that is the static tools/system prefix, in
 * tokens, estimated from the character share of the segments: the tokens a
 * breakpoint without lookback would leave alone.
 * @param {Shape} shape
 * @param {number} prompt
 */
function staticPrefixTokens(shape, prompt) {
  if (!(prompt > 0) || !Array.isArray(shape?.segments)) return 0
  let prefix = 0
  let total = 0
  for (const segment of shape.segments) {
    const size = typeof segment?.size === 'number' && Number.isFinite(segment.size) && segment.size > 0 ? segment.size : 0
    total += size
    if (segment?.kind === 'tools' || segment?.kind === 'system') prefix += size
  }
  return total > 0 ? Math.round(prompt * (prefix / total)) : 0
}

/**
 * The lookback positions and the content blocks a request appended since the
 * previous shape of the same conversation.
 *
 * A position is one block that is neither a tool call nor a tool result, or one
 * run of consecutive blocks of either kind. A run ends at each message start:
 * the documented rule describes one turn, and neither a run that crosses a
 * message boundary nor one that continues a run of the previous request is
 * documented, so both count as a new position here. A message whose blocks were
 * not recorded counts as one block and one position, as the block counter read
 * it before positions existed.
 * @param {Shape} before
 * @param {Shape} after
 * @returns {{ blocks: number, positions: number }}
 */
export function appendedLookback(before, after) {
  let blocks = 0
  let positions = 0
  for (let index = before.segments.length; index < after.segments.length; index += 1) {
    const segment = after.segments[index]
    if (!segment || segment.kind !== 'message') continue
    if (!Array.isArray(segment.kinds)) {
      blocks += 1
      positions += 1
      continue
    }
    /** @type {BlockKind|undefined} */
    let last
    for (const kind of segment.kinds) {
      blocks += 1
      if (kind === 'other' || kind !== last) positions += 1
      last = kind
    }
  }
  return { blocks, positions }
}

/**
 * @typedef {{ type: string, budget?: number }} ThinkingView
 * @typedef {{ type: string, name?: string }} ToolChoiceView
 * @typedef {{ effort?: string, thinking?: ThinkingView, toolChoice?: ToolChoiceView, images: boolean }} ParamsView
 * @typedef {{ hash: string, view: ParamsView }} Params
 * @typedef {'tool_use'|'tool_result'|'other'} BlockKind
 * @typedef {{ kind: 'tools'|'system'|'message', index?: number, role?: string, hash: string, size: number, kinds?: BlockKind[] }} Segment
 * @typedef {{ segments: Segment[], system: string[], params: Params }} Shape
 */

/**
 * The request settings Anthropic invalidates the message cache for, as a short
 * hash and a content-free view. Only the values, never a prompt or an image.
 * @param {{ model?: string, thinking?: any, output_config?: any, tool_choice?: any, system?: readonly any[], messages?: readonly any[] }} body
 * @param {{ defaultEffort?: (model: string) => string|undefined }} [options]
 * @returns {Params}
 */
function requestParams(body, options = {}) {
  // An omitted effort means the model's default effort, so an explicit default
  // is no setting change. The provider hands in its own model table.
  const chosen = typeof body.output_config?.effort === 'string' && body.output_config.effort ? body.output_config.effort : undefined
  const model = typeof body.model === 'string' ? body.model : ''
  const effort = chosen ?? (typeof options.defaultEffort === 'function' && model ? options.defaultEffort(model) : undefined)
  const thinking = body.thinking && typeof body.thinking === 'object' && typeof body.thinking.type === 'string' && body.thinking.type
    ? {
        type: body.thinking.type,
        ...(Number.isFinite(body.thinking.budget_tokens) && body.thinking.budget_tokens > 0 ? { budget: body.thinking.budget_tokens } : {})
      }
    : undefined
  const choice = body.tool_choice
  const toolChoice = typeof choice === 'string' && choice
    ? { type: choice }
    : choice && typeof choice === 'object' && typeof choice.type === 'string' && choice.type
      ? { type: choice.type, ...(typeof choice.name === 'string' && choice.name ? { name: choice.name } : {}) }
      : undefined
  const images = hasImage(Array.isArray(body.system) ? body.system : []) || hasImage(Array.isArray(body.messages) ? body.messages : [])
  /** @type {ParamsView} */
  const view = {
    ...(effort ? { effort } : {}),
    ...(thinking ? { thinking } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    images
  }
  return { hash: fingerprint(view).hash, view }
}

/**
 * The segments of one Messages request in cache order, plus the request
 * settings that can invalidate the message cache without changing a segment.
 * @param {{ model?: string, tools?: readonly any[], system?: readonly any[], messages?: readonly any[], thinking?: any, output_config?: any, tool_choice?: any }} body
 * @param {{ defaultEffort?: (model: string) => string|undefined }} [options]
 * @returns {Shape}
 */
export function requestShape(body, options = {}) {
  /** @type {Segment[]} */
  const segments = []
  if (Array.isArray(body.tools) && body.tools.length) segments.push({ kind: 'tools', ...fingerprint(body.tools) })
  const system = Array.isArray(body.system) ? body.system : []
  system.forEach((block, index) => segments.push({ kind: 'system', index, ...fingerprint(block) }))
  const messages = Array.isArray(body.messages) ? body.messages : []
  messages.forEach((message, index) => segments.push({
    kind: 'message',
    index,
    role: String(message?.role || ''),
    ...fingerprint(message),
    kinds: blockKinds(message)
  }))
  return { segments, system: system.map(block => (typeof block?.text === 'string' ? block.text : '')), params: requestParams(body, options) }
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
 *   readTokens: number, rewrittenTokens: number, expectedTokens: number, pauseS: number, writeTtl?: string,
 *   changed?: string[], from?: string, to?: string, blocks?: number, positions?: number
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
 * @param {{ now?: () => number, secondBreakpoint?: boolean }} [options]
 */
export function createCacheBreakBook(options = {}) {
  const now = options.now || Date.now
  const secondEnabled = options.secondBreakpoint !== false
  /** @type {Map<string, { shape: Shape, prompt: number, prefixTokens: number, at: number, writeTtl?: string, account: string, model: string, sessionId?: string, purpose?: string, requestedTtlMs: number }>} */
  const last = new Map()
  /** @type {Map<string, { account: string, requested: '1h'|'5m', model: string, requests: number, unreported: number, m5: number, h1: number }>} */
  const writes = new Map()
  /** @type {Map<string, { account: string, model: string, state: 'on'|'off', reason?: string, savedRequests: number, savedTokens: number, lookbackBreaks: number }>} */
  const second = new Map()
  /** @type {BreakEvent[]} */
  const events = []
  /** @type {Map<string, Record<string, number>>} */
  const counts = new Map()
  /**
   * The second-breakpoint record of one account and model, created on first
   * use so the status can name the state even before a break happened.
   * @param {string} account
   * @param {string} model
   */
  function secondRecord(account, model) {
    const key = `${account}|${model}`
    let record = second.get(key)
    if (!record) {
      record = {
        account,
        model,
        state: /** @type {'on'|'off'} */ (secondEnabled ? 'on' : 'off'),
        ...(secondEnabled ? {} : { reason: 'config' }),
        savedRequests: 0,
        savedTokens: 0,
        lookbackBreaks: 0
      }
      second.set(key, record)
    }
    return record
  }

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
     * @param {{ key: string, account: string, model: string, shape: Shape, usage: Usage, ttlMs: number, startedAt?: number, writeSplit?: { m5: number, h1: number }, sessionId?: string, purpose?: string, secondMarker?: boolean }} report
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
      // A caller that only hands the conversation key still yields a session for
      // the warm-cache view; the key is account|session|purpose|model.
      const parts = report.key.split('|')
      const sessionId = typeof report.sessionId === 'string' && report.sessionId ? report.sessionId : String(parts[1] || '')
      const purpose = typeof report.purpose === 'string' ? report.purpose : String(parts[2] || '')
      last.delete(report.key)
      last.set(report.key, {
        shape: report.shape,
        prompt,
        prefixTokens: staticPrefixTokens(report.shape, prompt),
        at,
        ...(writeTtl ? { writeTtl } : {}),
        account: String(report.account || ''),
        model: String(report.model || ''),
        ...(sessionId ? { sessionId } : {}),
        ...(purpose ? { purpose } : {}),
        requestedTtlMs: Number.isFinite(report.ttlMs) && report.ttlMs > 0 ? /** @type {number} */ (report.ttlMs) : FIVE_MINUTES_MS
      })
      while (last.size > MAX_CONVERSATIONS) {
        const oldest = last.keys().next().value
        if (oldest === undefined) break
        last.delete(oldest)
      }
      if (!previous || previous.prompt < MIN_PROMPT_TOKENS) return undefined
      const appended = appendedLookback(previous.shape, report.shape)
      if (read >= previous.prompt * HIT_SHARE) {
        // A hit after more than a lookback worth of appended positions is what
        // the fourth breakpoint buys: without it the provider would have
        // rewritten everything past the static tools/system prefix.
        if (report.secondMarker === true && appended.positions > LOOKBACK_POSITIONS) {
          const record = secondRecord(String(report.account || ''), String(report.model || ''))
          record.savedRequests += 1
          record.savedTokens += Math.max(0, previous.prompt - previous.prefixTokens)
        }
        return undefined
      }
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
        // Every compared segment matched. The written lifetime decides an
        // expiry first: a pause beyond it explains the miss whatever the
        // settings were. A changed request setting invalidates the message
        // cache even though not a byte of it differs; only when neither an
        // expiry nor a setting change explains it does the lookback decide.
        const ttlMs = previous.writeTtl === '1h' ? ONE_HOUR_MS
          : previous.writeTtl === '5m' || previous.writeTtl === 'mixed' ? FIVE_MINUTES_MS
            : report.ttlMs
        if (Number.isFinite(ttlMs) && pause > ttlMs) {
          event.kind = 'expired'
        } else {
          const beforeParams = previous.shape.params
          const afterParams = report.shape.params
          if (beforeParams && afterParams && beforeParams.hash !== afterParams.hash) {
            const changed = changedParams(beforeParams.view, afterParams.view)
            if (changed.length) {
              event.kind = 'params'
              event.changed = changed
              if (changed.includes('effort')) {
                event.from = beforeParams.view?.effort || 'off'
                event.to = afterParams.view?.effort || 'off'
              }
            }
          }
          // A lookback miss is only one the fourth breakpoint could have
          // avoided; a miss with the marker already on is a provider drop.
          // Blocks above the lookback with positions inside it are open: the
          // plan route's counting rule is not documented, so the request is
          // either that same missed lookback or a provider drop, and the event
          // says which counts crossed instead of claiming the drop.
          if (event.kind !== 'params' && report.secondMarker !== true &&
            (appended.positions > LOOKBACK_POSITIONS || appended.blocks > LOOKBACK_POSITIONS)) {
            event.kind = appended.positions > LOOKBACK_POSITIONS ? 'lookback' : 'lookback-unknown'
            event.blocks = appended.blocks
            event.positions = appended.positions
          }
        }
      }
      if (event.kind === 'lookback') secondRecord(event.account, event.model).lookbackBreaks += 1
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
    /**
     * The newest turn request (no purpose) of each session whose prompt cache is
     * still alive at `when`, newest first: the account, model and prompt size
     * that a model or tool switch would rewrite now, with the lifetime that was
     * actually written. An auxiliary request (title, compaction) never counts;
     * it is not the conversation's warm prefix.
     * @param {number} [when]
     * @returns {Array<{ session: string, account: string, model: string, promptTokens: number, at: number, writeTtl?: string, ttlMs: number }>}
     */
    warm(when = now()) {
      const at = Number.isFinite(when) ? /** @type {number} */ (when) : now()
      /** @type {Array<{ session: string, account: string, model: string, promptTokens: number, at: number, writeTtl?: string, ttlMs: number }>} */
      const alive = []
      for (const entry of last.values()) {
        if (!entry.sessionId || entry.purpose) continue
        const ttlMs = entry.writeTtl === '1h' ? ONE_HOUR_MS
          : entry.writeTtl === '5m' || entry.writeTtl === 'mixed' ? FIVE_MINUTES_MS
            : entry.requestedTtlMs
        const age = at - entry.at
        if (!(ttlMs > 0) || age < 0 || age >= ttlMs) continue
        alive.push({
          session: entry.sessionId,
          account: entry.account,
          model: entry.model,
          promptTokens: entry.prompt,
          at: entry.at,
          ...(entry.writeTtl ? { writeTtl: entry.writeTtl } : {}),
          ttlMs
        })
      }
      alive.sort((a, b) => b.at - a.at)
      const newest = []
      const seen = new Set()
      for (const entry of alive) {
        if (seen.has(entry.session)) continue
        seen.add(entry.session)
        newest.push(entry)
      }
      return newest
    },
    /**
     * Whether a request of this account and model may carry the fourth
     * breakpoint now. Creates the record the status lists.
     * @param {string} account
     * @param {string} model
     */
    secondMarker(account, model) {
      if (typeof account !== 'string' || !account || typeof model !== 'string' || !model) return false
      return secondRecord(account, model).state === 'on'
    },
    /**
     * The provider rejected the fourth breakpoint: off for the rest of the
     * process for this account and model. Another error never lands here.
     * @param {string} account
     * @param {string} model
     * @param {string} [reason] 'rejected' (provider) or 'config'
     */
    rejectSecondMarker(account, model, reason = 'rejected') {
      if (typeof account !== 'string' || !account || typeof model !== 'string' || !model) return
      const record = secondRecord(account, model)
      record.state = 'off'
      record.reason = reason === 'config' ? 'config' : 'rejected'
    },
    /** Per account and model: the marker state, why and what it saved. */
    secondSummary() {
      return [...second.values()]
        .map(record => ({ ...record }))
        .sort((a, b) => a.account.localeCompare(b.account) || a.model.localeCompare(b.model))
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
 * How far a lookback break reached, in positions with the old block count
 * beside them: the plan route's counting rule is not documented, so both
 * numbers travel together until a measurement settles it. An event without a
 * position count (one written before it existed) names the blocks alone.
 * @param {BreakEvent} event
 */
function lookbackText(event) {
  const blocks = event.blocks ?? 0
  return Number.isInteger(event.positions) && /** @type {number} */ (event.positions) > 0
    ? `${event.positions} positions (${blocks} blocks)`
    : `${blocks} blocks`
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
    case 'params': {
      const names = (Array.isArray(event.changed) ? event.changed : []).map(name => {
        if (name === 'effort') return `effort ${event.from || 'off'} -> ${event.to || 'off'}`
        if (name === 'thinking') return 'thinking settings'
        if (name === 'toolChoice') return 'tool choice'
        return name
      })
      return `request settings changed: ${names.join(', ') || 'settings'} (${cost})`
    }
    case 'lookback': return `cache lookback exceeded: ${lookbackText(event)} since the previous request (${cost})`
    case 'lookback-unknown': return `lookback unknown: ${event.blocks ?? 0} blocks, ${event.positions ?? 0} positions since the previous request (${cost})`
    case 'expired': return `cache expired${lifetime(event.writeTtl)}, ${Math.round(event.pauseS / 60)} min after the previous request (${cost})`
    default: return `provider dropped the cache${lifetime(event.writeTtl)} after ${Math.round(event.pauseS / 60)} min, nothing changed (${cost})`
  }
}
