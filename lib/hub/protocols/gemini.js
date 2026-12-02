/**
 * `gemini`: Google's Generative Language API (`models/{model}:streamGenerateContent`).
 *
 * The API differs from the OpenAI families in three places: content is a list
 * of `contents` with `parts` (`inlineData` for images, `functionCall` /
 * `functionResponse` for tools), tool results are matched by function name and
 * not by a call id, and the stream is SSE with `candidates[0].content.parts`
 * per event. The translation keeps the harness call ids on the way in, maps
 * them back to names for `functionResponse`, and synthesises stable call ids on
 * the way out because Gemini does not send any.
 */

import { readCapped } from '../../body.js'
import { ProviderError, code, sanitizeSecrets, streamCutFailure, transportError } from '../../errors.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STREAM_IDLE_MS, fetchWithTimeout } from '../../http.js'
import { readJson, sseFrames } from '../../sse.js'
import { systemReminder } from '../../system-reminder.js'
import { prepareTools, sanitizeToolName, toolInputObject } from '../../tools.js'
import { sanitizeSurrogates } from '../../unicode.js'
import { authHeaders, httpError, staticFallback } from './common.js'

export const id = 'gemini'
export const displayName = 'Google Gemini'

const BLOCKED_FINISH = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'])

/**
 * @param {string|readonly any[]|undefined} blocks
 */
function textOf(blocks) {
  if (typeof blocks === 'string') return sanitizeSurrogates(blocks)
  const parts = []
  for (const block of blocks || []) {
    if (block && block.type === 'text' && block.text) parts.push(block.text)
  }
  return sanitizeSurrogates(parts.join('\n'))
}

/**
 * Gemini accepts inline bytes for images; a remote URL would need a Google
 * File API reference, so it becomes a placeholder instead of a broken request.
 * @param {any} block
 */
function imagePart(block) {
  const source = block.source || block
  if (source.type === 'base64' && source.data) {
    return { inlineData: { mimeType: source.media_type || source.mediaType || 'image/jpeg', data: source.data } }
  }
  if (typeof block.data === 'string') {
    return { inlineData: { mimeType: block.mediaType || block.media_type || 'image/jpeg', data: block.data } }
  }
  return undefined
}

/**
 * Gemini expects `functionResponse.response` to be an object; a plain tool
 * output is wrapped, a JSON object is passed through.
 * @param {unknown} content
 */
function toolResponse(content) {
  const text = typeof content === 'string' ? content : textOf(/** @type {any} */ (content))
  if (!text) return { output: '(no output)' }
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // Not JSON: wrap the text.
  }
  return { output: sanitizeSurrogates(text) }
}

/**
 * Translate harness system + messages into `{ systemInstruction, contents }`.
 *
 * Text from system and developer messages before the first conversation turn
 * forms the system instruction. Gemini has no system role inside `contents`, so
 * a later one travels as `<system-reminder>` text in the next user turn; keeping
 * it out of the instruction leaves the instruction — and the cached prefix that
 * depends on it — unchanged.
 *
 * @param {string|undefined} system
 * @param {readonly any[]} messages
 * @param {{ toWire?: Map<string, string> }} [options]
 */
export function toGeminiContents(system, messages, options = {}) {
  const toWire = options.toWire
  const systemParts = []
  if (typeof system === 'string' && system.trim()) systemParts.push(sanitizeSurrogates(system).trim())

  /** @type {any[]} */
  const contents = []
  /** @type {Map<string, string>} */ const callNames = new Map()
  /** @type {Map<string, string>} */ const pending = new Map()
  /** @type {any[]} */ let collectedResponses = []
  /** @type {string[]} */ let reminders = []
  let leading = true

  const push = (role, parts) => {
    if (parts.length === 0) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts: [...parts] })
  }
  /** Take the reminder parts of every later system message seen so far. */
  const takeReminders = () => {
    const parts = reminders.map(text => ({ text }))
    reminders = []
    return parts
  }
  const interruptedResponses = () => {
    const parts = []
    for (const [callId, name] of pending) {
      parts.push({ functionResponse: { name, response: { error: 'interrupted', callId } } })
    }
    pending.clear()
    return parts
  }
  const flushResponses = () => {
    const parts = [...collectedResponses, ...interruptedResponses()]
    collectedResponses = []
    push('user', parts)
  }
  /**
   * Emit pending updates where the history reached them. Tool results lead the
   * user turn, so the reminder joins that turn or opens a new one. Waiting for
   * the next user turn instead would move the reminder once the model's own
   * answer is appended, which rewrites the prefix of the previous request.
   */
  const flushReminders = () => {
    flushResponses()
    if (reminders.length === 0) return
    push('user', takeReminders())
  }

  for (const message of messages || []) {
    if (!message) continue
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content)
      if (!text.trim()) continue
      if (leading) systemParts.push(text.trim())
      else reminders.push(systemReminder(text.trim()))
      continue
    }
    leading = false
    if (message.role === 'assistant') {
      flushReminders()
      /** @type {any[]} */
      const parts = []
      for (const block of message.content || []) {
        if (!block) continue
        if (block.type === 'text' && block.text) {
          parts.push({ text: sanitizeSurrogates(block.text) })
          continue
        }
        if (block.type !== 'tool-call' || !block.id) continue
        const callId = String(block.id)
        const name = (toWire && toWire.get(block.name)) || sanitizeToolName(block.name)
        callNames.set(callId, name)
        pending.set(callId, name)
        parts.push({ functionCall: { name, args: toolInputObject(block.arguments) } })
      }
      push('model', parts)
      continue
    }
    if (message.role === 'tool') {
      const callId = String(message.toolCallId || message.callId || message.source?.callId || '')
      if (!callId || !pending.has(callId)) continue
      const name = pending.get(callId) || callNames.get(callId) || 'tool'
      pending.delete(callId)
      collectedResponses.push({ functionResponse: { name, response: toolResponse(message.content) } })
      continue
    }
    if (message.role !== 'user') continue

    if (typeof message.content === 'string') {
      flushResponses()
      const parts = takeReminders()
      if (message.content) parts.push({ text: sanitizeSurrogates(message.content) })
      push('user', parts)
      continue
    }

    /** @type {any[]} */
    const parts = []
    /** @type {any[]} */
    const inlineResults = []
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!block) continue
      if (block.type === 'text' && block.text) {
        parts.push({ text: sanitizeSurrogates(block.text) })
      } else if (block.type === 'image') {
        const image = imagePart(block)
        parts.push(image || { text: '[image attachment unavailable in this build]' })
      } else if (block.type === 'file') {
        parts.push({ text: '[file attachment not supported by this build]' })
      } else if (block.type === 'tool-result') {
        inlineResults.push(block)
      }
    }
    /** @type {any[]} */
    const responses = []
    for (const result of inlineResults) {
      const callId = String(result.toolCallId || result.callId || result.id || '')
      if (!callId || !pending.has(callId)) continue
      const name = pending.get(callId) || callNames.get(callId) || 'tool'
      pending.delete(callId)
      responses.push({ functionResponse: { name, response: toolResponse(result.content) } })
    }
    const prefix = [...collectedResponses, ...responses, ...interruptedResponses()]
    collectedResponses = []
    push('user', [...prefix, ...takeReminders(), ...parts])
  }
  flushReminders()

  return {
    systemInstruction: systemParts.length ? { parts: [{ text: systemParts.join('\n\n') }] } : undefined,
    contents: contents.length ? contents : [{ role: 'user', parts: [{ text: '' }] }]
  }
}

/**
 * @param {{ descriptor: any, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number,
 *   stop?: string|string[] }} request
 */
export function requestBody(request) {
  const prepared = prepareTools(request.tools)
  const { systemInstruction, contents } = toGeminiContents(request.system, request.messages, {
    toWire: prepared.toWire
  })
  /** @type {Record<string, any>} */
  const generationConfig = {}
  if (Number.isFinite(request.maxTokens) && request.maxTokens > 0) {
    generationConfig.maxOutputTokens = Math.max(1, Math.floor(Number(request.maxTokens)))
  }
  if (Number.isFinite(request.temperature)) generationConfig.temperature = Number(request.temperature)
  const stop = Array.isArray(request.stop)
    ? request.stop.filter(value => typeof value === 'string' && value.length > 0)
    : typeof request.stop === 'string' && request.stop.length > 0 ? [request.stop] : []
  if (stop.length) generationConfig.stopSequences = stop

  /** @type {Record<string, any>} */
  const body = { contents }
  if (systemInstruction) body.systemInstruction = systemInstruction
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig
  if (prepared.list.length) {
    body.tools = [{
      functionDeclarations: prepared.list.map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }))
    }]
  }
  return { body, prepared }
}

/**
 * @param {any} raw
 */
export function normalizeGeminiUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const cached = Number(raw.cachedContentTokenCount ?? raw.cached_content_token_count ?? 0) || 0
  const totalPrompt = Number(raw.promptTokenCount ?? raw.prompt_token_count ?? 0) || 0
  const inputTokens = cached > 0 && totalPrompt >= cached ? totalPrompt - cached : totalPrompt
  const outputTokens = Number(raw.candidatesTokenCount ?? raw.candidates_token_count ?? 0) || 0
  const reasoningTokens = Number(raw.thoughtsTokenCount ?? raw.thoughts_token_count ?? 0) || 0
  return {
    inputTokens,
    outputTokens,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {})
  }
}

/**
 * @param {string} label
 * @param {string} reason
 */
function finishFor(label, reason) {
  if (!reason || reason === 'STOP') return { kind: 'stop' }
  if (reason === 'MAX_TOKENS') return { kind: 'max-tokens' }
  if (BLOCKED_FINISH.has(reason)) {
    return { kind: 'error', failure: { code: 'CONTENT_FILTER', message: `Gemini blocked the response (${reason})` } }
  }
  if (reason === 'MALFORMED_FUNCTION_CALL') {
    return { kind: 'error', failure: { code: 'MALFORMED_FUNCTION_CALL', message: `${label} sent a malformed function call` } }
  }
  return { kind: 'error', failure: { code: `GEMINI_${reason}`, message: `${label} stopped with ${reason}` } }
}

/**
 * Translate one Gemini SSE body into harness StreamChunks.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} body
 * @param {{ label?: string, signal?: AbortSignal, idleTimeoutMs?: number }} [options]
 */
export async function* translateGeminiStream(body, options = {}) {
  const label = options.label || 'gemini'
  /** @type {Map<string, { index: number, kind: 'text'|'reasoning', text: string, closed: boolean }>} */
  const blocks = new Map()
  let nextIndex = 0
  let usage = { inputTokens: 0, outputTokens: 0 }
  let finish = { kind: 'stop' }
  let sawTerminal = false
  let sawContent = false
  let sawToolCall = false
  let toolIndex = 0

  const openBlock = (key, kind) => {
    const block = { index: nextIndex++, kind, text: '', closed: false }
    blocks.set(key, block)
    return block
  }
  const closeBlock = (block) => {
    if (!block || block.closed) return undefined
    block.closed = true
    if (block.kind === 'reasoning') return { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
    return { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
  }

  try {
    for await (const frame of sseFrames(body, {
      signal: options.signal,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS
    })) {
      if (!frame.data) continue
      if (frame.data === '[DONE]') {
        sawTerminal = true
        break
      }
      let event
      try {
        event = JSON.parse(frame.data)
      } catch {
        throw new ProviderError(`${label} sent a malformed SSE frame`, code.PROTOCOL, { body: frame.data.slice(0, 200) })
      }
      if (event?.error) {
        const message = sanitizeSecrets(String(event.error.message || event.error.status || `${label} stream error`), 300)
        throw new ProviderError(`${label} stream error: ${message}`, code.PROTOCOL, {
          body: sanitizeSecrets(JSON.stringify(event), 500)
        })
      }
      if (event?.usageMetadata) {
        const normalized = normalizeGeminiUsage(event.usageMetadata)
        if (normalized) usage = normalized
      }
      if (event?.promptFeedback?.blockReason) {
        sawTerminal = true
        finish = {
          kind: 'error',
          failure: { code: 'CONTENT_FILTER', message: `Gemini blocked the prompt (${event.promptFeedback.blockReason})` }
        }
        break
      }

      const candidate = Array.isArray(event?.candidates) ? event.candidates[0] : undefined
      if (!candidate) continue
      for (const part of candidate.content?.parts || []) {
        if (!part) continue
        if (typeof part.text === 'string' && part.text) {
          sawContent = true
          if (part.thought === true) {
            let block = blocks.get('reasoning')
            if (!block) {
              block = openBlock('reasoning', 'reasoning')
              yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
            }
            block.text += part.text
            yield { type: 'reasoning-delta', index: block.index, text: part.text }
          } else {
            let block = blocks.get('text')
            if (!block) {
              block = openBlock('text', 'text')
              yield { type: 'block-start', index: block.index, blockType: 'text' }
            }
            block.text += part.text
            yield { type: 'text-delta', index: block.index, text: part.text }
          }
          continue
        }
        if (part.functionCall) {
          sawToolCall = true
          sawContent = true
          const index = nextIndex++
          const callId = `call_${toolIndex++}`
          const name = String(part.functionCall.name || '')
          const args = JSON.stringify(part.functionCall.args || {})
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: callId, name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id: callId, name, arguments: args } }
        }
      }
      if (candidate.finishReason) {
        sawTerminal = true
        finish = finishFor(label, String(candidate.finishReason))
      }
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error
    const wrapped = transportError(error)
    if (wrapped.code !== code.TRANSPORT) throw wrapped
    throw new ProviderError(`${label} stream failed: ${sanitizeSecrets(wrapped.message, 200)}`, code.TRANSPORT, { cause: error })
  }

  for (const block of blocks.values()) {
    const end = closeBlock(block)
    if (end) yield end
  }
  if (!sawContent && finish.kind !== 'error') {
    throw new ProviderError(`${label} returned an empty stream`, code.EMPTY_RESPONSE)
  }
  if (!sawTerminal) {
    finish = { kind: 'error', failure: streamCutFailure('a finishReason') }
  }
  if (finish.kind === 'stop' && sawToolCall) finish = { kind: 'tool-calls' }

  yield { type: 'usage', usage }
  yield { type: 'finish', reason: finish }
}

/**
 * @param {{ descriptor: any, apiKey: string, model: string, system?: string,
 *   messages: readonly any[], tools?: readonly any[], maxTokens?: number,
 *   temperature?: number, stop?: string|string[], signal?: AbortSignal,
 *   fetchImpl?: typeof fetch, timeoutMs?: number, idleTimeoutMs?: number }} request
 */
export async function* stream(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  const { body } = requestBody(request)
  const modelPath = String(request.model).replace(/^models\//, '')
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${descriptor.baseUrl}/models/${modelPath}:streamGenerateContent?alt=sse`, {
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
    throw httpError(descriptor, response.status, text, response.headers)
  }
  if (!response.body) throw new ProviderError(`${descriptor.id} returned no body`, code.PROTOCOL)

  yield* translateGeminiStream(response.body, {
    label: descriptor.id,
    signal: request.signal,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {})
  })
}

/**
 * The model catalog carries context and output limits, so it is mapped here
 * rather than through the generic row parser.
 *
 * @param {{ descriptor: any, apiKey: string, fetchImpl?: typeof fetch,
 *   signal?: AbortSignal, timeoutMs?: number }} request
 * @returns {Promise<{ source: 'live'|'static', models: any[] }>}
 */
export async function listModels(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${descriptor.baseUrl}/models?pageSize=1000`, {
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
    throw httpError(descriptor, response.status, text, response.headers)
  }
  const data = await readJson(response)
  const models = []
  for (const row of Array.isArray(data?.models) ? data.models : []) {
    if (!row || typeof row.name !== 'string') continue
    const methods = Array.isArray(row.supportedGenerationMethods) ? row.supportedGenerationMethods : []
    if (methods.length > 0 && !methods.includes('generateContent')) continue
    const modelId = row.name.replace(/^models\//, '')
    if (!modelId) continue
    const contextWindow = Number(row.inputTokenLimit)
    const maxOutputTokens = Number(row.outputTokenLimit)
    models.push({
      id: modelId,
      ...(typeof row.displayName === 'string' && row.displayName && row.displayName !== modelId ? { name: row.displayName } : {}),
      ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
      ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {})
    })
  }
  if (models.length === 0) {
    const fallback = staticFallback(descriptor)
    if (fallback) return fallback
  }
  return { source: 'live', models }
}
