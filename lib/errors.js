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
   * @param {{ status?: number, body?: string, retryAfterMs?: number, requestId?: string, validationUrl?: string, planClaim?: string, blockReason?: string, rejectedAccess?: string, ref?: string, reason?: string, cause?: unknown }} [extra]
   */
  constructor(message, code, extra = {}) {
    const hint = statusHint(extra.status)
    const text = hint && !String(message).includes(hint) ? `${message}: ${hint}` : message
    super(text, extra.cause === undefined ? undefined : { cause: extra.cause })
    this.name = 'ProviderError'
    this.code = code
    this.status = extra.status
    this.body = extra.body === undefined ? undefined : sanitizeSecrets(extra.body)
    this.retryAfterMs = extra.retryAfterMs
    this.requestId = extra.requestId
    if (extra.planClaim) this.planClaim = extra.planClaim
    if (extra.validationUrl) this.validationUrl = extra.validationUrl
    // Set here or by a provider/transport that learns it later; both are ids, never secrets.
    if (extra.blockReason) this.blockReason = extra.blockReason
    if (extra.rejectedAccess) this.rejectedAccess = extra.rejectedAccess
    if (extra.ref) this.ref = extra.ref
    // Why a QUOTA failure happened, when the code alone cannot say (`credit-empty`).
    if (extra.reason) this.reason = extra.reason
  }
}

export const code = {
  NO_CREDENTIAL: 'NO_CREDENTIAL',
  AUTH: 'AUTH',
  // A plan budget of this plugin, not the vendor, stopped the call.
  BUDGET: 'BUDGET',
  // The prompt does not fit in what the plan window has left.
  FIT: 'FIT',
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
 * Vendor `error.type` values that arrive inside an already-open stream body and
 * the stable code each one means. Every consumer that decides what to do with a
 * failure (pool failover, cooldown scope, repair) knows only the stable codes,
 * so a raw vendor type that reached one of them was silently unretryable.
 *
 * `overload` marks the one condition that is a short, model-scoped pause
 * (Anthropic's 529 equivalent) instead of a plain server failure.
 * @type {Record<string, { code: string, overload?: boolean }>}
 */
const VENDOR_ERRORS = {
  overloaded_error: { code: code.SERVER, overload: true },
  api_error: { code: code.SERVER },
  rate_limit_error: { code: code.RATE_LIMIT },
  authentication_error: { code: code.AUTH },
  permission_error: { code: code.AUTH },
  // A request defect, not a retryable condition; the existing stable name for
  // it is UNSUPPORTED, there is no INVALID_REQUEST code.
  invalid_request_error: { code: code.UNSUPPORTED }
}

/** @param {unknown} value */
function vendorKey(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * A stable code for a value that may still be a vendor error type, for example
 * a failure a foreign or older adapter forwarded unchanged. A value that is not
 * a known vendor type is returned as it is, so `INCOMPLETE`, `PROTOCOL` and the
 * pool's own codes keep their meaning.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCode(value) {
  const key = vendorKey(value)
  if (Object.hasOwn(VENDOR_ERRORS, key)) return VENDOR_ERRORS[key].code
  return typeof value === 'string' ? value : ''
}

/**
 * Message prefix of the finish failure a translator emits when the body closed
 * after output but before the protocol's terminal event. That is a broken
 * connection, unlike a documented `INCOMPLETE` turn outcome such as the
 * Responses `response.incomplete` reasons, so the pool may treat it as
 * transport trouble of the member.
 */
export const STREAM_CUT_PREFIX = 'stream ended before'

/**
 * The finish failure of a stream that closed before its terminal event.
 * @param {string} terminal the event or field the stream never delivered
 * @returns {{ code: string, message: string }}
 */
export function streamCutFailure(terminal) {
  return { code: 'INCOMPLETE', message: `${STREAM_CUT_PREFIX} ${terminal}` }
}

/**
 * Whether a finish failure is a cut stream rather than a documented outcome.
 * @param {unknown} failure
 * @returns {boolean}
 */
export function isStreamCut(failure) {
  if (!failure || typeof failure !== 'object') return false
  const { code: value, message } = /** @type {{ code?: unknown, message?: unknown }} */ (failure)
  return normalizeCode(value) === 'INCOMPLETE' && typeof message === 'string' && message.startsWith(STREAM_CUT_PREFIX)
}

/** Whether a code names the "this model is overloaded" condition of HTTP 529. */
export function isOverloadCode(value) {
  return vendorKey(value) === 'overloaded_error'
}

/**
 * Map the `error.type` of an in-stream error event. A type outside the table is
 * still a failed stream, so it becomes SERVER: the pool can fail over and the
 * harness can retry it, which a made-up code would not allow.
 * @param {unknown} type
 * @returns {{ code: string, overload: boolean }}
 */
export function vendorErrorCode(type) {
  const key = vendorKey(type)
  if (Object.hasOwn(VENDOR_ERRORS, key)) {
    const hit = VENDOR_ERRORS[key]
    return { code: hit.code, overload: hit.overload === true }
  }
  return { code: code.SERVER, overload: false }
}

/** The `reason` tag of a QUOTA failure whose cause is an empty prepaid API balance. */
export const CREDIT_EMPTY = 'credit-empty'

/**
 * Whether a response body says the API key's prepaid balance is empty.
 * @param {string} [body]
 */
export function isCreditEmpty(body = '') {
  return /credit balance is too low/i.test(body)
}

/**
 * Map an HTTP status onto one of the stable codes above.
 * @param {number} status
 * @param {string} body
 */
export function classifyStatus(status, body = '') {
  if (status === 401 || status === 403) return code.AUTH
  if (status === 429) return code.RATE_LIMIT
  if (status === 402) return code.QUOTA
  if (status === 408) return code.TIMEOUT
  // 529 (and any 5xx) is a server condition. A 529 means "this model is
  // overloaded", not "the account hit its plan limit": classifying it as a
  // rate limit paused every model of the provider for a minute.
  if (status === 529 || status >= 500) return code.SERVER
  // Some proxies answer an overloaded backend below 500; the vendor's own body
  // still says what it is.
  if (/overloaded/i.test(body)) return code.SERVER
  // An API key with an empty prepaid balance is answered with a 400 request
  // error, not 402 or 429: "Your credit balance is too low to access the
  // Anthropic API." Only a top-up clears it, so it must fail over and cool the
  // account down instead of reading as a request defect.
  if (isCreditEmpty(body)) return code.QUOTA
  if (/rate.?limit|quota/i.test(body)) return code.RATE_LIMIT
  // Any other 4xx is a request defect: repeating it unchanged would only burn
  // the budget, so it must not surface as a retryable transport failure.
  if (status >= 400) return code.UNSUPPORTED
  return code.TRANSPORT
}

/**
 * Human wording for a status whose bare number does not say what to do.
 * @param {number|undefined} status
 * @returns {string|undefined}
 */
export function statusHint(status) {
  if (status === 426) return 'the client version is not supported by this route'
  return undefined
}

/**
 * Read the plan-window claim out of an Anthropic unified rate-limit header
 * set. `representative-claim` says which window the provider is judging;
 * `status` reports whether that window still allows the request. Both are
 * lower-case, never a token.
 *
 * @param {Headers | Record<string, string> | undefined | null} headers
 * @returns {string|undefined}
 */
export function planClaimFrom(headers) {
  if (!headers) return undefined
  const read = (/** @type {string} */ name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name])
  for (const name of ['anthropic-ratelimit-unified-representative-claim', 'anthropic-ratelimit-unified-status']) {
    const value = read(name)
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase()
  }
  return undefined
}

/**
 * Wrap a `fetch` rejection so the adapter can report a transport or timeout
 * failure without inspecting platform error shapes.
 * @param {unknown} error
 */
export function transportError(error) {
  if (error instanceof ProviderError) return error
  if (error && typeof error === 'object') {
    if (('name' in error && error.name === 'TimeoutError') || ('code' in error && error.code === 'TIMEOUT')) {
      const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
      return new ProviderError(message || 'request timed out', code.TIMEOUT, { cause: error })
    }
    if ('name' in error && error.name === 'AbortError') {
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
