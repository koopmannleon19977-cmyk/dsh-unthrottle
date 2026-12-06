/**
 * Descriptor schema for the provider registry.
 *
 * A descriptor is data only: it names a provider, picks one of the four
 * protocol families, pins the base URL and describes where the BYOK API key
 * comes from. Secrets never live in a descriptor. Validation is strict on
 * purpose - an unknown field, a plain-HTTP remote URL or a credential-looking
 * static header is a configuration defect that must fail loudly, not a style
 * preference.
 */

import { ACK_POLICY, isConsumerGrant } from '../compliance.js'
import { POLICY_IDS } from './policy.js'

/**
 * One `models` entry of a descriptor: a bare model id plus optional metadata.
 *
 * @typedef {object} DescriptorModel
 * @property {string} id
 * @property {string} [name]
 * @property {string} [description]
 * @property {number} [contextWindow]
 * @property {number} [maxOutputTokens]
 * @property {string[]} [input]
 * @property {string[]} [reasoning]
 */

/**
 * Where a BYOK descriptor's API key comes from.
 *
 * @typedef {{ type: 'api-key', env: string, header: string, scheme?: string } | { type: 'none' }} DescriptorAuth
 */

/**
 * The OAuth subscription preset on top of the BYOK auth.
 *
 * @typedef {object} DescriptorPreset
 * @property {'oauth'} type
 * @property {string} provider
 * @property {string} policy
 * @property {'hub'|'subscription'} transport
 */

/**
 * Chat-completions knobs for endpoints that differ from the OpenAI baseline.
 *
 * @typedef {object} DescriptorChat
 * @property {string} maxTokensField
 * @property {boolean} streamUsage
 * @property {boolean} reasoningEffort
 * @property {boolean} temperature
 * @property {boolean} images
 */

/**
 * A validated descriptor: data only, no secrets.
 *
 * @typedef {object} Descriptor
 * @property {string} id
 * @property {string} name
 * @property {string} protocol
 * @property {string} baseUrl
 * @property {DescriptorAuth} [auth]
 * @property {DescriptorPreset} [preset]
 * @property {string} [policy]
 * @property {boolean} [native]
 * @property {DescriptorChat} [chat]
 * @property {Record<string, string>} [headers]
 * @property {DescriptorModel[]} [models]
 * @property {string} [defaultModel]
 * @property {string} [docs]
 * @property {string} [notes]
 */

export const PROTOCOLS = Object.freeze(['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini'])

export const AUTH_TYPES = Object.freeze(['api-key', 'none'])

/** Chat-completions knobs for endpoints that differ from the OpenAI baseline. */
export const CHAT_DEFAULTS = Object.freeze({
  maxTokensField: 'max_tokens',
  streamUsage: true,
  reasoningEffort: false,
  temperature: true,
  images: true
})

const TOP_LEVEL_FIELDS = new Set([
  'id', 'name', 'protocol', 'baseUrl', 'auth', 'preset', 'policy', 'native', 'chat', 'headers', 'models', 'defaultModel', 'docs', 'notes'
])
const AUTH_FIELDS = new Set(['type', 'env', 'header', 'scheme'])
const PRESET_FIELDS = new Set(['type', 'provider', 'policy', 'transport'])
const PRESET_TRANSPORTS = new Set(['hub', 'subscription'])
const CHAT_FIELDS = new Set(['maxTokensField', 'streamUsage', 'reasoningEffort', 'temperature', 'images'])
const MODEL_FIELDS = new Set(['id', 'name', 'description', 'contextWindow', 'maxOutputTokens', 'input', 'reasoning'])

const ID = /^[a-z][a-z0-9-]{1,31}$/
const ENV = /^[A-Z][A-Z0-9_]{2,63}$/
const HEADER = /^[a-z][a-z0-9-]{1,40}$/
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,62}$/
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/
const MODEL_REASONING = /^[a-z][a-z0-9_-]{0,31}$/
const INPUT_MODALITIES = new Set(['text', 'image'])
const FORBIDDEN_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-goog-api-key',
  'cookie', 'set-cookie', 'content-type', 'content-length', 'host', 'connection', 'transfer-encoding'
])
const MAX_TOKENS_FIELDS = new Set(['max_tokens', 'max_completion_tokens'])
const AUTH_HEADERS = new Set(['authorization', 'x-api-key', 'x-goog-api-key', 'api-key'])

export class DescriptorError extends Error {
  /**
   * @param {string} source file name or `<descriptor>`
   * @param {string[]} issues
   */
  constructor(source, issues) {
    super(`${source}: ${issues.join('; ')}`)
    this.name = 'DescriptorError'
    this.source = source
    this.issues = issues
  }
}

/**
 * A parsed YAML mapping is untyped data from a file, so this narrows to a
 * record of unknown values; every field is validated (and thereby typed) right
 * after.
 *
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasControl(value) {
  return /[\u0000-\u001f\u007f]/.test(value)
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string[]} issues
 * @param {{ max?: number, pattern?: RegExp, patternHint?: string }} [rules]
 * @returns {string|undefined}
 */
function readString(value, field, issues, rules = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push(`${field} must be a non-empty string`)
    return undefined
  }
  const text = value.trim()
  if (rules.max && text.length > rules.max) issues.push(`${field} is longer than ${rules.max} characters`)
  if (hasControl(text)) issues.push(`${field} contains control characters`)
  if (rules.pattern && !rules.pattern.test(text)) {
    issues.push(`${field} must match ${rules.patternHint || rules.pattern}`)
    return undefined
  }
  return text
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string[]} issues
 */
function readBoolean(value, field, issues) {
  if (typeof value !== 'boolean') {
    issues.push(`${field} must be true or false`)
    return undefined
  }
  return value
}

/**
 * Validate one `models` entry, either a bare model id or a small metadata map.
 *
 * @param {unknown} value
 * @param {string} where
 * @param {string[]} issues
 * @returns {DescriptorModel|undefined}
 */
function normalizeModel(value, where, issues) {
  if (typeof value === 'string') {
    const id = readString(value, `${where}`, issues, { max: 200, pattern: MODEL_ID, patternHint: 'a model id without whitespace' })
    return id ? { id } : undefined
  }
  if (!isPlainObject(value)) {
    issues.push(`${where} must be a model id or a mapping`)
    return undefined
  }
  for (const key of Object.keys(value)) {
    if (!MODEL_FIELDS.has(key)) issues.push(`${where} has unknown field "${key}"`)
  }
  const id = readString(value.id, `${where}.id`, issues, { max: 200, pattern: MODEL_ID, patternHint: 'a model id without whitespace' })
  const name = value.name === undefined ? undefined : readString(value.name, `${where}.name`, issues, { max: 120 })
  const description = value.description === undefined
    ? undefined
    : readString(value.description, `${where}.description`, issues, { max: 500 })

  /** @type {number|undefined} */
  let contextWindow
  if (value.contextWindow !== undefined) {
    if (!Number.isInteger(value.contextWindow) || value.contextWindow < 1 || value.contextWindow > 10_000_000) {
      issues.push(`${where}.contextWindow must be an integer between 1 and 10000000`)
    } else {
      contextWindow = value.contextWindow
    }
  }
  /** @type {number|undefined} */
  let maxOutputTokens
  if (value.maxOutputTokens !== undefined) {
    if (!Number.isInteger(value.maxOutputTokens) || value.maxOutputTokens < 1 || value.maxOutputTokens > 10_000_000) {
      issues.push(`${where}.maxOutputTokens must be an integer between 1 and 10000000`)
    } else {
      maxOutputTokens = value.maxOutputTokens
    }
  }

  /** @type {string[]|undefined} */
  let input
  if (value.input !== undefined) {
    if (!Array.isArray(value.input) || value.input.length === 0) {
      issues.push(`${where}.input must be a non-empty list of text and/or image`)
    } else {
      const seen = new Set()
      for (const modality of value.input) {
        if (!INPUT_MODALITIES.has(modality)) issues.push(`${where}.input has unknown modality "${String(modality)}"`)
        else seen.add(modality)
      }
      if (seen.size) input = [...seen]
    }
  }

  /** @type {string[]|undefined} */
  let reasoning
  if (value.reasoning !== undefined) {
    if (!Array.isArray(value.reasoning) || value.reasoning.length === 0 || value.reasoning.length > 8) {
      issues.push(`${where}.reasoning must be a non-empty list of at most 8 effort ids`)
    } else {
      /** @type {string[]} */
      const efforts = []
      for (const effort of value.reasoning) {
        if (typeof effort !== 'string' || !MODEL_REASONING.test(effort)) {
          issues.push(`${where}.reasoning has an invalid effort id "${String(effort)}"`)
        } else if (!efforts.includes(effort)) {
          efforts.push(effort)
        }
      }
      if (efforts.length) reasoning = efforts
    }
  }

  if (!id) return undefined
  return {
    id,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(input ? { input } : {}),
    ...(reasoning ? { reasoning } : {})
  }
}

/**
 * @param {unknown} value
 * @param {string[]} issues
 */
function normalizeBaseUrl(value, issues) {
  const text = readString(value, 'baseUrl', issues, { max: 2000 })
  if (!text) return undefined
  let url
  try {
    url = new URL(text)
  } catch {
    issues.push('baseUrl is not a valid URL')
    return undefined
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    issues.push('baseUrl must use https; plain http is only allowed for loopback hosts')
  }
  if (url.username || url.password) issues.push('baseUrl must not carry credentials; use auth.env')
  if (url.search || url.hash) issues.push('baseUrl must not have a query or fragment')
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path}`
}

/**
 * @param {unknown} value
 * @param {string[]} issues
 * @returns {DescriptorAuth|undefined}
 */
function normalizeAuth(value, issues) {
  if (!isPlainObject(value)) {
    issues.push('auth must be a mapping with type and env')
    return undefined
  }
  for (const key of Object.keys(value)) {
    if (!AUTH_FIELDS.has(key)) issues.push(`auth has unknown field "${key}"`)
  }
  const type = readString(value.type, 'auth.type', issues, { max: 40 })
  if (type && !AUTH_TYPES.includes(type)) {
    issues.push(`auth.type "${type}" is not supported; BYOK descriptors use ${AUTH_TYPES.join(', ')}`)
  }
  if (type === 'none') {
    for (const key of Object.keys(value)) {
      if (key !== 'type') issues.push(`auth.${key} is not valid with auth.type "none"`)
    }
    return { type: 'none' }
  }
  const env = readString(value.env, 'auth.env', issues, {
    max: 64,
    pattern: ENV,
    patternHint: 'an upper-case environment variable name such as OPENAI_API_KEY'
  })
  const header = value.header === undefined
    ? 'authorization'
    : readString(value.header, 'auth.header', issues, { max: 41, pattern: HEADER, patternHint: 'a lower-case HTTP header name' })
  if (header && !AUTH_HEADERS.has(header)) {
    issues.push(`auth.header must be one of ${[...AUTH_HEADERS].join(', ')}`)
  }
  /** @type {string|undefined} */
  let scheme
  if (value.scheme !== undefined) {
    const raw = readString(value.scheme, 'auth.scheme', issues, { max: 20 })
    if (raw && header !== 'authorization') {
      issues.push('auth.scheme is only valid with auth.header "authorization"')
    } else if (raw && raw.toLowerCase() !== 'bearer') {
      issues.push('auth.scheme must be "Bearer"')
    } else if (raw) {
      scheme = raw
    }
  }
  if (type !== 'api-key' || !env || !header) return undefined
  return {
    type: 'api-key',
    env,
    header,
    ...(header === 'authorization' ? { scheme: scheme || 'Bearer' } : {})
  }
}

/**
 * An OAuth preset is metadata for a subscription route on top of the BYOK auth:
 * which grant provider it uses and which policy class governs it.
 *
 * @param {unknown} value
 * @param {string[]} issues
 * @returns {DescriptorPreset|undefined}
 */
function normalizePreset(value, issues) {
  if (!isPlainObject(value)) {
    issues.push('preset must be a mapping with type, provider and policy')
    return undefined
  }
  for (const key of Object.keys(value)) {
    if (!PRESET_FIELDS.has(key)) issues.push(`preset has unknown field "${key}"`)
  }
  const type = readString(value.type, 'preset.type', issues, { max: 20 })
  if (type && type !== 'oauth') issues.push('preset.type must be "oauth"')
  const provider = readString(value.provider, 'preset.provider', issues, {
    max: 32,
    pattern: ID,
    patternHint: 'a grant provider id such as "anthropic"'
  })
  const policy = readString(value.policy, 'preset.policy', issues, { max: 20 })
  if (policy && !POLICY_IDS.includes(policy)) {
    issues.push(`preset.policy must be one of ${POLICY_IDS.join(', ')}`)
  }
  // A consumer-plan grant is lent only behind the row's acknowledgement, so a
  // descriptor cannot pick a policy that skips it.
  if (provider && policy && isConsumerGrant(provider) && policy !== ACK_POLICY) {
    issues.push(`preset.policy must be ${ACK_POLICY} for the consumer-plan grant "${provider}"`)
  }
  const transport = value.transport === undefined
    ? 'hub'
    : readString(value.transport, 'preset.transport', issues, { max: 20 })
  if (transport && !PRESET_TRANSPORTS.has(transport)) {
    issues.push('preset.transport must be "hub" or "subscription"')
  }
  if (type !== 'oauth' || !provider || !policy || !POLICY_IDS.includes(policy)) return undefined
  if (transport !== 'hub' && transport !== 'subscription') return undefined
  return { type: 'oauth', provider, policy, transport }
}

/**
 * @param {unknown} value
 * @param {string[]} issues
 * @returns {DescriptorChat}
 */
function normalizeChat(value, issues) {
  if (value === undefined) return { ...CHAT_DEFAULTS }
  if (!isPlainObject(value)) {
    issues.push('chat must be a mapping')
    return { ...CHAT_DEFAULTS }
  }
  for (const key of Object.keys(value)) {
    if (!CHAT_FIELDS.has(key)) issues.push(`chat has unknown field "${key}"`)
  }
  const maxTokensField = value.maxTokensField === undefined
    ? CHAT_DEFAULTS.maxTokensField
    : readString(value.maxTokensField, 'chat.maxTokensField', issues, { max: 40 })
  if (maxTokensField && !MAX_TOKENS_FIELDS.has(maxTokensField)) {
    issues.push('chat.maxTokensField must be "max_tokens" or "max_completion_tokens"')
  }
  const streamUsage = value.streamUsage === undefined
    ? CHAT_DEFAULTS.streamUsage
    : readBoolean(value.streamUsage, 'chat.streamUsage', issues)
  const reasoningEffort = value.reasoningEffort === undefined
    ? CHAT_DEFAULTS.reasoningEffort
    : readBoolean(value.reasoningEffort, 'chat.reasoningEffort', issues)
  const temperature = value.temperature === undefined
    ? CHAT_DEFAULTS.temperature
    : readBoolean(value.temperature, 'chat.temperature', issues)
  const images = value.images === undefined
    ? CHAT_DEFAULTS.images
    : readBoolean(value.images, 'chat.images', issues)
  return {
    maxTokensField: MAX_TOKENS_FIELDS.has(maxTokensField) ? maxTokensField : CHAT_DEFAULTS.maxTokensField,
    streamUsage: streamUsage ?? CHAT_DEFAULTS.streamUsage,
    reasoningEffort: reasoningEffort ?? CHAT_DEFAULTS.reasoningEffort,
    temperature: temperature ?? CHAT_DEFAULTS.temperature,
    images: images ?? CHAT_DEFAULTS.images
  }
}

/**
 * Static headers may personalise a request (an app title for a router) but must
 * never carry a credential: the key belongs in `auth.env`.
 *
 * @param {unknown} value
 * @param {string[]} issues
 */
function normalizeHeaders(value, issues) {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) {
    issues.push('headers must be a mapping of header names to values')
    return undefined
  }
  const entries = Object.entries(value)
  if (entries.length > 16) issues.push('headers has more than 16 entries')
  /** @type {Record<string, string>} */
  const headers = {}
  for (const [name, raw] of entries) {
    if (!HEADER_NAME.test(name)) {
      issues.push(`headers has an invalid header name "${name.slice(0, 60)}"`)
      continue
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      issues.push(`headers must not set "${name}"; credentials belong in auth.env`)
      continue
    }
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024 || /[\r\n\u0000-\u001f\u007f]/.test(raw)) {
      issues.push(`headers["${name}"] must be a single-line string of 1 to 1024 characters`)
      continue
    }
    if (/^(?:bearer|basic|token)\s/i.test(raw) || /[?&](?:key|api_key|apiKey|token|sig|signature)=/i.test(raw)) {
      issues.push(`headers["${name}"] looks like a credential; credentials belong in auth.env`)
      continue
    }
    headers[name] = raw
  }
  return Object.keys(headers).length ? headers : undefined
}

/**
 * Validate and normalize one descriptor. Throws `DescriptorError` carrying
 * every issue, so a corrected file does not fail one field at a time.
 *
 * @param {unknown} input parsed YAML document
 * @param {{ source?: string }} [options]
 * @returns {Descriptor}
 */
export function validateDescriptor(input, options = {}) {
  const source = options.source || '<descriptor>'
  /** @type {string[]} */
  const issues = []
  if (!isPlainObject(input)) {
    throw new DescriptorError(source, ['the descriptor must be a mapping'])
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_FIELDS.has(key)) issues.push(`unknown field "${key}"`)
  }

  const id = readString(input.id, 'id', issues, { max: 32, pattern: ID, patternHint: 'a lower-case slug such as "openai"' })
  if (id === 'pool') issues.push('id "pool" is reserved for the failover pool route')
  const name = readString(input.name, 'name', issues, { max: 80 })
  const protocol = readString(input.protocol, 'protocol', issues, { max: 40 })
  if (protocol && !PROTOCOLS.includes(protocol)) {
    issues.push(`protocol "${protocol}" is unknown; use ${PROTOCOLS.join(', ')}`)
  }
  if (input.chat !== undefined && protocol !== 'openai-chat') {
    issues.push('chat is only valid for protocol openai-chat')
  }
  const baseUrl = normalizeBaseUrl(input.baseUrl, issues)
  const preset = input.preset === undefined ? undefined : normalizePreset(input.preset, issues)
  const authRequired = preset?.transport !== 'subscription'
  /** @type {DescriptorAuth|undefined} */
  let auth
  if (input.auth === undefined) {
    if (authRequired) issues.push('auth must be a mapping with type and env')
  } else {
    auth = normalizeAuth(input.auth, issues)
  }
  if (authRequired && !auth && input.auth !== undefined) {
    issues.push('auth is required unless the preset uses the subscription transport')
  }
  if (auth?.type === 'none' && baseUrl) {
    const { protocol: scheme, hostname } = new URL(baseUrl)
    if (!isLoopback(hostname)) issues.push('auth.type "none" is only allowed for loopback endpoints')
    else if (scheme !== 'http:' && scheme !== 'https:') issues.push('auth.type "none" needs an http(s) loopback endpoint')
  }
  const policy = input.policy === undefined
    ? undefined
    : readString(input.policy, 'policy', issues, { max: 20 })
  if (policy && !POLICY_IDS.includes(policy)) issues.push(`policy must be one of ${POLICY_IDS.join(', ')}`)
  if (policy && !auth) issues.push('policy applies to API-key descriptors; an OAuth preset carries its own policy')
  const native = input.native === undefined ? undefined : readBoolean(input.native, 'native', issues)
  const chat = normalizeChat(input.chat, issues)
  const headers = normalizeHeaders(input.headers, issues)

  /** @type {DescriptorModel[]|undefined} */
  let models
  if (input.models !== undefined) {
    if (!Array.isArray(input.models) || input.models.length === 0 || input.models.length > 100) {
      issues.push('models must be a non-empty list of at most 100 entries')
    } else {
      models = input.models
        .map((model, index) => normalizeModel(model, `models[${index}]`, issues))
        .filter(model => model !== undefined)
    }
  }

  const defaultModel = input.defaultModel === undefined
    ? undefined
    : readString(input.defaultModel, 'defaultModel', issues, {
      max: 200,
      pattern: MODEL_ID,
      patternHint: 'a model id without whitespace'
    })

  let docs
  if (input.docs !== undefined) {
    const text = readString(input.docs, 'docs', issues, { max: 2000 })
    if (text) {
      try {
        const url = new URL(text)
        if (url.protocol !== 'https:') issues.push('docs must be an https URL')
        else if (url.username || url.password) issues.push('docs must not carry credentials')
        else docs = url.toString()
      } catch {
        issues.push('docs is not a valid URL')
      }
    }
  }

  const notes = input.notes === undefined
    ? undefined
    : readString(input.notes, 'notes', issues, { max: 500 })

  if (issues.length > 0) throw new DescriptorError(source, issues)
  if (!id || !name || !protocol || !baseUrl || (authRequired && !auth)) {
    throw new DescriptorError(source, ['descriptor is missing a required field'])
  }

  return {
    id,
    name,
    protocol,
    baseUrl,
    ...(auth ? { auth } : {}),
    ...(preset ? { preset } : {}),
    ...(policy ? { policy } : {}),
    ...(native ? { native: true } : {}),
    ...(protocol === 'openai-chat' ? { chat } : {}),
    ...(headers ? { headers } : {}),
    ...(models && models.length ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(docs ? { docs } : {}),
    ...(notes ? { notes } : {})
  }
}

