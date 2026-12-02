import { randomUUID, createHash } from 'node:crypto'

import { readCapped } from '../body.js'
import { ProviderError, classifyStatus, code, requestIdFrom, retryAfterMs, sanitizeSecrets, streamCutFailure, transportError } from '../errors.js'
import { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STREAM_IDLE_MS, fetchWithTimeout } from '../http.js'
import { readJson, sseFrames } from '../sse.js'
import { systemReminder } from '../system-reminder.js'
import { normalizeJsonSchema, sanitizeToolName, toolInputObject } from '../tools.js'
import { sanitizeSurrogates } from '../unicode.js'

export const id = 'antigravity'
export const displayName = 'Google Antigravity'

const PROD = 'https://cloudcode-pa.googleapis.com/v1internal'
const STREAM = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
const DEFAULT_MAX_TOKENS = 65536
const CC_VERSION = process.env.DSH_ABO_ANTIGRAVITY_CLI_VERSION || '2.32.0'
const G1_CREDIT_TYPE = 'GOOGLE_ONE_AI'
const THOUGHT_SIGNATURE_FALLBACK = 'skip_thought_signature_validator'

/** @returns {string} */
function platform() {
  if (process.platform === 'win32') return 'WINDOWS_AMD64'
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'DARWIN_ARM64' : 'DARWIN_AMD64'
  return process.arch === 'arm64' ? 'LINUX_ARM64' : 'LINUX_AMD64'
}

/**
 * @param {string} [projectId]
 */
export function clientMetadata(projectId) {
  return {
    ideType: 'ANTIGRAVITY',
    platform: platform(),
    pluginType: 'GEMINI',
    ...(projectId ? { duetProject: projectId } : {})
  }
}

/**
 * The user agent the Antigravity hub sends. Content requests are classified by
 * this string, so it is kept in the shape the published protocol documents
 * rather than a bare `antigravity/2.32.0`.
 */
export function clientUserAgent() {
  const os = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  return `antigravity/hub/${CC_VERSION} (aidev_client; os_type=${os}; arch=${arch}; cl=1000335682)`
}

/**
 * Identity headers for metadata calls (`loadCodeAssist`, `onboardUser`,
 * `fetchAvailableModels`). Content requests deliberately drop `Client-Metadata`:
 * the project travels in the envelope, and the documented request shape leaves
 * the header out.
 *
 * @param {string} [projectId]
 */
export function identityHeaders(projectId) {
  return {
    'user-agent': clientUserAgent(),
    'X-Goog-Api-Client': 'google-cloud-sdk vscode_cloudshelleditor/0.1',
    'Client-Metadata': JSON.stringify(clientMetadata(projectId))
  }
}

function metadataHeaders(access, projectId, extra) {
  // Spread harness attribution headers first so non-UA headers pass through
  // while the Antigravity hub User-Agent stays intact.
  return {
    ...extra,
    Authorization: `Bearer ${access}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...identityHeaders(projectId)
  }
}

function contentHeaders(access, extra) {
  return {
    ...extra,
    Authorization: `Bearer ${access}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'user-agent': clientUserAgent(),
    'X-Goog-Api-Client': 'google-cloud-sdk vscode_cloudshelleditor/0.1'
  }
}

/**
 * Inspect Google Cloud Code Assist error payloads for account-level
 * `VALIDATION_REQUIRED` or `TOS_VIOLATION` blocks and surface actionable text.
 *
 * @param {number} status
 * @param {string} text
 * @param {Headers | undefined} headers
 */
function buildGoogleHttpError(label, status, text, headers) {
  const requestId = requestIdFrom(headers)
  const retryMs = retryAfterMs(headers?.get?.('retry-after'))
  const safeBody = sanitizeSecrets(text, 500)
  let parsed = null
  try {
    const raw = JSON.parse(text)
    parsed = raw?.error || raw
  } catch {
    parsed = null
  }
  const details = Array.isArray(parsed?.details) ? parsed.details : []
  const errorInfo = details.find(d => d && d['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo')
  if (status === 403 && errorInfo?.reason === 'VALIDATION_REQUIRED') {
    const help = details.find(d => d && d['@type'] === 'type.googleapis.com/google.rpc.Help')
    const url = errorInfo.metadata?.validation_url
      || errorInfo.metadata?.validation_link
      || help?.links?.[0]?.url
      || ''
    const msg = errorInfo.metadata?.validation_error_message || parsed?.message || 'Account verification required.'
    return new ProviderError(
      `antigravity account verification required: ${sanitizeSecrets(msg, 250)}${url ? ` (${url})` : ''}`,
      code.AUTH,
      { status, body: safeBody, ...(retryMs !== undefined ? { retryAfterMs: retryMs } : {}), ...(requestId ? { requestId } : {}), ...(url ? { validationUrl: url } : {}) }
    )
  }
  if (status === 403 && (/TOS_VIOLATION/i.test(text) || errorInfo?.reason === 'TOS_VIOLATION')) {
    const error = new ProviderError(
      'antigravity blocked with HTTP 403 TOS_VIOLATION: Google disabled Cloud Code Assist for this account on third-party clients',
      code.AUTH,
      { status, body: safeBody, ...(requestId ? { requestId } : {}) }
    )
    error.blockReason = 'TOS_VIOLATION'
    return error
  }
  if (status === 403 && /do not have a valid license|#3501/i.test(text)) {
    return new ProviderError(
      'antigravity HTTP 403: Google account has no active Gemini Code Assist / Antigravity license (#3501)',
      code.AUTH,
      { status, body: safeBody, ...(requestId ? { requestId } : {}) }
    )
  }
  return new ProviderError(
    `antigravity ${label} failed with HTTP ${status}${requestId ? ` (${requestId})` : ''}`,
    classifyStatus(status, text),
    { status, body: safeBody, ...(retryMs !== undefined ? { retryAfterMs: retryMs } : {}), ...(requestId ? { requestId } : {}) }
  )
}

/**
 * @param {string} method
 * @param {string} access
 * @param {Record<string, any>} body
 * @param {string} [projectId]
 * @param {typeof fetch} [fetchImpl]
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [options]
 */
async function post(method, access, body, projectId, fetchImpl = fetch, options = {}) {
  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${PROD}:${method}`, {
      method: 'POST',
      headers: metadataHeaders(access, projectId, options.headers),
      body: JSON.stringify(body || {}),
      signal: options.signal
    }, { timeoutMs: DEFAULT_METADATA_TIMEOUT_MS })
  } catch (error) {
    throw transportError(error)
  }
  if (!response.ok) {
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    throw buildGoogleHttpError(method, response.status, text, response.headers)
  }
  return readJson(response)
}

/**
 * The account answers `loadCodeAssist` with its Cloud AI Companion project.
 * @param {any} load
 */
function projectFrom(load) {
  if (!load || typeof load !== 'object') return ''
  const direct = load.cloudaicompanionProject
  if (typeof direct === 'string') return direct
  if (direct && typeof direct === 'object') return String(direct.id || direct.name || '')
  const nested = load.response && load.response.cloudaicompanionProject
  if (typeof nested === 'string') return nested
  if (nested && typeof nested === 'object') return String(nested.id || nested.name || '')
  return ''
}

/**
 * @param {any} load
 */
function accountFromLoad(load) {
  const current = load && load.currentTier && typeof load.currentTier === 'object' ? load.currentTier : {}
  const paidTierId = load?.paidTier?.id ? String(load.paidTier.id) : ''
  return {
    projectId: projectFrom(load),
    tierId: String(current.id || paidTierId || 'free-tier'),
    paidTierId,
    paidTierName: load?.paidTier?.name ? String(load.paidTier.name) : ''
  }
}

function tierForOnboarding(load) {
  const paidTierId = load?.paidTier?.id ? String(load.paidTier.id) : ''
  if (paidTierId === 'g1-pro-tier') return 'standard-tier'
  for (const tier of load?.allowedTiers || []) {
    if (tier?.isDefault && tier?.id) return String(tier.id)
  }
  return String(load?.currentTier?.id || 'free-tier')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Accounts without a project get one provisioned by `onboardUser`. The call is
 * asynchronous, so it is polled a bounded number of times and then given up on.
 *
 * @param {string} access
 * @param {typeof fetch} fetchImpl
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [options]
 */
async function discoverProject(access, fetchImpl, options = {}) {
  const metadata = clientMetadata()
  const load = await post('loadCodeAssist', access, { metadata }, '', fetchImpl, options)
  const validation = Array.isArray(load?.ineligibleTiers)
    ? load.ineligibleTiers.find(t => t && (t.reasonCode === 'VALIDATION_REQUIRED' || t.reason === 'VALIDATION_REQUIRED') && (t.validationUrl || t.validation_url))
    : null
  if (validation) {
    const url = String(validation.validationUrl || validation.validation_url)
    throw new ProviderError(
      `antigravity account verification required: ${sanitizeSecrets(validation.reasonMessage || 'Verify your account', 250)} (${url})`,
      code.AUTH,
      { status: 403, validationUrl: url }
    )
  }
  const account = accountFromLoad(load)
  if (account.projectId) {
    return { projectId: account.projectId, paidTierId: account.paidTierId }
  }

  const tierId = tierForOnboarding(load)
  const onboardBody = {
    tierId,
    metadata,
    ...(tierId !== 'free-tier' && tierId !== 'FREE' ? { cloudaicompanionProject: metadata.duetProject } : {})
  }
  let operation = await post('onboardUser', access, onboardBody, '', fetchImpl, options).catch(() => null)
  for (let attempt = 0; operation && operation.done === false && operation.name && attempt < 6; attempt += 1) {
    await sleep(400)
    try {
      operation = await post('loadCodeAssist', access, { metadata }, '', fetchImpl, options)
    } catch {
      break
    }
  }
  const after = accountFromLoad(operation && operation.response ? operation.response : load)
  return {
    projectId: projectFrom(operation) || account.projectId,
    paidTierId: after.paidTierId || account.paidTierId
  }
}

/**
 * One project lookup per access token per process. The token rotates hourly, so
 * a stale entry is dropped by key rather than by time.
 * @type {{ key: string, projectId: string, paidTierId: string, sessionId: string }|null}
 */
let cache = null

function tokenKey(access) {
  return createHash('sha256').update(String(access)).digest('hex').slice(0, 16)
}

/**
 * @param {string} access
 * @param {typeof fetch} fetchImpl
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [options]
 */
async function ensureProject(access, fetchImpl, options = {}) {
  const key = tokenKey(access)
  if (cache && cache.key === key) return cache
  const found = await discoverProject(access, fetchImpl, options)
  cache = { key, projectId: found.projectId || '', paidTierId: found.paidTierId || '', sessionId: randomUUID() }
  return cache
}

/** Test hook: forget the cached project. */
export function resetCache() {
  cache = null
}

/**
 * Cloud Code Assist on a consumer Antigravity plan is only worth using for the
 * Gemini families. Partner models on this route have been observed to answer
 * with a bare 429 once the Claude Code identity phrases appear in
 * `systemInstruction` (CLIProxyAPI#7627), and a third-party client already risks
 * an account-level `403 TOS_VIOLATION` (gemini-cli#30320). The route therefore
 * advertises Gemini only.
 *
 * @param {string} model
 */
export function isSupportedModel(model) {
  return /^gemini-/i.test(String(model || ''))
}

/**
 * @param {string} access
 * @param {typeof fetch} [fetchImpl]
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [options]
 */
export async function listModels(access, fetchImpl = fetch, options = {}) {
  const ready = await ensureProject(access, fetchImpl, options).catch(() => ({ projectId: '', paidTierId: '' }))
  const json = await post('fetchAvailableModels', access, {}, ready.projectId, fetchImpl, options)
  const raw = json?.models ?? json?.availableModels ?? json?.data ?? []
  const rows = Array.isArray(raw)
    ? raw.map(row => (typeof row === 'string' ? { id: row } : row))
    : raw && typeof raw === 'object'
      ? Object.entries(raw).map(([key, row]) => ({ ...(row || {}), id: key }))
      : []

  const out = []
  const published = new Set()
  for (const row of rows) {
    if (!row || row.isInternal) continue
    const rawId = String(row.id || row.name || row.model || '').replace(/^models\//, '')
    if (!rawId || rawId.startsWith('chat_') || rawId.startsWith('tab_')) continue
    published.add(rawId)
    out.push({
      id: rawId,
      name: String(row.displayName || row.display_name || rawId),
      ...(Number.isInteger(row.maxTokens) && row.maxTokens > 0 ? { contextWindow: row.maxTokens } : {})
    })
  }

  // Tiered flash models are published once, but the interesting ids are the
  // per-level aliases this adapter translates into `thinkingLevel`.
  for (const alias of [...published]) {
    const tiered = /^gemini-([34](?:\.\d+)?)-flash-tiered$/.exec(alias)
    if (!tiered) continue
    for (const level of ['high', 'medium', 'low']) {
      const aliasId = `gemini-${tiered[1]}-flash-${level}`
      if (published.has(aliasId)) continue
      out.push({ id: aliasId, name: `Gemini ${tiered[1]} Flash (${level[0].toUpperCase()}${level.slice(1)})` })
    }
  }

  const supported = out.filter(model => isSupportedModel(model.id))
  if (!supported.length) {
    throw new ProviderError('antigravity returned no Gemini models for this account', code.PROTOCOL, { body: JSON.stringify(json || {}).slice(0, 300) })
  }
  return supported.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * `gemini-3.8-flash-high` (or `gemini-4-flash-high`) is not a real id: the
 * service publishes one `-tiered` model and expects the level in `thinkingConfig`.
 * @param {string} model
 */
export function tieredAlias(model) {
  const match = /^gemini-([34](?:\.\d+)?)-flash-(low|medium|high)$/.exec(String(model || ''))
  return match ? { model: `gemini-${match[1]}-flash-tiered`, thinkingLevel: match[2] } : null
}

/**
 * Gemini 2.5 / 3.x / 4 take a token budget, and the sane budget depends on the
 * family. An unsupported effort or a budget that would exceed maxTokens yields
 * no thinking config instead of a rejected request.
 *
 * @param {string} model
 * @param {string|undefined} effort
 * @param {number} maxTokens
 */
export function thinkingConfig(model, effort, maxTokens) {
  const id = String(model || '').toLowerCase()
  const level = String(effort || 'medium').toLowerCase()
  if (level === 'off') return { thinkingBudget: 0 }

  let budgets = null
  if (/claude/.test(id)) budgets = { low: 1024, medium: 1024, high: 1024 }
  else if (/gpt-oss/.test(id)) budgets = { low: 8192, medium: 8192, high: 8192 }
  else if (/gemini-(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)/.test(id)) budgets = { low: 1024, medium: 8192, high: 24576 }
  if (!budgets) return undefined

  const budget = budgets[level]
  if (!budget || budget >= maxTokens) return undefined
  return { thinkingBudget: budget }
}

function textOf(blocks) {
  if (typeof blocks === 'string') return sanitizeSurrogates(blocks)
  return sanitizeSurrogates((blocks || [])
    .map(block => (block && block.type === 'text' ? block.text : ''))
    .filter(Boolean)
    .join('\n'))
}

function parseDataUri(uri) {
  if (typeof uri !== 'string') return null
  const match = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,(.+)$/.exec(uri.trim())
  return match ? { mimeType: match[1], data: match[2] } : null
}

/**
 * Harness image blocks arrive as Anthropic-style `{ source: { type: 'base64' } }`
 * or as a bare data URI. Gemini wants `inlineData`; a remote URL can only be
 * passed as `fileData`, which the endpoint will fetch itself.
 *
 * @param {any} block
 */
function toGeminiImage(block) {
  if (!block || block.type !== 'image') return null
  const source = block.source || block
  if (source.type === 'base64' && source.data) {
    return { inlineData: { mimeType: source.media_type || source.mediaType || 'image/jpeg', data: source.data } }
  }
  if (typeof source.url === 'string') {
    const dataUri = parseDataUri(source.url)
    if (dataUri) return { inlineData: { mimeType: dataUri.mimeType, data: dataUri.data } }
    if (/^https?:\/\//i.test(source.url)) return { fileData: { mimeType: 'image/jpeg', fileUri: source.url } }
  }
  if (typeof block.data === 'string') {
    return { inlineData: { mimeType: block.mediaType || 'image/jpeg', data: block.data } }
  }
  return null
}

/**
 * Extract our own Antigravity thought signatures from an assistant message's
 * replayState so Gemini 3.x/4 tool loops receive real signatures rather than
 * falling back to the sentinel.
 * @param {any} message
 */
function antigravityReplayFor(message) {
  const envelope = message?.source?.replayState ?? message?.replayState
  const resp = envelope?.response
  if (!resp || resp.provider !== 'antigravity') return null
  return resp
}

/**
 * @param {readonly any[]} content
 * @param {'user'|'model'} role
 * @param {{ parts: any[], texts: string[] }} out
 * @param {{ callSignatures?: Record<string, string>, turnSignature?: string } | null} replay
 * @param {Map<string, string>} callNames
 * @param {Map<string, string> | undefined} toWire
 */
function collectParts(content, role, out, replay, callNames, toWire) {
  for (const block of content || []) {
    if (!block) continue
    if (block.type === 'text' && block.text) {
      out.texts.push(sanitizeSurrogates(block.text))
      continue
    }
    if (block.type === 'image') {
      const image = toGeminiImage(block)
      if (image) out.parts.push(image)
      else out.texts.push('[image attachment unavailable in this build]')
      continue
    }
    if (block.type === 'file') {
      out.texts.push('[file attachment not supported by this build]')
      continue
    }
    if (block.type === 'tool-call' && role === 'model') {
      const wireName = (toWire && toWire.get(block.name)) || sanitizeToolName(block.name)
      if (block.id && wireName) callNames.set(String(block.id), wireName)
      const sig = (block.id && replay?.callSignatures?.[block.id]) || replay?.turnSignature || THOUGHT_SIGNATURE_FALLBACK
      out.parts.push({
        functionCall: {
          ...(block.id ? { id: String(block.id) } : {}),
          name: wireName,
          args: toolInputObject(block.arguments)
        },
        thoughtSignature: sig
      })
      continue
    }
    if (block.type === 'tool-result') {
      const callId = block.toolCallId || block.callId || block.id || ''
      const explicitName = block.toolName || block.name
      const wireName = explicitName
        ? ((toWire && toWire.get(explicitName)) || sanitizeToolName(explicitName))
        : ((callId && callNames.get(String(callId))) || 'tool')
      const output = typeof block.content === 'string'
        ? sanitizeSurrogates(block.content)
        : textOf(block.content) || JSON.stringify(block.content || '')
      out.parts.push({
        functionResponse: {
          ...(callId ? { id: String(callId) } : {}),
          name: wireName,
          response: { output }
        }
      })
      continue
    }
    if (block.type === 'reasoning') continue
  }
}

/**
 * Gemini rejects JSON Schema keywords it does not model, so remote refs and
 * cycles are refused up front and local refs are inlined.
 *
 * @param {any} schema
 * @param {any} [root]
 * @param {Set<string>} [seen]
 */
export function normalizeToolSchema(schema, root = schema, seen = new Set()) {
  if (Array.isArray(schema)) return schema.map(item => normalizeToolSchema(item, root, seen))
  if (!schema || typeof schema !== 'object') return schema

  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref
    if (!ref.startsWith('#/')) throw new ProviderError('antigravity tool schemas cannot carry remote $ref', code.UNSUPPORTED, { ref })
    if (seen.has(ref)) throw new ProviderError('antigravity tool schemas cannot carry cyclic $ref', code.UNSUPPORTED, { ref })
    const path = ref.slice(2).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))
    let target = root
    for (const key of path) target = target && target[key]
    if (!target) throw new ProviderError(`antigravity tool schema has a missing local $ref: ${ref}`, code.UNSUPPORTED, { ref })
    return normalizeToolSchema(target, root, new Set([...seen, ref]))
  }

  /** @type {Record<string, any>} */
  const out = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === '$id' || key === '$defs' || key === 'definitions') continue
    out[key] = normalizeToolSchema(value, root, seen)
  }
  if (Array.isArray(out.anyOf)) {
    const variants = out.anyOf.filter(variant => variant && typeof variant === 'object')
    if (variants.length === 1) return variants[0]
    if (variants.length > 0 && variants[0].type && variants.every(variant => variant.type === variants[0].type)) out.type = variants[0].type
  }
  if (Array.isArray(out.oneOf)) {
    const variants = out.oneOf.filter(variant => variant && typeof variant === 'object')
    if (variants.length === 1) return variants[0]
    if (variants.length > 0 && variants[0].type && variants.every(variant => variant.type === variants[0].type)) out.type = variants[0].type
  }
  return out
}

/**
 * @param {readonly any[]} tools
 */
function toGeminiTools(tools) {
  const declarations = []
  const toOriginal = new Map()
  const toWire = new Map()
  const used = new Set()
  for (const tool of tools || []) {
    if (!tool || !tool.name) continue
    const originalName = String(tool.name)
    const base = sanitizeToolName(originalName)
    let wireName = base
    let suffix = 2
    while (used.has(wireName)) {
      const tag = `_${suffix++}`
      wireName = `${base.slice(0, 64 - tag.length)}${tag}`
    }
    used.add(wireName)
    toOriginal.set(wireName, originalName)
    toWire.set(originalName, wireName)
    const resolved = normalizeToolSchema(tool.parameters || { type: 'object', properties: {} })
    declarations.push({
      name: wireName,
      description: tool.description || '',
      parameters: normalizeJsonSchema(resolved, { stripNullable: true })
    })
  }
  return {
    tools: declarations.length ? [{ functionDeclarations: declarations }] : undefined,
    toOriginal,
    toWire
  }
}

/**
 * Build the `request` body of the Cloud Code Assist envelope.
 * Merges consecutive same-role turns (critical for parallel tool responses),
 * resolves real tool names from prior `tool-call` ids, forwards `stopSequences`,
 * and replays real `thoughtSignature` values when present.
 *
 * @param {{
 *   system?: string, messages: readonly any[], tools?: readonly any[],
 *   maxTokens: number, temperature?: number, stop?: readonly string[],
 *   model: string, effort?: string, sessionId: string,
 *   toWire?: Map<string, string>, preparedTools?: any
 * }} input
 */
export function buildRequest(input) {
  /** @type {any[]} */
  const contents = []
  const systemTexts = []
  if (input.system) systemTexts.push(sanitizeSurrogates(input.system))

  /** @type {Map<string, string>} callId -> wire tool name */
  const callNames = new Map()
  /** @type {string[]} */
  let reminders = []
  let leading = true

  const pushTurn = (role, parts) => {
    if (!parts.length) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  /** Take the reminder parts of every later system message seen so far. */
  const takeReminders = () => {
    const parts = reminders.map(text => ({ text }))
    reminders = []
    return parts
  }
  /**
   * Emit pending updates where the history reached them: behind the tool result
   * of the current turn or as a new user turn. Waiting for the next user turn
   * instead would move the reminder once the model's own answer is appended,
   * which rewrites the prefix of the previous request.
   */
  const flushReminders = () => {
    pushTurn('user', takeReminders())
  }

  const preparedTools = input.preparedTools || toGeminiTools(input.tools)
  const toWire = input.toWire || preparedTools.toWire

  for (const message of input.messages || []) {
    if (!message) continue
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content)
      if (!text.trim()) continue
      // This route declares no in-history system updates, so the leading prompt
      // stays the instruction and a later one becomes user text where it arrived.
      if (leading) systemTexts.push(text)
      else reminders.push(systemReminder(text.trim()))
      continue
    }
    leading = false
    if (message.role === 'tool') {
      const callId = message.toolCallId || message.source?.callId || message.callId || ''
      const explicitName = message.toolName || message.name
      const wireName = explicitName
        ? ((toWire && toWire.get(explicitName)) || sanitizeToolName(explicitName))
        : ((callId && callNames.get(String(callId))) || 'tool')
      /** @type {any[]} */
      const parts = [{
        functionResponse: {
          ...(callId ? { id: String(callId) } : {}),
          name: wireName,
          response: { output: typeof message.content === 'string' ? sanitizeSurrogates(message.content) : textOf(message.content) || '(no output)' }
        }
      }]
      if (Array.isArray(message.content)) {
        for (const item of message.content) {
          if (item && item.type === 'image') {
            const img = toGeminiImage(item)
            if (img) parts.push(img)
          }
        }
      }
      pushTurn('user', parts)
      continue
    }
    const role = message.role === 'assistant' ? 'model' : 'user'
    const replay = role === 'model' ? antigravityReplayFor(message) : null
    const collected = { parts: [], texts: [] }
    collectParts(message.content, role, collected, replay, callNames, toWire)
    // A model turn closes the position of any pending update; a user turn takes
    // it as leading text.
    if (role === 'model') flushReminders()
    const parts = role === 'user' ? takeReminders() : []
    if (collected.texts.length) parts.push({ text: collected.texts.join('\n') })
    parts.push(...collected.parts)
    if (!parts.length) parts.push({ text: '' })
    pushTurn(role, parts)
  }
  flushReminders()

  const tiered = tieredAlias(input.model)
  /** @type {Record<string, any>} */
  const generationConfig = {}
  if (typeof input.temperature === 'number') generationConfig.temperature = input.temperature
  if (input.maxTokens) generationConfig.maxOutputTokens = input.maxTokens
  if (Array.isArray(input.stop) && input.stop.length) generationConfig.stopSequences = [...input.stop]
  if (tiered) generationConfig.thinkingConfig = { thinkingLevel: tiered.thinkingLevel }
  else {
    const thinking = thinkingConfig(input.model, input.effort, input.maxTokens)
    if (thinking) generationConfig.thinkingConfig = thinking
  }

  const tools = preparedTools.tools
  return {
    contents,
    ...(systemTexts.length ? { systemInstruction: { parts: [{ text: systemTexts.join('\n\n') }] } } : {}),
    ...(tools ? { tools } : {}),
    generationConfig,
    session_id: input.sessionId
  }
}

function usageFrom(metadata) {
  if (!metadata) return null
  const cached = Number(metadata.cachedContentTokenCount ?? 0) || 0
  const prompt = Number(metadata.promptTokenCount ?? 0) || 0
  const usage = {
    inputTokens: cached > 0 && prompt >= cached ? prompt - cached : prompt,
    outputTokens: Number(metadata.candidatesTokenCount ?? 0) || 0
  }
  if (metadata.thoughtsTokenCount) usage.reasoningTokens = Number(metadata.thoughtsTokenCount)
  if (cached > 0) usage.cacheReadTokens = cached
  return usage
}

const ERROR_FINISH = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'])

/**
 * Stream one `streamGenerateContent` call as harness StreamChunk objects.
 * @param {{
 *   access: string, model: string, system?: string, messages: readonly any[],
 *   tools?: readonly any[], maxTokens?: number, temperature?: number, stop?: readonly string[],
 *   reasoningEffort?: string, signal?: AbortSignal, fetchImpl?: typeof fetch,
 *   headers?: Record<string,string>, timeoutMs?: number, idleTimeoutMs?: number
 * }} request
 */
export async function* stream(request) {
  const fetchImpl = request.fetchImpl || fetch
  const maxTokens = Number.isFinite(request.maxTokens) && request.maxTokens > 0
    ? Math.min(request.maxTokens, DEFAULT_MAX_TOKENS)
    : DEFAULT_MAX_TOKENS

  const ready = await ensureProject(request.access, fetchImpl, { headers: request.headers, signal: request.signal })
  const tiered = tieredAlias(request.model)
  const model = tiered ? tiered.model : request.model
  const preparedTools = toGeminiTools(request.tools)
  const { toOriginal } = preparedTools

  const requestId = randomUUID()
  const envelope = {
    ...(ready.projectId ? { project: ready.projectId } : {}),
    model,
    user_prompt_id: randomUUID(),
    requestId,
    requestType: 'agent',
    request: buildRequest({
      system: request.system,
      messages: request.messages,
      tools: request.tools,
      maxTokens,
      temperature: request.temperature,
      stop: request.stop,
      model: request.model,
      effort: request.reasoningEffort,
      sessionId: ready.sessionId,
      preparedTools
    }),
    userAgent: 'antigravity',
    ...(ready.paidTierId === 'g1-pro-tier' ? { enabled_credit_types: [G1_CREDIT_TYPE] } : {})
  }

  let response
  try {
    response = await fetchWithTimeout(fetchImpl, `${STREAM}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: contentHeaders(request.access, request.headers),
      body: JSON.stringify(envelope),
      signal: request.signal
    }, { timeoutMs: request.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, stream: true })
  } catch (error) {
    throw transportError(error)
  }

  if (!response.ok) {
    const text = (await readCapped(response).catch(() => ({ text: '' }))).text
    throw buildGoogleHttpError('request', response.status, text, response.headers)
  }
  if (!response.body) throw new ProviderError('antigravity returned no body', code.PROTOCOL)

  let usage = { inputTokens: 0, outputTokens: 0 }
  let finish = { kind: 'stop' }
  let textIndex = -1
  let reasoningIndex = -1
  let nextIndex = 0
  let text = ''
  let reasoning = ''
  let callCount = 0
  let sawTerminal = false
  /** @type {Map<string, { index: number, id: string, name: string, args: string }>} */
  const calls = new Map()
  /** @type {Record<string, string>} */
  const callSignatures = {}
  let turnSignature = ''

  try {
    for await (const frame of sseFrames(response.body, {
      signal: request.signal,
      idleTimeoutMs: request.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS
    })) {
      if (frame.data === '[DONE]') {
        sawTerminal = true
        break
      }
      let payload
      try {
        payload = JSON.parse(frame.data)
      } catch {
        throw new ProviderError('antigravity sent a malformed SSE frame', code.PROTOCOL, { body: frame.data.slice(0, 200) })
      }
      const wrapped = payload && payload.response ? payload.response : payload
      if (!wrapped) continue

      const candidate = wrapped.candidates && wrapped.candidates[0]
      if (candidate && candidate.finishReason) {
        sawTerminal = true
        const reason = String(candidate.finishReason)
        if (reason === 'MAX_TOKENS') finish = { kind: 'max-tokens' }
        else if (ERROR_FINISH.has(reason)) finish = { kind: 'error', failure: { code: reason, message: sanitizeSecrets(candidate.finishMessage || reason, 300) } }
        else if (reason === 'STOP') finish = { kind: 'stop' }
      }

      const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : []
      for (const part of parts) {
        const sig = typeof part.thoughtSignature === 'string' && part.thoughtSignature ? part.thoughtSignature : ''
        if (sig) turnSignature = sig

        if (part.thought && part.text) {
          if (reasoningIndex < 0) {
            reasoningIndex = nextIndex++
            yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
          }
          reasoning += part.text
          yield { type: 'reasoning-delta', index: reasoningIndex, text: part.text }
        } else if (part.text) {
          if (textIndex < 0) {
            textIndex = nextIndex++
            yield { type: 'block-start', index: textIndex, blockType: 'text' }
          }
          text += part.text
          yield { type: 'text-delta', index: textIndex, text: part.text }
        }
        if (part.functionCall) {
          const rawId = part.functionCall.id ? String(part.functionCall.id) : ''
          const argsJson = JSON.stringify(part.functionCall.args || {})
          const existing = rawId ? calls.get(rawId) : undefined
          if (existing) {
            existing.args = argsJson
            if (sig) callSignatures[existing.id] = sig
            yield { type: 'tool-call-delta', index: existing.index, id: existing.id, name: existing.name, argumentsDelta: argsJson }
            continue
          }
          callCount += 1
          const callId = rawId || `gemini_call_${callCount}`
          const index = nextIndex++
          const wireName = part.functionCall.name || 'tool'
          const name = toOriginal.get(wireName) || wireName
          calls.set(callId, { index, id: callId, name, args: argsJson })
          if (sig) callSignatures[callId] = sig
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: callId, name, argumentsDelta: argsJson }
        }
      }

      const usageChunk = usageFrom(wrapped.usageMetadata)
      if (usageChunk) usage = { ...usage, ...usageChunk }
    }
  } catch (error) {
    throw transportError(error)
  }

  for (const call of calls.values()) {
    yield { type: 'block-end', index: call.index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.args || '{}' } }
  }
  if (reasoningIndex >= 0) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } }
  if (textIndex >= 0) yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }

  if (!sawTerminal && textIndex < 0 && reasoningIndex < 0 && calls.size === 0) {
    throw new ProviderError('antigravity returned an empty stream', code.EMPTY_RESPONSE)
  }
  if (!sawTerminal && (textIndex >= 0 || reasoningIndex >= 0 || calls.size > 0)) {
    finish = { kind: 'error', failure: streamCutFailure('finishReason') }
  }
  if (finish.kind === 'stop' && calls.size > 0) finish = { kind: 'tool-calls' }

  yield { type: 'usage', usage }
  const hasSignatures = Boolean(turnSignature) || Object.keys(callSignatures).length > 0
  const replayState = hasSignatures
    ? { response: { provider: 'antigravity', model: request.model, callSignatures, ...(turnSignature ? { turnSignature } : {}) } }
    : undefined
  yield { type: 'finish', reason: finish, ...(replayState ? { replayState } : {}) }
}
