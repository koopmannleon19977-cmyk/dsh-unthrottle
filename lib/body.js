/**
 * Capped reads of untrusted HTTP response bodies.
 *
 * A provider that answers an error with a megabyte of HTML must not turn into a
 * megabyte of memory, a log line of the same size or an unbounded SSE buffer.
 * `readCapped` reads at most `maxBytes`, cancels whatever is left in the stream
 * and turns the result into `{ text, truncated }`.
 *
 * A truncated read leads with a short note. The note has to come first: the
 * error sites below pass the text through `sanitizeSecrets` with 200–500 chars,
 * so a note at the end of 16 KiB would be cut away before a human sees it. The
 * vendor's own message follows the note and survives with the same limit.
 */

export const MAX_ERROR_BODY_BYTES = 16_384

/**
 * Cap for a body that should parse as one JSON document (a token response, a
 * catalog page, a JWKS set). Generous, because a model list can be large, but
 * still bounded: the body is untrusted until it parsed.
 */
export const MAX_JSON_BODY_BYTES = 1_048_576

/**
 * @returns {Error & { name: string }}
 */
function abortError() {
  const error = new Error('request aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Race one pending read against the caller's abort signal, so a body that never
 * finishes cannot hold the caller past its deadline.
 *
 * @template T
 * @param {Promise<T>} pending
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
function withSignal(pending, signal) {
  if (!signal) return pending
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener?.('abort', onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(abortError())
    }
    signal.addEventListener?.('abort', onAbort, { once: true })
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
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function capText(text, maxBytes) {
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength <= maxBytes) return { text, truncated: false }
  const note = `[body truncated: first ${maxBytes} bytes]\n`
  return { text: note + new TextDecoder().decode(bytes.subarray(0, maxBytes)), truncated: true }
}

/**
 * Read at most `maxBytes` of a response body and cancel the rest.
 *
 * @param {Response} response
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
export async function readCapped(response, options = {}) {
  const requested = Number(options.maxBytes)
  const maxBytes = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : MAX_ERROR_BODY_BYTES
  const signal = options.signal
  if (signal?.aborted) throw abortError()

  const body = response?.body
  // A response without a stream (204, a test double) still has a text form.
  if (!body || typeof body.getReader !== 'function') {
    const text = typeof response?.text === 'function' ? await response.text() : ''
    return capText(text, maxBytes)
  }

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  let truncated = false
  let finished = false
  try {
    for (;;) {
      const { done, value } = await withSignal(reader.read(), signal)
      if (done) {
        finished = true
        break
      }
      if (!value) continue
      const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value))
      const room = maxBytes - bytes
      if (chunk.byteLength > room) {
        if (room > 0) text += decoder.decode(chunk.subarray(0, room), { stream: true })
        truncated = true
        break
      }
      bytes += chunk.byteLength
      text += decoder.decode(chunk, { stream: true })
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel?.()
      } catch {
        // A body that already failed needs no cancel.
      }
    }
    reader.releaseLock?.()
  }
  text += decoder.decode()
  return truncated ? { text: `[body truncated: first ${maxBytes} bytes]\n${text}`, truncated } : { text, truncated }
}
