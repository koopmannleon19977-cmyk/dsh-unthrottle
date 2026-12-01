import { MAX_JSON_BODY_BYTES, readCapped } from './body.js'
import { ProviderError, code } from './errors.js'
import { timeoutError } from './http.js'

/**
 * Server-sent-event framing for the provider streams. Anthropic, xAI and
 * Antigravity all answer `text/event-stream`; framing, idle-timeout guards and
 * a hard line ceiling live here once. A line no provider document allows must
 * fail as a transport defect instead of growing the buffer without a bound.
 */

export const MAX_SSE_LINE_BYTES = 1_048_576

/** @returns {ProviderError} */
function lineTooLong() {
  return new ProviderError('SSE line exceeds 1 MiB', code.TRANSPORT)
}

/**
 * Parse one SSE byte stream into `{ event, data }` frames.
 * Comments and `retry:` fields are dropped; multi-line `data:` is joined with
 * newlines exactly as the SSE specification requires.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} body
 * @param {{ signal?: AbortSignal, idleTimeoutMs?: number }} [options]
 * @returns {AsyncGenerator<{ event: string, data: string }>}
 */
export async function* sseFrames(body, options = {}) {
  const decoder = new TextDecoder()
  let buffer = ''
  let event = 'message'
  let data = []

  const flush = function* () {
    if (data.length === 0) {
      event = 'message'
      return
    }
    const payload = data.join('\n')
    data = []
    const current = event
    event = 'message'
    yield { event: current, data: payload }
  }

  for await (const chunk of iterate(body, options)) {
    buffer += decoder.decode(chunk, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (Buffer.byteLength(line, 'utf8') > MAX_SSE_LINE_BYTES) throw lineTooLong()
      if (line === '') {
        yield* flush()
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    // A line without its newline yet is still growing: cap that growth too.
    if (buffer.length > MAX_SSE_LINE_BYTES || Buffer.byteLength(buffer, 'utf8') > MAX_SSE_LINE_BYTES) throw lineTooLong()
  }
  if (buffer.length > 0 || data.length > 0) {
    if (buffer.length > 0 && buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart())
    yield* flush()
  }
}

/**
 * Race one `next()` read against caller cancellation and an optional idle timer.
 * @param {Promise<any>} pending
 * @param {{ signal?: AbortSignal, idleTimeoutMs?: number }} options
 */
function nextWithGuards(pending, { signal, idleTimeoutMs }) {
  if (!signal && (!idleTimeoutMs || idleTimeoutMs <= 0)) return pending
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      const err = new Error('request aborted')
      err.name = 'AbortError'
      reject(err)
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (idleTimeoutMs && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(timeoutError(idleTimeoutMs))
      }, idleTimeoutMs)
    }
    pending.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
  })
}

/**
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} body
 * @param {{ signal?: AbortSignal, idleTimeoutMs?: number }} [options]
 */
async function* iterate(body, options = {}) {
  const guards = { signal: options.signal, idleTimeoutMs: options.idleTimeoutMs }
  if (body && 'getReader' in body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    let finished = false
    try {
      for (;;) {
        const { done, value } = await nextWithGuards(reader.read(), guards)
        if (done) {
          finished = true
          return
        }
        if (value) yield typeof value === 'string' ? new TextEncoder().encode(value) : value
      }
    } finally {
      if (!finished) await reader.cancel?.().catch(() => {})
      reader.releaseLock?.()
    }
  }
  const iterator = body[Symbol.asyncIterator]()
  try {
    for (;;) {
      const { done, value } = await nextWithGuards(iterator.next(), guards)
      if (done) return
      if (value) yield typeof value === 'string' ? new TextEncoder().encode(value) : value
    }
  } finally {
    await iterator.return?.().catch(() => {})
  }
}

/** One warning per host in this window, so a polled catalog does not flood the log. */
export const JSON_TRUNCATION_WARN_INTERVAL_MS = 10 * 60 * 1000

/**
 * Every registered sink. Two plugin instances can share this module in one
 * process (a reload overlaps the old and the new one), so each instance adds
 * its own sink and its disposer removes only that one.
 * @type {Set<(message: string) => void>}
 */
const truncationSinks = new Set()
/** @type {Map<string, number>} host -> time of its last warning */
const truncationWarned = new Map()

/**
 * Report JSON bodies that exceeded the cap. Without a sink the drop stays
 * silent, which is how a model list above 1 MiB used to vanish unnoticed.
 * @param {(message: string) => void} sink
 * @returns {() => void} removes this sink again
 */
export function onJsonTruncated(sink) {
  truncationSinks.add(sink)
  return () => {
    truncationSinks.delete(sink)
  }
}

/**
 * @param {Response} response
 * @param {number} now
 */
function warnTruncated(response, now) {
  if (truncationSinks.size === 0) return
  let host = 'a provider'
  try {
    if (response?.url) host = new URL(response.url).host || host
  } catch {
    // A test double or an opaque response has no usable URL.
  }
  // Expired entries go first, so the map holds only hosts of the last window.
  for (const [seen, at] of truncationWarned) {
    if (now - at >= JSON_TRUNCATION_WARN_INTERVAL_MS) truncationWarned.delete(seen)
  }
  if (truncationWarned.has(host)) return
  truncationWarned.set(host, now)
  const message = `JSON response from ${host} exceeded ${MAX_JSON_BODY_BYTES} bytes and was not parsed; a model list falls back to the declared or static models`
  for (const sink of truncationSinks) {
    try {
      sink(message)
    } catch {
      // Logging must never break the caller.
    }
  }
}

/**
 * Read a response body as a single JSON document, tolerating an empty body.
 * The body is untrusted until it parsed, so it is read through the shared cap
 * (`MAX_JSON_BODY_BYTES`, generous because a catalog page can be large). A
 * body above the cap is not parsed: half a document is no document, and the
 * registered sink hears about it.
 * @param {Response} response
 * @param {{ now?: () => number }} [options] the clock of the warning window, for tests
 */
export async function readJson(response, options = {}) {
  let text
  try {
    const read = await readCapped(response, { maxBytes: MAX_JSON_BODY_BYTES })
    if (read.truncated) {
      warnTruncated(response, (options.now || Date.now)())
      return undefined
    }
    text = read.text
  } catch {
    // A body that fails while reading (a reset after the headers arrived) is
    // "no JSON" for the caller, not an untyped crash.
    return undefined
  }
  if (!text.trim()) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
