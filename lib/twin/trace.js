/**
 * The request trace of a DSH session, read from its own log.
 *
 * DSH writes one file per session, `session.v4.jsonl.zstd`: a chain of
 * independently decodable zstd frames, one event per line. The first line is the
 * session header (id, createdAt, cwd, parentSession, origin), the rest are
 * append-only events with `type`, `time` and `data`.
 *
 * This module turns those files into the shape the twin simulator needs: one
 * request per measured model call, with the prompt it read, the tokens it
 * actually drew from and wrote back to the prompt cache, and the facts that
 * break a cached prefix — a changed tool list, a compaction, a model switch and
 * the idle gap since the previous call of the same session. Every request also
 * carries the digest of the static prefix the provider caches first: the request
 * header's tool schemas and the session's system prompt text. Two sessions with
 * the same digest may share that prefix, which is what the simulator's
 * cross-session cache models. A prompt that shrank by more than two percent
 * against the previous Claude call was rewritten without a compaction event; the
 * trace flags it so the replay does not read a cache entry that no longer exists.
 *
 * Frame boundaries are found by the zstd magic bytes. A magic sequence can also
 * occur inside compressed data, so a frame that fails to decode is extended to
 * the next magic until it decodes. A frame that never decodes in the middle of a
 * file is skipped and the walk resumes at the next magic; only a frame that
 * fails at the end of the file is a torn tail (a process killed mid-write).
 * Nothing is written: the logs are opened read-only.
 *
 * @typedef {{
 *   time: number, provider: string, model: string, purpose: 'compaction' | null,
 *   promptTokens: number, inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number,
 *   outputTokens: number, reasoningTokens: number,
 *   toolsetChanged: boolean, compacted: boolean, modelChanged: boolean, shrank: boolean,
 *   idleMs: number | null, turn: number | null, step: number | null, priming?: boolean,
 *   prefixKey: string | null
 * }} TraceRequest
 *
 * @typedef {{
 *   id: string, file: string, cwd: string, createdAt: number | null, parentId: string | null,
 *   origin: string, agentPreset: string, start: number | null, end: number | null,
 *   requestCount: number, duplicateMessages: number, duplicatePromptTokens: number,
 *   background: { withUsage: number, withoutUsage: number },
 *   requests: TraceRequest[]
 * }} TraceSession
 *
 * @typedef {{ files: number, sessions: number, events: number, unparsable: number,
 *   truncated: number, skippedFrames: number, unreadable: number, excludedCwd: number,
 *   excludedOrigin: number, afterUntil: number, withoutHeader: number, empty: number,
 *   requests: number, claudeRequests: number, duplicateMessages: number,
 *   duplicatePromptTokens: number, backgroundWithUsage: number,
 *   backgroundWithoutUsage: number }} TraceStats
 */

import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as zlib from 'node:zlib'

/** The zstd frame magic, little endian as it appears in the file. */
export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** The only file name DSH writes a session log under. */
export const SESSION_FILE = 'session.v4.jsonl.zstd'
/** Evaluation and benchmark sessions are not real usage. */
const EXCLUDED_CWD = /dsh-sa-eval|bench-/i
/** The eval profile runs under this root; a cwd below it is an eval session. */
const EVAL_ROOT = 'c:\\dsh-eval'

/**
 * @param {unknown} cwd
 * @returns {boolean}
 */
export function isExcludedCwd(cwd) {
  if (typeof cwd !== 'string') return false
  if (EXCLUDED_CWD.test(cwd)) return true
  const normalized = cwd.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '')
  return normalized === EVAL_ROOT || normalized.startsWith(EVAL_ROOT + '\\')
}

/**
 * Whether a session header marks the session as an eval run. The header
 * carries `origin` only when the harness set it; any value naming an eval is
 * excluded.
 * @param {unknown} origin
 * @returns {boolean}
 */
export function isEvalOrigin(origin) {
  return typeof origin === 'string' && origin.toLowerCase().includes('eval')
}

/**
 * Byte offsets of every zstd magic sequence in the buffer.
 * @param {Buffer} buffer
 * @returns {number[]}
 */
export function magicOffsets(buffer) {
  const offsets = []
  let from = 0
  for (;;) {
    const found = buffer.indexOf(ZSTD_MAGIC, from)
    if (found < 0) return offsets
    offsets.push(found)
    from = found + ZSTD_MAGIC.length
  }
}

/**
 * Splits the frame chain of a session log and decodes every frame.
 *
 * A frame is decoded over the shortest candidate span that decodes. The first
 * candidate ends at the next magic; when a magic sits inside the compressed
 * data the span is too short and the next magic is tried. A frame that does not
 * decode over any span is skipped and the walk resumes at the following magic,
 * because a corruption in the middle of the file must not hide the frames after
 * it. Only the last frame is allowed to end the file: a frame that never
 * decodes at the end of the file is a torn tail, because a process that was
 * killed mid-write leaves exactly that.
 *
 * @param {Buffer} buffer
 * @returns {{ frames: Buffer[], truncatedTail: boolean, skippedFrames: number }}
 */
export function decodeSessionFrames(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('decodeSessionFrames expects a Buffer')
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('this Node.js has no zstd support; Node 22.15 or newer is needed to read session logs')
  }
  const starts = magicOffsets(buffer)
  /** @type {Buffer[]} */
  const frames = []
  let skippedFrames = 0
  let index = 0
  while (index < starts.length) {
    let decoded = null
    let endIndex = index + 1
    for (;;) {
      const end = endIndex < starts.length ? starts[endIndex] : buffer.length
      try {
        decoded = zlib.zstdDecompressSync(buffer.subarray(starts[index], end))
        break
      } catch {
        // Either a magic inside the compressed frame or a corrupt frame; extend.
      }
      if (end >= buffer.length) break
      endIndex += 1
    }
    if (decoded !== null) {
      frames.push(decoded)
      index = endIndex
      continue
    }
    if (index === starts.length - 1) return { frames, truncatedTail: true, skippedFrames }
    skippedFrames += 1
    index += 1
  }
  return { frames, truncatedTail: false, skippedFrames }
}

/**
 * The events of one session log, decoded frame by frame. Unparsable lines are
 * counted and skipped instead of failing the whole file.
 * @param {Buffer} buffer
 * @returns {{ events: Record<string, any>[], frames: number, truncatedTail: boolean, skippedFrames: number, unparsable: number }}
 */
export function decodeSessionLog(buffer) {
  const { frames, truncatedTail, skippedFrames } = decodeSessionFrames(buffer)
  /** @type {Record<string, any>[]} */
  const events = []
  let unparsable = 0
  for (const frame of frames) {
    for (const line of frame.toString('utf8').split('\n')) {
      const text = line.trim()
      if (!text) continue
      try {
        const event = JSON.parse(text)
        if (event && typeof event === 'object' && typeof event.type === 'string') events.push(event)
        else unparsable += 1
      } catch {
        unparsable += 1
      }
    }
  }
  return { events, frames: frames.length, truncatedTail, skippedFrames, unparsable }
}

/**
 * Reads and decodes one session log.
 * @param {string} file
 * @returns {Promise<{ path: string, bytes: number, events: Record<string, any>[], frames: number, truncatedTail: boolean, skippedFrames: number, unparsable: number }>}
 */
export async function readSessionLog(file) {
  const buffer = await readFile(file)
  const decoded = decodeSessionLog(buffer)
  return { path: file, bytes: buffer.length, ...decoded }
}

/**
 * The Anthropic route behind a request source, or null.
 *
 * A direct `anthropic` route says so itself; a `pool` route records the member
 * that served in `replayState.response`, and a pool call without one carries no
 * Anthropic replay state, so it was not served by an Anthropic member.
 *
 * @param {any} source
 * @returns {{ provider: 'anthropic', model: string } | null}
 */
export function claudeRoute(source) {
  if (!source || typeof source !== 'object') return null
  if (source.provider === 'anthropic') return { provider: 'anthropic', model: String(source.model ?? '') }
  if (source.provider === 'pool') {
    const served = source.replayState && source.replayState.response
    if (served && served.provider === 'anthropic') return { provider: 'anthropic', model: String(served.model ?? '') }
  }
  return null
}

/**
 * A stable fingerprint of a tool list, so two request headers can be compared
 * without keeping the schemas.
 * @param {unknown} tools
 * @returns {string}
 */
export function toolsetSignature(tools) {
  const text = JSON.stringify(Array.isArray(tools) ? tools : [])
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}

/**
 * JSON with object keys sorted, so two structurally equal values serialize the
 * same way regardless of key order.
 * @param {unknown} value
 * @returns {string}
 */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => stableJson(item)).join(',') + ']'
  const record = /** @type {Record<string, unknown>} */ (value)
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + stableJson(record[key])).join(',') + '}'
}

/**
 * The canonical tool list of a request header: one stable JSON string per tool,
 * sorted by name. Tool order in the request does not matter, only the schemas.
 * @param {unknown} tools
 * @returns {string[]}
 */
export function canonicalTools(tools) {
  const list = Array.isArray(tools) ? tools : []
  return list
    .map(tool => ({ name: String((tool && tool.name) ?? ''), schema: stableJson(tool) }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.schema.localeCompare(right.schema))
    .map(tool => tool.schema)
}

/**
 * The digest of the static prefix the provider caches first: the tool schemas
 * plus the system prompt text. It is canonical and order independent, so two
 * sessions that send the same tools and prompt share the digest even when the
 * tool list arrives in another order.
 * @param {unknown} tools
 * @param {unknown} systemText
 * @returns {string}
 */
export function staticPrefixDigest(tools, systemText) {
  const text = stableJson({ tools: canonicalTools(tools), system: String(systemText ?? '') })
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

/** @param {unknown} value */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** @param {unknown} value */
function tokens(value) {
  const number = finite(value)
  return number !== null && number > 0 ? number : 0
}

/**
 * @param {any} message
 * @returns {boolean} whether the message adds or removes a tool
 */
function registryChange(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  return content.some((/** @type {any} */ block) => block && (block.type === 'tool-addition' || block.type === 'tool-removal'))
}

/**
 * The text of a system message, or the empty string when it carries none.
 * @param {any} message
 * @returns {string}
 */
function systemTextOf(message) {
  const content = message && Array.isArray(message.content) ? message.content : []
  return content
    .filter((/** @type {any} */ block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((/** @type {any} */ block) => block.text)
    .join('')
}

/**
 * Turns the events of one session into its request trace. Returns null when the
 * file carries no session header.
 * @param {Record<string, any>[]} events
 * @param {{ seen?: Set<string> }} [context] `seen` spans the whole run, so an
 *   assistant message another log already carries is dropped here too
 * @returns {TraceSession | null}
 */
export function traceFromEvents(events, context = {}) {
  const header = events.find(event => event.type === 'session')
  if (!header) return null

  /** @type {TraceRequest[]} */
  const requests = []
  let requestCount = 0
  // The same message can appear in more than one log (a duplicated session, a
  // parent message copied into a child): its usage would count twice, so an id
  // already replayed is dropped and counted. The set spans the whole run when
  // collectTraces passes one.
  /** @type {Set<string>} */
  const seenMessages = context.seen instanceof Set ? context.seen : new Set()
  let duplicateMessages = 0
  let duplicatePromptTokens = 0
  let start = finite(header.createdAt)
  let end = null
  /** The tools of the latest request header; the static prefix digest covers them. */
  let lastTools = null
  let pendingToolset = false
  let pendingCompaction = false
  let lastClaudeModel = null
  let lastClaudeTime = null
  let lastClaudePrompt = null
  let systemText = ''
  const background = { withUsage: 0, withoutUsage: 0 }

  for (const event of events) {
    const time = finite(event.time)
    if (time !== null) {
      if (start === null || time < start) start = time
      if (end === null || time > end) end = time
    }
    if (event.type === 'request/header') {
      const tools = event.data && event.data.header ? event.data.header.tools : []
      const signature = toolsetSignature(tools)
      if (lastTools !== null && signature !== toolsetSignature(lastTools)) pendingToolset = true
      lastTools = Array.isArray(tools) ? tools : []
      continue
    }
    if (event.type === 'system/message') {
      const text = systemTextOf(event.data ? event.data.message : null)
      if (text) systemText = text
      continue
    }
    if (event.type === 'developer/message') {
      if (registryChange(event.data ? event.data.message : null)) pendingToolset = true
      continue
    }
    if (event.type === 'compaction/end') {
      pendingCompaction = true
      continue
    }
    if (event.type === 'assistant/message') {
      if (!event.data || !event.data.usage || time === null) continue
      const usage = event.data.usage
      const route = claudeRoute(event.data.message ? event.data.message.source : null)
      requestCount += 1
      if (!route) continue
      const promptTokens = tokens(usage.inputTokens) + tokens(usage.cacheReadTokens) + tokens(usage.cacheWriteTokens)
      const messageId = event.data.message && typeof event.data.message.id === 'string' ? event.data.message.id : ''
      if (messageId) {
        if (seenMessages.has(messageId)) {
          duplicateMessages += 1
          duplicatePromptTokens += promptTokens
          continue
        }
        seenMessages.add(messageId)
      }
      const shrank = lastClaudePrompt !== null && promptTokens < lastClaudePrompt * 0.98
      requests.push({
        time,
        provider: route.provider,
        model: route.model,
        purpose: null,
        promptTokens,
        inputTokens: tokens(usage.inputTokens),
        cacheReadTokens: tokens(usage.cacheReadTokens),
        cacheWriteTokens: tokens(usage.cacheWriteTokens),
        outputTokens: tokens(usage.outputTokens),
        reasoningTokens: tokens(usage.reasoningTokens),
        toolsetChanged: pendingToolset,
        compacted: pendingCompaction,
        modelChanged: lastClaudeModel !== null && lastClaudeModel !== route.model,
        shrank,
        idleMs: lastClaudeTime === null ? null : time - lastClaudeTime,
        turn: finite(event.data.turn),
        step: finite(event.data.step),
        prefixKey: lastTools === null ? null : `${route.provider}/${route.model}/${staticPrefixDigest(lastTools, systemText)}`
      })
      pendingToolset = false
      pendingCompaction = false
      lastClaudeModel = route.model
      lastClaudeTime = time
      lastClaudePrompt = promptTokens
      continue
    }
    if (event.type === 'compaction/summary') {
      // A compaction summary is a model call with a purpose of its own; it is
      // the one background call whose tokens the log carries.
      const hasUsage = Boolean(event.data && event.data.usage)
      if (hasUsage) background.withUsage += 1
      else background.withoutUsage += 1
      const usage = event.data ? event.data.usage : null
      if (!usage || time === null) continue
      requestCount += 1
      const provider = event.data.provider
      const route = claudeRoute({ provider, model: event.data.model })
      if (!route) continue
      const tools = lastTools ?? []
      const promptTokens = tokens(usage.inputTokens) + tokens(usage.cacheReadTokens) + tokens(usage.cacheWriteTokens)
      const shrank = lastClaudePrompt !== null && promptTokens < lastClaudePrompt * 0.98
      requests.push({
        time,
        provider: 'anthropic',
        model: route.model,
        purpose: 'compaction',
        promptTokens,
        inputTokens: tokens(usage.inputTokens),
        cacheReadTokens: tokens(usage.cacheReadTokens),
        cacheWriteTokens: tokens(usage.cacheWriteTokens),
        outputTokens: tokens(usage.outputTokens),
        reasoningTokens: tokens(usage.reasoningTokens),
        toolsetChanged: false,
        compacted: false,
        modelChanged: false,
        shrank,
        idleMs: lastClaudeTime === null ? null : time - lastClaudeTime,
        turn: finite(event.data.turn),
        step: null,
        prefixKey: lastTools === null ? null : `${route.provider}/${route.model}/${staticPrefixDigest(tools, systemText)}`
      })
      lastClaudeModel = route.model
      lastClaudeTime = time
      lastClaudePrompt = promptTokens
      continue
    }
    if (/-llm-request$/.test(event.type)) {
      // Title generation and the web-search planner are background calls too;
      // their events carry no usage, so the replay cannot price them.
      if (event.data && event.data.usage) background.withUsage += 1
      else background.withoutUsage += 1
    }
  }

  const createdAt = finite(header.createdAt)
  const id = String(header.id ?? '')
  return {
    id,
    file: '',
    cwd: String(header.cwd ?? ''),
    createdAt,
    parentId: typeof header.parentSession === 'string' && header.parentSession ? header.parentSession : null,
    origin: typeof header.origin === 'string' ? header.origin : (header.parentSession ? 'subagent' : 'main'),
    agentPreset: String(header.agentPreset ?? ''),
    start,
    end,
    requestCount,
    duplicateMessages,
    duplicatePromptTokens,
    background,
    requests
  }
}

/**
 * Every session log below a root, in sorted path order.
 * @param {string} root
 * @returns {AsyncGenerator<string>}
 */
async function* sessionFiles(root) {
  const entries = await readdir(root, { withFileTypes: true })
  // The dedupe of message ids keeps the first copy it sees, so the walk is
  // sorted: the same tree always gives the same report.
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) yield* sessionFiles(path)
    else if (entry.isFile() && entry.name === SESSION_FILE) yield path
  }
}

/**
 * The events of a log with the snapshot boundary applied. An event after
 * `until` did not exist when the snapshot was taken and is ignored. An event
 * without a `time` (a header, a title update) is bound to the time of the event
 * before it; before any timed event it is kept, because it belongs to the
 * session header. This is what keeps `stats.events` equal to the events the
 * trace actually saw.
 * @param {Record<string, any>[]} events
 * @param {number | null} until
 * @returns {Record<string, any>[]}
 */
function beforeSnapshot(events, until) {
  if (until === null) return events
  /** @type {Record<string, any>[]} */
  const kept = []
  let lastTime = null
  for (const event of events) {
    const time = finite(event.time)
    if (time !== null) lastTime = time
    const bound = time !== null ? time : lastTime
    if (bound !== null && bound > until) continue
    kept.push(event)
  }
  return kept
}

/**
 * Reads every session below the DSH sessions root and returns its traces.
 *
 * An eval or benchmark cwd, a session whose header origin names an eval, and a
 * session created after `until` are skipped; a session without a header is
 * counted and dropped. `since` cuts the request list: the one request before
 * the boundary is kept as priming context (it establishes the cached prefix)
 * but is flagged so the simulator does not count its tokens. `until` is the
 * snapshot time: events and files after it are ignored, so two runs with the
 * same snapshot agree.
 *
 * @param {string} root
 * @param {{ since?: number | null, until?: number | null }} [options]
 * @returns {Promise<{ sessions: TraceSession[], stats: TraceStats }>}
 */
export async function collectTraces(root, options = {}) {
  const since = typeof options.since === 'number' && Number.isFinite(options.since) ? options.since : null
  const until = typeof options.until === 'number' && Number.isFinite(options.until) ? options.until : null
  /** @type {TraceStats} */
  const stats = {
    files: 0, sessions: 0, events: 0, unparsable: 0, truncated: 0, skippedFrames: 0,
    unreadable: 0, excludedCwd: 0, excludedOrigin: 0, afterUntil: 0, withoutHeader: 0,
    empty: 0, requests: 0, claudeRequests: 0, duplicateMessages: 0, duplicatePromptTokens: 0,
    backgroundWithUsage: 0, backgroundWithoutUsage: 0
  }
  /** @type {TraceSession[]} */
  const sessions = []
  /** Message ids of the whole run: one message is replayed once, whichever log is read first. */
  /** @type {Set<string>} */
  const seenMessages = new Set()

  for await (const file of sessionFiles(root)) {
    stats.files += 1
    let log
    try {
      log = await readSessionLog(file)
    } catch {
      stats.unreadable += 1
      continue
    }
    const header = log.events.find(event => event.type === 'session')
    if (header && until !== null) {
      const created = finite(header.createdAt)
      if (created !== null && created > until) {
        stats.afterUntil += 1
        continue
      }
    }
    // Count only what the snapshot filter kept: an event after --until is not
    // part of the run, so it must not appear in the event count either.
    const events = beforeSnapshot(log.events, until)
    stats.events += events.length
    stats.unparsable += log.unparsable
    stats.skippedFrames += log.skippedFrames
    if (log.truncatedTail) stats.truncated += 1
    // Exclusion before the trace: an eval or benchmark log must not consume a
    // duplicate message id that a real session needs.
    if (isExcludedCwd(header && header.cwd)) {
      stats.excludedCwd += 1
      continue
    }
    if (isEvalOrigin(header && header.origin)) {
      stats.excludedOrigin += 1
      continue
    }
    const trace = traceFromEvents(events, { seen: seenMessages })
    if (!trace) {
      stats.withoutHeader += 1
      continue
    }
    stats.backgroundWithUsage += trace.background.withUsage
    stats.backgroundWithoutUsage += trace.background.withoutUsage
    stats.duplicateMessages += trace.duplicateMessages
    stats.duplicatePromptTokens += trace.duplicatePromptTokens
    if (trace.requests.length === 0) {
      stats.empty += 1
      stats.requests += trace.requestCount
      continue
    }
    trace.file = file
    if (since !== null) {
      const index = trace.requests.findIndex(request => request.time >= since)
      if (index === -1) {
        stats.requests += trace.requestCount
        continue
      }
      const prime = index > 0 ? Object.assign({}, trace.requests[index - 1], { priming: true }) : null
      trace.requests = prime ? [prime, ...trace.requests.slice(index)] : trace.requests.slice(index)
      if (trace.requests.every(request => request.priming)) {
        stats.requests += trace.requestCount
        continue
      }
    }
    stats.sessions += 1
    stats.requests += trace.requestCount
    stats.claudeRequests += trace.requests.filter(request => !request.priming).length
    sessions.push(trace)
  }

  sessions.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id))
  return { sessions, stats }
}
