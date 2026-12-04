/**
 * Encode hub stream chunks back into the two client wire formats.
 *
 * The hub already produced the final, continuation-aware answer: its chunks
 * are one merged answer even when a provider stream was cut and another member
 * went on. The encoders here only translate; they never re-run or re-order the
 * answer, and an error after the first byte becomes the wire format's own error
 * event instead of a truncated frame.
 */

import { randomUUID } from 'node:crypto'

/** @param {string} event @param {any} data */
export function sseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** @param {any} data */
export function sseData(data) {
  return `data: ${JSON.stringify(data)}\n\n`
}

export const SSE_DONE = 'data: [DONE]\n\n'

/** @param {any} chunk */
function chunkIndex(chunk, fallback) {
  return Number.isInteger(chunk?.index) ? chunk.index : fallback
}

/**
 * Anthropic `stop_reason` from a hub finish kind.
 * @param {string} kind
 * @returns {string}
 */
export function anthropicStopReason(kind) {
  if (kind === 'tool-calls') return 'tool_use'
  if (kind === 'max-tokens') return 'max_tokens'
  return 'end_turn'
}

/**
 * OpenAI `finish_reason` from a hub finish kind.
 * @param {string} kind
 * @returns {string}
 */
export function openaiFinishReason(kind) {
  if (kind === 'tool-calls') return 'tool_calls'
  if (kind === 'max-tokens') return 'length'
  return 'stop'
}

/**
 * The Anthropic failure type of a hub failure.
 * @param {any} failure
 * @returns {string}
 */
export function anthropicErrorType(failure) {
  const code = String(failure?.code || '')
  if (code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'NO_CREDENTIAL') return 'authentication_error'
  if (code === 'RATE_LIMIT' || code === 'QUOTA') return 'rate_limit_error'
  if (code === 'UNSUPPORTED' || code === 'MALFORMED_REQUEST' || code === 'MALFORMED_RESPONSE') return 'invalid_request_error'
  if (code === 'NO_ADAPTER' || failure?.status === 404) return 'not_found_error'
  if (failure?.overload === true) return 'overloaded_error'
  return 'api_error'
}

/**
 * The OpenAI failure type of a hub failure.
 * @param {any} failure
 * @returns {string}
 */
export function openaiErrorType(failure) {
  const code = String(failure?.code || '')
  if (code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'NO_CREDENTIAL') return 'authentication_error'
  if (code === 'RATE_LIMIT' || code === 'QUOTA') return 'rate_limit_error'
  if (code === 'UNSUPPORTED' || code === 'MALFORMED_REQUEST' || code === 'MALFORMED_RESPONSE') return 'invalid_request_error'
  if (code === 'NO_ADAPTER' || failure?.status === 404) return 'not_found_error'
  return 'server_error'
}

/**
 * @param {any} usage
 * @returns {{ input: number, output: number, read: number, write: number }}
 */
export function usageNumbers(usage) {
  return {
    input: Number.isFinite(usage?.inputTokens) ? usage.inputTokens : 0,
    output: Number.isFinite(usage?.outputTokens) ? usage.outputTokens : 0,
    read: Number.isFinite(usage?.cacheReadTokens) ? usage.cacheReadTokens : 0,
    write: Number.isFinite(usage?.cacheWriteTokens) ? usage.cacheWriteTokens : 0
  }
}

/**
 * @param {any} usage
 */
export function anthropicUsage(usage) {
  const numbers = usageNumbers(usage)
  return {
    input_tokens: numbers.input,
    output_tokens: numbers.output,
    ...(numbers.read > 0 ? { cache_read_input_tokens: numbers.read } : {}),
    ...(numbers.write > 0 ? { cache_creation_input_tokens: numbers.write } : {})
  }
}

/**
 * @param {any} usage
 */
export function openaiUsage(usage) {
  const numbers = usageNumbers(usage)
  const prompt = numbers.input + numbers.read + numbers.write
  return {
    prompt_tokens: prompt,
    completion_tokens: numbers.output,
    total_tokens: prompt + numbers.output,
    ...(numbers.read > 0 ? { prompt_tokens_details: { cached_tokens: numbers.read } } : {})
  }
}

/**
 * A streaming Anthropic Messages encoder. `start()` opens `message_start`,
 * `chunk()` translates block chunks, `end()` closes the message. A finish error
 * or a thrown failure goes through `error()` as an `error` event.
 */
export class AnthropicStreamEncoder {
  /** @param {{ model: string, id?: string }} options */
  constructor(options) {
    this.model = options.model
    this.id = options.id || `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`
    this.usage = undefined
    this.stopReason = 'end_turn'
    this.ended = false
    /** @type {Map<number|string, { pending: boolean, sentArguments: boolean, closed: boolean, id?: string, name?: string }>} */
    this.tools = new Map()
    this.counter = 0
    /**
     * Wire blocks by hub index. Anthropic blocks run one at a time with indices
     * counted from 0, while a hub member may interleave its blocks (an
     * OpenAI-style member opens text before its reasoning ends and ends both at
     * the finish), so the encoder numbers the wire blocks itself.
     * @type {Map<number|string, { out: number, closed: boolean }>}
     */
    this.blocks = new Map()
    /** @type {{ out: number, closed: boolean } | undefined} */
    this.open = undefined
    this.next = 0
  }

  /** @param {string[]} frames */
  closeOpen(frames) {
    const open = this.open
    if (!open) return
    this.open = undefined
    open.closed = true
    frames.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: open.out }))
  }

  /**
   * The open wire block of hub block `key`; a block that is closed or was
   * never started opens a new wire block after closing the current one.
   * @param {number|string} key
   * @param {any} contentBlock
   * @param {string[]} frames
   */
  ensure(key, contentBlock, frames) {
    const known = this.blocks.get(key)
    if (known && !known.closed && this.open === known) return known
    this.closeOpen(frames)
    const block = { out: this.next++, closed: false }
    this.blocks.set(key, block)
    this.open = block
    frames.push(sseEvent('content_block_start', { type: 'content_block_start', index: block.out, content_block: contentBlock }))
    return block
  }

  start() {
    if (this.ended) return []
    return [sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    })]
  }

  /** @param {any} chunk @returns {string[]} */
  chunk(chunk) {
    if (this.ended || !chunk || typeof chunk !== 'object') return []
    if (chunk.type === 'usage') {
      this.usage = chunk.usage
      return []
    }
    if (chunk.type === 'finish') {
      if (chunk.reason?.kind === 'error') return this.error(chunk.reason.failure || {})
      this.stopReason = anthropicStopReason(chunk.reason?.kind)
      return this.closeMessage()
    }
    const key = chunkIndex(chunk, this.counter++)
    /** @type {string[]} */
    const frames = []
    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'tool-call') {
        // A tool's wire block opens with its first delta, which carries id and name.
        this.tools.set(key, { pending: true, sentArguments: false, closed: false })
        return frames
      }
      this.ensure(key, chunk.blockType === 'reasoning' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' }, frames)
      return frames
    }
    if (chunk.type === 'text-delta' && chunk.text) {
      const block = this.ensure(key, { type: 'text', text: '' }, frames)
      frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: block.out, delta: { type: 'text_delta', text: String(chunk.text) } }))
      return frames
    }
    if (chunk.type === 'reasoning-delta' && chunk.text) {
      const block = this.ensure(key, { type: 'thinking', thinking: '' }, frames)
      frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: block.out, delta: { type: 'thinking_delta', thinking: String(chunk.text) } }))
      return frames
    }
    if (chunk.type === 'tool-call-delta') {
      const tool = this.tools.get(key) || { pending: true, sentArguments: false, closed: false }
      this.tools.set(key, tool)
      if (tool.closed) return frames
      if (tool.pending) {
        tool.pending = false
        tool.id = String(chunk.id || `toolu_${this.next}`)
        tool.name = String(chunk.name || '')
        this.ensure(key, { type: 'tool_use', id: tool.id, name: tool.name, input: {} }, frames)
      }
      const block = this.blocks.get(key)
      // Argument text only streams while its block is the open one; a call cut
      // apart by another block gets its whole arguments at the block end.
      if (chunk.argumentsDelta && block && this.open === block) {
        tool.sentArguments = true
        frames.push(sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: block.out,
          delta: { type: 'input_json_delta', partial_json: String(chunk.argumentsDelta) }
        }))
      }
      return frames
    }
    if (chunk.type === 'block-end') {
      const tool = this.tools.get(key)
      if (tool) {
        this.tools.delete(key)
        if (tool.closed) return frames
        tool.closed = true
        const known = this.blocks.get(key)
        if (tool.pending || !known || known.closed) {
          // Never opened, or another block closed it before its arguments
          // were whole: send the call as one block with the final arguments.
          if (known && known.closed && tool.sentArguments) return frames
          this.blocks.delete(key)
          tool.sentArguments = false
        }
        const block = this.ensure(key, {
          type: 'tool_use',
          id: String(tool.id || chunk.block?.id || `toolu_${this.next}`),
          name: String(tool.name || chunk.block?.name || ''),
          input: {}
        }, frames)
        // The deltas already carried the JSON; only a call that arrived without
        // deltas needs the whole arguments string here.
        if (!tool.sentArguments && typeof chunk.block?.arguments === 'string' && chunk.block.arguments) {
          frames.push(sseEvent('content_block_delta', {
            type: 'content_block_delta',
            index: block.out,
            delta: { type: 'input_json_delta', partial_json: chunk.block.arguments }
          }))
        }
        this.closeOpen(frames)
        return frames
      }
      const block = this.blocks.get(key)
      if (!block || block.closed || this.open !== block) return frames
      if (chunk.block?.type === 'reasoning' && typeof chunk.block.signature === 'string' && chunk.block.signature) {
        frames.push(sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: block.out,
          delta: { type: 'signature_delta', signature: chunk.block.signature }
        }))
      }
      this.closeOpen(frames)
      return frames
    }
    return []
  }

  closeMessage() {
    if (this.ended) return []
    /** @type {string[]} */
    const frames = []
    this.closeOpen(frames)
    this.ended = true
    return [
      ...frames,
      sseEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: this.stopReason, stop_sequence: null },
        usage: anthropicUsage(this.usage)
      }),
      sseEvent('message_stop', { type: 'message_stop' })
    ]
  }

  end() {
    return this.closeMessage()
  }

  /** @param {any} failure */
  error(failure) {
    if (this.ended) return []
    this.ended = true
    return [sseEvent('error', {
      type: 'error',
      error: {
        type: anthropicErrorType(failure),
        message: String(failure?.message || 'upstream failure')
      }
    })]
  }
}

/**
 * A streaming OpenAI chat-completions encoder.
 */
export class ChatStreamEncoder {
  /** @param {{ model: string, id?: string, created?: number, includeUsage?: boolean }} options */
  constructor(options) {
    this.model = options.model
    this.id = options.id || `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
    this.created = Number.isFinite(options.created) ? options.created : Math.floor(Date.now() / 1000)
    this.includeUsage = options.includeUsage === true
    this.usage = undefined
    this.finishReason = 'stop'
    this.ended = false
    /** @type {Map<number|string, { index: number, started: boolean, sentArguments: boolean }>} */
    this.tools = new Map()
    this.nextTool = 0
    this.counter = 0
  }

  /** @param {any} delta @param {any} [extra] */
  frame(delta, extra = {}) {
    return sseData({
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: null, ...extra }]
    })
  }

  start() {
    return this.ended ? [] : [this.frame({ role: 'assistant' })]
  }

  /** @param {any} chunk @returns {string[]} */
  chunk(chunk) {
    if (this.ended || !chunk || typeof chunk !== 'object') return []
    if (chunk.type === 'usage') {
      this.usage = chunk.usage
      return []
    }
    if (chunk.type === 'finish') {
      if (chunk.reason?.kind === 'error') return this.error(chunk.reason.failure || {})
      this.finishReason = openaiFinishReason(chunk.reason?.kind)
      return this.closeMessage()
    }
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      const key = chunk.index ?? this.counter++
      if (!this.tools.has(key)) this.tools.set(key, { index: this.nextTool++, started: false, sentArguments: false })
      return []
    }
    if (chunk.type === 'text-delta' && chunk.text) return [this.frame({ content: String(chunk.text) })]
    if (chunk.type === 'reasoning-delta' && chunk.text) return [this.frame({ reasoning_content: String(chunk.text) })]
    if (chunk.type === 'tool-call-delta') {
      const key = chunk.index ?? this.counter++
      let tool = this.tools.get(key)
      if (!tool) {
        tool = { index: this.nextTool, started: false, sentArguments: false }
        this.nextTool += 1
        this.tools.set(key, tool)
      }
      if (chunk.argumentsDelta) tool.sentArguments = true
      if (!tool.started) {
        tool.started = true
        return [this.frame({
          tool_calls: [{
            index: tool.index,
            id: String(chunk.id || `call_${tool.index}`),
            type: 'function',
            function: { name: String(chunk.name || ''), arguments: String(chunk.argumentsDelta || '') }
          }]
        })]
      }
      if (!chunk.argumentsDelta) return []
      return [this.frame({ tool_calls: [{ index: tool.index, function: { arguments: String(chunk.argumentsDelta) } }] })]
    }
    if (chunk.type === 'block-end') {
      const key = chunk.index ?? this.counter
      const tool = this.tools.get(key)
      if (tool && !tool.started) {
        tool.started = true
        return [this.frame({
          tool_calls: [{
            index: tool.index,
            id: String(chunk.block?.id || `call_${tool.index}`),
            type: 'function',
            function: { name: String(chunk.block?.name || ''), arguments: String(chunk.block?.arguments || '{}') }
          }]
        })]
      }
      // The hub opens every call with an empty delta, so a call without
      // argument text (a no-argument function) gets its JSON only here.
      if (tool && !tool.sentArguments) {
        tool.sentArguments = true
        return [this.frame({ tool_calls: [{ index: tool.index, function: { arguments: String(chunk.block?.arguments || '{}') } }] })]
      }
      return []
    }
    return []
  }

  closeMessage() {
    if (this.ended) return []
    this.ended = true
    const frames = [sseData({
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta: {}, finish_reason: this.finishReason }]
    })]
    if (this.includeUsage) {
      frames.push(sseData({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: openaiUsage(this.usage) }))
    }
    frames.push(SSE_DONE)
    return frames
  }

  end() {
    return this.closeMessage()
  }

  /** @param {any} failure */
  error(failure) {
    if (this.ended) return []
    this.ended = true
    return [
      sseData({
        error: {
          message: String(failure?.message || 'upstream failure'),
          type: openaiErrorType(failure),
          code: String(failure?.code || 'server_error')
        }
      }),
      SSE_DONE
    ]
  }
}

/**
 * Collect the hub chunks into ordered blocks for a non-stream answer.
 * @param {readonly any[]} chunks
 */
export function collectBlocks(chunks) {
  /** @type {{ kind: string, index: number|string, text: string, arguments: string, id: string, name: string, signature?: string }[]} */
  const blocks = []
  /** @type {Map<number|string, any>} */
  const byIndex = new Map()
  let counter = 0
  let usage
  let finish = 'stop'
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'usage') {
      usage = chunk.usage
      continue
    }
    if (chunk.type === 'finish') {
      finish = chunk.reason?.kind || 'stop'
      continue
    }
    const index = Number.isInteger(chunk.index) ? chunk.index : counter++
    if (chunk.type === 'block-start') {
      const block = {
        kind: chunk.blockType === 'reasoning' ? 'reasoning' : chunk.blockType === 'tool-call' ? 'tool-call' : 'text',
        index,
        text: '',
        arguments: '',
        id: '',
        name: ''
      }
      blocks.push(block)
      byIndex.set(index, block)
      continue
    }
    const block = byIndex.get(index)
    if (!block) continue
    if (chunk.type === 'text-delta') block.text += String(chunk.text || '')
    else if (chunk.type === 'reasoning-delta') block.text += String(chunk.text || '')
    else if (chunk.type === 'tool-call-delta') {
      block.id = String(chunk.id || block.id)
      block.name = String(chunk.name || block.name)
      block.arguments += String(chunk.argumentsDelta || '')
    } else if (chunk.type === 'block-end') {
      if (chunk.block?.id) block.id = String(chunk.block.id)
      if (chunk.block?.name) block.name = String(chunk.block.name)
      if (typeof chunk.block?.arguments === 'string' && !block.arguments) block.arguments = chunk.block.arguments
      if (typeof chunk.block?.signature === 'string') block.signature = chunk.block.signature
    }
  }
  return { blocks, usage, finish }
}

/** @param {string} argumentsText */
function toolInput(argumentsText) {
  try {
    const parsed = JSON.parse(argumentsText || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * A non-stream Anthropic Messages response assembled from the same chunks.
 * @param {readonly any[]} chunks
 * @param {{ model: string, id?: string }} options
 */
export function assembleAnthropic(chunks, options) {
  const { blocks, usage, finish } = collectBlocks(chunks)
  /** @type {any[]} */
  const content = []
  for (const block of blocks) {
    if (block.kind === 'text' && block.text) content.push({ type: 'text', text: block.text })
    else if (block.kind === 'reasoning' && block.text) {
      content.push({ type: 'thinking', thinking: block.text, ...(block.signature ? { signature: block.signature } : {}) })
    } else if (block.kind === 'tool-call') {
      content.push({ type: 'tool_use', id: block.id || `toolu_${content.length}`, name: block.name, input: toolInput(block.arguments) })
    }
  }
  return {
    id: options.id || `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: options.model,
    content,
    stop_reason: finish === 'error' ? 'end_turn' : anthropicStopReason(finish),
    stop_sequence: null,
    usage: anthropicUsage(usage)
  }
}

/**
 * A non-stream OpenAI chat-completion assembled from the same chunks.
 * @param {readonly any[]} chunks
 * @param {{ model: string, id?: string, created?: number }} options
 */
export function assembleChat(chunks, options) {
  const { blocks, usage, finish } = collectBlocks(chunks)
  const text = blocks.filter(block => block.kind === 'text').map(block => block.text).join('')
  const reasoning = blocks.filter(block => block.kind === 'reasoning').map(block => block.text).join('')
  const toolCalls = blocks.filter(block => block.kind === 'tool-call').map((block, index) => ({
    id: block.id || `call_${index}`,
    type: 'function',
    function: { name: block.name, arguments: block.arguments || '{}' }
  }))
  return {
    id: options.id || `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    object: 'chat.completion',
    created: Number.isFinite(options.created) ? options.created : Math.floor(Date.now() / 1000),
    model: options.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text || (toolCalls.length ? null : ''),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
      },
      finish_reason: openaiFinishReason(finish)
    }],
    usage: openaiUsage(usage)
  }
}
