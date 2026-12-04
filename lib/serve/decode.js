/**
 * Decode the two inbound wire formats of `unthrottle serve` into the request
 * shape `HubAdapter.stream` expects.
 *
 * The hub's message model is the one the protocol modules already read:
 * `{ role, content: blocks }` where a block is `text`, `image`, `reasoning`,
 * `tool-call` or `tool-result`, plus `role: 'tool'` rows with a `toolCallId`.
 * Nothing here talks to a provider; the shipped protocol modules shape the
 * outbound request from this model.
 */

/**
 * @param {any} content string or block array
 * @returns {string}
 */
export function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * @param {any} block
 * @returns {boolean}
 */
function isText(block) {
  return Boolean(block && block.type === 'text' && typeof block.text === 'string')
}

/**
 * Anthropic system: a string, or text blocks joined in their original order.
 * The first block is never rewritten or dropped; `cache_control` and other
 * non-text fields are ignored because the hub's protocols only carry text.
 * @param {any} system
 * @returns {string|undefined}
 */
export function decodeSystem(system) {
  if (typeof system === 'string') return system || undefined
  if (!Array.isArray(system)) return undefined
  const text = system.map(block => isText(block) ? block.text : '').filter(Boolean).join('\n\n')
  return text || undefined
}

/**
 * @param {any} choice
 * @returns {any}
 */
function decodeToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined
  if (typeof choice === 'string') return { type: choice }
  if (typeof choice !== 'object') return undefined
  if (choice.type === 'function' && choice.function) {
    return { type: 'tool', name: String(choice.function.name || '') }
  }
  return {
    type: typeof choice.type === 'string' ? choice.type : 'auto',
    ...(typeof choice.name === 'string' ? { name: choice.name } : {})
  }
}

/**
 * @param {any} tools
 * @returns {any[]|undefined}
 */
function decodeAnthropicTools(tools) {
  if (!Array.isArray(tools)) return undefined
  const out = tools
    .filter(tool => tool && typeof tool.name === 'string' && tool.name)
    .map(tool => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: tool.input_schema && typeof tool.input_schema === 'object'
        ? tool.input_schema
        : { type: 'object', properties: {} }
    }))
  return out.length ? out : undefined
}

/**
 * @param {any} tools
 * @returns {any[]|undefined}
 */
function decodeOpenAITools(tools) {
  if (!Array.isArray(tools)) return undefined
  const out = tools
    .filter(tool => tool && tool.type === 'function' && tool.function && typeof tool.function.name === 'string' && tool.function.name)
    .map(tool => ({
      name: tool.function.name,
      description: typeof tool.function.description === 'string' ? tool.function.description : '',
      parameters: tool.function.parameters && typeof tool.function.parameters === 'object'
        ? tool.function.parameters
        : { type: 'object', properties: {} },
      ...(tool.function.strict === true ? { strict: true } : {})
    }))
  return out.length ? out : undefined
}

/**
 * One Anthropic message into hub messages. Tool results are their own `tool`
 * rows and lead the turn, which is the order the protocol modules expect.
 * @param {any} message
 * @returns {any[]}
 */
function decodeAnthropicMessage(message) {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return []
  const content = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content) ? message.content : []
  /** @type {any[]} */
  const blocks = []
  /** @type {any[]} */
  const results = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && block.source) {
      blocks.push({ type: 'image', source: block.source })
    } else if (block.type === 'tool_use') {
      blocks.push({
        type: 'tool-call',
        id: String(block.id || ''),
        name: String(block.name || ''),
        arguments: block.input && typeof block.input === 'object' ? block.input : {}
      })
    } else if (block.type === 'tool_result') {
      results.push({
        role: 'tool',
        toolCallId: String(block.tool_use_id || ''),
        content: textOf(block.content).slice(0, 1_000_000) ? [{ type: 'text', text: textOf(block.content) }] : []
      })
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      // Decoded for completeness; the shipped protocol modules do not replay a
      // thinking history block, so this does not reach the provider.
      blocks.push({ type: 'reasoning', text: typeof block.thinking === 'string' ? block.thinking : '' })
    }
  }
  if (message.role === 'user') {
    const out = results
    if (blocks.length) out.push({ role: 'user', content: blocks })
    return out
  }
  return blocks.length ? [{ role: 'assistant', content: blocks }] : []
}

/**
 * One OpenAI chat message into hub messages.
 * @param {any} message
 * @returns {any[]}
 */
function decodeOpenAIMessage(message) {
  if (!message || typeof message.role !== 'string') return []
  if (message.role === 'tool') {
    const id = String(message.tool_call_id || '')
    if (!id) return []
    return [{ role: 'tool', toolCallId: id, content: [{ type: 'text', text: textOf(message.content) }] }]
  }
  if (message.role === 'system' || message.role === 'developer') {
    // A later instruction keeps its place; the chat protocol turns it into a
    // system reminder in that turn instead of hoisting it into the prefix.
    const text = textOf(message.content)
    return text.trim() ? [{ role: 'system', content: [{ type: 'text', text }] }] : []
  }
  if (message.role !== 'user' && message.role !== 'assistant') return []
  /** @type {any[]} */
  const blocks = []
  const content = message.content
  if (typeof content === 'string') {
    if (content) blocks.push({ type: 'text', text: content })
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text' && typeof part.text === 'string') {
        blocks.push({ type: 'text', text: part.text })
      } else if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
        blocks.push({ type: 'image', source: { url: part.image_url.url } })
      }
    }
  }
  if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!call || !call.function || typeof call.function.name !== 'string') continue
      blocks.push({
        type: 'tool-call',
        id: String(call.id || ''),
        name: call.function.name,
        arguments: typeof call.function.arguments === 'string' ? call.function.arguments : '{}'
      })
    }
  }
  return blocks.length ? [{ role: message.role, content: blocks }] : []
}

/**
 * @param {any} body
 * @param {string} path
 * @param {{ defaultPool: { provider: string, model: string } }} options
 */
export function decodeAnthropicRequest(body, path, options) {
  const messages = []
  for (const message of Array.isArray(body?.messages) ? body.messages : []) messages.push(...decodeAnthropicMessage(message))
  return {
    protocol: 'anthropic',
    path,
    provider: '',
    model: '',
    requestedModel: typeof body?.model === 'string' ? body.model : '',
    system: decodeSystem(body?.system),
    messages,
    tools: decodeAnthropicTools(body?.tools),
    toolChoice: decodeToolChoice(body?.tool_choice),
    maxTokens: Number.isFinite(body?.max_tokens) && body.max_tokens > 0 ? Math.floor(body.max_tokens) : undefined,
    temperature: Number.isFinite(body?.temperature) ? body.temperature : undefined,
    stop: Array.isArray(body?.stop_sequences) ? body.stop_sequences.filter(value => typeof value === 'string' && value) : undefined,
    reasoningEffort: typeof body?.output_config?.effort === 'string'
      ? body.output_config.effort
      : typeof body?.reasoning_effort === 'string' ? body.reasoning_effort : undefined,
    metadata: body?.metadata,
    stream: body?.stream === true,
    includeUsage: false,
    defaultPool: options.defaultPool
  }
}

/**
 * @param {any} body
 * @param {string} path
 * @param {{ defaultPool: { provider: string, model: string } }} options
 */
export function decodeOpenAIRequest(body, path, options) {
  const source = Array.isArray(body?.messages) ? body.messages : []
  /** @type {string[]} */
  const systemParts = []
  let index = 0
  while (index < source.length && (source[index]?.role === 'system' || source[index]?.role === 'developer')) {
    const text = textOf(source[index].content)
    if (text.trim()) systemParts.push(text.trim())
    index += 1
  }
  const messages = []
  for (; index < source.length; index += 1) messages.push(...decodeOpenAIMessage(source[index]))
  const maxTokens = Number.isFinite(body?.max_completion_tokens) && body.max_completion_tokens > 0
    ? Math.floor(body.max_completion_tokens)
    : Number.isFinite(body?.max_tokens) && body.max_tokens > 0 ? Math.floor(body.max_tokens) : undefined
  return {
    protocol: 'openai',
    path,
    provider: '',
    model: '',
    requestedModel: typeof body?.model === 'string' ? body.model : '',
    system: systemParts.length ? systemParts.join('\n\n') : undefined,
    messages,
    tools: decodeOpenAITools(body?.tools),
    toolChoice: decodeToolChoice(body?.tool_choice),
    maxTokens,
    temperature: Number.isFinite(body?.temperature) ? body.temperature : undefined,
    stop: typeof body?.stop === 'string' ? [body.stop] : Array.isArray(body?.stop) ? body.stop.filter(value => typeof value === 'string') : undefined,
    reasoningEffort: typeof body?.reasoning_effort === 'string' ? body.reasoning_effort : undefined,
    stream: body?.stream === true,
    includeUsage: body?.stream_options?.include_usage === true,
    defaultPool: options.defaultPool
  }
}

/**
 * The route a requested model names. `provider/model` selects that route (the
 * first slash splits, so a model id with its own slash stays intact); a model
 * without a slash uses the serve default pool, which is what clients that send
 * their own model names (for example `claude-sonnet-5-5`) need.
 *
 * @param {string} requested
 * @param {{ provider: string, model: string }} defaultPool
 * @returns {{ provider: string, model: string }}
 */
export function selectRoute(requested, defaultPool) {
  if (typeof requested === 'string' && requested.includes('/')) {
    const at = requested.indexOf('/')
    const provider = requested.slice(0, at)
    const model = requested.slice(at + 1)
    if (provider && model) return { provider, model }
  }
  return { ...defaultPool }
}

/**
 * A character-based estimate, documented as an estimate. It counts the request
 * document, not tokens of any one model.
 * @param {any} body
 * @returns {number}
 */
export function estimateTokens(body) {
  const text = JSON.stringify(body ?? {})
  return Math.max(1, Math.ceil(text.length / 4))
}
