import { createHash } from 'node:crypto'

import { ProviderError, code, sanitizeSecrets, streamCutFailure, transportError } from './errors.js'
import { DEFAULT_STREAM_IDLE_MS } from './http.js'
import { sseFrames } from './sse.js'
import { systemReminder } from './system-reminder.js'
import { sanitizeToolName, toolArgumentsJson } from './tools.js'
import { sanitizeSurrogates } from './unicode.js'

/**
 * Shared translation from the harness message model to the Responses API item
 * model and back to harness usage chunks. Both subscription providers that speak
 * that protocol (xAI, and OpenAI through Sign in with ChatGPT) use it; the only
 * difference is which provider's `replayState` envelope carries the encrypted
 * reasoning items (`replayProvider`).
 */

/**
 * Normalize a call id to at most 64 characters for Responses API validation.
 * @param {string} id
 */
export function normalizeCallId(id) {
  const str = String(id || '')
  if (!str || str.length <= 64) return str
  const hash = createHash('sha256').update(str).digest('hex').slice(0, 16)
  return `${str.slice(0, 47)}_${hash}`
}

function parseDataUri(uri) {
  if (typeof uri !== 'string') return null
  const match = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,(.+)$/.exec(uri.trim())
  return match ? { mimeType: match[1], data: match[2] } : null
}

/**
 * Convert a harness image block into a Responses API `input_image` item.
 * @param {any} block
 */
export function toResponsesImage(block) {
  if (!block || block.type !== 'image') return null
  const source = block.source || block
  if (source.type === 'base64' && source.data) {
    const mimeType = source.media_type || source.mediaType || 'image/jpeg'
    return { type: 'input_image', image_url: `data:${mimeType};base64,${source.data}` }
  }
  if (typeof source.url === 'string') {
    if (parseDataUri(source.url) || /^https?:\/\//i.test(source.url)) {
      return { type: 'input_image', image_url: source.url }
    }
  }
  if (typeof block.data === 'string') {
    const mimeType = block.mediaType || block.media_type || 'image/jpeg'
    return { type: 'input_image', image_url: `data:${mimeType};base64,${block.data}` }
  }
  return null
}

export function textOf(blocks) {
  if (typeof blocks === 'string') return sanitizeSurrogates(blocks)
  const parts = []
  for (const block of blocks || []) {
    if (block && block.type === 'text' && block.text) parts.push(block.text)
  }
  return sanitizeSurrogates(parts.join('\n'))
}

/**
 * Extract our own encrypted reasoning items from an assistant message's
 * replayState, ignoring state belonging to another provider.
 * @param {any} message
 * @param {string} provider
 */
export function reasoningItemsFor(message, provider) {
  const envelope = message?.source?.replayState ?? message?.replayState
  const resp = envelope?.response
  if (!resp || resp.provider !== provider || !Array.isArray(resp.reasoningItems)) return []
  return resp.reasoningItems.filter(item => item && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0)
}

/**
 * Ensure every `function_call` has a matching `function_call_output` before
 * subsequent user/assistant turns, and drop orphan outputs with no matching call.
 * @param {any[]} items
 */
export function reconcileResponsesInput(items) {
  const result = []
  const callsSeen = new Set()
  const firstCallPos = new Map()
  const outputsSeen = new Set()
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (!item || !item.call_id) continue
    if (item.type === 'function_call' && !firstCallPos.has(item.call_id)) {
      firstCallPos.set(item.call_id, i)
    } else if (item.type === 'function_call_output' && firstCallPos.has(item.call_id)) {
      outputsSeen.add(item.call_id)
    }
  }
  const pendingCalls = []
  for (const item of items) {
    if (!item) continue
    if (item.type === 'function_call') {
      if (item.call_id) {
        callsSeen.add(item.call_id)
        if (!outputsSeen.has(item.call_id)) pendingCalls.push(item.call_id)
      }
      result.push(item)
      continue
    }
    if (item.type === 'function_call_output') {
      if (item.call_id && callsSeen.has(item.call_id)) result.push(item)
      continue
    }
    while (pendingCalls.length) {
      result.push({ type: 'function_call_output', call_id: pendingCalls.shift(), output: '{"status":"interrupted"}' })
    }
    result.push(item)
  }
  while (pendingCalls.length) {
    result.push({ type: 'function_call_output', call_id: pendingCalls.shift(), output: '{"status":"interrupted"}' })
  }
  if (!result.length) result.push({ role: 'user', content: [{ type: 'input_text', text: '' }] })
  return result
}

/**
 * Translate harness system + messages into Responses API `{ instructions, input }`,
 * replaying encrypted reasoning items across multi-turn agent loops.
 *
 * Text from system and developer messages before the first conversation turn
 * forms `instructions`. A later one becomes an `input` user item wrapped in
 * `<system-reminder>`: the reminder is what DSH's own pi-ai adapter uses for
 * routes without in-history updates, it keeps `instructions` — and with it the
 * cached prefix — byte-identical, and unlike a `developer` item it is accepted
 * by every Responses implementation this route serves. The item never splits a
 * `function_call` from its `function_call_output`.
 *
 * @param {string|undefined} system
 * @param {readonly any[]} messages
 * @param {{ toWire?: Map<string, string>, replayReasoning?: boolean, replayProvider?: string }} [options]
 */
export function toResponsesInput(system, messages, options = {}) {
  const toWire = options.toWire
  const replayReasoning = options.replayReasoning !== false
  const replayProvider = options.replayProvider || 'xai'
  const systemParts = []
  if (typeof system === 'string' && system.trim()) systemParts.push(sanitizeSurrogates(system).trim())

  /** @type {any[]} */
  const rawInput = []
  /** @type {string[]} */
  let reminders = []
  let leading = true
  /** Take the reminder text of every later system message seen so far. */
  const takeReminders = () => {
    if (reminders.length === 0) return undefined
    const text = reminders.join('\n\n')
    reminders = []
    return text
  }
  /**
   * Emit a pending update as its own user item where the history reached it.
   * A `function_call_output` always precedes it, so no call is split from its
   * output. Waiting for the next user turn instead would move the item once the
   * model's own answer is appended, which rewrites the prefix of the request.
   */
  const flushReminders = () => {
    const text = takeReminders()
    if (text !== undefined) rawInput.push({ role: 'user', content: [{ type: 'input_text', text }] })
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
      if (replayReasoning) {
        for (const reasoningItem of reasoningItemsFor(message, replayProvider)) {
          rawInput.push({
            type: 'reasoning',
            ...(reasoningItem.id ? { id: reasoningItem.id } : {}),
            summary: Array.isArray(reasoningItem.summary) ? reasoningItem.summary : [],
            encrypted_content: reasoningItem.encrypted_content
          })
        }
      }
      const text = textOf(message.content)
      if (text) {
        rawInput.push({ role: 'assistant', content: [{ type: 'output_text', text }] })
      }
      for (const block of message.content || []) {
        if (!block || block.type !== 'tool-call' || !block.id) continue
        const wireName = (toWire && toWire.get(block.name)) || sanitizeToolName(block.name)
        rawInput.push({
          type: 'function_call',
          call_id: normalizeCallId(block.id),
          name: wireName,
          arguments: toolArgumentsJson(block.arguments)
        })
      }
      continue
    }
    if (message.role === 'tool') {
      const callId = message.toolCallId || message.source?.callId || message.callId || ''
      const text = textOf(message.content) || '(no output)'
      const images = (Array.isArray(message.content) ? message.content : [])
        .map(toResponsesImage)
        .filter(Boolean)
      if (callId) {
        rawInput.push({
          type: 'function_call_output',
          call_id: normalizeCallId(callId),
          output: images.length
            ? [{ type: 'input_text', text }, ...images]
            : text
        })
      }
      continue
    }
    if (message.role === 'user') {
      /** @type {any[]} */
      const content = []
      const inlineResults = []
      /** @type {string[]} */
      let pending = []
      const flushText = () => {
        if (!pending.length) return
        content.push({ type: 'input_text', text: pending.join('\n') })
        pending = []
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!block) continue
        if (block.type === 'text' && block.text) {
          pending.push(sanitizeSurrogates(block.text))
        } else if (block.type === 'image') {
          const img = toResponsesImage(block)
          if (img) {
            // Flush first: an image keeps the position it had in the turn, so a
            // multimodal prompt does not arrive as "all text, then all images".
            flushText()
            content.push(img)
          } else {
            pending.push('[image attachment unavailable in this build]')
          }
        } else if (block.type === 'file') {
          pending.push('[file attachment not supported by this build]')
        } else if (block.type === 'tool-result') {
          inlineResults.push(block)
        }
      }
      flushText()
      // A tool result has to follow its call directly: `input` is a sequence, so
      // the output of this turn goes before its user text, never after.
      for (const res of inlineResults) {
        const callId = res.toolCallId || res.callId || res.id || ''
        if (!callId) continue
        const outText = typeof res.content === 'string' ? sanitizeSurrogates(res.content) : (textOf(res.content) || '(no output)')
        rawInput.push({ type: 'function_call_output', call_id: normalizeCallId(callId), output: outText })
      }
      const reminder = takeReminders()
      if (reminder !== undefined) {
        rawInput.push({ role: 'user', content: [{ type: 'input_text', text: reminder }, ...content] })
      } else if (content.length || !inlineResults.length) {
        rawInput.push({ role: 'user', content: content.length ? content : [{ type: 'input_text', text: '' }] })
      }
    }
  }
  flushReminders()

  return {
    instructions: systemParts.length ? systemParts.join('\n\n') : undefined,
    input: reconcileResponsesInput(rawInput)
  }
}

/**
 * Normalize Responses API usage into DSH TokenUsage with disjoint uncached
 * `inputTokens`, `cacheReadTokens`, and `reasoningTokens`.
 * @param {any} raw
 */export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const cached = Number(raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? 0) || 0
  const totalIn = Number(raw.input_tokens ?? raw.prompt_tokens ?? 0) || 0
  const inputTokens = cached > 0 && totalIn >= cached ? totalIn - cached : totalIn
  const outputTokens = Number(raw.output_tokens ?? raw.completion_tokens ?? 0) || 0
  const reasoningTokens = Number(raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? 0) || 0
  return {
    inputTokens,
    outputTokens,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {})
  }
}

/**
 * Translate one Responses API SSE body into harness StreamChunks, including the
 * terminal `usage` and `finish` chunks with the encrypted-reasoning replay state.
 * Shared by every subscription provider that speaks this protocol, so the block
 * lifecycle (open, delta, close, orphan handling) exists exactly once.
 *
 * @param {ReadableStream<Uint8Array>} body
 * @param {{ toOriginal?: Map<string, string>, replayProvider?: string, label?: string,
 *   model?: string, signal?: AbortSignal, idleTimeoutMs?: number,
 *   classifyFailure?: (code: string, message: string) => { code: string, message: string } }} [options]
 */
export async function* translateResponsesStream(body, options = {}) {
  const toOriginal = options.toOriginal || new Map()
  const replayProvider = options.replayProvider || 'xai'
  const label = options.label || 'provider'
  const model = options.model
  const classifyFailure = options.classifyFailure || ((failureCode, message) => ({ code: failureCode, message }))

  let usage = { inputTokens: 0, outputTokens: 0 }
  let finish = { kind: 'stop' }
  let sawTerminal = false
  let sawToolCall = false
  let nextIndex = 0
  /** @type {Map<string, { index: number, kind: 'text'|'reasoning'|'tool-call', text: string, id: string, name: string, closed: boolean }>} */
  const blocks = new Map()
  /** @type {Array<{ id?: string, encrypted_content: string, summary: any[] }>} */
  const reasoningItems = []

  const openBlock = (key, kind, callId = '', name = '') => {
    const block = { index: nextIndex++, kind, text: '', id: callId, name, closed: false }
    blocks.set(key, block)
    return block
  }

  const closeBlock = (block) => {
    if (!block || block.closed) return null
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

      const type = event.type || frame.event
      if (type === 'response.output_item.added') {
        const item = event.item
        if (item?.type === 'function_call') {
          sawToolCall = true
          const key = `${item.id ?? ''}:call`
          const callId = String(item.call_id || item.id || `call_${nextIndex}`)
          const name = toOriginal.get(item.name) || item.name || ''
          const block = openBlock(key, 'tool-call', callId, name)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: block.index, id: callId, name, argumentsDelta: '' }
        }
        continue
      }

      if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        const sub = event.summary_index ?? event.content_index ?? 0
        const key = `${event.item_id ?? ''}:reason:${sub}`
        let block = blocks.get(key)
        if (!block) {
          block = openBlock(key, 'reasoning')
          yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
        }
        const delta = event.delta ?? ''
        if (delta) {
          block.text += delta
          yield { type: 'reasoning-delta', index: block.index, text: delta }
        }
        continue
      }

      if (type === 'response.output_text.delta') {
        const key = `${event.item_id ?? ''}:text:${event.content_index ?? 0}`
        let block = blocks.get(key)
        if (!block) {
          block = openBlock(key, 'text')
          yield { type: 'block-start', index: block.index, blockType: 'text' }
        }
        const delta = event.delta ?? ''
        if (delta) {
          block.text += delta
          yield { type: 'text-delta', index: block.index, text: delta }
        }
        continue
      }

      if (type === 'response.function_call_arguments.delta') {
        const key = `${event.item_id ?? ''}:call`
        let block = blocks.get(key)
        if (!block) {
          sawToolCall = true
          block = openBlock(key, 'tool-call', String(event.call_id || event.item_id || `call_${nextIndex}`), '')
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        const delta = event.delta ?? ''
        if (delta) {
          block.text += delta
          yield { type: 'tool-call-delta', index: block.index, id: block.id, ...(block.name ? { name: block.name } : {}), argumentsDelta: delta }
        }
        continue
      }

      if (type === 'response.output_item.done') {
        const item = event.item
        if (!item) continue
        if (item.type === 'reasoning') {
          if (typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
            reasoningItems.push({
              ...(item.id ? { id: String(item.id) } : {}),
              encrypted_content: item.encrypted_content,
              summary: Array.isArray(item.summary) ? item.summary : []
            })
          }
          // Emit summary text if the server skipped incremental deltas.
          const prefix = `${item.id ?? ''}:reason:`
          const hadReason = [...blocks.keys()].some(k => k.startsWith(prefix))
          if (!hadReason && Array.isArray(item.summary)) {
            for (const [idx, part] of item.summary.entries()) {
              if (part && typeof part.text === 'string' && part.text.length > 0) {
                const block = openBlock(`${prefix}${idx}`, 'reasoning')
                block.text = part.text
                yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
                yield { type: 'reasoning-delta', index: block.index, text: part.text }
                const end = closeBlock(block)
                if (end) yield end
              }
            }
          } else {
            for (const [key, block] of blocks.entries()) {
              if (key.startsWith(prefix)) {
                const end = closeBlock(block)
                if (end) yield end
              }
            }
          }
        } else if (item.type === 'function_call') {
          const key = `${item.id ?? ''}:call`
          let block = blocks.get(key)
          const resolvedName = toOriginal.get(item.name) || item.name || ''
          const resolvedCallId = String(item.call_id || item.id || `call_${nextIndex}`)
          if (!block) {
            sawToolCall = true
            block = openBlock(key, 'tool-call', resolvedCallId, resolvedName)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          } else {
            if (!block.name && resolvedName) block.name = resolvedName
            if (item.call_id) block.id = String(item.call_id)
          }
          if (block.text.length === 0 && typeof item.arguments === 'string' && item.arguments.length > 0) {
            block.text = item.arguments
            yield { type: 'tool-call-delta', index: block.index, id: block.id, ...(block.name ? { name: block.name } : {}), argumentsDelta: item.arguments }
          }
          const end = closeBlock(block)
          if (end) yield end
        } else if (item.type === 'message') {
          const prefix = `${item.id ?? ''}:text:`
          const hadText = [...blocks.keys()].some(k => k.startsWith(prefix))
          if (!hadText && Array.isArray(item.content)) {
            for (const [idx, part] of item.content.entries()) {
              if (part?.type !== 'output_text' || typeof part.text !== 'string' || !part.text.length) continue
              const block = openBlock(`${prefix}${idx}`, 'text')
              block.text = part.text
              yield { type: 'block-start', index: block.index, blockType: 'text' }
              yield { type: 'text-delta', index: block.index, text: part.text }
              const end = closeBlock(block)
              if (end) yield end
            }
          } else {
            for (const [key, block] of blocks.entries()) {
              if (key.startsWith(prefix)) {
                const end = closeBlock(block)
                if (end) yield end
              }
            }
          }
        }
        continue
      }

      if (type === 'response.completed') {
        sawTerminal = true
        const norm = normalizeUsage(event.response?.usage)
        if (norm) usage = norm
        // Capture encrypted reasoning items when no item-level event carried them.
        if (reasoningItems.length === 0 && Array.isArray(event.response?.output)) {
          for (const item of event.response.output) {
            if (item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
              reasoningItems.push({
                ...(item.id ? { id: String(item.id) } : {}),
                encrypted_content: item.encrypted_content,
                summary: Array.isArray(item.summary) ? item.summary : []
              })
            }
          }
        }
        finish = { kind: sawToolCall ? 'tool-calls' : 'stop' }
        break
      }

      if (type === 'response.incomplete') {
        sawTerminal = true
        const norm = normalizeUsage(event.response?.usage)
        if (norm) usage = norm
        const reason = String(event.response?.incomplete_details?.reason || '')
        if (reason === 'max_output_tokens') {
          finish = { kind: 'max-tokens' }
        } else if (reason === 'content_filter') {
          finish = { kind: 'error', failure: { code: 'CONTENT_FILTER', message: 'content filter triggered' } }
        } else {
          finish = { kind: 'error', failure: { code: 'INCOMPLETE', message: `incomplete response (${reason || 'unknown'})` } }
        }
        break
      }

      if (type === 'response.failed' || type === 'error') {
        sawTerminal = true
        const err = event.response?.error || event.error || event
        const rawCode = String(err?.code || err?.type || `${label.toUpperCase()}_ERROR`)
        const rawMessage = err?.message || `${label} stream error`
        finish = {
          kind: 'error',
          failure: classifyFailure(rawCode, sanitizeSecrets(rawMessage, 300))
        }
        break
      }
    }
  } catch (error) {
    // Abort and idle timeout must keep their own codes: the adapter maps
    // ABORTED to the user's cancellation and never retries it, while TRANSPORT
    // counts as retryable and would replay a cancelled turn.
    if (error instanceof ProviderError) throw error
    const wrapped = transportError(error)
    if (wrapped.code !== code.TRANSPORT) throw wrapped
    throw new ProviderError(`${label} stream failed: ${sanitizeSecrets(wrapped.message, 200)}`, code.TRANSPORT, { cause: error })
  }

  for (const block of blocks.values()) {
    const end = closeBlock(block)
    if (end) yield end
  }

  if (!sawTerminal && blocks.size === 0 && !sawToolCall) {
    throw new ProviderError(`${label} returned an empty stream`, code.EMPTY_RESPONSE)
  }
  if (!sawTerminal && (blocks.size > 0 || sawToolCall)) {
    finish = { kind: 'error', failure: streamCutFailure('response.completed') }
  }
  if (finish.kind === 'stop' && sawToolCall) finish = { kind: 'tool-calls' }

  yield { type: 'usage', usage }
  const replayState = reasoningItems.length
    ? { response: { provider: replayProvider, model, reasoningItems } }
    : undefined
  yield { type: 'finish', reason: finish, ...(replayState ? { replayState } : {}) }
}
