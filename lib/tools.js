/**
 * Shared tool-name sanitizing and JSON-Schema hygiene for provider tool
 * declarations. MCP servers frequently emit tool names with punctuation or
 * >64 characters, and schemas with `$schema`, `nullable`, or dangling
 * `required` keys that strict provider validators reject with HTTP 400.
 */

import { createHash } from 'node:crypto'

import { sanitizeSurrogates, sanitizeSurrogatesDeep } from './unicode.js'

const MAX_TOOL_NAME = 64
const MAX_SCHEMA_DEPTH = 16

/**
 * Restrict a tool name to `^[a-zA-Z0-9_-]{1,64}$`. When truncation is needed,
 * keep a short hash suffix so two long MCP names with a shared prefix never
 * collide silently.
 *
 * @param {string} name
 * @returns {string}
 */
export function sanitizeToolName(name) {
  const raw = typeof name === 'string' ? name.trim() : ''
  if (!raw) return 'tool_fn'
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_')
  if (cleaned.length <= MAX_TOOL_NAME) return cleaned || 'tool_fn'
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
  return `${cleaned.slice(0, MAX_TOOL_NAME - 9)}_${hash}`
}

/**
 * Tool-call arguments as a plain object for the wire formats that take them as
 * JSON (`tool_use.input`, `functionCall.args`). An unparsable call becomes an
 * empty object instead of being replayed as raw text: the tool result already
 * told the model the call was invalid, and strict backends reject a history
 * entry whose arguments are not JSON.
 *
 * @param {unknown} input
 * @returns {Record<string, any>}
 */
export function toolInputObject(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) return sanitizeSurrogatesDeep(input)
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return sanitizeSurrogatesDeep(parsed)
    } catch {
      // The call is replayed empty; the invalid-input tool result is the record.
    }
  }
  return {}
}

/**
 * Tool-call arguments as the `function.arguments` JSON string that chat
 * completions and the Responses API replay in the assistant history. A string
 * keeps its exact bytes when it parses; anything else is replayed as `{}`, so
 * one malformed history entry cannot make a strict backend reject the request
 * (and with it the rest of the session on that route).
 *
 * @param {unknown} input
 * @returns {string}
 */
export function toolArgumentsJson(input) {
  if (typeof input === 'string') {
    const text = sanitizeSurrogates(input)
    try {
      JSON.parse(text)
      return text
    } catch {
      return '{}'
    }
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) return JSON.stringify(sanitizeSurrogatesDeep(input))
  return '{}'
}

/**
 * Normalize a tool parameter schema for strict provider APIs:
 * - drops `$schema` and `$id`
 * - converts JSON-Schema `type: ['string', 'null']` cleanly (and drops OpenAPI
 *   `nullable` when `stripNullable` is true, as Anthropic rejects/ignores it)
 * - intersects `required` with actual `properties` keys when properties exist
 * - deduplicates `required` and `enum`
 *
 * @param {any} schema
 * @param {{ stripNullable?: boolean }} [options]
 * @param {number} [depth]
 */
export function normalizeJsonSchema(schema, options = {}, depth = 0) {
  if (depth > MAX_SCHEMA_DEPTH) return { type: 'string' }
  if (typeof schema === 'boolean') return schema
  if (!schema || typeof schema !== 'object') {
    return depth === 0 ? { type: 'object', properties: {} } : { type: 'string' }
  }
  if (Array.isArray(schema)) {
    return normalizeJsonSchema(schema[0] || { type: 'object', properties: {} }, options, depth + 1)
  }

  const stripNullable = options.stripNullable !== false
  /** @type {Record<string, any>} */
  const out = {}

  if (typeof schema.title === 'string' && schema.title) out.title = schema.title
  if (typeof schema.description === 'string' && schema.description) out.description = schema.description
  if (schema.default !== undefined) out.default = schema.default
  if (typeof schema.$ref === 'string') out.$ref = schema.$ref
  if (schema.const !== undefined) out.const = schema.const

  let type = schema.type
  let nullable = schema.nullable === true
  if (Array.isArray(type)) {
    if (type.includes('null')) nullable = true
    type = type.find(item => typeof item === 'string' && item !== 'null') || 'string'
  }
  if (typeof type === 'string' && type) {
    out.type = type.toLowerCase()
  } else if (schema.properties || schema.additionalProperties !== undefined) {
    // A typeless map schema (`{ additionalProperties: {...} }`) is an object; the
    // old chain called it a string at depth > 0 and dropped the map shape.
    out.type = 'object'
  } else if (schema.items) {
    out.type = 'array'
  } else if (!schema.anyOf && !schema.oneOf && !schema.allOf && !schema.$ref && schema.const === undefined) {
    out.type = depth === 0 ? 'object' : 'string'
  }

  if (nullable && !stripNullable) out.nullable = true

  const defs = schema.$defs || schema.definitions
  if (defs && typeof defs === 'object' && !Array.isArray(defs)) {
    /** @type {Record<string, any>} */
    const normDefs = {}
    for (const [key, value] of Object.entries(defs)) {
      if (key) normDefs[key] = normalizeJsonSchema(value, options, depth + 1)
    }
    if (schema.$defs) out.$defs = normDefs
    if (schema.definitions) out.definitions = normDefs
  }

  if (out.type === 'object' || (!out.type && (schema.properties || schema.required || schema.additionalProperties !== undefined))) {
    if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
      /** @type {Record<string, any>} */
      const props = {}
      for (const [key, value] of Object.entries(schema.properties)) {
        if (key) props[key] = normalizeJsonSchema(value, options, depth + 1)
      }
      out.properties = props
    } else if (depth === 0 && out.type === 'object') {
      out.properties = {}
    }

    if (Array.isArray(schema.required)) {
      // A `required` key that no property declares is a dangling reference that
      // strict provider validators reject, so an object schema without any
      // declared properties drops it as well instead of forwarding it. A
      // composed schema keeps it: there the properties live in allOf/anyOf/oneOf
      // or behind a $ref, and filtering would loosen the declaration silently.
      const composed = Boolean(schema.$ref || schema.allOf || schema.anyOf || schema.oneOf || schema.patternProperties)
      const propKeys = out.properties
        ? new Set(Object.keys(out.properties))
        : out.type === 'object' && !composed ? new Set() : null
      const filtered = [...new Set(
        schema.required
          .filter(key => typeof key === 'string' && key.length > 0)
          .filter(key => !propKeys || propKeys.has(key))
      )]
      if (filtered.length) out.required = filtered
    }

    if (typeof schema.additionalProperties === 'boolean') {
      out.additionalProperties = schema.additionalProperties
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      out.additionalProperties = normalizeJsonSchema(schema.additionalProperties, options, depth + 1)
    }
  } else if (out.type === 'array' || (!out.type && schema.items)) {
    out.items = schema.items
      ? normalizeJsonSchema(Array.isArray(schema.items) ? schema.items[0] : schema.items, options, depth + 1)
      : { type: 'string' }
  }

  if (Array.isArray(schema.anyOf)) out.anyOf = schema.anyOf.map(item => normalizeJsonSchema(item, options, depth + 1))
  if (Array.isArray(schema.oneOf)) out.oneOf = schema.oneOf.map(item => normalizeJsonSchema(item, options, depth + 1))
  if (Array.isArray(schema.allOf)) out.allOf = schema.allOf.map(item => normalizeJsonSchema(item, options, depth + 1))

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const cleaned = [...new Set(schema.enum.filter(value => value !== undefined && value !== null))]
    if (cleaned.length > 0) out.enum = cleaned
  }

  for (const constraint of ['pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[constraint] !== undefined) out[constraint] = schema[constraint]
  }

  return out
}

/**
 * Prepare normalized tool declarations and a reverse-lookup map so sanitized
 * names emitted by the model map back to the exact original harness/MCP name.
 *
 * @param {readonly any[] | undefined} tools
 * @param {{ stripNullable?: boolean }} [options]
 * @returns {{ list: Array<{ name: string, originalName: string, description: string, parameters: any, strict?: boolean }>, toOriginal: Map<string, string>, toWire: Map<string, string> }}
 */
export function prepareTools(tools, options = {}) {
  const list = []
  const toOriginal = new Map()
  const toWire = new Map()
  const used = new Set()

  for (const tool of tools || []) {
    if (!tool || typeof tool !== 'object') continue
    const originalName = String(tool.name || tool.function?.name || '').trim()
    if (!originalName) continue
    const base = sanitizeToolName(originalName)
    let wireName = base
    let suffix = 2
    while (used.has(wireName)) {
      const tag = `_${suffix++}`
      wireName = `${base.slice(0, MAX_TOOL_NAME - tag.length)}${tag}`
    }
    used.add(wireName)
    toOriginal.set(wireName, originalName)
    toWire.set(originalName, wireName)

    const rawDesc = tool.description ?? tool.function?.description ?? ''
    const rawParams = tool.parameters || tool.input_schema || tool.function?.parameters || { type: 'object', properties: {} }
    list.push({
      name: wireName,
      originalName,
      description: typeof rawDesc === 'string' ? rawDesc.trim() : String(rawDesc).trim(),
      parameters: normalizeJsonSchema(rawParams, options),
      ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {})
    })
  }

  return { list, toOriginal, toWire }
}
