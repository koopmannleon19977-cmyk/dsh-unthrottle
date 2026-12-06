/**
 * Helpers shared by the protocol modules: credential headers, the HTTP error
 * vocabulary, a model-catalog row parser and the static fallback. Protocol
 * modules keep their wire translation local; only these mechanics are common.
 */

import { CREDIT_EMPTY, ProviderError, classifyStatus, isCreditEmpty, requestIdFrom, retryAfterMs, sanitizeSecrets } from '../../errors.js'

/**
 * Generators, embeddings, speech and realtime models cannot serve a chat turn
 * and would only clutter a picker fed from `/models`.
 * @param {string} modelId
 */
export function isChatModel(modelId) {
  const value = String(modelId || '').toLowerCase()
  if (!value) return false
  return !/image|dall-e|embedding|tts|whisper|transcribe|realtime|audio|sora|moderation/.test(value)
}

/**
 * @param {any} descriptor
 * @param {string} apiKey
 */
export function authHeaders(descriptor, apiKey) {
  if (!descriptor.auth || descriptor.auth.type === 'none') return {}
  const { header, scheme } = descriptor.auth
  return { [header]: scheme ? `${scheme} ${apiKey}` : apiKey }
}

/**
 * One model or `undefined` when the row carries no usable chat id. Accepts the
 * common catalog shapes (`data[].id`, OpenRouter-style `slug`, plain strings).
 * @param {any} row
 * @param {{ anthropic?: boolean }} [options] `anthropic` honours that API's
 *   `max_input_tokens` and `max_tokens`. Other catalogs use `max_tokens` for
 *   the context window or a request cap, so they would misread them.
 */
export function catalogEntry(row, options) {
  const modelId = String(typeof row === 'string' ? row : row?.id || row?.slug || row?.name || '')
  if (!modelId || !isChatModel(modelId)) return undefined
  const name = typeof row === 'object' && row ? row.display_name || row.name : undefined
  const anthropic = options?.anthropic === true
  // `max_input_tokens` and `max_tokens` are Anthropic's names for the window and
  // the output ceiling on `GET /v1/models`.
  const contextWindow = Number(row?.context_length ?? row?.context_window ?? row?.contextWindow ??
    (anthropic ? row?.max_input_tokens : undefined))
  const maxOutputTokens = Number((anthropic ? row?.max_tokens : undefined) ?? row?.maxOutputTokens)
  return {
    id: modelId,
    ...(typeof name === 'string' && name && name !== modelId ? { name } : {}),
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {})
  }
}

/**
 * The descriptor's static catalog, copied so callers cannot mutate it.
 * @param {any} descriptor
 * @returns {{ source: 'static', models: any[] }|undefined}
 */
export function staticFallback(descriptor) {
  if (!descriptor?.models?.length) return undefined
  return { source: 'static', models: descriptor.models.map(model => ({ ...model })) }
}

/**
 * Turn a failed response into a typed provider error that names the descriptor
 * and, for auth failures, the environment variable the key comes from.
 *
 * @param {any} descriptor
 * @param {number} status
 * @param {string} text
 * @param {Headers} [headers]
 */
export function httpError(descriptor, status, text, headers) {
  let detail = ''
  let upstreamCode = ''
  try {
    const parsed = JSON.parse(text)
    const error = parsed?.error || parsed
    detail = String(error?.message || parsed?.detail || '')
    upstreamCode = String(error?.code || error?.type || '')
  } catch {
    detail = text
  }
  let message = `${descriptor.id} request failed with HTTP ${status}`
  if ((status === 401 || status === 403) && descriptor.auth?.env) message += `; check ${descriptor.auth.env}`
  if (detail) message += `: ${sanitizeSecrets(detail, 200)}`
  if (upstreamCode) message += ` (${sanitizeSecrets(upstreamCode, 60)})`
  const failure = classifyStatus(status, text)
  const error = new ProviderError(message, failure, {
    status,
    body: sanitizeSecrets(text, 500),
    ...(failure === 'QUOTA' && isCreditEmpty(text) ? { reason: CREDIT_EMPTY } : {})
  })
  const requestId = requestIdFrom(headers)
  if (requestId) error.requestId = requestId
  const wait = retryAfterMs(headers?.get?.('retry-after'))
  if (wait !== undefined) error.retryAfterMs = wait
  return error
}
