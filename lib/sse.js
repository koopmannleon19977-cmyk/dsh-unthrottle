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

/**
 * Read a response body as a single JSON document, tolerating an empty body.
 * The body is untrusted until it parsed, so it is read through the shared cap
 * (`MAX_JSON_BODY_BYTES`, generous because a catalog page can be large).
 * @param {Response} response
 */
export async function readJson(response) {
  let text
  try {
    text = (await readCapped(response, { maxBytes: MAX_JSON_BODY_BYTES })).text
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
