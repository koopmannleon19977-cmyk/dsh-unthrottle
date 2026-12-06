/**
 * `openai-chat`: OpenAI-compatible chat completions (`POST /chat/completions`).
 *
 * This is the BYOK baseline every OpenAI-compatible endpoint speaks: system
 * text as the first message, user content as a string or an image/text part
 * list, tools as function declarations, tool results as `role: "tool"` rows,
 * and an SSE stream of `choices[0].delta` chunks. Descriptor knobs cover the
 * few places where endpoints differ: the max-token field name, usage in the
 * stream, reasoning effort, sampling fields and image support.
 */

import { readCapped } from '../../body.js'
import { ProviderError, code, sanitizeSecrets, streamCutFailure, transportError } from '../../errors.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STREAM_IDLE_MS, fetchWithTimeout } from '../../http.js'
import { readJson, sseFrames } from '../../sse.js'
import { systemReminder } from '../../system-reminder.js'
import { prepareTools, sanitizeToolName, toolArgumentsJson } from '../../tools.js'
import { sanitizeSurrogates } from '../../unicode.js'
import { authHeaders, catalogEntry, httpError, staticFallback } from './common.js'

export { authHeaders, isChatModel } from './common.js'

export const id = 'openai-chat'
export const displayName = 'OpenAI-compatible chat completions'

const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh'])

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
 * @param {any} block
 * @returns {string|undefined} a data URI or an https URL
 */
function imageUrl(block) {
  const source = block.source || block
  if (source.type === 'base64' && source.data) {
    const mediaType = source.media_type || source.mediaType || 'image/jpeg'
    return `data:${mediaType};base64,${source.data}`
  }
  if (typeof source.url === 'string') {
    if (/^https?:\/\//i.test(source.url)) return source.url
    if (/^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(source.url)) return source.url
  }
  if (typeof block.data === 'string') {
    const mediaType = block.mediaType || block.media_type || 'image/jpeg'
    return `data:${mediaType};base64,${block.data}`
  }
  return undefined
}

/**
 * Translate the harness message model into chat-completions messages.
 *
 * Two orderings matter for a valid request: a tool call must be answered by a
 * tool row of the same id before any other turn follows, and a tool result
 * carried inline in a user turn belongs before that turn's text. Missing
 * answers become an explicit interrupted status instead of an HTTP 400.
 *
 * System and developer text before the first conversation turn forms the
 * leading system row. A later one cannot join it without rewriting the prompt
 * prefix and losing its position, and this protocol has no mid-conversation
 * system role that every compatible endpoint accepts, so each one waits for the
 * next user turn and travels there as a `<system-reminder>` block.
 *
 * @param {string|undefined} system
 * @param {readonly any[]} messages
 * @param {{ toWire?: Map<string, string>, images?: boolean }} [options]
 */
export function toChatMessages(system, messages, options = {}) {
  const toWire = options.toWire
  const images = options.images !== false
  const systemParts = []
  if (typeof system === 'string' && system.trim()) systemParts.push(sanitizeSurrogates(system).trim())

  /** @type {any[]} */
  const rows = []
  /** @type {Map<string, true>} */
  const pendingCalls = new Map()
  /** @type {string[]} */
  let reminders = []
  let leading = true

  const answerInterrupted = () => {
    for (const callId of pendingCalls.keys()) {
      rows.push({ role: 'tool', tool_call_id: callId, content: '{"status":"interrupted"}' })
    }
    pendingCalls.clear()
  }

  /** Take the reminder text of every later system message seen so far. */
  const takeReminders = () => {
    if (reminders.length === 0) return undefined
    const text = reminders.join('\n\n')
    reminders = []
    return text
  }

  /**
   * Emit a pending update as its own user row where the history reached it.
   * A tool call is answered first so no pair is split. Waiting for the next user
   * turn instead would move the row once the model's own answer is appended,
   * which rewrites the prefix of the previous request.
   */
  const flushReminders = () => {
    answerInterrupted()
    const text = takeReminders()
    if (text !== undefined) rows.push({ role: 'user', content: text })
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
      const text = textOf(message.content)
      /** @type {any[]} */
      const toolCalls = []
      for (const block of message.content || []) {
        if (!block || block.type !== 'tool-call' || !block.id) continue
        const name = (toWire && toWire.get(block.name)) || sanitizeToolName(block.name)
        const args = toolArgumentsJson(block.arguments)
        toolCalls.push({ id: String(block.id), type: 'function', function: { name, arguments: args } })
      }
      if (!text && toolCalls.length === 0) continue
      rows.push({
        role: 'assistant',
        content: text || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
      })
      for (const call of toolCalls) pendingCalls.set(call.id, true)
      continue
    }
    if (message.role === 'tool') {
      const callId = String(message.toolCallId || message.callId || message.source?.callId || '')
      if (!callId || !pendingCalls.delete(callId)) continue
      rows.push({ role: 'tool', tool_call_id: callId, content: textOf(message.content) || '(no output)' })
      continue
    }
    if (message.role !== 'user') continue

    if (typeof message.content === 'string') {
      answerInterrupted()
      const text = sanitizeSurrogates(message.content)
      const reminder = takeReminders()
      const content = reminder === undefined ? text : text ? `${reminder}\n\n${text}` : reminder
      rows.push({ role: 'user', content })
      continue
    }

    /** @type {Array<{ type: 'text', text: string } | { type: 'image_url', image_url: { url: string } }>} */
    const parts = []
    /** @type {string[]} */
    let pendingText = []
    /** @type {any[]} */
    const inlineResults = []
    const flushText = () => {
      if (pendingText.length) parts.push({ type: 'text', text: pendingText.join('\n') })
      pendingText = []
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!block) continue
      if (block.type === 'text' && block.text) {
        pendingText.push(sanitizeSurrogates(block.text))
        continue
      }
      if (block.type === 'image') {
        const url = images ? imageUrl(block) : undefined
        if (url) {
          // Keep the image at its position in the turn instead of collecting
          // all images after all text.
          flushText()
          parts.push({ type: 'image_url', image_url: { url } })
        } else {
          pendingText.push('[image attachment not supported by this provider]')
        }
        continue
      }
      if (block.type === 'file') {
        pendingText.push('[file attachment not supported by this build]')
        continue
      }
      if (block.type === 'tool-result') inlineResults.push(block)
    }
    flushText()

    for (const result of inlineResults) {
      const callId = String(result.toolCallId || result.callId || result.id || '')
      if (!callId || !pendingCalls.delete(callId)) continue
      rows.push({ role: 'tool', tool_call_id: callId, content: textOf(result.content) || '(no output)' })
    }
    answerInterrupted()
    const reminder = takeReminders()
    if (reminder !== undefined) parts.unshift({ type: 'text', text: reminder })

    if (parts.length === 0 && inlineResults.length > 0) continue
    if (parts.length === 0) {
      rows.push({ role: 'user', content: '' })
      continue
    }
    if (parts.every(part => part.type === 'text')) {
      rows.push({ role: 'user', content: parts.map(part => part.text).join('\n') })
      continue
    }
    rows.push({ role: 'user', content: parts })
  }
  flushReminders()

  const prepared = systemParts.length
    ? [{ role: 'system', content: systemParts.join('\n\n') }, ...rows]
    : rows
  if (prepared.length === 0) prepared.push({ role: 'user', content: '' })
  return prepared
}

/**
 * Build the request body for one chat-completions call.
 *
 * @param {{ descriptor: any, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number, stop?: string|string[],
 *   reasoningEffort?: string }} request
 */
export function requestBody(request) {
  const descriptor = request.descriptor
  const chat = descriptor.chat
  const prepared = prepareTools(request.tools)
  /** @type {Record<string, any>} */
  const body = {
    model: request.model,
    messages: toChatMessages(request.system, request.messages, {
      toWire: prepared.toWire,
      images: chat.images !== false
    }),
    stream: true
  }
  if (prepared.list.length) {
    body.tools = prepared.list.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.strict === true ? { strict: true } : {})
      }
    }))
  }
  if (Number.isFinite(request.maxTokens) && request.maxTokens > 0) {
    body[chat.maxTokensField] = Math.max(1, Math.floor(Number(request.maxTokens)))
  }
  if (chat.temperature !== false) {
    if (Number.isFinite(request.temperature)) body.temperature = Number(request.temperature)
    const stop = Array.isArray(request.stop)
      ? request.stop.filter(value => typeof value === 'string' && value.length > 0)
      : typeof request.stop === 'string' && request.stop.length > 0 ? request.stop : undefined
    if (stop && (!Array.isArray(stop) || stop.length > 0)) body.stop = stop
  }
  if (chat.reasoningEffort === true && typeof request.reasoningEffort === 'string') {
    const effort = request.reasoningEffort.toLowerCase()
    if (effort !== 'off' && REASONING_EFFORTS.has(effort)) body.reasoning_effort = effort
  }
  if (chat.streamUsage !== false) body.stream_options = { include_usage: true }
  return { body, prepared }
}

/**
 * Normalize chat-completions usage into DSH TokenUsage with disjoint uncached
 * input, cache reads and reasoning tokens.
 * @param {any} raw
 */
export function normalizeChatUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const promptDetails = raw.prompt_tokens_details || raw.input_tokens_details
  const cached = Number(promptDetails?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? 0) || 0
  const totalInput = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0
  const inputTokens = cached > 0 && totalInput >= cached ? totalInput - cached : totalInput
  const outputTokens = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0
  const outputDetails = raw.completion_tokens_details || raw.output_tokens_details
  const reasoningTokens = Number(outputDetails?.reasoning_tokens ?? 0) || 0
  return {
    inputTokens,
    outputTokens,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {})
  }
}

/**
 * List the endpoint's chat models. A missing catalog endpoint (404/405) falls
 * back to the descriptor's static list, so a provider that only documents
 * model ids stays usable.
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
    throw httpError(descriptor, response.status, text, response.headers)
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

/**
 * Translate one chat-completions SSE body into harness StreamChunks.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} body
 * @param {{ toOriginal?: Map<string, string>, label?: string, signal?: AbortSignal, idleTimeoutMs?: number }} [options]
 */
export async function* translateChatStream(body, options = {}) {
  const toOriginal = options.toOriginal || new Map()
  const label = options.label || 'provider'
  /** @type {Map<string, { index: number, kind: 'text'|'reasoning'|'tool-call', text: string, id: string, name: string, closed: boolean }>} */
  const blocks = new Map()
  let nextIndex = 0
  let sawTerminal = false
  let sawContent = false
  let sawToolCall = false
  let usage = { inputTokens: 0, outputTokens: 0 }
  let finish = { kind: 'stop' }

  const openBlock = (key, kind, callId = '', name = '') => {
    const block = { index: nextIndex++, kind, text: '', id: callId, name, closed: false }
    blocks.set(key, block)
    return block
  }
  const closeBlock = (block) => {
    if (!block || block.closed) return undefined
    block.closed = true
    if (block.kind === 'tool-call') {
      return {
        type: 'block-end',
        index: block.index,
        block: { type: 'tool-call', id: block.id || `call_${block.index}`, name: block.name || '', arguments: block.text || '{}' }
      }
    }
    if (block.kind === 'reasoning') {
      return { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
    }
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
        const message = sanitizeSecrets(String(event.error.message || event.error.type || `${label} stream error`), 300)
        throw new ProviderError(`${label} stream error: ${message}`, code.PROTOCOL, {
          body: sanitizeSecrets(JSON.stringify(event), 500)
        })
      }
      if (event?.usage) {
        const normalized = normalizeChatUsage(event.usage)
        if (normalized) usage = normalized
      }

      for (const choice of Array.isArray(event?.choices) ? event.choices : []) {
        const delta = choice?.delta || {}
        const reasoning = typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string' ? delta.reasoning : ''
        if (reasoning) {
          let block = blocks.get('reasoning')
          if (!block) {
            block = openBlock('reasoning', 'reasoning')
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
          }
          block.text += reasoning
          sawContent = true
          yield { type: 'reasoning-delta', index: block.index, text: reasoning }
        }

        /** @type {string[]} */
        const texts = []
        if (typeof delta.content === 'string' && delta.content) {
          texts.push(delta.content)
        } else if (Array.isArray(delta.content)) {
          for (const part of delta.content) {
            if (typeof part === 'string') texts.push(part)
            else if (part?.type === 'text' && typeof part.text === 'string' && part.text) texts.push(part.text)
          }
        }
        for (const text of texts) {
          let block = blocks.get('text')
          if (!block) {
            block = openBlock('text', 'text')
            yield { type: 'block-start', index: block.index, blockType: 'text' }
          }
          block.text += text
          sawContent = true
          yield { type: 'text-delta', index: block.index, text }
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            const callIndex = Number.isInteger(call?.index) ? call.index : 0
            const key = `call:${callIndex}`
            const name = toOriginal.get(call?.function?.name) || call?.function?.name || ''
            let block = blocks.get(key)
            if (!block) {
              sawToolCall = true
              block = openBlock(key, 'tool-call', String(call?.id || `call_${callIndex}`), name)
              yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
              yield {
                type: 'tool-call-delta',
                index: block.index,
                id: block.id,
                ...(block.name ? { name: block.name } : {}),
                argumentsDelta: ''
              }
            } else {
              if (!block.name && name) block.name = name
              // A provider may send the call id one chunk after the name; the
              // placeholder id is only kept when no real id ever arrives.
              if (call?.id && block.id === `call_${callIndex}`) block.id = String(call.id)
            }
            const args = call?.function?.arguments
            if (typeof args === 'string' && args) {
              block.text += args
              yield {
                type: 'tool-call-delta',
                index: block.index,
                id: block.id,
                ...(block.name ? { name: block.name } : {}),
                argumentsDelta: args
              }
            }
          }
        }

        const reason = choice?.finish_reason
        if (reason) {
          sawTerminal = true
          if (reason === 'length') finish = { kind: 'max-tokens' }
          else if (reason === 'content_filter') finish = { kind: 'error', failure: { code: 'CONTENT_FILTER', message: 'content filter triggered' } }
          else if (reason === 'tool_calls' || reason === 'function_call') finish = { kind: 'tool-calls' }
          else if (reason === 'error') finish = { kind: 'error', failure: { code: 'PROVIDER_ERROR', message: 'provider reported an error finish reason' } }
          else finish = { kind: 'stop' }
        }
      }
    }
  } catch (error) {
    // Abort and idle timeout keep their own codes; a cancelled turn must not
    // become a retryable transport failure.
    if (error instanceof ProviderError) throw error
    const wrapped = transportError(error)
    if (wrapped.code !== code.TRANSPORT) throw wrapped
    throw new ProviderError(`${label} stream failed: ${sanitizeSecrets(wrapped.message, 200)}`, code.TRANSPORT, { cause: error })
  }

  for (const block of blocks.values()) {
    const end = closeBlock(block)
    if (end) yield end
  }
  if (!sawContent && !sawToolCall) {
    throw new ProviderError(`${label} returned an empty stream`, code.EMPTY_RESPONSE)
  }
  if (!sawTerminal) {
    finish = { kind: 'error', failure: streamCutFailure('a finish_reason') }
  }
  if (finish.kind === 'stop' && sawToolCall) finish = { kind: 'tool-calls' }

  yield { type: 'usage', usage }
  yield { type: 'finish', reason: finish }
}

/**
 * Stream one chat-completions call as harness StreamChunks.
 *
 * @param {{ descriptor: any, apiKey: string, model: string, system?: string,
 *   messages: readonly any[], tools?: readonly any[], maxTokens?: number,
 *   temperature?: number, stop?: string|string[], reasoningEffort?: string,
 *   signal?: AbortSignal, fetchImpl?: typeof fetch, timeoutMs?: number, idleTimeoutMs?: number }} request
 */
export async function* stream(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  const { body, prepared } = requestBody(request)
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${descriptor.baseUrl}/chat/completions`, {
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

  yield* translateChatStream(response.body, {
    toOriginal: prepared.toOriginal,
    label: descriptor.id,
    signal: request.signal,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {})
  })
}
