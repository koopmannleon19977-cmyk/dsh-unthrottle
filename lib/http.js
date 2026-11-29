/**
 * Bounded-timeout `fetch` helper that keeps caller aborts distinct from timer
 * expirations so the adapter classifies cancellations as `ABORTED` and hangs
 * as `TIMEOUT`.
 */

export const DEFAULT_FETCH_TIMEOUT_MS = 60_000
export const DEFAULT_METADATA_TIMEOUT_MS = 20_000
export const DEFAULT_STREAM_IDLE_MS = 120_000

/**
 * @param {number} ms
 * @returns {Error & { code: string }}
 */
export function timeoutError(ms) {
  const err = /** @type {Error & { code: string }} */ (new Error(`request timed out after ${ms}ms`))
  err.name = 'TimeoutError'
  err.code = 'TIMEOUT'
  return err
}

/**
 * Execute `fetchImpl` with a response-header timeout. When `stream` is true the
 * timer is cleared as soon as headers arrive so long SSE streams rely on the
 * per-chunk idle timeout instead.
 *
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {{ timeoutMs?: number, stream?: boolean }} [options]
 */
export async function fetchWithTimeout(fetchImpl, url, init = {}, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS)
  const callerSignal = init.signal
  if (callerSignal?.aborted) {
    const abort = new Error('request aborted')
    abort.name = 'AbortError'
    throw abort
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetchImpl(url, init)
  }

  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort(callerSignal?.reason)
  if (callerSignal && typeof callerSignal.addEventListener === 'function') {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(timeoutError(timeoutMs))
  }, timeoutMs)

  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } catch (error) {
    if (timedOut) throw timeoutError(timeoutMs)
    if (callerSignal?.aborted) {
      if (error && typeof error === 'object' && error.name === 'AbortError') throw error
      const abort = new Error('request aborted')
      abort.name = 'AbortError'
      throw abort
    }
    throw error
  } finally {
    clearTimeout(timer)
    if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
  }
}
