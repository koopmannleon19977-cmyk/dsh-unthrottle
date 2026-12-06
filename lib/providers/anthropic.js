import { createHash } from 'node:crypto'

import { readCapped } from '../body.js'
import { BUILD_EDITION, isPublicEdition } from '../edition.js'
import { ProviderError, classifyStatus, code, planClaimFrom, requestIdFrom, retryAfterMs, sanitizeSecrets, streamCutFailure, transportError, vendorErrorCode } from '../errors.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STREAM_IDLE_MS, fetchWithTimeout } from '../http.js'
import { readJson, sseFrames } from '../sse.js'
import { prepareTools, sanitizeToolName, toolInputObject } from '../tools.js'
import { sanitizeSurrogates } from '../unicode.js'
import { requestShape } from '../cache-breaks.js'
import { systemReminder } from '../system-reminder.js'

export const id = 'anthropic'
// The public build serves this module's API-key route only, so it does not call
// itself a plan: the route's name there is the API's.
export const displayName = isPublicEdition(BUILD_EDITION) ? 'Anthropic API' : 'Claude Pro/Max'

const API = 'https://api.anthropic.com'
const OAUTH_BETA = 'oauth-2025-04-20'
const CLAUDE_CODE_BETA = 'claude-code-20250219'
const TOOL_STREAM_BETA = 'fine-grained-tool-streaming-2025-05-14'
const INTERLEAVED_BETA = 'interleaved-thinking-2025-05-14'
const EXTENDED_CACHE_BETA = 'extended-cache-ttl-2025-04-11'
const VERSION = '2023-06-01'
const DEFAULT_MAX_TOKENS = 64000

/**
 * The OAuth route is the Claude Code endpoint; it expects the client identity
 * that issued the token. Without it the account is treated as an anonymous
 * caller and the request is refused with a rate-limit error.
 */
const CC_VERSION = process.env.DSH_ABO_CLAUDE_CLI_VERSION || '2.1.332'

/**
 * Learned per-model output ceilings discovered from 400 `max_tokens: A > B`
 * responses so follow-up turns avoid paying a redundant 400 roundtrip.
 * @type {Map<string, number>}
 */
const learnedCeilings = new Map()

/** Test hook: clear cached per-model max_tokens ceilings. */
export function resetCeilings() {
  learnedCeilings.clear()
}

/**
 * @param {{ legacyThinking?: boolean, extendedCacheTtl?: boolean, model?: string }} [options]
 */
export function clientHeaders(options = {}, edition = BUILD_EDITION) {
  // A public build has no Claude subscription route, so it sends none of the CLI betas.
  if (isPublicEdition(edition)) return {}
  // Claude 5.x streams tool input on its own; the fine-grained beta is for 4.x.
  const betas = [OAUTH_BETA, CLAUDE_CODE_BETA, ...(atLeast(modelFamily(options.model), 5, 0) ? [] : [TOOL_STREAM_BETA])]
  if (options.legacyThinking) betas.push(INTERLEAVED_BETA)
  if (options.extendedCacheTtl) betas.push(EXTENDED_CACHE_BETA)
  return {
    'user-agent': `claude-cli/${CC_VERSION} (external, cli)`,
    'x-app': 'cli',
    'anthropic-dangerous-direct-browser-access': 'true',
    'anthropic-beta': betas.join(',')
  }
}

/**
 * The OAuth route only serves turns that carry the identity of the client that
 * issued the token. Measured against the live endpoint: same token, same body,
 * same headers answer HTTP 200 with this text as the first system block and
 * HTTP 429 `rate_limit_error` without it. `?beta=true` changes nothing, and the
 * block has to be first, so it is prepended rather than appended.
 */
const IDENTITY = ""

/**
 * @param {string} access
 * @param {typeof fetch} [fetchImpl]
 * @param {{ headers?: Record<string, string>, edition?: 'private'|'public', signal?: AbortSignal }} [options]
 */
export async function listModels(access, fetchImpl = fetch, options = {}) {
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${API}/v1/models?limit=1000`, {
      headers: {
        ...options.headers,
        Authorization: `Bearer ${access}`,
        'anthropic-version': VERSION,
        ...clientHeaders({}, options.edition || BUILD_EDITION),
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
    throw new ProviderError(`anthropic model list failed with HTTP ${response.status}`, classifyStatus(response.status, body), {
      status: response.status,
      body: sanitizeSecrets(body, 500),
      retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')),
      ...(requestId ? { requestId } : {})
    })
  }
  const data = await readJson(response)
  const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
  return rows
    .map(row => (typeof row === 'string' ? { id: row } : row))
    .filter(row => typeof row?.id === 'string')
    .map(row => ({ id: row.id, name: row.display_name || row.name || row.id }))
}

/**
 * Extract our own Anthropic replay envelope from a historical assistant
 * message, ignoring state produced by other providers.
 * @param {any} message
 * @returns {{ blocks: readonly any[], prefixDigest?: string } | null}
 */
function anthropicReplayFor(message) {
  const envelope = message?.source?.replayState ?? message?.replayState
  if (!envelope || typeof envelope !== 'object') return null
  if (envelope.response?.provider !== 'anthropic') return null
  if (!Array.isArray(envelope.blocks)) return null
  const digest = envelope.response.prefixDigest
  return { blocks: envelope.blocks, ...(typeof digest === 'string' ? { prefixDigest: digest } : {}) }
}

/**
 * Whether the model accepts `role: "system"` entries inside `messages`
 * (mid-conversation system messages): Opus 4.8+, Sonnet 5.5+, Haiku 5.5+ and
 * Fable/Mythos 5+. Sonnet 5 and Opus 4.7 or older do not.
 * @param {string} model
 */
export function supportsMidConversationSystem(model) {
  const fam = modelFamily(model)
  if (!fam) return false
  if (fam.family === 'opus') return atLeast(fam, 4, 8)
  if (fam.family === 'fable' || fam.family === 'mythos') return atLeast(fam, 5, 0)
  return atLeast(fam, 5, 5)
}

/**
 * Seed of every prefix digest chain. Anthropic binds each signed thinking
 * block to the request prefix it was generated under (system, tools and every
 * earlier message) and, on the models that check it, to the account that
 * generated it: a block replayed under another account is dropped without an
 * error. A response records the digest of the wire request it answered plus the
 * account identity it was billed to, and a later request replays that turn's
 * signed thinking only while the rebuilt prefix still hashes to the same value;
 * envelopes without a digest predate the check and count as stale. Port of
 * `@deepseek-ai/dsh-llm-pi-ai/src/prefix-binding.ts` to the Anthropic wire
 * format.
 *
 * v2 adds the account identity to the digest. Envelopes written under v1 hash
 * differently by design, so the first request after the upgrade drops the
 * thinking of old turns once instead of replaying it under a possibly different
 * account. Changing what the digest covers or how it is serialized requires a
 * new seed.
 */
const PREFIX_SEED = 'dsh-abo-providers/prefix-binding/v2'

/**
 * The account a turn is billed to, as far as the caller can name it. The
 * adapter passes the grant's stable identity here (the credential record's
 * `subject`); a grant that carries none yields the empty account, which keeps
 * the digest stable instead of failing the request.
 *
 * @param {unknown} value
 */
function accountIdentity(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * @param {string} previous
 * @param {unknown} value
 */
function chainDigest(previous, value) {
  return createHash('sha256').update(previous).update('\0').update(JSON.stringify(value)).digest('hex')
}

/** @param {any} block */
function isSignedThinking(block) {
  return block.type === 'thinking' || block.type === 'redacted_thinking'
}

/** @param {any} message */
function isToolResultInput(message) {
  return message.role === 'user' && Array.isArray(message.content) && message.content.length > 0
    && message.content.every(block => block?.type === 'tool-result')
}

/**
 * The assistant message whose tool round the request continues with tool
 * results, or null. Budget thinking requires that turn to keep its thinking.
 * @param {readonly any[]} messages
 */
export function openToolRoundAssistant(messages) {
  let results = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'system' || message.role === 'developer') continue
    if (message.role === 'assistant') return results > 0 ? message : null
    if (message.role !== 'tool' && !isToolResultInput(message)) return null
    results += 1
  }
  return null
}

/** @param {any} message */
function systemTextOf(message) {
  return typeof message.content === 'string' ? message.content : textOf(message.content)
}

/**
 * @typedef {{
 *   toWire?: Map<string, string>,
 *   system?: string,
 *   nativeSystem?: boolean,
 *   edition?: 'private' | 'public',
 *   binding?: { tools: readonly any[], legacyThinking?: boolean, account?: string }
 * }} ConversationOptions
 */

/**
 * Translate harness request messages into Anthropic Messages content.
 * Preserves signed thinking/redacted_thinking blocks via `replayState`,
 * images and `is_error` inside `tool_result`, inline `tool-result` blocks,
 * and sanitized tool names. See {@link buildConversation} for the options.
 *
 * @param {readonly any[]} messages
 * @param {ConversationOptions} [options]
 */
export function toAnthropicMessages(messages, options = {}) {
  return buildConversation(messages, options).messages
}

/**
 * Build the wire `system` blocks and `messages` of one request.
 *
 * The system and developer messages before the first turn form the top-level
 * prompt, after the Claude Code identity block and `options.system`. With
 * `nativeSystem`, every later system or developer message travels as a
 * `role: "system"` entry. Anthropic accepts one only directly after a user
 * turn (tool results included) and directly before an assistant turn or the
 * end of `messages`, never between `tool_use` and its `tool_result`, so it is
 * held back and emitted right before the next assistant turn, as pi-ai does.
 * One that never reaches such a position is hoisted into the top-level system.
 * Models without native support get every later message as a
 * `<system-reminder>` text in the user turn where it arrived (behind that
 * turn's tool results), so the top-level prompt and the cached prefix stay as
 * they were.
 *
 * With `binding`, signed thinking whose recorded prefix digest no longer
 * matches is dropped, and the result carries the digest of the whole request.
 * The digest also covers `binding.account`, so thinking generated under another
 * account is treated as stale even when the wire prefix is identical.
 *
 * @param {readonly any[]} messages
 * @param {ConversationOptions} [options]
 * @returns {{ system: { type: 'text', text: string }[], messages: any[], digest?: string }}
 */
function buildConversation(messages, options = {}) {
  const list = (messages || []).filter(Boolean)
  /** @type {Set<any>} */
  const hoisted = new Set()
  for (;;) {
    const result = convertConversation(list, options, hoisted)
    if (!result.unplaced.length) return { system: result.system, messages: result.messages, digest: result.digest }
    for (const message of result.unplaced) hoisted.add(message)
  }
}

/**
 * @param {readonly any[]} list
 * @param {ConversationOptions} options
 * @param {Set<any>} hoisted later system messages forced into the top-level system
 * @returns {{ system: { type: 'text', text: string }[], messages: any[], digest?: string, unplaced: any[] }}
 */
function convertConversation(list, options, hoisted) {
  const toWire = options.toWire
  const native = options.nativeSystem === true
  const explicit = typeof options.system === 'string' && options.system.trim() ? options.system : undefined
  /** @type {Set<any>} */
  const leading = new Set()
  for (const message of list) {
    if (message.role !== 'system' && message.role !== 'developer') break
    leading.add(message)
  }
  /** @param {any} message */
  const inTopLevel = message => leading.has(message) || hoisted.has(message)

  // A public build never sends the Claude-Code identity, whatever the route gate says.
  /** @type {{ type: 'text', text: string }[]} */
  const system = isPublicEdition(options.edition || BUILD_EDITION) ? [] : [{ type: 'text', text: IDENTITY }]
  if (explicit !== undefined) system.push({ type: 'text', text: sanitizeSurrogates(explicit) })
  for (const message of list) {
    if ((message.role !== 'system' && message.role !== 'developer') || !inTopLevel(message)) continue
    const text = systemTextOf(message)
    if (text.trim()) system.push({ type: 'text', text: sanitizeSurrogates(text) })
  }

  const binding = options.binding
  const kept = binding?.legacyThinking ? openToolRoundAssistant(list) : null
  let digest = binding
    ? chainDigest(PREFIX_SEED, { account: binding.account ?? '', system, tools: binding.tools })
    : undefined
  let chained = 0
  /** @type {any[]} */
  const out = []
  /** @type {{ wire: any, source: any }[]} */
  const pending = []
  /** @type {WeakMap<object, { results: number, trailing: number }>} */
  const layout = new WeakMap()

  /**
   * Tool results lead the user message, error-result images follow them, and
   * everything else keeps its order behind both.
   * @param {any[]} blocks
   * @param {any[]} trailing
   */
  const addUser = (blocks, trailing) => {
    if (!blocks.length && !trailing.length) return
    let target = out[out.length - 1]
    if (!target || target.role !== 'user') {
      target = { role: 'user', content: [] }
      out.push(target)
    }
    let slots = layout.get(target)
    if (!slots) {
      slots = { results: 0, trailing: 0 }
      layout.set(target, slots)
    }
    for (const block of blocks) {
      if (block.type === 'tool_result') {
        target.content.splice(slots.results, 0, block)
        slots.results += 1
      } else {
        target.content.push(block)
      }
    }
    target.content.splice(slots.results + slots.trailing, 0, ...trailing)
    slots.trailing += trailing.length
  }

  /** @param {any} message */
  const addAssistant = (message) => {
    const replay = anthropicReplayFor(message)
    let blocks = blocksToAnthropic(message.content, 'assistant', replay?.blocks ?? null, toWire, [])
    const last = out[out.length - 1]
    if (last?.role === 'assistant') {
      // A second assistant message in a row merges into the first; its thinking
      // was generated under a prefix that ended with the first one.
      if (binding) blocks = blocks.filter(block => !isSignedThinking(block))
      last.content.push(...blocks)
      return
    }
    const flush = last?.role === 'user' ? pending.map(entry => entry.wire) : []
    if (binding && message !== kept && blocks.some(isSignedThinking)) {
      while (chained < out.length) digest = chainDigest(/** @type {string} */ (digest), out[chained++])
      let prefix = /** @type {string} */ (digest)
      for (const wire of flush) prefix = chainDigest(prefix, wire)
      if (replay?.prefixDigest !== prefix) blocks = blocks.filter(block => !isSignedThinking(block))
    }
    if (!blocks.length) return
    if (flush.length) {
      out.push(...flush)
      pending.length = 0
    }
    out.push({ role: 'assistant', content: blocks })
  }

  for (const message of list) {
    if (message.role === 'system' || message.role === 'developer') {
      if (inTopLevel(message)) continue
      const text = systemTextOf(message)
      if (!text.trim()) continue
      if (!native) {
        // A model without native mid-conversation system gets the update as a
        // reminder in the user turn where it arrived, the way Claude Code does.
        // Hoisting it into the top-level prompt would rewrite the cached prefix
        // and drop the replayed thinking on every change. Tool results still
        // lead that turn (addUser keeps them in front).
        addUser([{ type: 'text', text: systemReminder(sanitizeSurrogates(text).trim()) }], [])
        continue
      }
      pending.push({ wire: { role: 'system', content: [{ type: 'text', text: sanitizeSurrogates(text) }] }, source: message })
      continue
    }
    if (message.role === 'user') {
      const trailing = []
      addUser(blocksToAnthropic(message.content, 'user', null, toWire, trailing), trailing)
      continue
    }
    if (message.role === 'assistant') {
      addAssistant(message)
      continue
    }
    if (message.role === 'tool') {
      const callId = message.toolCallId || message.source?.callId || message.callId || ''
      const trailing = []
      addUser([toolResultBlock(callId, message.content, message.isError === true, trailing)], trailing)
    }
  }

  /** @type {any[]} */
  const unplaced = []
  if (pending.length) {
    if (out[out.length - 1]?.role === 'user') out.push(...pending.map(entry => entry.wire))
    else unplaced.push(...pending.map(entry => entry.source))
  }
  if (binding) while (chained < out.length) digest = chainDigest(/** @type {string} */ (digest), out[chained++])
  return { system, messages: out, digest, unplaced }
}

const ERROR_IMAGE_PLACEHOLDER = '(image attached after the tool results)'

/**
 * Build one `tool_result` block. Anthropic rejects error results that carry
 * anything but text, so the images of an error result become one placeholder
 * per run, and a caption plus the images are pushed onto `trailing` for the
 * caller to place behind every tool result of the user message.
 *
 * @param {string} callId
 * @param {any} content
 * @param {boolean} isError
 * @param {any[]} trailing
 */
function toolResultBlock(callId, content, isError, trailing) {
  const errorImages = isError ? [] : null
  /** @type {Record<string, any>} */
  const block = {
    type: 'tool_result',
    tool_use_id: callId,
    content: toolResultContent(content, errorImages)
  }
  if (isError) block.is_error = true
  if (errorImages?.length) {
    trailing.push({ type: 'text', text: `Images from the error result of tool call ${callId}:` }, ...errorImages)
  }
  return block
}

/**
 * Convert tool-result content into either a plain string or an Anthropic block
 * array when the tool returned images (e.g. screenshots). With `errorImages`
 * the images are collected there and replaced by a placeholder.
 * @param {any} content
 * @param {any[] | null} errorImages
 */
function toolResultContent(content, errorImages) {
  if (typeof content === 'string') return sanitizeSurrogates(content) || '(no output)'
  if (!Array.isArray(content)) return content ? sanitizeSurrogates(String(content)) : '(no output)'
  const blocks = []
  let hasImage = false
  let afterPlaceholder = false
  for (const item of content) {
    if (!item) continue
    if (item.type === 'text' && item.text) {
      const text = sanitizeSurrogates(item.text)
      if (text) blocks.push({ type: 'text', text })
      afterPlaceholder = false
    } else if (item.type === 'image') {
      const image = toAnthropicImage(item)
      if (!image) {
        blocks.push({ type: 'text', text: '[image attachment unavailable in this build]' })
        afterPlaceholder = false
      } else if (errorImages) {
        errorImages.push(image)
        if (!afterPlaceholder) blocks.push({ type: 'text', text: ERROR_IMAGE_PLACEHOLDER })
        afterPlaceholder = true
      } else {
        hasImage = true
        blocks.push(image)
      }
    }
  }
  if (!blocks.length) return '(no output)'
  if (!hasImage) return blocks.map(block => (block && 'text' in block && typeof block.text === 'string' ? block.text : '')).filter(Boolean).join('\n') || '(no output)'
  return blocks
}

/**
 * @param {readonly any[]} blocks
 * @param {'user'|'assistant'} role
 * @param {readonly any[] | null} replayBlocks
 * @param {Map<string, string> | undefined} toWire
 * @param {any[]} trailing receives error-result images of inline tool results
 */
function blocksToAnthropic(blocks, role, replayBlocks, toWire, trailing) {
  const out = []
  const list = Array.isArray(blocks) ? blocks : []
  const replayAligned = role === 'assistant' && Array.isArray(replayBlocks) && replayBlocks.length === list.length

  for (let index = 0; index < list.length; index += 1) {
    const block = list[index]
    if (!block) continue
    if (block.type === 'text') {
      const text = block.text ? sanitizeSurrogates(block.text) : ''
      if (text) out.push({ type: 'text', text })
    } else if (block.type === 'reasoning') {
      const meta = replayAligned ? replayBlocks[index] : null
      if (meta && meta.type === 'redacted_thinking' && typeof meta.data === 'string' && meta.data.length > 0) {
        out.push({ type: 'redacted_thinking', data: meta.data })
      } else if (meta && meta.type === 'thinking' && typeof meta.signature === 'string' && meta.signature.length > 0) {
        const thinking = typeof meta.thinking === 'string' ? meta.thinking : (block.text || '')
        out.push({ type: 'thinking', thinking: sanitizeSurrogates(thinking), signature: meta.signature })
      }
      // Unsigned or foreign thinking blocks are omitted so the API never rejects
      // a turn over an invalid signature.
    } else if (block.type === 'tool-call' && role === 'assistant') {
      const wireName = (toWire && toWire.get(block.name)) || sanitizeToolName(block.name)
      out.push({ type: 'tool_use', id: block.id, name: wireName, input: toolInputObject(block.arguments) })
    } else if (block.type === 'tool-result' && role === 'user') {
      const callId = block.toolCallId || block.callId || block.id || ''
      out.push(toolResultBlock(callId, block.content ?? block.output, block.isError === true, trailing))
    } else if (block.type === 'image') {
      const image = toAnthropicImage(block)
      if (image) out.push(image)
      else out.push({ type: 'text', text: '[image attachment unavailable in this build]' })
    } else if (block.type === 'file') {
      out.push({ type: 'text', text: '[file attachment not supported by this build]' })
    }
  }
  return out
}

/**
 * @param {any} block
 */
function toAnthropicImage(block) {
  const source = block.source || block
  if (source.type === 'base64' && source.data) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: source.media_type || source.mediaType || 'image/jpeg', data: source.data }
    }
  }
  if (typeof source.url === 'string') {
    const dataUri = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,(.+)$/.exec(source.url.trim())
    // The API accepts `source.type: 'url'` only for http(s); a data URI has to
    // travel as a base64 source block.
    if (dataUri) {
      return { type: 'image', source: { type: 'base64', media_type: dataUri[1], data: dataUri[2] } }
    }
    if (/^https?:\/\//i.test(source.url)) {
      return { type: 'image', source: { type: 'url', url: source.url } }
    }
  }
  if (typeof block.data === 'string') {
    return {
      type: 'image',
      source: { type: 'base64', media_type: block.mediaType || block.media_type || 'image/jpeg', data: block.data }
    }
  }
  return null
}

function textOf(blocks) {
  if (typeof blocks === 'string') return blocks
  return (blocks || [])
    .map(block => (block && block.type === 'text' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * @param {readonly any[] | undefined} tools
 */
export function toAnthropicTools(tools) {
  const prepared = prepareTools(tools, { stripNullable: true })
  return {
    tools: prepared.list.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters
    })),
    toOriginal: prepared.toOriginal,
    toWire: prepared.toWire
  }
}

/**
 * Anthropic answers a subscription request it bills as third-party traffic
 * with a 400 naming extra usage. Repeating it changes nothing, and it is not a
 * malformed request either, so it surfaces as a quota condition.
 */
const THIRD_PARTY_BILLING = /third-party apps now draw from|draw from (your )?extra usage/i
const RATE_LIMIT_HEADER_PREFIX = 'anthropic-ratelimit-unified-'

/**
 * Hand the plan's unified rate-limit headers of a successful response to the
 * caller. Observer failures never break the stream.
 * @param {Headers | undefined} headers
 * @param {((headers: Record<string, string>) => void) | undefined} onRateLimit
 */
function reportRateLimit(headers, onRateLimit) {
  if (typeof onRateLimit !== 'function' || typeof headers?.forEach !== 'function') return
  /** @type {Record<string, string>} */
  const found = {}
  let any = false
  headers.forEach((value, name) => {
    const key = name.toLowerCase()
    if (!key.startsWith(RATE_LIMIT_HEADER_PREFIX)) return
    found[key] = value
    any = true
  })
  if (!any) return
  try {
    onRateLimit(found)
  } catch {
    // The headers are informational; the response itself is fine.
  }
}

/**
 * Stream one Messages call as harness StreamChunk objects.
 * @param {{
 *   access: string, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number, stop?: readonly string[],
 *   reasoningEffort?: string, thinkingDisplay?: 'summarized'|'omitted',
 *   signal?: AbortSignal, fetchImpl?: typeof fetch, headers?: Record<string,string>,
 *   timeoutMs?: number, idleTimeoutMs?: number, purpose?: string, cacheTtl?: '5m'|'1h',
 *   accountId?: string,
 *   onRateLimit?: (headers: Record<string, string>) => void,
 *   onCacheReport?: (report: { model: string, shape: import('../cache-breaks.js').Shape, usage: Record<string, number>, startedAt: number, cacheTtl?: '5m'|'1h', writeSplit?: { m5: number, h1: number }, secondMarker?: boolean }) => void,
 *   secondBreakpoint?: boolean,
 *   onSecondBreakpointRejected?: (reason: string) => void,
 *   edition?: 'private'|'public'
 * }} request
 */
export async function* stream(request) {
  const fetchImpl = request.fetchImpl || fetch
  const ceiling = learnedCeilings.get(request.model) || outputCeilingFor(request.model)
  const maxTokens = Number.isFinite(request.maxTokens) && request.maxTokens > 0
    ? Math.min(request.maxTokens, ceiling)
    : ceiling
  const displayMode = request.thinkingDisplay
    || (process.env.DSH_ABO_CLAUDE_THINKING_DISPLAY === 'omitted' ? 'omitted' : 'summarized')
  const reasoning = reasoningFor(request.model, request.reasoningEffort, maxTokens, { display: displayMode })
  const legacyThinking = reasoning.thinking?.type === 'enabled'

  const { tools, toOriginal, toWire } = toAnthropicTools(request.tools)
  const conversation = buildConversation(request.messages, {
    toWire,
    edition: request.edition,
    system: request.system,
    nativeSystem: supportsMidConversationSystem(request.model),
    binding: { tools, legacyThinking, account: accountIdentity(request.accountId) }
  })
  const extendedCacheTtl = request.cacheTtl === '1h'
  const cacheControl = extendedCacheTtl ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
  const body = {
    model: request.model,
    max_tokens: maxTokens,
    stream: true,
    messages: conversation.messages
  }
  body.system = withCacheControl(conversation.system, cacheControl)
  if (tools.length) body.tools = withCacheControl(tools, cacheControl)
  // Anthropic only accepts temperature 1 while thinking is active, and the
  // adaptive generation rejects sampling parameters, so the caller's value only
  // reaches known legacy models without thinking.
  const fam = modelFamily(request.model)
  if (typeof request.temperature === 'number' && fam && !isAdaptiveModel(fam) && !reasoning.thinking) {
    body.temperature = request.temperature
  }
  if (request.stop && request.stop.length) body.stop_sequences = [...request.stop]
  if (reasoning.thinking) body.thinking = reasoning.thinking
  if (reasoning.outputConfig) body.output_config = reasoning.outputConfig
  markLastUserBlock(body.messages, cacheControl)
  // A fourth breakpoint on the previous user turn keeps a tool loop inside
  // Anthropic's 20-position lookback; the provider never accepts more than four.
  /** @type {any} */
  let secondMarker = stampSecondBreakpoint(body, cacheControl, request.secondBreakpoint === true)
  // Segment fingerprints for the cache-break report, only when someone listens.
  const shape = typeof request.onCacheReport === 'function' ? requestShape(body, { defaultEffort: apiDefaultEffortFor }) : undefined
  const startedAt = Date.now()

  const send = (payload) => fetchWithTimeout(fetchImpl, `${API}/v1/messages`, {
    method: 'POST',
    headers: {
      // Spread harness attribution headers first so non-UA headers pass through
      // while the OAuth-required `claude-cli/` User-Agent stays intact.
      ...request.headers,
      Authorization: `Bearer ${request.access}`,
      'anthropic-version': VERSION,
      ...clientHeaders({ legacyThinking, extendedCacheTtl, model: request.model }, request.edition || BUILD_EDITION),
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

  // Read any 400 body at most once and retry a bounded set of causes: a named
  // lower ceiling (`max_tokens: A > B`) and the fourth breakpoint. Each cause
  // is retried once, and the loop never sends more than three requests.
  /** @type {string | null} */
  let errorText = null
  if (response.status === 400) errorText = (await readCapped(response).catch(() => ({ text: '' }))).text
  let cacheRetried = false
  let ceilingRetried = false
  let markerRemoved = false
  let retries = 0
  while (response.status === 400 && retries < 2) {
    // The fourth breakpoint is an optimisation, never a reason to fail a turn:
    // drop it and resend once. It is switched off for the account and model
    // only once a marker-less request succeeds, so a rejected resend cannot
    // disable it for everyone.
    if (!cacheRetried && secondMarker && /cache_control/i.test(errorText || '')) {
      cacheRetried = true
      retries += 1
      delete secondMarker.cache_control
      secondMarker = undefined
      markerRemoved = true
      errorText = null
      try {
        response = await send(body)
      } catch (error) {
        throw transportError(error)
      }
      if (response.status === 400) errorText = (await readCapped(response).catch(() => ({ text: '' }))).text
      continue
    }
    const downgrade = !ceilingRetried && errorText !== null ? /max_tokens:\s*(\d+)\s*>\s*(\d+)/i.exec(errorText) : null
    if (downgrade && Number(downgrade[1]) === body.max_tokens && Number(downgrade[2]) > 0) {
      ceilingRetried = true
      retries += 1
      const lowered = Number(downgrade[2])
      learnedCeilings.set(request.model, lowered)
      body.max_tokens = lowered
      if (body.thinking?.type === 'enabled' && body.thinking.budget_tokens >= lowered) {
        if (lowered > 2048) body.thinking = { type: 'enabled', budget_tokens: Math.max(1024, lowered - 1024) }
        else delete body.thinking
      }
      errorText = null
      try {
        response = await send(body)
      } catch (error) {
        throw transportError(error)
      }
      if (response.status === 400) errorText = (await readCapped(response).catch(() => ({ text: '' }))).text
      continue
    }
    break
  }
  // Only the successful marker-less request proves the marker was the cause.
  if (markerRemoved && response.ok) {
    try {
      request.onSecondBreakpointRejected?.('rejected')
    } catch {
      // the answer is already in hand
    }
  }

  if (!response.ok) {
    const text = errorText !== null ? errorText : (await readCapped(response).catch(() => ({ text: '' }))).text
    const requestId = requestIdFrom(response.headers)
    const detail = sanitizeSecrets(text, 500)
    if (response.status === 400 && THIRD_PARTY_BILLING.test(text)) {
      throw new ProviderError(
        `anthropic billed this request as third-party traffic (extra usage), not plan usage${requestId ? ` (${requestId})` : ''}: ${sanitizeSecrets(text, 300)}`,
        code.QUOTA,
        { status: response.status, body: detail, ...(requestId ? { requestId } : {}) }
      )
    }
    const claim = planClaimFrom(response.headers)
    throw new ProviderError(
      `anthropic request failed with HTTP ${response.status}${requestId ? ` (${requestId})` : ''}`,
      classifyStatus(response.status, text),
      {
        status: response.status,
        body: detail,
        retryAfterMs: retryAfterMs(response.headers?.get?.('retry-after')),
        ...(requestId ? { requestId } : {}),
        ...(claim ? { planClaim: claim } : {})
      }
    )
  }
  if (!response.body) throw new ProviderError('anthropic returned no body', code.PROTOCOL)
  reportRateLimit(response.headers, request.onRateLimit)

  /** @type {Record<string, number>} */
  let usage = { inputTokens: 0, outputTokens: 0 }
  /** @type {{ m5: number, h1: number } | undefined} cache writes by lifetime, when the response reports them */
  let writeSplit
  let finish = { kind: 'stop' }
  let sawTerminal = false
  let sawContent = false
  let toolBlocks = 0
  /** @type {Map<number, any>} */
  const open = new Map()
  /** @type {Array<any>} aligned 1:1 with emitted block order for BlockAssembler replayState */
  const replayBlocks = []
  let hasSignedThinking = false

  try {
    for await (const frame of sseFrames(response.body, {
      signal: request.signal,
      idleTimeoutMs: request.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS
    })) {
      if (frame.data === '[DONE]') break
      let payload
      try {
        payload = JSON.parse(frame.data)
      } catch {
        throw new ProviderError('anthropic sent a malformed SSE frame', code.PROTOCOL, { body: frame.data.slice(0, 200) })
      }

      const type = payload.type || frame.event
      if (type === 'message_start') {
        usage = mergeUsage(usage, payload.message?.usage)
        writeSplit = mergeWriteSplit(writeSplit, payload.message?.usage)
        continue
      }
      if (type === 'content_block_start') {
        const block = payload.content_block || {}
        const reasoningBlock = block.type === 'thinking' || block.type === 'redacted_thinking'
        const blockType = reasoningBlock ? 'reasoning' : block.type === 'tool_use' ? 'tool-call' : 'text'
        if (block.type === 'tool_use') toolBlocks += 1
        sawContent = true
        const originalName = block.type === 'tool_use' ? String(toOriginal.get(block.name) || block.name || '') : undefined
        const callId = block.type === 'tool_use' ? String(block.id || `toolu_${payload.index}`) : undefined
        const state = {
          type: block.type,
          id: callId,
          name: originalName,
          text: typeof block.thinking === 'string' ? block.thinking : (typeof block.text === 'string' ? block.text : ''),
          json: '',
          signature: typeof block.signature === 'string' ? block.signature : '',
          data: typeof block.data === 'string' ? block.data : '',
          orderPos: replayBlocks.length
        }
        replayBlocks.push(null)
        open.set(payload.index, state)
        yield { type: 'block-start', index: payload.index, blockType }
        if (block.type === 'tool_use') {
          yield { type: 'tool-call-delta', index: payload.index, id: callId, name: originalName, argumentsDelta: '' }
        }
        continue
      }
      if (type === 'content_block_delta') {
        const delta = payload.delta || {}
        const state = open.get(payload.index)
        if (delta.type === 'text_delta' && delta.text) {
          if (state) state.text += delta.text
          yield { type: 'text-delta', index: payload.index, text: delta.text }
        } else if (delta.type === 'thinking_delta' && delta.thinking) {
          if (state) state.text += delta.thinking
          yield { type: 'reasoning-delta', index: payload.index, text: delta.thinking }
        } else if (delta.type === 'signature_delta' && delta.signature) {
          if (state) state.signature += delta.signature
        } else if (delta.type === 'input_json_delta' && delta.partial_json) {
          if (state) state.json += delta.partial_json
          yield { type: 'tool-call-delta', index: payload.index, id: String(state?.id || `toolu_${payload.index}`), argumentsDelta: delta.partial_json }
        }
        continue
      }
      if (type === 'content_block_stop') {
        const state = open.get(payload.index) || {}
        open.delete(payload.index)
        if (state.type === 'thinking' && state.signature) {
          replayBlocks[state.orderPos] = { type: 'thinking', thinking: state.text || '', signature: state.signature }
          hasSignedThinking = true
        } else if (state.type === 'redacted_thinking' && state.data) {
          replayBlocks[state.orderPos] = { type: 'redacted_thinking', data: state.data }
          hasSignedThinking = true
        }
        yield { type: 'block-end', index: payload.index, block: closeBlock(state) }
        continue
      }
      if (type === 'message_delta') {
        usage = mergeUsage(usage, payload.usage)
        writeSplit = mergeWriteSplit(writeSplit, payload.usage)
        sawTerminal = true
        const reason = payload.delta?.stop_reason
        finish = reason === 'tool_use' ? { kind: 'tool-calls' } : reason === 'max_tokens' ? { kind: 'max-tokens' } : reason === 'refusal' ? { kind: 'error', failure: { code: 'REFUSAL', message: 'model refused the request' } } : { kind: 'stop' }
        continue
      }
      if (type === 'message_stop') {
        sawTerminal = true
        continue
      }
      if (type === 'error') {
        // The vendor type is the only classification an in-stream error carries
        // (there is no status), so it is mapped onto the stable code here, at the
        // source, where every later consumer sees the same value.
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
    throw transportError(error)
  }

  if (!sawTerminal && !sawContent) {
    throw new ProviderError('anthropic returned an empty stream', code.EMPTY_RESPONSE)
  }
  if (!sawTerminal && sawContent) {
    finish = { kind: 'error', failure: streamCutFailure('message_delta') }
  }
  if (finish.kind === 'stop' && toolBlocks > 0) finish = { kind: 'tool-calls' }

  if (shape && typeof request.onCacheReport === 'function') {
    try {
      request.onCacheReport({ model: request.model, shape, usage, startedAt, ...(request.cacheTtl ? { cacheTtl: request.cacheTtl } : {}), ...(writeSplit ? { writeSplit } : {}), ...(secondMarker ? { secondMarker: true } : {}) })
    } catch {
      // a diagnostic, never part of the answer
    }
  }
  yield { type: 'usage', usage }
  const replayState = hasSignedThinking
    ? { response: { provider: 'anthropic', model: request.model, prefixDigest: conversation.digest }, blocks: replayBlocks }
    : undefined
  yield { type: 'finish', reason: finish, ...(replayState ? { replayState } : {}) }
}

/**
 * Merge Anthropic `message_start` and `message_delta` usage snapshots without
 * dropping previously captured cache or thinking counters.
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
  if (typeof thinkingTokens === 'number' && thinkingTokens > 0) {
    next.reasoningTokens = thinkingTokens
  }
  return next
}

/**
 * The cache writes of a response split by lifetime, from `usage.cache_creation`.
 * Undefined when the response does not report it, so an older API shape never
 * reads as "no 1-hour writes". The harness usage chunk stays as it was: the
 * split only travels in the cache report.
 * @param {any} raw
 * @returns {{ m5: number, h1: number } | undefined}
 */
export function cacheWriteSplit(raw) {
  const split = raw && typeof raw === 'object' ? raw.cache_creation : undefined
  if (!split || typeof split !== 'object') return undefined
  const m5 = split.ephemeral_5m_input_tokens
  const h1 = split.ephemeral_1h_input_tokens
  if (typeof m5 !== 'number' && typeof h1 !== 'number') return undefined
  const count = (/** @type {unknown} */ value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  return { m5: count(m5), h1: count(h1) }
}

/**
 * Fold the split of one usage snapshot into the one seen so far. Snapshots
 * repeat cumulative numbers, so each lifetime keeps its largest value: a later
 * delta that omits a field or reports zeros never erases what the start said.
 * @param {{ m5: number, h1: number } | undefined} current
 * @param {any} raw
 * @returns {{ m5: number, h1: number } | undefined}
 */
export function mergeWriteSplit(current, raw) {
  const next = cacheWriteSplit(raw)
  if (!next) return current
  if (!current) return next
  return { m5: Math.max(current.m5, next.m5), h1: Math.max(current.h1, next.h1) }
}

/**
 * @param {any} state
 */
function closeBlock(state) {
  if (state.type === 'tool_use') {
    return { type: 'tool-call', id: state.id || '', name: state.name || '', arguments: state.json || '{}' }
  }
  if (state.type === 'thinking' || state.type === 'redacted_thinking') {
    return { type: 'reasoning', text: state.text || '' }
  }
  return { type: 'text', text: state.text || '' }
}

/**
 * Anthropic has two reasoning generations:
 * - Adaptive models (Claude 5.x across Opus/Sonnet/Haiku/Fable/Mythos, plus Opus/Sonnet 4.6+):
 *   take `thinking: { type: 'adaptive', display }` and steer depth with
 *   `output_config.effort`. Verified live on 2026-11-27 across opus-5-5,
 *   sonnet-5-5, haiku-5-5 and fable-5-2.
 * - Legacy 4.5 / 4.x / 3.7 models: take `thinking: { type: 'enabled', budget_tokens }`.
 *   `haiku-4-5` does not accept `output_config.effort`.
 * Mythos is the same model as Fable behind Anthropic's verification programs
 * (models overview, checked 2026-12-03), so it follows Fable everywhere.
 *
 * @param {string} model
 */
export function modelFamily(model) {
  const id = String(model || '').toLowerCase()
  // Cap major/minor to 1-2 digits so 8-digit date stamps (`claude-sonnet-4-20250514`)
  // are never mistaken for a minor version number.
  const named = /^claude-(opus|sonnet|haiku|fable|mythos)(?:-(\d{1,2})(?!\d))?(?:-(\d{1,2})(?!\d))?/.exec(id)
  if (named) {
    return { family: named[1], major: named[2] ? Number(named[2]) : null, minor: named[3] ? Number(named[3]) : null }
  }
  const dated = /^claude-(\d{1,2})[.-](\d{1,2})-(opus|sonnet|haiku|fable|mythos)/.exec(id)
  if (dated) return { family: dated[3], major: Number(dated[1]), minor: Number(dated[2]) }
  return null
}

/**
 * @param {{ family: string, major: number|null, minor: number|null } | null} fam
 * @param {number} wantMajor
 * @param {number} wantMinor
 */
function atLeast(fam, wantMajor, wantMinor) {
  if (!fam || fam.major === null) return false
  if (fam.major > wantMajor) return true
  if (fam.major < wantMajor) return false
  return (fam.minor ?? 0) >= wantMinor
}

/** Claude 5.x output ceiling (models overview, checked 2026-11-28). */
const CLAUDE_5_MAX_TOKENS = 128000

/**
 * The largest `max_tokens` a model is asked for before a 400 teaches a lower one:
 * 128K on Claude 5.x, 64K on every older model.
 * @param {string} model
 */
export function outputCeilingFor(model) {
  return atLeast(modelFamily(model), 5, 0) ? CLAUDE_5_MAX_TOKENS : DEFAULT_MAX_TOKENS
}

/**
 * Whether this model belongs to the adaptive-thinking generation (5.x across
 * all families, or Opus/Sonnet 4.6+).
 * @param {{ family: string, major: number|null, minor: number|null } | null} fam
 */
export function isAdaptiveModel(fam) {
  if (!fam) return false
  if (atLeast(fam, 5, 0)) return true
  return (fam.family === 'opus' || fam.family === 'sonnet') && atLeast(fam, 4, 6)
}

/**
 * The efforts a model actually accepts, in ascending depth. An empty list means
 * the model carries no selectable reasoning effort.
 *
 * @param {string} model
 * @returns {string[]}
 */
export function effortsFor(model) {
  const fam = modelFamily(model)
  if (!fam) return []
  // Claude 5.x (Opus, Sonnet, Haiku, Fable, Mythos) all support adaptive thinking and
  // all five effort levels (verified live 2026-11-27).
  if (atLeast(fam, 5, 0)) {
    return ['low', 'medium', 'high', 'xhigh', 'max']
  }
  if (fam.family === 'haiku' || fam.family === 'fable' || fam.family === 'mythos') return []
  if (atLeast(fam, 4, 6)) {
    // Opus and Sonnet 4.6 take max; xhigh starts at Opus 4.7 (effort docs, checked 2026-12-03).
    const efforts = ['low', 'medium', 'high']
    if (fam.family === 'opus' && atLeast(fam, 4, 7)) efforts.push('xhigh')
    efforts.push('max')
    return efforts
  }
  // Legacy extended thinking (Opus 4.5/4.x, Sonnet 4.5/4.x/3.7)
  if ((fam.family === 'opus' && atLeast(fam, 4, 0)) || (fam.family === 'sonnet' && atLeast(fam, 3, 7))) {
    return ['low', 'medium', 'high']
  }
  return []
}

/**
 * Default reasoning effort for a Claude model when the caller does not pick one:
 * the API default Anthropic documents for it (apiDefaultEffortFor), so the
 * catalog and the API agree on what "default" means. Models without a
 * documented default (Opus before 4.5, Sonnet before 4.6, Haiku before 5.5)
 * start at medium on purpose: the conservative choice for a model whose
 * default nobody published.
 * @param {string} model
 * @returns {string|undefined}
 */
export function defaultEffortFor(model) {
  const efforts = effortsFor(model)
  if (!efforts.length) return undefined
  return apiDefaultEffortFor(model) ?? 'medium'
}

/**
 * The API default reasoning effort Anthropic documents for a model. The
 * cache-break report reads an omitted `output_config.effort` as this value,
 * and defaultEffortFor offers it as the catalog default. Documented
 * (platform.claude.com/docs/en/build-with-claude/effort, checked 2026-12-03):
 * medium for Opus and Haiku from 5.5, high on every other model that supports
 * effort (Opus 4.5 to 5.x, Sonnet from 4.6, Fable and Mythos 5.x). A model without a
 * documented default (Opus before 4.5, older Sonnet, Haiku before 5.5) stays
 * undefined, so an omitted effort is compared to nothing instead of an
 * invented value.
 * @param {string} model
 * @returns {string|undefined}
 */
export function apiDefaultEffortFor(model) {
  const fam = modelFamily(model)
  if (!fam || effortsFor(model).length === 0) return undefined
  if ((fam.family === 'opus' || fam.family === 'haiku') && atLeast(fam, 5, 5)) return 'medium'
  if (fam.family === 'opus' && atLeast(fam, 4, 5)) return 'high'
  if (fam.family === 'fable' || fam.family === 'mythos') return 'high'
  if (fam.family === 'sonnet' && atLeast(fam, 4, 6)) return 'high'
  return undefined
}

/**
 * @param {string|undefined} effort
 * @param {string[]} allowed
 */
function clampEffort(effort, allowed) {
  if (!allowed.length) return null
  if (!effort || effort === 'off') return null
  const wanted = String(effort).toLowerCase()
  if (allowed.includes(wanted)) return wanted
  const order = ['low', 'medium', 'high', 'xhigh', 'max']
  const wantedIndex = order.indexOf(wanted)
  if (wantedIndex < 0) return null
  for (let index = wantedIndex; index >= 0; index -= 1) {
    if (allowed.includes(order[index])) return order[index]
  }
  return allowed[allowed.length - 1]
}

/**
 * @param {string} model
 * @param {string|undefined} effort
 * @param {number} maxTokens
 * @param {{ display?: 'summarized'|'omitted' }} [options]
 * @returns {{ thinking?: Record<string, any>, outputConfig?: Record<string, any> }}
 */
export function reasoningFor(model, effort, maxTokens, options = {}) {
  const fam = modelFamily(model)
  if (!fam) return {}
  const allowed = effortsFor(model)
  const level = clampEffort(effort, allowed)

  if (isAdaptiveModel(fam)) {
    const thinking = options.display === 'omitted'
      ? { type: 'adaptive', display: 'omitted' }
      : options.display === 'summarized'
        ? { type: 'adaptive', display: 'summarized' }
        : { type: 'adaptive' }
    return {
      thinking,
      ...(level ? { outputConfig: { effort: level } } : {})
    }
  }
  if (!level || !Number.isFinite(maxTokens) || maxTokens <= 2048) return {}
  const fraction = level === 'max' ? 0.6 : level === 'high' ? 0.4 : level === 'medium' ? 0.25 : 0.15
  const budget = Math.max(1024, Math.min(Math.floor(maxTokens * fraction), maxTokens - 1024))
  if (budget >= maxTokens) return {}
  return { thinking: { type: 'enabled', budget_tokens: budget } }
}

/**
 * Prompt caching: marking the last non-empty cacheable block makes the whole
 * prefix up to it cacheable. Three breakpoints stay under Anthropic's limit of
 * four (system, tools, last user/system turn); a fourth goes on the previous
 * user turn for tool loops (see markSecondBreakpoint).
 *
 * @param {readonly any[]} blocks
 * @param {Record<string, string>} [cacheControl]
 */
export function withCacheControl(blocks, cacheControl = { type: 'ephemeral' }) {
  if (!Array.isArray(blocks) || blocks.length === 0) return blocks
  let target = -1
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (!block) continue
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text.trim().length > 0) {
        target = index
        break
      }
      continue
    }
    target = index
    break
  }
  if (target < 0) return blocks
  return blocks.map((block, index) => (index === target ? { ...block, cache_control: cacheControl } : block))
}

/**
 * The index of the last cacheable block of one message: a non-empty `text`,
 * a `tool_result` or an `image`.
 * @param {any} message
 */
function lastCacheableBlock(message) {
  if (!message || (message.role !== 'user' && message.role !== 'system')) return -1
  if (!Array.isArray(message.content) || message.content.length === 0) return -1
  for (let index = message.content.length - 1; index >= 0; index -= 1) {
    const block = message.content[index]
    if (!block) continue
    if (block.type === 'text' && (typeof block.text !== 'string' || block.text.trim().length === 0)) continue
    if (block.type === 'text' || block.type === 'tool_result' || block.type === 'image') return index
  }
  return -1
}

/**
 * The last message markLastUserBlock would mark, or -1.
 * @param {any[]} messages
 */
function lastMarkerIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (lastCacheableBlock(messages[index]) >= 0) return index
  }
  return -1
}

/**
 * Stamp `cache_control` on the last cacheable block of the trailing user or
 * mid-conversation system turn (supporting `tool_result`, `image`, and
 * non-empty `text` blocks so multi-step agent tool loops keep hitting the
 * prompt cache).
 *
 * @param {any[]} messages
 * @param {Record<string, string>} [cacheControl]
 */
export function markLastUserBlock(messages, cacheControl = { type: 'ephemeral' }) {
  const index = lastMarkerIndex(messages)
  if (index < 0) return messages
  const block = messages[index].content[lastCacheableBlock(messages[index])]
  if (block && typeof block === 'object') block.cache_control = cacheControl
  return messages
}

/**
 * The fourth breakpoint: the last cacheable block of the nearest user/system
 * turn before the last assistant turn that precedes the trailing user message,
 * i.e. where the previous request of a tool loop put its marker. Anthropic's
 * automatic prefix check reaches about 20 content blocks back from a marker; a
 * second marker 20 blocks earlier keeps the next tool result a hit.
 *
 * Returns the marked block so a rejected request can remove it again, or
 * undefined when there is no earlier turn, the next candidate is the message
 * markLastUserBlock just marked, or nothing cacheable is left.
 *
 * @param {any[]} messages
 * @param {Record<string, string>} [cacheControl]
 */
export function markSecondBreakpoint(messages, cacheControl = { type: 'ephemeral' }) {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const marker = lastMarkerIndex(messages)
  if (marker < 0) return undefined
  let trailingUser = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      trailingUser = index
      break
    }
  }
  if (trailingUser < 0) return undefined
  let assistant = -1
  for (let index = trailingUser - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      assistant = index
      break
    }
  }
  if (assistant < 0) return undefined
  for (let index = assistant - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || (message.role !== 'user' && message.role !== 'system')) continue
    const blockIndex = lastCacheableBlock(message)
    if (blockIndex < 0) continue
    // A whitespace-only trailing user turn makes markLastUserBlock mark an
    // earlier message; never stamp a second marker on that same message.
    if (index === marker) return undefined
    const block = message.content[blockIndex]
    if (!block || typeof block !== 'object') return undefined
    block.cache_control = cacheControl
    return block
  }
  return undefined
}

/**
 * The fourth breakpoint of a body, or undefined when it is off or the body
 * already carries Anthropic's maximum of four markers. markLastUserBlock must
 * have stamped the third one already.
 * @param {{ tools?: readonly any[], system?: readonly any[], messages?: any[] }} body
 * @param {Record<string, string>} cacheControl
 * @param {boolean} enabled
 */
export function stampSecondBreakpoint(body, cacheControl = { type: 'ephemeral' }, enabled = true) {
  if (!enabled) return undefined
  if (countCacheControls(body) >= 4) return undefined
  const messages = body.messages
  if (!Array.isArray(messages)) return undefined
  return markSecondBreakpoint(messages, cacheControl)
}

/**
 * Every `cache_control` marker the body carries across tools, system blocks and
 * message content. Anthropic rejects more than four; this keeps the fourth
 * breakpoint out of a request that already uses the whole budget.
 * @param {{ tools?: readonly any[], system?: readonly any[], messages?: readonly any[] }} body
 */
export function countCacheControls(body) {
  let total = 0
  const count = (/** @type {any} */ blocks) => {
    if (!Array.isArray(blocks)) return
    for (const block of blocks) if (block && typeof block === 'object' && block.cache_control) total += 1
  }
  count(body?.tools)
  count(body?.system)
  for (const message of Array.isArray(body?.messages) ? body.messages : []) count(message?.content)
  return total
}
