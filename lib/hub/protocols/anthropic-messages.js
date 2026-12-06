/**
 * `anthropic-messages`: the Anthropic Messages API with a plain API key.
 *
 * Unlike the subscription route in `lib/providers/anthropic.js` this module
 * sends no Claude Code identity or betas: it is the documented developer API.
 * It replays signed thinking only to the route id that produced it. The parts that still need care are message
 * shaping (tool_use must be answered by a tool_result in the following user
 * turn, images travel as native blocks) and the SSE block lifecycle.
 */

import { createHash } from 'node:crypto'

import { readCapped } from '../../body.js'
import { ProviderError, code, sanitizeSecrets, streamCutFailure, transportError, vendorErrorCode } from '../../errors.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STREAM_IDLE_MS, fetchWithTimeout } from '../../http.js'
import { isAdaptiveModel, mergeWriteSplit, modelFamily, reasoningFor } from '../../providers/anthropic.js'
import { readJson, sseFrames } from '../../sse.js'
import { systemReminder } from '../../system-reminder.js'
import { prepareTools, sanitizeToolName, toolInputObject } from '../../tools.js'
import { sanitizeSurrogates } from '../../unicode.js'
import { authHeaders, catalogEntry, httpError, staticFallback } from './common.js'

export const id = 'anthropic-messages'
export const displayName = 'Anthropic Messages API'

const VERSION = '2023-06-01'
// The plan preset and the key route share the descriptor id `anthropic`, so the id
// alone cannot tell whose signature a block carries. Only this module writes the
// marker, and only a marked envelope replays here.
const API_KEY_TRANSPORT = 'api-key'
const CREDENTIAL_SEED = 'unthrottle/api-key-credential/v1'
const DEFAULT_MAX_TOKENS = 8192

/**
 * A key rotated under the same descriptor id signs nothing the old signatures
 * verify against, so the envelope names the key that made it. The plan route
 * binds its prefix digest to the account for the same reason. A short salted
 * hash travels, never the key.
 *
 * @param {string|undefined} apiKey
 * @returns {string|undefined}
 */
export function credentialFingerprint(apiKey) {
  if (!apiKey) return undefined
  return createHash('sha256').update(CREDENTIAL_SEED).update('\0').update(String(apiKey)).digest('hex').slice(0, 16)
}
const MAX_CATALOG_PAGES = 5
/** The documented API host; the `anthropic-messages` gateways reuse this module. */
const OFFICIAL_HOST = 'api.anthropic.com'

/**
 * Whether the descriptor points at Anthropic itself rather than one of the
 * compatible gateways (Kimi, MiniMax) that speak this protocol.
 * @param {any} descriptor
 * @returns {boolean}
 */
function officialEndpoint(descriptor) {
  try {
    return new URL(String(descriptor?.baseUrl || '')).host === OFFICIAL_HOST
  } catch {
    return false
  }
}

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
 * @returns {{ type: 'image', source: any }|undefined}
 */
function imageBlock(block) {
  const source = block.source || block
  if (source.type === 'base64' && source.data) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: source.media_type || source.mediaType || 'image/jpeg',
        data: source.data
      }
    }
  }
  if (typeof source.url === 'string') {
    const dataUri = /^data:(image\/[A-Za-z0-9.+-]+);base64,(.+)$/.exec(source.url)
    if (dataUri) {
      return { type: 'image', source: { type: 'base64', media_type: dataUri[1], data: dataUri[2] } }
    }
    if (/^https?:\/\//i.test(source.url)) return { type: 'image', source: { type: 'url', url: source.url } }
  }
  if (typeof block.data === 'string') {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: block.mediaType || block.media_type || 'image/jpeg',
        data: block.data
      }
    }
  }
  return undefined
}

/**
 * @param {string} callId
 * @param {boolean} interrupted
 */
function resultBlock(callId, interrupted) {
  return {
    type: 'tool_result',
    tool_use_id: callId,
    content: interrupted ? '{"status":"interrupted"}' : '(no output)',
    ...(interrupted ? { is_error: true } : {})
  }
}

/**
 * Translate the harness message model into Messages API rows.
 *
 * Tool results are not a role of their own here: every `tool_use` block has to
 * be answered by a `tool_result` block at the start of the next user turn, so
 * consecutive tool messages are collected and prepended to that turn. A call
 * that never got a result becomes an explicit interrupted result instead of an
 * API 400.
 *
 * Text from system and developer messages before the first conversation turn
 * forms the top-level system prompt. A later one travels as `<system-reminder>`
 * user text instead of being hoisted: the hoist would rewrite the prompt prefix
 * on every update, and this module cannot rely on the mid-conversation `system`
 * role that the subscription route enables per model.
 *
 * @param {string|undefined} system
 * @param {readonly any[]} messages
 * @param {{ toWire?: Map<string, string>, routeId?: string, credential?: string }} [options]
 * @returns {{ system: string|undefined, messages: any[] }}
 */
export function toAnthropicMessages(system, messages, options = {}) {
  const toWire = options.toWire
  const systemParts = []
  if (typeof system === 'string' && system.trim()) systemParts.push(sanitizeSurrogates(system).trim())

  /** @type {any[]} */
  const rows = []
  /** @type {Map<string, true>} */
  const pending = new Map()
  /** @type {any[]} */
  let collectedResults = []
  /** @type {string[]} */
  let reminders = []
  let leading = true

  const pushUser = (/** @type {any[]} */ blocks) => {
    if (blocks.length === 0) return
    const last = rows[rows.length - 1]
    if (last && last.role === 'user') last.content.push(...blocks)
    else rows.push({ role: 'user', content: [...blocks] })
  }
  const pushAssistant = (/** @type {any[]} */ blocks) => {
    if (blocks.length === 0) return
    const last = rows[rows.length - 1]
    if (last && last.role === 'assistant') last.content.push(...blocks)
    else rows.push({ role: 'assistant', content: [...blocks] })
  }
  /** Take the text blocks of every later system message seen so far. */
  const takeReminders = () => {
    const blocks = reminders.map(text => ({ type: 'text', text }))
    reminders = []
    return blocks
  }
  const interruptedResults = () => {
    const blocks = []
    for (const callId of pending.keys()) blocks.push(resultBlock(callId, true))
    pending.clear()
    return blocks
  }
  const flushResults = () => {
    const blocks = [...collectedResults, ...interruptedResults()]
    collectedResults = []
    pushUser(blocks)
  }
  /**
   * Emit pending updates where the history reached them. Tool results lead the
   * user turn, so the reminder joins that turn or opens a new one. Waiting for
   * the next user turn instead would move the reminder once the model's own
   * answer is appended, which rewrites the prefix of the previous request.
   */
  const flushReminders = () => {
    flushResults()
    if (reminders.length === 0) return
    pushUser(takeReminders())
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
      const blocks = []
      const content = message.content || []
      // A signature only verifies for the route that produced it, so the envelope's
      // provider must be this route's id. The list is index-aligned to the content.
      const envelope = message.source?.replayState ?? message.replayState
      const replay = options.routeId && options.credential && envelope?.transport === API_KEY_TRANSPORT
        && envelope.credential === options.credential
        && envelope.response?.provider === options.routeId
        && Array.isArray(envelope.blocks) && envelope.blocks.length === content.length
        ? envelope.blocks
        : []
      for (const [index, block] of content.entries()) {
        if (!block) continue
        if (block.type === 'reasoning') {
          const meta = replay[index]
          if (meta?.type === 'redacted_thinking' && typeof meta.data === 'string' && meta.data) {
            blocks.push({ type: 'redacted_thinking', data: meta.data })
          } else if (meta?.type === 'thinking' && typeof meta.signature === 'string' && meta.signature) {
            blocks.push({
              type: 'thinking',
              thinking: sanitizeSurrogates(typeof meta.thinking === 'string' ? meta.thinking : block.text || ''),
              signature: meta.signature
            })
          }
          continue
        }
        if (block.type === 'text' && block.text) {
          blocks.push({ type: 'text', text: sanitizeSurrogates(block.text) })
          continue
        }
        if (block.type !== 'tool-call' || !block.id) continue
        const wireName = (toWire && toWire.get(block.name)) || sanitizeToolName(block.name)
        const callId = String(block.id)
        blocks.push({ type: 'tool_use', id: callId, name: wireName, input: toolInputObject(block.arguments) })
        pending.set(callId, true)
      }
      pushAssistant(blocks)
      continue
    }
    if (message.role === 'tool') {
      const callId = String(message.toolCallId || message.callId || message.source?.callId || '')
      if (!callId || !pending.delete(callId)) continue
      collectedResults.push({ type: 'tool_result', tool_use_id: callId, content: textOf(message.content) || '(no output)' })
      continue
    }
    if (message.role !== 'user') continue

    if (typeof message.content === 'string') {
      flushResults()
      const blocks = takeReminders()
      const text = sanitizeSurrogates(message.content)
      if (text) blocks.push({ type: 'text', text })
      pushUser(blocks.length ? blocks : [{ type: 'text', text: '' }])
      continue
    }

    /** @type {any[]} */
    const content = []
    /** @type {any[]} */
    const inlineResults = []
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!block) continue
      if (block.type === 'text' && block.text) {
        content.push({ type: 'text', text: sanitizeSurrogates(block.text) })
      } else if (block.type === 'image') {
        const image = imageBlock(block)
        content.push(image || { type: 'text', text: '[image attachment unavailable in this build]' })
      } else if (block.type === 'file') {
        content.push({ type: 'text', text: '[file attachment not supported by this build]' })
      } else if (block.type === 'tool-result') {
        inlineResults.push(block)
      }
    }
    /** @type {any[]} */
    const toolBlocks = []
    for (const result of inlineResults) {
      const callId = String(result.toolCallId || result.callId || result.id || '')
      if (!callId || !pending.delete(callId)) continue
      toolBlocks.push({ type: 'tool_result', tool_use_id: callId, content: textOf(result.content) || '(no output)' })
    }
    const prefix = [...collectedResults, ...toolBlocks, ...interruptedResults()]
    collectedResults = []
    const blocks = [...prefix, ...takeReminders(), ...content]
    pushUser(blocks.length ? blocks : [{ type: 'text', text: '' }])
  }
  flushReminders()

  return {
    system: systemParts.length ? systemParts.join('\n\n') : undefined,
    messages: rows.length ? rows : [{ role: 'user', content: [{ type: 'text', text: '' }] }]
  }
}

/**
 * How thinking text is returned: summarized unless the plan route's env switch
 * or the request asks for omitted.
 * @param {{ thinkingDisplay?: string }} request
 * @returns {'summarized' | 'omitted'}
 */
function thinkingDisplay(request) {
  const asked = request.thinkingDisplay || process.env.DSH_ABO_CLAUDE_THINKING_DISPLAY
  return asked === 'omitted' ? 'omitted' : 'summarized'
}

/**
 * True when the newest assistant row on the wire calls a tool without a leading
 * thinking block. The API rejects thinking on such a body, whatever shape the
 * source messages had.
 * @param {readonly any[]} wire Anthropic rows
 */
function lastToolTurnLacksThinking(wire) {
  const assistant = wire.findLast(row => row.role === 'assistant')
  const content = Array.isArray(assistant?.content) ? assistant.content : []
  if (!content.some(block => block?.type === 'tool_use')) return false
  const first = content[0]?.type
  return first !== 'thinking' && first !== 'redacted_thinking'
}

/**
 * @param {{ descriptor: any, apiKey?: string, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number,
 *   reasoningEffort?: string, thinkingDisplay?: string,
 *   stop?: string|string[] }} request
 */
export function requestBody(request) {
  const prepared = prepareTools(request.tools)
  const { system, messages } = toAnthropicMessages(request.system, request.messages, {
    toWire: prepared.toWire,
    routeId: request.descriptor.id,
    credential: credentialFingerprint(request.apiKey)
  })
  const maxTokens = Number.isFinite(request.maxTokens) && request.maxTokens > 0
    ? Math.floor(Number(request.maxTokens))
    : DEFAULT_MAX_TOKENS
  /** @type {Record<string, any>} */
  const body = { model: request.model, max_tokens: maxTokens, messages, stream: true }
  // One top-level field opts the whole conversation into automatic prompt
  // caching: the API keeps the breakpoint on the last cacheable block and moves
  // it forward as the history grows. Only the official endpoint gets it; the
  // compatible gateways this module also serves may reject a field they do not
  // implement.
  if (officialEndpoint(request.descriptor)) body.cache_control = { type: 'ephemeral' }
  if (system) body.system = system
  if (prepared.list.length) {
    body.tools = prepared.list.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters
    }))
  }
  // Thinking and effort are the plan route's own mapping (reasoningFor), applied
  // on the official host only: a gateway may not implement the fields.
  const official = officialEndpoint(request.descriptor)
  // A tool-calling assistant turn must open with its thinking block when
  // thinking is on, so a body whose newest such turn has none (older history,
  // the plan route, a serve client, a pool continuation) goes out with thinking
  // off, as on the plan route.
  const reasoning = official && !lastToolTurnLacksThinking(messages)
    ? reasoningFor(request.model, request.reasoningEffort, maxTokens, { display: thinkingDisplay(request) })
    : {}
  if (reasoning.thinking) body.thinking = reasoning.thinking
  if (reasoning.outputConfig) body.output_config = reasoning.outputConfig
  // The official API rejects a temperature next to thinking, and adaptive
  // models take none at all, so the same rule as the plan route applies.
  const family = official ? modelFamily(request.model) : null
  const temperatureAllowed = !family || (!isAdaptiveModel(family) && !reasoning.thinking)
  if (Number.isFinite(request.temperature) && temperatureAllowed) body.temperature = Number(request.temperature)
  const stop = Array.isArray(request.stop)
    ? request.stop.filter(value => typeof value === 'string' && value.length > 0)
    : typeof request.stop === 'string' && request.stop.length > 0 ? [request.stop] : []
  if (stop.length) body.stop_sequences = stop
  return { body, prepared }
}

/**
 * @param {Record<string, number>} current
 * @param {any} raw
 */
function mergeUsage(current, raw) {
  if (!raw || typeof raw !== 'object') return current
  const next = { ...current }
  if (typeof raw.input_tokens === 'number') next.inputTokens = raw.input_tokens
  if (typeof raw.output_tokens === 'number') next.outputTokens = raw.output_tokens
  if (typeof raw.cache_read_input_tokens === 'number' && raw.cache_read_input_tokens > 0) {
    next.cacheReadTokens = raw.cache_read_input_tokens
  }
  if (typeof raw.cache_creation_input_tokens === 'number' && raw.cache_creation_input_tokens > 0) {
    next.cacheWriteTokens = raw.cache_creation_input_tokens
  }
  const thinkingTokens = raw.output_tokens_details?.thinking_tokens
  if (typeof thinkingTokens === 'number' && thinkingTokens > 0) next.reasoningTokens = thinkingTokens
  return next
}

/**
 * Translate one Messages API SSE body into harness StreamChunks.
 *
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>} body
 * @param {{ toOriginal?: Map<string, string>, label?: string, signal?: AbortSignal, idleTimeoutMs?: number,
 *   routeId?: string, credential?: string, model?: string, onWriteSplit?: (split: { m5: number, h1: number }) => void }} [options]
 */
export async function* translateAnthropicStream(body, options = {}) {
  const toOriginal = options.toOriginal || new Map()
  const label = options.label || 'anthropic'
  /** @type {Map<number, { kind: 'text'|'reasoning'|'tool-call', id: string, name: string, text: string, signature: string,
   *   data: string, signed: string, orderPos: number, closed: boolean }>} */
  const blocks = new Map()
  /** @type {Record<string, number>} */
  let usage = { inputTokens: 0, outputTokens: 0 }
  // The provider's own 5m/1h split of the cache write, for the ledger's price
  // per lifetime; it never enters the harness usage chunk.
  /** @type {{ m5: number, h1: number } | undefined} */
  let writeSplit
  let finish = { kind: 'stop' }
  let sawTerminal = false
  let sawContent = false
  let sawToolUse = false
  // One slot per content block, in the order the blocks started, so the list lines up
  // with the assistant message the hub rebuilds. Only signed blocks fill a slot.
  /** @type {any[]} */
  const replayBlocks = []
  let signed = false

  const closeBlock = (/** @type {number} */ index, /** @type {any} */ state) => {
    if (!state || state.closed) return undefined
    state.closed = true
    if (state.kind === 'tool-call') {
      return {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id: state.id || `toolu_${index}`, name: state.name || '', arguments: state.text || '{}' }
      }
    }
    if (state.kind === 'reasoning') {
      return { type: 'block-end', index, block: { type: 'reasoning', text: state.text } }
    }
    return { type: 'block-end', index, block: { type: 'text', text: state.text } }
  }

  try {
    for await (const frame of sseFrames(body, {
      signal: options.signal,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS
    })) {
      if (!frame.data) continue
      let payload
      try {
        payload = JSON.parse(frame.data)
      } catch {
        throw new ProviderError(`${label} sent a malformed SSE frame`, code.PROTOCOL, { body: frame.data.slice(0, 200) })
      }
      const type = payload.type || frame.event

      if (type === 'message_start') {
        usage = mergeUsage(usage, payload.message?.usage)
        writeSplit = mergeWriteSplit(writeSplit, payload.message?.usage)
        continue
      }
      if (type === 'content_block_start') {
        const block = payload.content_block || {}
        const index = Number.isInteger(payload.index) ? payload.index : blocks.size
        /** @type {'text'|'reasoning'|'tool-call'} */
        const kind = block.type === 'tool_use'
          ? 'tool-call'
          : block.type === 'thinking' || block.type === 'redacted_thinking' ? 'reasoning' : 'text'
        const state = {
          kind,
          id: String(block.id || ''),
          name: String(toOriginal.get(block.name) || block.name || ''),
          text: typeof block.thinking === 'string'
            ? block.thinking
            : typeof block.text === 'string' ? block.text : '',
          signature: typeof block.signature === 'string' ? block.signature : '',
          data: block.type === 'redacted_thinking' && typeof block.data === 'string' ? block.data : '',
          signed: block.type === 'thinking' || block.type === 'redacted_thinking' ? block.type : '',
          orderPos: replayBlocks.length,
          closed: false
        }
        replayBlocks.push(null)
        blocks.set(index, state)
        sawContent = true
        if (kind === 'tool-call') sawToolUse = true
        yield { type: 'block-start', index, blockType: kind }
        if (kind === 'tool-call') {
          yield { type: 'tool-call-delta', index, id: state.id || `toolu_${index}`, name: state.name, argumentsDelta: '' }
        }
        if (state.text) {
          yield kind === 'reasoning'
            ? { type: 'reasoning-delta', index, text: state.text }
            : { type: 'text-delta', index, text: state.text }
        }
        continue
      }
      if (type === 'content_block_delta') {
        const state = blocks.get(payload.index)
        const delta = payload.delta || {}
        if (delta.type === 'text_delta' && delta.text) {
          if (state) state.text += delta.text
          yield { type: 'text-delta', index: payload.index, text: delta.text }
        } else if (delta.type === 'thinking_delta' && delta.thinking) {
          if (state) state.text += delta.thinking
          yield { type: 'reasoning-delta', index: payload.index, text: delta.thinking }
        } else if (delta.type === 'signature_delta' && delta.signature) {
          if (state) state.signature += delta.signature
        } else if (delta.type === 'input_json_delta' && delta.partial_json) {
          if (state) state.text += delta.partial_json
          yield {
            type: 'tool-call-delta',
            index: payload.index,
            id: String(state?.id || `toolu_${payload.index}`),
            ...(state?.name ? { name: state.name } : {}),
            argumentsDelta: delta.partial_json
          }
        }
        continue
      }
      if (type === 'content_block_stop') {
        const state = blocks.get(payload.index)
        if (state?.signed === 'thinking' && state.signature) {
          replayBlocks[state.orderPos] = { type: 'thinking', thinking: state.text, signature: state.signature }
          signed = true
        } else if (state?.signed === 'redacted_thinking' && state.data) {
          replayBlocks[state.orderPos] = { type: 'redacted_thinking', data: state.data }
          signed = true
        }
        const end = closeBlock(payload.index, state)
        if (end) yield end
        continue
      }
      if (type === 'message_delta') {
        usage = mergeUsage(usage, payload.usage)
        writeSplit = mergeWriteSplit(writeSplit, payload.usage)
        sawTerminal = true
        const reason = payload.delta?.stop_reason
        if (reason === 'tool_use') finish = { kind: 'tool-calls' }
        else if (reason === 'max_tokens') finish = { kind: 'max-tokens' }
        else if (reason === 'refusal') finish = { kind: 'error', failure: { code: 'REFUSAL', message: 'model refused the request' } }
        else finish = { kind: 'stop' }
        continue
      }
      if (type === 'message_stop') {
        sawTerminal = true
        continue
      }
      if (type === 'error') {
        const failure = payload.error || {}
        const vendor = typeof failure.type === 'string' && failure.type ? failure.type : 'anthropic_error'
        const mapped = vendorErrorCode(vendor)
        finish = {
          kind: 'error',
          failure: {
            code: mapped.code,
            message: sanitizeSecrets(`${vendor}: ${failure.message || 'anthropic stream error'}`, 300),
            ...(mapped.overload ? { overload: true } : {})
          }
        }
        sawTerminal = true
        break
      }
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error
    const wrapped = transportError(error)
    if (wrapped.code !== code.TRANSPORT) throw wrapped
    throw new ProviderError(`${label} stream failed: ${sanitizeSecrets(wrapped.message, 200)}`, code.TRANSPORT, { cause: error })
  }

  for (const [index, state] of blocks) {
    const end = closeBlock(index, state)
    if (end) yield end
  }
  if (!sawContent && finish.kind !== 'error') {
    throw new ProviderError(`${label} returned an empty stream`, code.EMPTY_RESPONSE)
  }
  if (!sawTerminal) {
    finish = { kind: 'error', failure: streamCutFailure('message_stop') }
  }
  if (finish.kind === 'stop' && sawToolUse) finish = { kind: 'tool-calls' }

  if (writeSplit && options.onWriteSplit) {
    try {
      options.onWriteSplit(writeSplit)
    } catch {
      // a diagnostic, never part of the answer
    }
  }
  yield { type: 'usage', usage }
  const replayState = signed && options.routeId
    ? {
        transport: API_KEY_TRANSPORT,
        ...(options.credential ? { credential: options.credential } : {}),
        response: { provider: options.routeId, model: options.model },
        blocks: replayBlocks
      }
    : undefined
  yield { type: 'finish', reason: finish, ...(replayState ? { replayState } : {}) }
}

/**
 * The descriptor's static headers with a forwarded `anthropic-beta` joined to
 * the descriptor's own beta list (any casing) instead of replacing it, so a
 * serve client cannot drop a beta the route needs. Order is kept, duplicates
 * are dropped.
 * @param {Record<string, string>|undefined} descriptorHeaders
 * @param {string|undefined} forwardedBeta
 * @returns {Record<string, string>}
 */
export function withForwardedBeta(descriptorHeaders, forwardedBeta) {
  /** @type {Record<string, string>} */
  const headers = { ...(descriptorHeaders || {}) }
  if (!forwardedBeta) return headers
  /** @type {string[]} */
  const lists = []
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() !== 'anthropic-beta') continue
    lists.push(headers[name])
    delete headers[name]
  }
  lists.push(forwardedBeta)
  const betas = [...new Set(lists.flatMap(list => list.split(',')).map(beta => beta.trim()).filter(Boolean))]
  if (betas.length) headers['anthropic-beta'] = betas.join(',')
  return headers
}

/**
 * @param {{ descriptor: any, apiKey: string, model: string, system?: string,
 *   messages: readonly any[], tools?: readonly any[], maxTokens?: number,
 *   temperature?: number, reasoningEffort?: string, thinkingDisplay?: string,
 *   stop?: string|string[], signal?: AbortSignal,
 *   fetchImpl?: typeof fetch, timeoutMs?: number, idleTimeoutMs?: number,
 *   anthropicBeta?: string, anthropicVersion?: string,
 *   onWriteSplit?: (split: { m5: number, h1: number }) => void }} request
 */
export async function* stream(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  const { body, prepared } = requestBody(request)
  const send = (payload) => fetchWithTimeout(fetchImpl, `${descriptor.baseUrl}/messages`, {
    method: 'POST',
    headers: {
      ...withForwardedBeta(descriptor.headers, request.anthropicBeta),
      ...authHeaders(descriptor, request.apiKey),
      'anthropic-version': request.anthropicVersion || VERSION,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream'
    },
    body: JSON.stringify(payload),
    signal: request.signal
  }, { timeoutMs: request.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, stream: true })

  let response
  try {
    response = await send(body)
  } catch (error) {
    throw transportError(error)
  }

  if (response.status === 400) {
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    const ceiling = /max_tokens:\s*(\d+)\s*>\s*(\d+)/i.exec(text)
    if (ceiling && Number(ceiling[1]) === body.max_tokens && Number(ceiling[2]) > 0) {
      body.max_tokens = Number(ceiling[2])
      // Thinking budgets must stay below max_tokens: shrink the budget, or
      // drop thinking when the lowered ceiling leaves no room (plan route rule).
      const thinking = body.thinking
      if (thinking?.type === 'enabled' && thinking.budget_tokens >= body.max_tokens) {
        if (body.max_tokens > 2048) thinking.budget_tokens = Math.max(1024, body.max_tokens - 1024)
        else delete body.thinking
      }
      try {
        response = await send(body)
      } catch (error) {
        throw transportError(error)
      }
    } else {
      throw httpError(descriptor, 400, text, response.headers)
    }
  }
  if (!response.ok) {
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    throw httpError(descriptor, response.status, text, response.headers)
  }
  if (!response.body) throw new ProviderError(`${descriptor.id} returned no body`, code.PROTOCOL)

  yield* translateAnthropicStream(response.body, {
    toOriginal: prepared.toOriginal,
    label: descriptor.id,
    routeId: descriptor.id,
    credential: credentialFingerprint(request.apiKey),
    model: request.model,
    signal: request.signal,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
    ...(request.onWriteSplit ? { onWriteSplit: request.onWriteSplit } : {})
  })
}

/**
 * The Messages API paginates its catalog; read up to five pages so a model
 * list larger than one page is still complete.
 *
 * @param {{ descriptor: any, apiKey: string, fetchImpl?: typeof fetch,
 *   signal?: AbortSignal, timeoutMs?: number }} request
 * @returns {Promise<{ source: 'live'|'static', models: any[] }>}
 */
export async function listModels(request) {
  const descriptor = request.descriptor
  const fetchImpl = request.fetchImpl || fetch
  /** @type {any[]} */
  const models = []
  /** @type {string|undefined} */
  let after
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const url = new URL(`${descriptor.baseUrl}/models`)
    url.searchParams.set('limit', '1000')
    if (after) url.searchParams.set('after_id', after)
    let response
    try {
      response = await fetchWithTimeout(fetchImpl, url.toString(), {
        headers: {
          ...descriptor.headers,
          ...authHeaders(descriptor, request.apiKey),
          'anthropic-version': VERSION,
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
    for (const row of Array.isArray(data?.data) ? data.data : []) {
      const entry = catalogEntry(row, { anthropic: true })
      if (entry) models.push(entry)
    }
    if (!data?.has_more || !data?.last_id) break
    after = String(data.last_id)
  }
  if (models.length === 0) {
    const fallback = staticFallback(descriptor)
    if (fallback) return fallback
  }
  return { source: 'live', models }
}
