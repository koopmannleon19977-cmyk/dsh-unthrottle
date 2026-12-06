/**
 * `openai-responses`: the OpenAI Responses API (`POST /responses`) as a BYOK
 * route. The item translation and SSE lifecycle already exist in
 * `lib/responses.js` for the subscription routes; this module feeds them the
 * descriptor's base URL and key and keeps the BYOK defaults (`store: false`,
 * no server-side history).
 *
 * The route is experimental: no live grant covers it yet, so the shapes below
 * are exercised against fixtures only. Two documented quirks are handled here:
 * the `route_not_supported`/`invalid_user` error vocabulary, which can arrive
 * over HTTP and mid-stream as `response.failed`, and GPT-6.2 (`sol`/`astra`),
 * which appends a top-level `instructions` block after `input`.
 */

import { readCapped } from '../../body.js'
import { ProviderError, code, sanitizeSecrets, transportError } from '../../errors.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, fetchWithTimeout } from '../../http.js'
import { readJson } from '../../sse.js'
import { toResponsesInput, translateResponsesStream } from '../../responses.js'
import { prepareTools } from '../../tools.js'
import { authHeaders, catalogEntry, httpError, staticFallback } from './common.js'

export { translateResponsesStream } from '../../responses.js'

export const id = 'openai-responses'
export const displayName = 'OpenAI Responses API'

const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh'])

/** Documented Responses failures that decide the route, not the request body. */
const ROUTE_NOT_SUPPORTED = /(?:^|_)route_not_supported$/i
const INVALID_USER = /(?:^|_)invalid_user$/i

/**
 * Finish failures that are a documented outcome of the turn (`response.incomplete`
 * reasons) rather than a broken stream. They keep their finish chunk even after
 * output, so the harness can act on the documented meaning.
 */
const TURN_OUTCOMES = new Set(['CONTENT_FILTER', 'INCOMPLETE'])

/**
 * GPT-6.2 (`sol`/`astra`) appends a top-level `instructions` block after `input`,
 * so the instructions travel as the first `developer` item instead. Every other
 * model keeps the documented top-level field.
 *
 * @param {string} model
 */
function instructionsAsDeveloperItem(model) {
  const value = String(model || '').toLowerCase()
  if (!value) return false
  if (value.includes('gpt-6.2')) return true
  // Match `sol`/`astra` as a model-id token, so `solar-pro` stays a chat model.
  return value.split(/[^a-z0-9]+/).some(token => token === 'sol' || token === 'astra')
}

/**
 * Read the error code and message out of an upstream error body, tolerating
 * every shape that is not JSON.
 *
 * @param {string} text
 * @returns {{ name: string, message: string }}
 */
function upstreamFailure(text) {
  try {
    const parsed = JSON.parse(text)
    const error = parsed?.error || parsed
    return {
      name: String(error?.code || error?.type || ''),
      message: String(error?.message || parsed?.detail || '')
    }
  } catch {
    return { name: '', message: String(text || '') }
  }
}

/**
 * Map the Responses error vocabulary onto an actionable provider error. Both
 * conditions are decisive: repeating the same request cannot fix them, so the
 * message names the cause and the recovery instead of echoing the raw body.
 *
 * @param {any} descriptor
 * @param {string} upstreamCode
 * @param {string} upstreamMessage
 * @returns {{ code: string, message: string }|undefined}
 */
function documentedFailure(descriptor, upstreamCode, upstreamMessage) {
  const value = String(upstreamCode || '')
  const route = ROUTE_NOT_SUPPORTED.test(value)
  if (!route && !INVALID_USER.test(value)) return undefined
  const hint = descriptor.auth?.env ? `; check ${descriptor.auth.env}` : ''
  const detail = upstreamMessage ? `: ${sanitizeSecrets(upstreamMessage, 200)}` : ''
  if (route) {
    return {
      code: code.UNSUPPORTED,
      message: `${descriptor.id} cannot serve this request (${value}): the OpenAI Responses route is still experimental and rejected this combination; pick a supported model and drop unsupported options${hint}${detail}`
    }
  }
  return {
    code: code.AUTH,
    message: `${descriptor.id} cannot validate the account behind this key (${value}); replace the API key for this route or sign in again${hint}${detail}`
  }
}

/**
 * Keep the shared HTTP mapping, but name the documented Responses failures when
 * the body carries one of their codes.
 *
 * @param {any} descriptor
 * @param {number} status
 * @param {string} text
 * @param {Headers} [headers]
 */
function httpRouteError(descriptor, status, text, headers) {
  const error = httpError(descriptor, status, text, headers)
  const upstream = upstreamFailure(text)
  const documented = documentedFailure(descriptor, upstream.name, upstream.message)
  if (!documented) return error
  return new ProviderError(documented.message, documented.code, {
    status,
    body: sanitizeSecrets(text, 500),
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
    ...(error.requestId ? { requestId: error.requestId } : {})
  })
}

/**
 * `response.failed` may arrive after the first deltas. By then part of the
 * answer is in the transcript, so the failure must surface as a thrown error
 * instead of a finish chunk that reads like a normal end of turn. A stream that
 * failed before any output keeps its finish chunk, so the pool can still fail
 * the call over to another member.
 *
 * @param {AsyncIterable<any>} source
 * @param {any} descriptor
 */
async function* failLateStream(source, descriptor) {
  let delivered = false
  for await (const chunk of source) {
    const type = chunk?.type
    if (type !== 'usage' && type !== 'finish') delivered = true
    if (type === 'finish') {
      const failure = chunk.reason?.kind === 'error' ? chunk.reason.failure : undefined
      if (failure && delivered && !TURN_OUTCOMES.has(failure.code)) {
        const message = sanitizeSecrets(failure.message || failure.code || 'stream failed', 300)
        throw new ProviderError(
          `${descriptor.id} failed after the answer had started: ${message}`,
          failure.code || code.PROTOCOL
        )
      }
    }
    yield chunk
  }
}

/**
 * Build one Responses request. `store: false` keeps the turn stateless, so a
 * BYOK user does not leave conversation state on the provider.
 *
 * @param {{ descriptor: any, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number,
 *   reasoningEffort?: string }} request
 */
export function requestBody(request) {
  const descriptor = request.descriptor
  const prepared = prepareTools(request.tools)
  const { instructions, input } = toResponsesInput(request.system, request.messages, {
    toWire: prepared.toWire,
    replayProvider: descriptor.id
  })
  /** @type {Record<string, any>} */
  const body = {
    model: request.model,
    input,
    stream: true,
    store: false
  }
  if (instructions) {
    if (instructionsAsDeveloperItem(request.model)) {
      // `body.input` is the same array, so the prepended item is the first one
      // the model reads and the top-level field stays unused.
      input.unshift({ role: 'developer', content: [{ type: 'input_text', text: instructions }] })
    } else {
      body.instructions = instructions
    }
  }
  if (prepared.list.length) {
    body.tools = prepared.list.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.strict === true ? { strict: true } : {})
    }))
  }
  if (Number.isFinite(request.maxTokens) && request.maxTokens > 0) {
    body.max_output_tokens = Math.max(1, Math.floor(Number(request.maxTokens)))
  }
  if (Number.isFinite(request.temperature)) body.temperature = Number(request.temperature)
  if (typeof request.reasoningEffort === 'string') {
    const effort = request.reasoningEffort.toLowerCase()
    if (effort !== 'off' && REASONING_EFFORTS.has(effort)) {
      body.reasoning = { effort }
      body.include = ['reasoning.encrypted_content']
    }
  }
  return { body, prepared }
}

/**
 * Classify a `response.failed` payload. The documented Responses codes win over
 * the generic heuristics, because their recovery is different (route off,
 * credentials stale) from a rate limit or an outage.
 *
 * @param {any} descriptor
 * @param {string} rawCode
 * @param {string} message
 */
function streamFailure(descriptor, rawCode, message) {
  const raw = String(rawCode || '')
  const documented = documentedFailure(descriptor, raw, '')
  if (documented) return documented
  if (/rate.?limit|quota/i.test(raw)) return { code: code.RATE_LIMIT, message }
  if (/auth|api.?key|permission|forbidden/i.test(raw)) return { code: code.AUTH, message }
  if (/overloaded|unavailable|server/i.test(raw)) return { code: code.SERVER, message }
  return { code: raw || 'PROVIDER_ERROR', message }
}

/**
 * @param {{ descriptor: any, apiKey: string, model: string, system?: string,
 *   messages: readonly any[], tools?: readonly any[], maxTokens?: number,
 *   temperature?: number, reasoningEffort?: string, signal?: AbortSignal,
 *   fetchImpl?: typeof fetch, timeoutMs?: number, idleTimeoutMs?: number }} request
 */
export async function* stream(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  const { body, prepared } = requestBody(request)
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${descriptor.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        ...descriptor.headers,
        ...authHeaders(descriptor, request.apiKey),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      },
      body: JSON.stringify(body),
      signal: request.signal
    }, { timeoutMs: request.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, stream: true })
  } catch (error) {
    throw transportError(error)
  }
  if (!response.ok) {
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    throw httpRouteError(descriptor, response.status, text, response.headers)
  }
  if (!response.body) throw new ProviderError(`${descriptor.id} returned no body`, code.PROTOCOL)

  yield* failLateStream(translateResponsesStream(response.body, {
    toOriginal: prepared.toOriginal,
    replayProvider: descriptor.id,
    label: descriptor.id,
    model: request.model,
    classifyFailure: (failureCode, message) => streamFailure(descriptor, failureCode, message),
    signal: request.signal,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {})
  }), descriptor)
}

/**
 * @param {{ descriptor: any, apiKey: string, fetchImpl?: typeof fetch,
 *   signal?: AbortSignal, timeoutMs?: number }} request
 * @returns {Promise<{ source: 'live'|'static', models: any[] }>}
 */
export async function listModels(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${descriptor.baseUrl}/models`, {
      headers: {
        ...descriptor.headers,
        ...authHeaders(descriptor, request.apiKey),
        Accept: 'application/json'
      },
      signal: request.signal
    }, { timeoutMs: request.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS })
  } catch (error) {
    throw transportError(error)
  }
  if (!response.ok) {
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    const fallback = response.status === 404 || response.status === 405 ? staticFallback(descriptor) : undefined
    if (fallback) return fallback
    throw httpRouteError(descriptor, response.status, text, response.headers)
  }
  const data = await readJson(response)
  const rows = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : []
  const models = rows.map(row => catalogEntry(row)).filter(Boolean)
  if (models.length === 0) {
    const fallback = staticFallback(descriptor)
    if (fallback) return fallback
  }
  return { source: 'live', models }
}
