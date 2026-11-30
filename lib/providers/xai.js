import { createHash } from 'node:crypto'

import { readCapped } from '../body.js'
import { ProviderError, classifyStatus, code, requestIdFrom, retryAfterMs, sanitizeSecrets, transportError } from '../errors.js'
import { mapReasoningEffort } from '../effort.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, fetchWithTimeout } from '../http.js'
import { readJson } from '../sse.js'
import { toResponsesInput as translateResponsesInput, translateResponsesStream } from '../responses.js'
import { prepareTools } from '../tools.js'

export const id = 'xai'
export const displayName = 'Grok (X Premium)'

const API = 'https://api.x.ai'
const CLI_MODELS = 'https://cli-chat-proxy.grok.com/v1/models'
// The proxy refuses clients below its version floor with HTTP 426 (1.0.13 since
// 2026-09-30); 1.0.92 is the stable release on https://x.ai/cli/stable (2026-11-28).
const CLI_VERSION = process.env.UNTHROTTLE_GROK_CLI_VERSION || process.env.DSH_ABO_GROK_CLI_VERSION || '1.0.92'

/** `grok-shell/<version> (<os>; <arch>)`, the shape the current Grok CLI sends. */
export function cliUserAgent(version = CLI_VERSION, platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform
  return `grok-shell/${version} (${os}; ${arch})`
}
const DEFAULT_MAX_TOKENS = 64000
const CLI_CATALOG_TTL_MS = 5 * 60 * 1000

/** @type {Map<string, { at: number, map: Map<string, any> }>} */
const cliCatalogCache = new Map()

/** Test hook: clear cached cli-chat-proxy metadata. */
export function resetCatalogCache() {
  cliCatalogCache.clear()
}

/**
 * Filter out image/video/embedding generators from the chat model picker.
 * @param {string} modelId
 */
export function isChatModel(modelId) {
  return !/imagine|image-|video|embed/i.test(String(modelId || ''))
}

/**
 * Whether a Grok model accepts `reasoning.effort` on `/v1/responses`.
 * @param {string} modelId
 */
export function supportsReasoningEffort(modelId) {
  const s = String(modelId || '').toLowerCase()
  if (/non-reasoning|multi-agent/.test(s)) return false
  return /grok-4\.[3-9]\b|grok-4\.20.*reasoning|grok-4-fast-reasoning|grok-code-fast|grok-3-mini|reasoning/.test(s)
}

/**
 * Supported effort levels for a Grok model.
 * @param {string} modelId
 * @returns {string[]}
 */
export function effortsFor(modelId) {
  if (!supportsReasoningEffort(modelId)) return []
  const s = String(modelId || '').toLowerCase()
  // docs.x.ai reasoning page (checked 2026-11-28): xhigh from 4.6 on, 4.5 maps
  // xhigh to high, and 4.3 is the only model that takes none.
  if (/grok-4\.[6-9]\b/.test(s)) return ['low', 'medium', 'high', 'xhigh']
  if (/grok-4\.3\b/.test(s)) return ['none', 'low', 'medium']
  return ['low', 'medium', 'high']
}

function tokenKey(access) {
  return createHash('sha256').update(String(access || '')).digest('hex').slice(0, 16)
}

/**
 * Best-effort metadata fetch from `cli-chat-proxy.grok.com/v1/models` to
 * enrich `/v1/models` with xAI's authoritative context windows and efforts.
 * Never throws: falls back to local catalog rules when unreachable.
 *
 * @param {string} access
 * @param {typeof fetch} fetchImpl
 * @param {AbortSignal} [signal]
 */
async function fetchCliCatalog(access, fetchImpl, signal) {
  const key = tokenKey(access)
  const hit = cliCatalogCache.get(key)
  if (hit && Date.now() - hit.at < CLI_CATALOG_TTL_MS) return hit.map
  try {
    const response = await fetchWithTimeout(fetchImpl, CLI_MODELS, {
      headers: {
        Authorization: `Bearer ${access}`,
        'X-XAI-Token-Auth': 'xai-grok-cli',
        'x-grok-client-identifier': 'grok-shell',
        'x-grok-client-version': CLI_VERSION,
        'x-grok-client-mode': 'headless',
        'User-Agent': cliUserAgent(),
        Accept: 'application/json'
      },
      signal
    }, { timeoutMs: 8000 })
    if (!response.ok) return hit ? hit.map : new Map()
    const json = await readJson(response)
    const map = new Map()
    for (const entry of json?.data || []) {
      if (!entry || !entry.id) continue
      const efforts = (entry.reasoning_efforts || [])
        .map(level => {
          if (typeof level === 'string') {
            const trimmed = level.trim()
            return trimmed ? { id: trimmed, name: trimmed } : null
          }
          const rawId = level && (level.value || level.id)
          const id = rawId ? String(rawId).trim() : ''
          if (!id) return null
          const label = level.label ? String(level.label).trim() : id
          return { id, name: label || id }
        })
        .filter(Boolean)
      const validWindows = Array.isArray(entry.context_windows)
        ? entry.context_windows.filter(n => Number.isInteger(n) && n > 0)
        : []
      const maxWindow = validWindows.length
        ? Math.max(...validWindows)
        : (Number.isInteger(entry.context_window) && entry.context_window > 0 ? entry.context_window : undefined)
      const reasoning = entry.supports_reasoning_effort === true && efforts.length
        ? {
            efforts,
            ...(entry.reasoning_effort && efforts.some(e => e.id === entry.reasoning_effort)
              ? { defaultEffort: String(entry.reasoning_effort) }
              : {})
          }
        : undefined
      map.set(entry.id, {
        name: entry.name || entry.id,
        ...(entry.description ? { description: String(entry.description) } : {}),
        ...(maxWindow ? { contextWindow: maxWindow } : {}),
        ...(reasoning ? { reasoning } : {})
      })
    }
    if (map.size > 0) cliCatalogCache.set(key, { at: Date.now(), map })
    return map
  } catch {
    return hit ? hit.map : new Map()
  }
}

/**
 * @param {string} access
 * @param {typeof fetch} [fetchImpl]
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal, enrich?: boolean }} [options]
 */
export async function listModels(access, fetchImpl = fetch, options = {}) {
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${API}/v1/models`, {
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
    const requestId = requestIdFrom(response.headers)
    throw new ProviderError(`xai model list failed with HTTP ${response.status}`, classifyStatus(response.status, body), {
      status: response.status,
      body: sanitizeSecrets(body, 500),
      retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')),
      ...(requestId ? { requestId } : {})
    })
  }
  const data = await readJson(response)
  const extra = options.enrich === false ? new Map() : await fetchCliCatalog(access, fetchImpl, options.signal)
  const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
  return rows
    .map(row => (typeof row === 'string' ? { id: row } : row))
    .filter(row => typeof row?.id === 'string' && isChatModel(row.id))
    .map(row => {
      const enriched = extra.get(row.id) || {}
      return {
        id: row.id,
        name: enriched.name || row.name || row.id,
        ...(enriched.description ? { description: enriched.description } : {}),
        ...(enriched.contextWindow ? { contextWindow: enriched.contextWindow } : {}),
        ...(enriched.reasoning ? { reasoning: enriched.reasoning } : {})
      }
    })
}

/**
 * xAI speaks the Responses API item model; the translation itself lives in
 * lib/responses.js so the OpenAI route shares one implementation. Only the
 * replay envelope differs: this route records `provider: 'xai'`.
 *
 * @param {string|undefined} system
 * @param {readonly any[]} messages
 * @param {{ toWire?: Map<string, string>, replayReasoning?: boolean }} [options]
 */
export function toResponsesInput(system, messages, options = {}) {
  return translateResponsesInput(system, messages, { ...options, replayProvider: 'xai' })
}


/**
 * Derive a stable prompt-cache shard key for sticky server routing.
 * @param {string|undefined} sessionId
 * @param {string|undefined} instructions
 * @param {readonly any[]} input
 */
function promptCacheKeyFor(sessionId, instructions, input) {
  if (sessionId && String(sessionId).trim()) {
    return `dsh_${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 24)}`
  }
  const firstUser = input.find(item => item && item.role === 'user')
  const seed = `${instructions || ''}|${JSON.stringify(firstUser || '')}`
  return `dsh_${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`
}

/**
 * Stream one xAI Responses API call (`POST /v1/responses`) as harness StreamChunk objects.
 * @param {{
 *   access: string, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number, stop?: readonly string[],
 *   reasoningEffort?: string, sessionId?: string, signal?: AbortSignal,
 *   fetchImpl?: typeof fetch, headers?: Record<string,string>,
 *   timeoutMs?: number, idleTimeoutMs?: number,
 *   onRateLimit?: (headers: Headers) => void
 * }} request
 */
export async function* stream(request) {
  const fetchImpl = request.fetchImpl || fetch
  const maxTokens = Number.isFinite(request.maxTokens) && request.maxTokens > 0
    ? Math.min(request.maxTokens, DEFAULT_MAX_TOKENS)
    : DEFAULT_MAX_TOKENS

  const isMultiAgent = /multi-agent/i.test(String(request.model || ''))
  const prepared = isMultiAgent ? { list: [], toOriginal: new Map(), toWire: new Map() } : prepareTools(request.tools)
  const { instructions, input } = toResponsesInput(request.system, request.messages, {
    toWire: prepared.toWire,
    replayReasoning: supportsReasoningEffort(request.model)
  })

  /** @type {Record<string, any>} */
  const body = {
    model: request.model,
    stream: true,
    store: false,
    input,
    max_output_tokens: maxTokens,
    prompt_cache_key: promptCacheKeyFor(request.sessionId, instructions, input)
  }
  if (instructions) body.instructions = instructions
  if (prepared.list.length) {
    body.tools = prepared.list.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.strict === true
    }))
  }
  if (typeof request.temperature === 'number') body.temperature = request.temperature
  if (supportsReasoningEffort(request.model)) {
    body.include = ['reasoning.encrypted_content']
    // A wish the model does not offer travels at the nearest lower level
    // instead of disappearing (DSH asks for `xhigh`, Grok 4.5 stops at `high`).
    const mapped = mapReasoningEffort(request.reasoningEffort, effortsFor(request.model))
    if (mapped.effort) body.reasoning = { effort: mapped.effort }
  }

  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${API}/v1/responses`, {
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
  } catch (error) {
    throw transportError(error)
  }

  if (!response.ok) {
    if (typeof request.onRateLimit === 'function') request.onRateLimit(response.headers)
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    const requestId = requestIdFrom(response.headers)
    throw new ProviderError(
      `xai request failed with HTTP ${response.status}${requestId ? ` (${requestId})` : ''}`,
      classifyStatus(response.status, text),
      {
        status: response.status,
        body: sanitizeSecrets(text, 500),
        retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')),
        ...(requestId ? { requestId } : {})
      }
    )
  }
  if (!response.body) throw new ProviderError('xai returned no body', code.PROTOCOL)
  // Best effort: a plan window in standard rate-limit headers when present.
  if (typeof request.onRateLimit === 'function') request.onRateLimit(response.headers)

  // The SSE translation (block lifecycle, reasoning summary, tool calls, the
  // terminal usage/finish chunks and the encrypted-reasoning replay state) is
  // shared with the OpenAI route so both routes behave identically.
  yield* translateResponsesStream(response.body, {
    toOriginal: prepared.toOriginal,
    replayProvider: 'xai',
    label: 'xai',
    model: request.model,
    signal: request.signal,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {})
  })
}
