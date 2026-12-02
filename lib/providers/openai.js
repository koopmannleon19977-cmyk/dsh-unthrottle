import { readCapped } from '../body.js'
import { ProviderError, classifyStatus, code, requestIdFrom, retryAfterMs, sanitizeSecrets, transportError } from '../errors.js'
import { mapReasoningEffort } from '../effort.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, fetchWithTimeout } from '../http.js'
import { endpointsForGrant } from '../openai-endpoints.js'
import { readJson } from '../sse.js'
import { prepareTools } from '../tools.js'
import { toResponsesInput, translateResponsesStream } from '../responses.js'

/**
 * OpenAI through Sign in with ChatGPT.
 *
 * The OAuth grant pays for eligible `POST /v1/responses` calls. The preview
 * route is strict: `store: false`, `stream: true`, no `max_output_tokens`, no
 * `temperature`/`top_p`, no `previous_response_id`, system text only through
 * `instructions`, and a documented error vocabulary
 * (`subscription_sharing_*`). Everything else is an ordinary Responses call.
 *
 * Sources: developers.openai.com/siwc (preview limitations, errors), read 2026-11-28.
 */

export const id = 'openai'
export const displayName = 'ChatGPT plan'

const PREVIEW_REASONING = ['low', 'medium', 'high']
/** Error codes that mean "the plan cannot pay for this", with the documented recovery. */
const USAGE_LIMIT = 'subscription_sharing_usage_limit_exceeded'
const USAGE_UNAVAILABLE = ['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable']
const NOT_ELIGIBLE = 'subscription_sharing_user_not_eligible'
const UNSUPPORTED_CAPABILITY = 'subscription_sharing_unsupported_capability'
const ROUTE_NOT_SUPPORTED = 'subscription_sharing_route_not_supported'
const INVALID_USER = 'subscription_sharing_invalid_user'

/**
 * Model ids that are usable for chat. Generators, embeddings, speech and
 * realtime sessions cannot serve a coding turn and are kept out of the picker.
 * @param {string} modelId
 */
export function isChatModel(modelId) {
  const s = String(modelId || '').toLowerCase()
  if (!s) return false
  return !/image|dall-e|embedding|tts|whisper|transcribe|realtime|audio|sora|moderation/.test(s)
}

/**
 * Whether `reasoning.effort` applies. The GPT-6 and o-series families accept it;
 * everything else is a plain chat model on this route.
 * @param {string} modelId
 */
export function supportsReasoningEffort(modelId) {
  const s = String(modelId || '').toLowerCase()
  return /^gpt-6|^gpt-5|^o[134](-|\b)|-pro\b|sol\b/.test(s)
}

/**
 * @param {string} modelId
 * @returns {string[]}
 */
export function effortsFor(modelId) {
  return supportsReasoningEffort(modelId) ? PREVIEW_REASONING : []
}

/**
 * Map a SIWC error body onto our codes. The documented vocabulary decides
 * retryability: usage limits are a quota condition (no retry), unavailable
 * usage is transient, and unsupported capabilities are a body defect.
 *
 * @param {number} status HTTP status
 * @param {string} text response body
 */
export function classifyOpenAiStatus(status, text = '') {
  let errorCode = ''
  let message = ''
  try {
    const parsed = JSON.parse(text)
    errorCode = String(parsed?.error?.code || parsed?.code || '')
    message = String(parsed?.error?.message || parsed?.detail || parsed?.message || '')
  } catch {
    message = text
  }
  if (errorCode === USAGE_LIMIT) {
    return new ProviderError(
      'ChatGPT plan usage limit reached for this app; check ChatGPT settings → Usage and wait for the window to reset',
      code.QUOTA,
      { status, body: sanitizeSecrets(text, 500) }
    )
  }
  if (USAGE_UNAVAILABLE.includes(errorCode)) {
    return new ProviderError(
      `ChatGPT plan usage could not be checked (${errorCode}); retrying later`,
      code.SERVER,
      { status, body: sanitizeSecrets(text, 500) }
    )
  }
  if (errorCode === NOT_ELIGIBLE) {
    return new ProviderError(
      'this ChatGPT account or workspace cannot use plan usage for this app (not eligible)',
      code.AUTH,
      { status, body: sanitizeSecrets(text, 500) }
    )
  }
  if (errorCode === ROUTE_NOT_SUPPORTED || errorCode === UNSUPPORTED_CAPABILITY) {
    return new ProviderError(
      `ChatGPT plan usage does not support this request (${errorCode}${message ? `: ${sanitizeSecrets(message, 200)}` : ''})`,
      code.UNSUPPORTED,
      { status, body: sanitizeSecrets(text, 500) }
    )
  }
  if (errorCode === INVALID_USER) {
    return new ProviderError(
      'the ChatGPT plan subscriber context could not be validated; sign in again',
      code.AUTH,
      { status, body: sanitizeSecrets(text, 500) }
    )
  }
  const base = classifyStatus(status, text)
  const detail = message ? sanitizeSecrets(message, 200) : ''
  return new ProviderError(
    `openai request failed with HTTP ${status}${detail ? `: ${detail}` : ''}${errorCode ? ` (${errorCode})` : ''}`,
    base,
    { status, body: sanitizeSecrets(text, 500) }
  )
}

/**
 * Whether a 400 names a field this preview route refuses to accept. The body
 * then gets one retry with that field dropped or relocated.
 * @param {string} text
 */
function unsupportedField(text) {
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text)
    const err = parsed?.error || parsed
    if (String(err?.code || '') !== UNSUPPORTED_CAPABILITY) return undefined
    const param = String(err?.param || '')
    if (/include/i.test(param)) return 'include'
    if (/tools/i.test(param)) return 'tools'
    return undefined
  } catch {
    return undefined
  }
}

/**
 * @param {string} access
 * @param {typeof fetch} [fetchImpl]
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal, issuer?: string, edition?: string }} [options]
 */
export async function listModels(access, fetchImpl = fetch, options = {}) {
  let response
  try {
    // The resolved edition decides whether this build has the loopback test
    // hook at all; the grant's issuer decides whether this grant may use it.
    response = await fetchWithTimeout(fetchImpl, `${endpointsForGrant(options.issuer, process.env, options.edition).apiBase}/models`, {
      headers: {
        ...options.headers,
        Authorization: `Bearer ${access}`,
        Accept: 'application/json'
      },
      signal: options.signal
    }, { timeoutMs: DEFAULT_METADATA_TIMEOUT_MS })
  } catch (error) {
    throw transportError(error)
  }
  if (!response.ok) {
    const body = (await readCapped(response).catch(() => ({ text: '' }))).text
    throw classifyOpenAiStatus(response.status, body)
  }
  const data = await readJson(response)
  const rows = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : []
  return rows
    .map(row => (typeof row === 'string' ? { slug: row } : row))
    .filter(row => {
      const slug = String(row?.slug || row?.id || '')
      if (!slug || !isChatModel(slug)) return false
      // `visibility: "list"` is the documented "show this to the user" marker.
      return row?.visibility === undefined || row?.visibility === 'list'
    })
    .map(row => {
      const slug = String(row.slug || row.id)
      return {
        id: slug,
        name: String(row.display_name || row.name || slug),
        ...(row.description ? { description: String(row.description) } : {}),
        ...(Number.isInteger(row.context_window) && row.context_window > 0 ? { contextWindow: row.context_window } : {})
      }
    })
}

/**
 * Build the request body for one preview-route call. Exported because the field
 * set is the part that must match the documented contract exactly.
 *
 * @param {{ model: string, system?: string, messages: readonly any[], tools?: readonly any[],
 *   reasoningEffort?: string, sessionId?: string }} request
 * @param {{ toolsMode?: 'tools'|'additional_tools' }} [options]
 */
export function requestBody(request, options = {}) {
  const prepared = prepareTools(request.tools)
  const { instructions, input } = toResponsesInput(request.system, request.messages, {
    toWire: prepared.toWire,
    replayProvider: 'openai',
    replayReasoning: supportsReasoningEffort(request.model)
  })

  /** @type {any[]} */
  let bodyInput = input
  /** @type {Record<string, any>} */
  const body = {
    model: request.model,
    // The preview route requires a stream and refuses server-side storage.
    stream: true,
    store: false
  }
  if (options.toolsMode === 'additional_tools' && prepared.list.length) {
    const tools = prepared.list.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }))
    bodyInput = [{ type: 'additional_tools', tools }, ...input]
  } else if (prepared.list.length) {
    body.tools = prepared.list.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.strict === true ? { strict: true } : {})
    }))
  }
  body.input = bodyInput
  if (instructions) body.instructions = instructions
  if (supportsReasoningEffort(request.model)) {
    body.include = ['reasoning.encrypted_content']
    // The preview ladder stops at `high`; a DSH `xhigh` runs at `high` rather
    // than sending no reasoning setting at all.
    const mapped = mapReasoningEffort(request.reasoningEffort, effortsFor(request.model))
    if (mapped.effort) body.reasoning = { effort: mapped.effort }
  }
  return { body, prepared }
}

/**
 * The failure vocabulary of a stream that already opened: the same documented
 * codes as the HTTP path, mapped onto harness codes so a plan limit is not
 * retried and the user sees an actionable message.
 *
 * @param {string} failureCode
 * @param {string} message
 */
export function streamFailure(failureCode, message) {
  if (failureCode === USAGE_LIMIT) {
    return { code: code.QUOTA, message: 'ChatGPT plan usage limit reached for this app; check ChatGPT settings → Usage and wait for the window to reset' }
  }
  if (USAGE_UNAVAILABLE.includes(failureCode)) {
    return { code: code.SERVER, message: `ChatGPT plan usage could not be checked (${failureCode}); retry later` }
  }
  if (failureCode === INVALID_USER) {
    return { code: code.AUTH, message: 'the ChatGPT plan subscriber context could not be validated; sign in again' }
  }
  if (failureCode === ROUTE_NOT_SUPPORTED || failureCode === UNSUPPORTED_CAPABILITY) {
    return { code: code.UNSUPPORTED, message: `ChatGPT plan usage does not support this request (${failureCode})` }
  }
  return { code: failureCode, message }
}

/**
 * Stream one ChatGPT-plan Responses call as harness StreamChunk objects.
 * `maxTokens`, `temperature` and `stop` are accepted for the adapter contract
 * and deliberately not sent: the preview route rejects those fields.
 *
 * @param {{
 *   access: string, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], reasoningEffort?: string, sessionId?: string, signal?: AbortSignal,
 *   fetchImpl?: typeof fetch, headers?: Record<string,string>, issuer?: string, edition?: string,
 *   timeoutMs?: number, idleTimeoutMs?: number,
 *   onRateLimit?: (headers: Headers) => void
 * }} request
 */
export async function* stream(request) {
  const fetchImpl = request.fetchImpl || fetch
  const apiBase = endpointsForGrant(request.issuer, process.env, request.edition).apiBase
  const send = async (body) => fetchWithTimeout(fetchImpl, `${apiBase}/responses`, {
    method: 'POST',
    headers: {
      ...request.headers,
      Authorization: `Bearer ${request.access}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream'
    },
    body: JSON.stringify(body),
    signal: request.signal
  }, { timeoutMs: request.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, stream: true })

  const first = requestBody(request)
  let response
  try {
    response = await send(first.body)
  } catch (error) {
    throw transportError(error)
  }

  if (!response.ok) {
    if (typeof request.onRateLimit === 'function') request.onRateLimit(response.headers)
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    const field = response.status === 400 ? unsupportedField(text) : undefined
    if (field === 'tools') {
      // The preview route documents `additional_tools` input items for tools.
      const retry = requestBody(request, { toolsMode: 'additional_tools' })
      try {
        response = await send(retry.body)
      } catch (error) {
        throw transportError(error)
      }
      if (!response.ok) {
        const retryText = (await readCapped(response).catch(() => ({ text: '' }))).text
        const error = classifyOpenAiStatus(response.status, retryText)
        throw attachRequestId(error, response.headers)
      }
    } else if (field === 'include') {
      const retry = requestBody(request)
      delete retry.body.include
      delete retry.body.reasoning
      try {
        response = await send(retry.body)
      } catch (error) {
        throw transportError(error)
      }
      if (!response.ok) {
        const retryText = (await readCapped(response).catch(() => ({ text: '' }))).text
        throw attachRequestId(classifyOpenAiStatus(response.status, retryText), response.headers)
      }
    } else {
      throw attachRequestId(classifyOpenAiStatus(response.status, text), response.headers)
    }
  }
  if (!response.body) throw new ProviderError('openai returned no body', code.PROTOCOL)
  // Best effort: a plan window in standard rate-limit headers when present.
  if (typeof request.onRateLimit === 'function') request.onRateLimit(response.headers)

  yield* translateResponsesStream(response.body, {
    toOriginal: first.prepared.toOriginal,
    replayProvider: 'openai',
    label: 'openai',
    model: request.model,
    classifyFailure: streamFailure,
    signal: request.signal,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {})
  })
}

/**
 * @param {ProviderError} error
 * @param {Headers} headers
 */
function attachRequestId(error, headers) {
  const requestId = requestIdFrom(headers)
  if (requestId && !error.requestId) error.requestId = requestId
  const wait = retryAfterMs(headers?.get?.('retry-after'))
  if (wait !== undefined && error.retryAfterMs === undefined) error.retryAfterMs = wait
  return error
}

export { normalizeUsage } from '../responses.js'
