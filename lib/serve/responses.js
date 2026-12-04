/**
 * `POST /v1/responses`: the OpenAI Responses API that Codex speaks.
 *
 * The wire has a strict streaming state machine. The encoder here owns it:
 * `response.created` and `response.in_progress` open the response, each output
 * item is added, streamed and closed in order, and `response.completed` closes
 * the response with the full object and usage. A failure after the first byte
 * is `response.failed`, never a truncated frame.
 */

import { randomUUID } from 'node:crypto'

import { collectBlocks, openaiErrorType, sseEvent, usageNumbers } from './encode.js'

/**
 * @param {string} prefix
 */
function itemId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 24)}`
}

/**
 * @param {any} usage
 */
export function responsesUsage(usage) {
  const numbers = usageNumbers(usage)
  return {
    input_tokens: numbers.input,
    input_tokens_details: { cached_tokens: numbers.read },
    output_tokens: numbers.output,
    output_tokens_details: { reasoning_tokens: Number.isFinite(usage?.reasoningTokens) ? usage.reasoningTokens : 0 }
  }
}

/**
 * @param {any} content
 * @returns {string}
 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
}

/**
 * @param {any} item
 * @returns {any[]}
 */
function decodeItem(item) {
  if (!item || typeof item !== 'object') return []
  if (item.type === 'message') {
    /** @type {any[]} */
    const blocks = []
    const parts = typeof item.content === 'string'
      ? [{ type: 'input_text', text: item.content }]
      : Array.isArray(item.content) ? item.content : []
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
        blocks.push({ type: 'text', text: part.text })
      } else if (part.type === 'input_image') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
        if (typeof url === 'string' && url) blocks.push({ type: 'image', source: { url } })
      }
    }
    if (blocks.length === 0) return []
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'system' || item.role === 'developer' ? 'system' : 'user'
    return [{ role, content: blocks }]
  }
  if (item.type === 'function_call') {
    return [{
      role: 'assistant',
      content: [{
        type: 'tool-call',
        id: String(item.call_id || item.id || ''),
        name: String(item.name || ''),
        arguments: typeof item.arguments === 'string' ? item.arguments : '{}'
      }]
    }]
  }
  if (item.type === 'function_call_output') {
    return [{
      role: 'tool',
      toolCallId: String(item.call_id || ''),
      content: [{ type: 'text', text: textOfContent(item.output) }]
    }]
  }
  if (item.type === 'reasoning') {
    // History only: the protocol modules do not replay a reasoning item.
    const text = Array.isArray(item.summary)
      ? item.summary.map(part => typeof part?.text === 'string' ? part.text : '').join('')
      : ''
    return [{ role: 'assistant', content: [{ type: 'reasoning', text }] }]
  }
  return []
}

/**
 * @param {any} value
 */
function decodeTools(value) {
  if (!Array.isArray(value)) return undefined
  const tools = value
    .filter(tool => tool && tool.type === 'function' && typeof tool.name === 'string' && tool.name)
    .map(tool => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      ...(tool.strict === true ? { strict: true } : {})
    }))
  return tools.length ? tools : undefined
}

/**
 * @param {any} choice
 */
function decodeToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined
  if (typeof choice === 'string') return { type: choice }
  if (typeof choice !== 'object') return undefined
  if (choice.type === 'function') return { type: 'tool', name: String(choice.name || '') }
  return { type: typeof choice.type === 'string' ? choice.type : 'auto' }
}

/**
 * Decode one Responses request into the hub call shape.
 * @param {any} body
 * @param {{ defaultPool: { provider: string, model: string } }} options
 */
export function decodeResponsesRequest(body, options) {
  const messages = []
  /** @type {string[]} */
  const systemParts = []
  if (typeof body?.input === 'string') {
    if (body.input) messages.push({ role: 'user', content: [{ type: 'text', text: body.input }] })
  } else if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        const text = textOfContent(item.content)
        if (text) systemParts.push(text)
        continue
      }
      messages.push(...decodeItem(item))
    }
  }
  const instructions = typeof body?.instructions === 'string' && body.instructions.trim() ? body.instructions : undefined
  return {
    protocol: 'responses',
    provider: '',
    model: '',
    requestedModel: typeof body?.model === 'string' ? body.model : '',
    // Both carry system text in a valid request; neither may drop the other.
    system: [instructions, ...systemParts].filter(Boolean).join('\n\n') || undefined,
    messages,
    tools: decodeTools(body?.tools),
    toolChoice: decodeToolChoice(body?.tool_choice),
    maxTokens: Number.isFinite(body?.max_output_tokens) && body.max_output_tokens > 0 ? Math.floor(body.max_output_tokens) : undefined,
    reasoningEffort: typeof body?.reasoning?.effort === 'string' ? body.reasoning.effort : undefined,
    stream: body?.stream === true,
    previousResponseId: typeof body?.previous_response_id === 'string' && body.previous_response_id ? body.previous_response_id : undefined,
    store: body?.store === true,
    defaultPool: options.defaultPool
  }
}

/**
 * The streaming encoder for the Responses lifecycle.
 */
export class ResponsesStreamEncoder {
  /** @param {{ model: string, id?: string, createdAt?: number }} options */
  constructor(options) {
    this.model = options.model
    this.id = options.id || itemId('resp')
    this.createdAt = Number.isFinite(options.createdAt) ? options.createdAt : Math.floor(Date.now() / 1000)
    this.sequence = 0
    this.ended = false
    this.usage = undefined
    this.items = []
    /** @type {Map<number|string, any>} */
    this.blocks = new Map()
    this.nextIndex = 0
  }

  /** @param {string} type @param {any} data */
  event(type, data) {
    return sseEvent(type, { type, sequence_number: this.sequence++, ...data })
  }

  /** @param {string} status @param {any} [error] */
  responseObject(status, error) {
    return {
      id: this.id,
      object: 'response',
      created_at: this.createdAt,
      status,
      model: this.model,
      output: status === 'completed' ? [...this.items] : [],
      error: error || null,
      incomplete_details: null,
      usage: status === 'completed' ? responsesUsage(this.usage) : null
    }
  }

  start() {
    const response = this.responseObject('in_progress')
    return [this.event('response.created', { response }), this.event('response.in_progress', { response })]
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
      return this.completed()
    }
    const key = Number.isInteger(chunk.index) ? chunk.index : this.blocks.size
    const state = this.blocks.get(key)
    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'tool-call') {
        if (!state) this.blocks.set(key, { kind: 'function', id: itemId('fc'), outputIndex: this.nextIndex++, added: false, callId: '', name: '', arguments: '' })
        return []
      }
      if (chunk.blockType === 'reasoning') {
        const item = { id: itemId('rs'), kind: 'reasoning', outputIndex: this.nextIndex++, summary: '', summaryPart: false }
        this.blocks.set(key, item)
        return [this.event('response.output_item.added', { output_index: item.outputIndex, item: { id: item.id, type: 'reasoning', summary: [] } })]
      }
      const item = { id: itemId('msg'), kind: 'message', outputIndex: this.nextIndex++, text: '', partAdded: false, itemAdded: false }
      this.blocks.set(key, item)
      return [
        this.event('response.output_item.added', {
          output_index: item.outputIndex,
          item: { id: item.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] }
        }),
        ...this.addContentPart(item)
      ]
    }
    if (chunk.type === 'text-delta' && chunk.text && state?.kind === 'message') {
      state.text += String(chunk.text)
      return [this.event('response.output_text.delta', {
        item_id: state.id,
        output_index: state.outputIndex,
        content_index: 0,
        delta: String(chunk.text)
      })]
    }
    if (chunk.type === 'reasoning-delta' && chunk.text && state?.kind === 'reasoning') {
      const frames = []
      if (!state.summaryPart) {
        state.summaryPart = true
        frames.push(this.event('response.reasoning_summary_part.added', {
          item_id: state.id,
          output_index: state.outputIndex,
          summary_index: 0,
          part: { type: 'summary_text', text: '' }
        }))
      }
      state.summary += String(chunk.text)
      frames.push(this.event('response.reasoning_summary_text.delta', {
        item_id: state.id,
        output_index: state.outputIndex,
        summary_index: 0,
        delta: String(chunk.text)
      }))
      return frames
    }
    if (chunk.type === 'tool-call-delta') {
      let item = state
      if (!item) {
        item = { kind: 'function', id: itemId('fc'), outputIndex: this.nextIndex++, added: false, callId: '', name: '', arguments: '' }
        this.blocks.set(key, item)
      }
      const frames = []
      if (!item.added) {
        item.callId = String(chunk.id || '')
        item.name = String(chunk.name || '')
        frames.push(this.event('response.output_item.added', {
          output_index: item.outputIndex,
          item: { id: item.id, type: 'function_call', status: 'in_progress', call_id: item.callId, name: item.name, arguments: '' }
        }))
        item.added = true
      }
      if (chunk.argumentsDelta) {
        item.arguments += String(chunk.argumentsDelta)
        frames.push(this.event('response.function_call_arguments.delta', {
          item_id: item.id,
          output_index: item.outputIndex,
          delta: String(chunk.argumentsDelta)
        }))
      }
      return frames
    }
    if (chunk.type === 'block-end') {
      if (!state) return []
      if (state.kind === 'message') return this.closeMessage(state)
      if (state.kind === 'reasoning') return this.closeReasoning(state)
      return this.closeFunction(state, chunk.block)
    }
    return []
  }

  /** @param {any} item */
  addContentPart(item) {
    item.partAdded = true
    return [this.event('response.content_part.added', {
      item_id: item.id,
      output_index: item.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '' }
    })]
  }

  /** @param {any} item */
  closeMessage(item) {
    const frames = [
      this.event('response.output_text.done', { item_id: item.id, output_index: item.outputIndex, content_index: 0, text: item.text }),
      this.event('response.content_part.done', {
        item_id: item.id,
        output_index: item.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: item.text }
      })
    ]
    const completed = { id: item.id, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: item.text, annotations: [] }] }
    this.items.push(completed)
    frames.push(this.event('response.output_item.done', { output_index: item.outputIndex, item: completed }))
    return frames
  }

  /** @param {any} item */
  closeReasoning(item) {
    const frames = []
    if (item.summaryPart) {
      frames.push(this.event('response.reasoning_summary_text.done', {
        item_id: item.id,
        output_index: item.outputIndex,
        summary_index: 0,
        text: item.summary
      }))
      frames.push(this.event('response.reasoning_summary_part.done', {
        item_id: item.id,
        output_index: item.outputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: item.summary }
      }))
    }
    const summary = item.summaryPart ? [{ type: 'summary_text', text: item.summary }] : []
    const completed = { id: item.id, type: 'reasoning', summary }
    this.items.push(completed)
    frames.push(this.event('response.output_item.done', { output_index: item.outputIndex, item: completed }))
    return frames
  }

  /** @param {any} item @param {any} block */
  closeFunction(item, block) {
    const frames = []
    if (!item.added) {
      item.callId = String(block?.id || item.callId || '')
      item.name = String(block?.name || item.name || '')
      frames.push(this.event('response.output_item.added', {
        output_index: item.outputIndex,
        item: { id: item.id, type: 'function_call', status: 'in_progress', call_id: item.callId, name: item.name, arguments: '' }
      }))
      item.added = true
    }
    if (typeof block?.id === 'string' && block.id) item.callId = block.id
    if (typeof block?.name === 'string' && block.name) item.name = block.name
    if (!item.arguments && typeof block?.arguments === 'string') {
      item.arguments = block.arguments
      if (item.arguments) {
        frames.push(this.event('response.function_call_arguments.delta', { item_id: item.id, output_index: item.outputIndex, delta: item.arguments }))
      }
    }
    frames.push(this.event('response.function_call_arguments.done', { item_id: item.id, output_index: item.outputIndex, arguments: item.arguments }))
    const completed = { id: item.id, type: 'function_call', status: 'completed', call_id: item.callId, name: item.name, arguments: item.arguments }
    this.items.push(completed)
    frames.push(this.event('response.output_item.done', { output_index: item.outputIndex, item: completed }))
    return frames
  }

  completed() {
    if (this.ended) return []
    this.ended = true
    return [this.event('response.completed', { response: this.responseObject('completed') })]
  }

  end() {
    return this.completed()
  }

  /** @param {any} failure */
  error(failure) {
    if (this.ended) return []
    this.ended = true
    const error = { code: String(failure?.code || 'server_error'), message: String(failure?.message || 'upstream failure') }
    return [this.event('response.failed', { response: this.responseObject('failed', error) })]
  }
}

/**
 * The non-stream response object, assembled from the same hub chunks.
 * @param {readonly any[]} chunks
 * @param {{ model: string, id?: string, createdAt?: number }} options
 */
export function assembleResponse(chunks, options) {
  const { blocks, usage, finish } = collectBlocks(chunks)
  const items = []
  for (const block of blocks) {
    if (block.kind === 'text') {
      items.push({ id: itemId('msg'), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: block.text, annotations: [] }] })
    } else if (block.kind === 'reasoning') {
      items.push({ id: itemId('rs'), type: 'reasoning', summary: block.text ? [{ type: 'summary_text', text: block.text }] : [] })
    } else if (block.kind === 'tool-call') {
      items.push({ id: itemId('fc'), type: 'function_call', status: 'completed', call_id: block.id, name: block.name, arguments: block.arguments || '{}' })
    }
  }
  return {
    id: options.id || itemId('resp'),
    object: 'response',
    created_at: Number.isFinite(options.createdAt) ? options.createdAt : Math.floor(Date.now() / 1000),
    status: finish === 'error' ? 'failed' : 'completed',
    model: options.model,
    output: items,
    error: finish === 'error' ? { code: 'server_error', message: 'the member stream failed' } : null,
    incomplete_details: null,
    usage: responsesUsage(usage)
  }
}

/**
 * The Responses error body of a failure before the first byte.
 * @param {any} failure
 */
export function responsesErrorBody(failure) {
  return {
    error: {
      message: String(failure?.message || 'upstream failure'),
      type: openaiErrorType(failure),
      code: String(failure?.code || 'server_error')
    }
  }
}
