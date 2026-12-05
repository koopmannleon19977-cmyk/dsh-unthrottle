/**
 * Repair and check the JSON arguments of a tool call that a cut stream left
 * unfinished. Nothing here calls a model: the pool decides whether a repaired
 * call may be emitted or must be regenerated, and this module only answers
 * what the partial text says, whether arguments fit their schema, and whether
 * a regenerated answer kept what was already known.
 */

/** The sentence that ends every regeneration request. */
export const REGENERATION_INSTRUCTION = 'Return only the complete JSON arguments for the tool, no prose.'

/** The output limit of a regeneration request. */
export const REPAIR_MAX_TOKENS = 1024

/** Tools that read without side effects when they carry no annotation. */
export const READ_ONLY_TOOLS = Object.freeze(['read', 'grep', 'glob', 'stat', 'list', 'search', 'web_search', 'web_fetch'])

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/
/** What a number may look like while it is still being written. */
const NUMBER_PREFIX = /^-?\d*(?:\.\d*)?(?:[eE][+-]?\d*)?/
const LITERALS = Object.freeze(['true', 'false', 'null'])

/** @param {ReadonlyArray<{ kind: '{'|'[' }>} stack */
function closersOf(stack) {
  let out = ''
  for (let index = stack.length - 1; index >= 0; index -= 1) out += stack[index].kind === '{' ? '}' : ']'
  return out
}

/** @param {string} text */
function parsed(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: undefined }
  }
}

/**
 * The end of a string token that starts at `start` (the opening quote), or -1
 * when the text ends inside it.
 * @param {string} text
 * @param {number} start
 */
function stringEnd(text, start) {
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === '"') return index + 1
  }
  return -1
}

/**
 * The raw content of a string the text ended inside, without a dangling
 * backslash or an unfinished \\u escape, so a closing quote makes it valid.
 * @param {string} raw the content after the opening quote
 */
function closableContent(raw) {
  let content = raw.replace(/\\u[0-9a-fA-F]{0,3}$/, '')
  const slashes = /\\+$/.exec(content)?.[0].length ?? 0
  if (slashes % 2 === 1) content = content.slice(0, -1)
  return content
}

/**
 * Repair the JSON text of a cut tool call. A cut after a complete member of
 * the root object is closed as it stands (`lossy: false`; later optional
 * members may still be missing). Any container below the root, or a root array,
 * left open means more was coming (a list cut short, an object begun), and so
 * does a cut inside a value or a key (`lossy: true`) yields the best closed reading
 * as `value` and, as `prefix`, only the members that were complete before it.
 * Valid JSON followed by more text fails: a repair never guesses which part
 * was meant.
 * @param {unknown} input
 * @returns {{ ok: true, value: any, text: string, lossy: boolean, prefix?: any } | { ok: false, reason: string }}
 */
export function repairJson(input) {
  if (typeof input !== 'string') return { ok: false, reason: 'not-text' }
  const text = input.trim()
  if (!text) return { ok: false, reason: 'empty' }
  const whole = parsed(text)
  if (whole.ok) return { ok: true, value: whole.value, text, lossy: false }

  /** @type {Array<{ kind: '{'|'[', state: 'key'|'colon'|'value'|'after', count: number }>} */
  const stack = []
  /** The last point where cutting and closing gives valid JSON. */
  /** @type {{ end: number, closers: string }|undefined} */
  let safe
  let rootDone = false
  let rootStarted = false

  const top = () => stack[stack.length - 1]
  const valueAllowed = () => (stack.length === 0 ? !rootStarted : top().state === 'value')
  const completeValue = (/** @type {number} */ end) => {
    if (stack.length === 0) {
      rootDone = true
      return
    }
    const frame = top()
    frame.state = 'after'
    frame.count += 1
    safe = { end, closers: closersOf(stack) }
  }
  const fail = (/** @type {string} */ reason) => ({ ok: /** @type {false} */ (false), reason })
  /** Close at the last safe point: everything after it is dropped. */
  const atSafe = (/** @type {boolean} */ lossy) => {
    if (!safe) return fail('nothing-complete')
    const candidate = text.slice(0, safe.end).replace(/,\s*$/, '') + safe.closers
    const result = parsed(candidate)
    if (!result.ok) return fail('unrepairable')
    return { ok: /** @type {true} */ (true), value: result.value, text: candidate, lossy, ...(lossy ? { prefix: result.value } : {}) }
  }
  /** Close a value the text ended inside, keeping the safe prefix beside it. */
  const closed = (/** @type {string} */ candidate) => {
    const result = parsed(candidate)
    if (!result.ok) return atSafe(true)
    const prefix = safe ? parsed(text.slice(0, safe.end).replace(/,\s*$/, '') + safe.closers) : { ok: false, value: undefined }
    return { ok: /** @type {true} */ (true), value: result.value, text: candidate, lossy: true, ...(prefix.ok ? { prefix: prefix.value } : {}) }
  }

  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') {
      index += 1
      continue
    }
    if (rootDone) return fail('trailing-text')
    if (char === '{' || char === '[') {
      if (!valueAllowed()) return fail('unexpected-open')
      rootStarted = true
      stack.push({ kind: char, state: char === '{' ? 'key' : 'value', count: 0 })
      index += 1
      safe = { end: index, closers: closersOf(stack) }
      continue
    }
    if (char === '}' || char === ']') {
      const frame = top()
      const kind = char === '}' ? '{' : '['
      if (!frame || frame.kind !== kind) return fail('unexpected-close')
      const empty = frame.count === 0 && (frame.state === 'key' || frame.state === 'value')
      if (frame.state !== 'after' && !empty) return fail('unexpected-close')
      stack.pop()
      index += 1
      completeValue(index)
      continue
    }
    if (char === ',') {
      const frame = top()
      if (!frame || frame.state !== 'after') return fail('unexpected-comma')
      frame.state = frame.kind === '{' ? 'key' : 'value'
      index += 1
      continue
    }
    if (char === ':') {
      const frame = top()
      if (!frame || frame.kind !== '{' || frame.state !== 'colon') return fail('unexpected-colon')
      frame.state = 'value'
      index += 1
      continue
    }
    if (char === '"') {
      const frame = top()
      const isKey = Boolean(frame && frame.kind === '{' && frame.state === 'key')
      if (!isKey && !valueAllowed()) return fail('unexpected-string')
      rootStarted = true
      const end = stringEnd(text, index)
      if (end < 0) {
        // A cut key drops its member; a cut value is closed where it stops.
        if (isKey) return atSafe(true)
        return closed(text.slice(0, index) + '"' + closableContent(text.slice(index + 1)) + '"' + closersOf(stack))
      }
      index = end
      if (isKey) frame.state = 'colon'
      else completeValue(index)
      continue
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      if (!valueAllowed()) return fail('unexpected-number')
      rootStarted = true
      const rest = text.slice(index)
      const match = NUMBER.exec(rest)?.[0] ?? ''
      const written = NUMBER_PREFIX.exec(rest)?.[0] ?? ''
      if (index + written.length >= text.length) {
        // A number at the very end may have lost digits: keep its complete
        // part ("1." reads 1), or drop it when nothing of it is a number ("-").
        return match ? closed(text.slice(0, index + match.length) + closersOf(stack)) : atSafe(true)
      }
      const end = index + match.length
      if (!match) return fail('bad-number')
      index = end
      completeValue(index)
      continue
    }
    const rest = text.slice(index)
    const literal = LITERALS.find(word => rest.startsWith(word))
    if (literal) {
      if (!valueAllowed()) return fail('unexpected-literal')
      rootStarted = true
      index += literal.length
      completeValue(index)
      continue
    }
    if (valueAllowed() && LITERALS.some(word => word.startsWith(rest))) return atSafe(true)
    return fail('unexpected-text')
  }
  if (rootDone) return fail('unrepairable')
  const frame = top()
  if (!frame) return fail('empty')
  // Only the root object's member list may close as it stands; an open list or
  // nested container was still being written.
  // A root object with no member yet was only begun.
  const nested = stack.length > 1 || stack[0].kind === '[' || (stack[0].count === 0 && frame.state !== 'after')
  if (frame.state === 'after') {
    const candidate = text + closersOf(stack)
    const result = parsed(candidate)
    if (!result.ok) return fail('unrepairable')
    return { ok: true, value: result.value, text: candidate, lossy: nested, ...(nested ? { prefix: result.value } : {}) }
  }
  // A dangling key (with or without its colon) loses that member; a trailing
  // comma or a fresh container below the root loses what was coming.
  return atSafe(nested || frame.state === 'colon' || (frame.kind === '{' && frame.state === 'value'))
}

/** @param {unknown} value @param {string} type */
function hasType(value, type) {
  switch (type) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    default: return true
  }
}

/** @param {any} schema @param {unknown} value @param {string} path @param {string[]} errors */
function check(schema, value, path, errors) {
  if (!schema || typeof schema !== 'object') return
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((/** @type {string} */ type) => hasType(value, type))) {
      errors.push(`${path}: expected ${types.join(' or ')}`)
      return
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((/** @type {unknown} */ option) => JSON.stringify(option) === JSON.stringify(value))) {
    errors.push(`${path}: not one of the allowed values`)
  }
  if (hasType(value, 'object')) {
    const record = /** @type {Record<string, unknown>} */ (value)
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) if (!(key in record)) errors.push(`${path}.${key}: required`)
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [key, child] of Object.entries(schema.properties)) {
        if (key in record) check(child, record[key], `${path}.${key}`, errors)
      }
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, position) => check(schema.items, item, `${path}[${position}]`, errors))
  }
}

/**
 * Check tool arguments against the JSON-schema subset tools use: type,
 * required, properties, items and enum. Other keywords are ignored.
 * @param {any} schema
 * @param {unknown} value
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateArgs(schema, value) {
  /** @type {string[]} */
  const errors = []
  check(schema, value, '$', errors)
  return { ok: errors.length === 0, errors }
}

/**
 * Whether a tool only reads. Its `annotations.readOnlyHint` decides when the
 * harness passes one, either way; otherwise only an exact allowlisted name
 * counts. A name is never read for hints beyond the allowlist.
 * @param {string} name
 * @param {ReadonlyArray<any>|undefined} tools
 * @param {ReadonlyArray<string>} [allowlist]
 */
export function isReadOnlyTool(name, tools, allowlist = READ_ONLY_TOOLS) {
  const tool = Array.isArray(tools) ? tools.find(entry => entry && entry.name === name) : undefined
  const hint = tool?.annotations?.readOnlyHint
  if (typeof hint === 'boolean') return hint
  return allowlist.includes(name)
}

/**
 * The one message that asks the next member to finish a cut tool call.
 * @param {{ partial: string, tool: { name: string, parameters?: unknown } }} input
 */
export function regenerationMessage({ partial, tool }) {
  const schema = tool.parameters ? `\nIts parameter schema: ${JSON.stringify(tool.parameters)}` : ''
  const text = `A call to the tool ${tool.name} was cut off while its JSON arguments streamed. The arguments so far:\n${partial}${schema}\n${REGENERATION_INSTRUCTION}`
  return { role: /** @type {'user'} */ ('user'), content: [{ type: /** @type {'text'} */ ('text'), text }] }
}

/**
 * Whether a regenerated value keeps everything the partial one already said:
 * every key of an object with a value that keeps its own, every element of an
 * array in place, every other value equal. Extra keys and a longer array are
 * allowed.
 * @param {unknown} partial
 * @param {unknown} regenerated
 */
export function mergeRegenerated(partial, regenerated) {
  if (partial === undefined) return true
  if (Array.isArray(partial)) {
    return Array.isArray(regenerated) && partial.length <= regenerated.length && partial.every((item, index) => mergeRegenerated(item, regenerated[index]))
  }
  if (partial !== null && typeof partial === 'object') {
    if (regenerated === null || typeof regenerated !== 'object' || Array.isArray(regenerated)) return false
    const target = /** @type {Record<string, unknown>} */ (regenerated)
    return Object.entries(partial).every(([key, value]) => key in target && mergeRegenerated(value, target[key]))
  }
  return Object.is(partial, regenerated)
}
