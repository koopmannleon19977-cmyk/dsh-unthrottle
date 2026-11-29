/**
 * Provider-side failures, translated into `LlmError` codes at the adapter
 * boundary. Keeping our own error type means the provider modules stay
 * testable without the harness packages installed.
 */

const REDACTED = '[redacted]'
const SECRET_KEYS = 'access_token|accessToken|refresh_token|refreshToken|id_token|idToken|session_key|sessionKey|session_token|sessionToken|api_key|apiKey|api_token|apiToken|apikey|secret|client_secret|clientSecret|private_key|privateKey|secret_key|secretKey|password|passwd|authorization|auth_token|authToken|cookie|cookies'
const SECRET_PREFIX = /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[A-Za-z0-9._-]{8,}|1\/\/0[A-Za-z0-9._-]{8,}|GOCSPX-[A-Za-z0-9_-]{8,})\b/g
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

/**
 * Strip tokens, secrets, JWTs and emails from an upstream error body before it
 * reaches logs or the harness UI.
 *
 * @param {unknown} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function sanitizeSecrets(text, maxChars = 500) {
  let out = String(text ?? '')
  out = out.replace(/\b(Authorization|Proxy-Authorization|x-api-key|x-goog-api-key|api-key|set-cookie|cookie)\s*:\s*[^,\n\r]+/gi, `$1: ${REDACTED}`)
  out = out.replace(/\b(Bearer|Basic|Digest)\s+([A-Za-z0-9._~+/=-]{6,})/gi, `$1 ${REDACTED}`)
  out = out.replace(SECRET_PREFIX, REDACTED)
  out = out.replace(JWT, REDACTED)
  out = out.replace(
    new RegExp(`(["']?)(${SECRET_KEYS})\\1\\s*[:=]\\s*(["']?)([^\\s"',}]{6,})\\3`, 'gi'),
    (_m, kq, key, vq) => `${kq}${key}${kq}: ${vq || '"'}${REDACTED}${vq || '"'}`
  )
  out = out.replace(new RegExp(`([?&])(${SECRET_KEYS}|key|sig|signature)=([^&\\s"']+)`, 'gi'), `$1$2=${REDACTED}`)
  out = out.replace(/([a-zA-Z0-9._%+-]+):([^\s@]{6,})@/g, `$1:${REDACTED}@`)
  out = out.replace(EMAIL, '[redacted-email]')
  return out.trim().slice(0, maxChars)
}

/**
 * Extract a provider request id from HTTP response headers, when present.
 * @param {Headers | Record<string, string> | undefined | null} headers
 * @returns {string|undefined}
 */
export function requestIdFrom(headers) {
  if (!headers) return undefined
  const names = ['request-id', 'x-request-id', 'anthropic-request-id', 'x-amzn-requestid']
  for (const name of names) {
    const val = typeof headers.get === 'function' ? headers.get(name) : headers[name]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

export class ProviderError extends Error {
  /**
   * @param {string} message
   * @param {string} code stable code, mapped to an `LlmError` code by the adapter
   * @param {{ status?: number, body?: string, retryAfterMs?: number, requestId?: string, validationUrl?: string, cause?: unknown }} [extra]
   */
  constructor(message, code, extra = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause })
    this.name = 'ProviderError'
    this.code = code
    this.status = extra.status
    this.body = extra.body === undefined ? undefined : sanitizeSecrets(extra.body)
    this.retryAfterMs = extra.retryAfterMs
    this.requestId = extra.requestId
    if (extra.validationUrl) this.validationUrl = extra.validationUrl
  }
}

export const code = {
  NO_CREDENTIAL: 'NO_CREDENTIAL',
  AUTH: 'AUTH',
  RATE_LIMIT: 'RATE_LIMIT',
  QUOTA: 'QUOTA',
  SERVER: 'SERVER',
  TIMEOUT: 'TIMEOUT',
  TRANSPORT: 'TRANSPORT',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  PROTOCOL: 'PROTOCOL',
  UNSUPPORTED: 'UNSUPPORTED',
  ABORTED: 'ABORTED'
}

/**
 * Map an HTTP status onto one of the stable codes above.
 * @param {number} status
 * @param {string} body
 */
export function classifyStatus(status, body = '') {
  if (status === 401 || status === 403) return code.AUTH
  if (status === 429 || status === 529) return code.RATE_LIMIT
  if (status === 402) return code.QUOTA
  if (status === 408) return code.TIMEOUT
  if (status === 502 || status === 503 || status === 504) return code.SERVER
  if (status >= 500) return code.SERVER
  if (/overloaded|rate.?limit|quota/i.test(body)) return code.RATE_LIMIT
  // Any other 4xx is a request defect: repeating it unchanged would only burn
  // the budget, so it must not surface as a retryable transport failure.
  if (status >= 400) return code.UNSUPPORTED
  return code.TRANSPORT
}

/**
 * Wrap a `fetch` rejection so the adapter can report a transport or timeout
 * failure without inspecting platform error shapes.
 * @param {unknown} error
 */
export function transportError(error) {
  if (error instanceof ProviderError) return error
  if (error && typeof error === 'object') {
    if (error.name === 'TimeoutError' || error.code === 'TIMEOUT') {
      return new ProviderError(error.message || 'request timed out', code.TIMEOUT, { cause: error })
    }
    if (error.name === 'AbortError') {
      return new ProviderError('request aborted', code.ABORTED, { cause: error })
    }
  }
  const message = sanitizeSecrets(error instanceof Error ? error.message : String(error), 300)
  return new ProviderError(`transport failure: ${message}`, code.TRANSPORT, { cause: error })
}

/**
 * `Retry-After` is either a number of seconds or an HTTP date. An unreadable
 * value yields `undefined`, so a caller can tell "no hint" from "retry now".
 *
 * @param {string|undefined|null} value
 * @param {() => number} [now]
 * @returns {number|undefined}
 */
export function retryAfterMs(value, now = Date.now) {
  if (!value) return undefined
  const trimmed = String(value).trim()
  const seconds = Number(trimmed)
  if (trimmed !== '' && Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(trimmed)
  if (Number.isFinite(date)) {
    const delta = date - now()
    return delta > 0 ? delta : 0
  }
  return undefined
}
