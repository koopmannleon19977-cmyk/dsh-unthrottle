/**
 * Reader for the YAML subset that provider descriptors use.
 *
 * The plugin ships without dependencies, so descriptors cannot rely on the
 * `yaml` package. This reader accepts exactly the constructs a descriptor
 * needs and refuses everything else with a file/line/column error instead of
 * guessing: nested mappings, sequences of scalars or mappings, comments,
 * quoted and plain scalars, booleans, null and numbers. Anchors, aliases,
 * tags, flow collections and block scalars are rejected on purpose - a
 * registry that silently misreads a descriptor is worse than one that refuses
 * to load it.
 */

export class YamlError extends Error {
  /**
   * @param {string} message
   * @param {{ source?: string, line?: number, column?: number }} [position]
   */
  constructor(message, position = {}) {
    const source = position.source || '<yaml>'
    const line = position.line || 1
    const column = position.column || 1
    super(`${source}:${line}:${column}: ${message}`)
    this.name = 'YamlError'
    this.source = source
    this.line = line
    this.column = column
  }
}

const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const UNSUPPORTED_START = /^[&*!|>%@`[\]{}?#]/
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/
const DECIMAL = /^-?(?:0|[1-9][0-9]*)\.[0-9]+$/

/**
 * Remove a trailing comment, respecting quoted strings. YAML starts a comment
 * only at the beginning of a line or after whitespace, so `a#b` stays a value.
 *
 * @param {string} line
 * @param {string} source
 * @param {number} number
 */
function stripComment(line, source, number) {
  let quote = ''
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = ''
      continue
    }
    if (quote === "'") {
      if (char !== "'") continue
      if (line[index + 1] === "'") index += 1
      else quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index)
  }
  if (quote) throw new YamlError('unterminated quoted string', { source, line: number, column: line.length })
  return line
}

/**
 * @param {string} text
 * @param {string} source
 * @returns {Array<{ indent: number, content: string, line: number }>}
 */
function tokenize(text, source) {
  /** @type {Array<{ indent: number, content: string, line: number }>} */
  const tokens = []
  const lines = text.split(/\r?\n/)
  let documentStart = false
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const line = index + 1
    if (raw.includes('\t')) {
      throw new YamlError('tab characters are not supported; indent with spaces', {
        source,
        line,
        column: raw.indexOf('\t') + 1
      })
    }
    const stripped = stripComment(raw, source, line).replace(/\s+$/, '')
    if (!stripped.trim()) continue
    const content = stripped.trimStart()
    if (content === '---') {
      if (documentStart || tokens.length > 0) {
        throw new YamlError('only one document is supported', { source, line, column: stripped.length - content.length + 1 })
      }
      documentStart = true
      continue
    }
    if (content === '...') throw new YamlError('document end markers are not supported', { source, line, column: 1 })
    if (content.startsWith('%')) throw new YamlError('directives are not supported', { source, line, column: 1 })
    tokens.push({ indent: stripped.length - content.length, content, line })
  }
  return tokens
}

function isSequenceItem(content) {
  return content === '-' || content.startsWith('- ')
}

/**
 * @param {string} raw
 * @param {{ line: number }} token
 * @param {string} source
 * @returns {{ value: string, end: number }}
 */
function readQuoted(raw, token, source) {
  return readQuotedAt(raw, 0, token, source)
}

/**
 * @param {string} text
 * @param {number} start
 * @param {{ line: number }} token
 * @param {string} source
 * @returns {{ value: string, end: number }}
 */
function readQuotedAt(text, start, token, source) {
  const quote = text[start]
  let value = ''
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]
    if (quote === "'") {
      if (char !== "'") {
        value += char
        continue
      }
      if (text[index + 1] === "'") {
        value += "'"
        index += 1
        continue
      }
      return { value, end: index + 1 }
    }
    if (char === '"') return { value, end: index + 1 }
    if (char !== '\\') {
      value += char
      continue
    }
    const escape = text[index + 1]
    if (escape === undefined) break
    const simple = { '"': '"', '\\': '\\', '/': '/', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }
    if (escape === 'u') {
      const hex = text.slice(index + 2, index + 6)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throw new YamlError('invalid \\u escape', { source, line: token.line, column: start + index + 2 })
      }
      value += String.fromCharCode(Number.parseInt(hex, 16))
      index += 5
      continue
    }
    if (escape in simple) {
      value += simple[escape]
      index += 1
      continue
    }
    throw new YamlError(`unsupported escape "\\${escape}"`, { source, line: token.line, column: start + index + 2 })
  }
  throw new YamlError('unterminated quoted string', { source, line: token.line, column: start + 1 })
}

/**
 * @param {string} key
 * @param {{ line: number }} token
 * @param {string} source
 * @param {number} column
 */
function checkKey(key, token, source, column) {
  if (!KEY.test(key)) throw new YamlError(`invalid key "${key}"`, { source, line: token.line, column })
  if (FORBIDDEN_KEYS.has(key)) throw new YamlError(`key "${key}" is not allowed`, { source, line: token.line, column })
}

/**
 * Split one line of a mapping into key and raw value. A plain key ends at the
 * first colon followed by whitespace or the end of the line, which keeps URLs
 * such as `https://host/v1` intact.
 *
 * @param {string} content
 * @param {{ line: number, indent: number }} token
 * @param {string} source
 */
function splitPair(content, token, source) {
  if (content[0] === '"' || content[0] === "'") {
    const quoted = readQuoted(content, token, source)
    const rest = content.slice(quoted.end)
    if (!rest.startsWith(':')) {
      throw new YamlError('expected ":" after the quoted key', { source, line: token.line, column: token.indent + quoted.end + 1 })
    }
    checkKey(quoted.value, token, source, token.indent + 1)
    const value = rest.slice(1).trim()
    return { key: quoted.value, value: value === '' ? undefined : value }
  }
  let separator = -1
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === ':' && (index === content.length - 1 || content[index + 1] === ' ')) {
      separator = index
      break
    }
  }
  if (separator < 0) {
    throw new YamlError('expected "key: value"', { source, line: token.line, column: token.indent + 1 })
  }
  const key = content.slice(0, separator).trim()
  checkKey(key, token, source, token.indent + 1)
  const value = content.slice(separator + 1).trim()
  return { key, value: value === '' ? undefined : value }
}

/**
 * @param {string} content
 */
function looksLikePair(content) {
  if (content[0] === '"' || content[0] === "'") {
    try {
      const quoted = readQuotedAt(content, 0, { line: 1 }, '<probe>')
      return content.slice(quoted.end).startsWith(':')
    } catch {
      return false
    }
  }
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === ':' && (index === content.length - 1 || content[index + 1] === ' ')) return true
  }
  return false
}

/**
 * @param {string} raw
 * @param {{ line: number, indent: number }} token
 * @param {string} source
 * @returns {string|number|boolean|null}
 */
function parseScalar(raw, token, source) {
  const text = raw.trim()
  if (!text) return null
  if (text[0] === '"' || text[0] === "'") {
    const quoted = readQuoted(text, token, source)
    if (text.slice(quoted.end).trim() !== '') {
      throw new YamlError('unexpected text after a quoted value', {
        source,
        line: token.line,
        column: token.indent + quoted.end + 1
      })
    }
    return quoted.value
  }
  if (UNSUPPORTED_START.test(text)) {
    throw new YamlError(`unsupported YAML construct "${text.slice(0, 12)}"; quote the value`, {
      source,
      line: token.line,
      column: token.indent + 1
    })
  }
  if (/^-\s/.test(text)) {
    throw new YamlError('a plain value cannot start with "- "; quote it', { source, line: token.line, column: token.indent + 1 })
  }
  if (text.includes(': ')) {
    throw new YamlError('a plain value containing ": " must be quoted', { source, line: token.line, column: token.indent + 1 })
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  if (INTEGER.test(text)) {
    const number = Number(text)
    if (Number.isSafeInteger(number)) return number
  }
  if (DECIMAL.test(text)) return Number(text)
  return text
}

/**
 * Build the object after validation; `Object.fromEntries` creates ordinary
 * own properties and cannot mutate a prototype.
 * @param {Record<string, any>} map
 */
function plain(map) {
  return Object.fromEntries(Object.entries(map))
}

/**
 * @param {Array<{ indent: number, content: string, line: number }>} tokens
 * @param {{ pos: number }} state
 * @param {number} indent
 * @param {string} source
 */
function parseBlock(tokens, state, indent, source) {
  const token = tokens[state.pos]
  if (!token || token.indent < indent) return null
  if (token.indent !== indent) {
    throw new YamlError('unexpected indentation', { source, line: token.line, column: token.indent + 1 })
  }
  return isSequenceItem(token.content)
    ? parseSequence(tokens, state, indent, source)
    : parseMapping(tokens, state, indent, source)
}

/**
 * @param {Array<{ indent: number, content: string, line: number }>} tokens
 * @param {{ pos: number }} state
 * @param {number} indent
 * @param {string} source
 */
function parseMapping(tokens, state, indent, source) {
  /** @type {Record<string, any>} */
  const map = Object.create(null)
  while (state.pos < tokens.length) {
    const token = tokens[state.pos]
    if (token.indent < indent) break
    if (token.indent > indent) {
      throw new YamlError('unexpected indentation', { source, line: token.line, column: token.indent + 1 })
    }
    if (isSequenceItem(token.content)) break
    state.pos += 1
    const pair = splitPair(token.content, token, source)
    if (pair.key in map) {
      throw new YamlError(`duplicate key "${pair.key}"`, { source, line: token.line, column: token.indent + 1 })
    }
    if (pair.value === undefined) {
      const next = tokens[state.pos]
      if (next && next.indent > indent) {
        map[pair.key] = parseBlock(tokens, state, next.indent, source)
      } else {
        map[pair.key] = null
      }
      continue
    }
    map[pair.key] = parseScalar(pair.value, token, source)
    const next = tokens[state.pos]
    if (next && next.indent > indent) {
      throw new YamlError('multi-line plain values are not supported', { source, line: next.line, column: next.indent + 1 })
    }
  }
  return plain(map)
}

/**
 * @param {Array<{ indent: number, content: string, line: number }>} tokens
 * @param {{ pos: number }} state
 * @param {number} indent
 * @param {string} source
 */
function parseSequence(tokens, state, indent, source) {
  /** @type {any[]} */
  const list = []
  while (state.pos < tokens.length) {
    const token = tokens[state.pos]
    if (token.indent < indent) break
    if (token.indent > indent) {
      throw new YamlError('unexpected indentation', { source, line: token.line, column: token.indent + 1 })
    }
    if (!isSequenceItem(token.content)) break
    const item = token.content === '-' ? '' : token.content.slice(2).trim()
    state.pos += 1
    if (!item) {
      const next = tokens[state.pos]
      list.push(next && next.indent > indent ? parseBlock(tokens, state, next.indent, source) : null)
      continue
    }
    if (looksLikePair(item)) {
      const pair = splitPair(item, { line: token.line, indent: token.indent + 2 }, source)
      if (pair.value === undefined) {
        throw new YamlError('a sequence mapping item needs an inline value', {
          source,
          line: token.line,
          column: token.indent + 3
        })
      }
      /** @type {Record<string, any>} */
      const entry = Object.create(null)
      entry[pair.key] = parseScalar(pair.value, { line: token.line, indent: token.indent + 2 }, source)
      const next = tokens[state.pos]
      if (next && next.indent > indent && !isSequenceItem(next.content)) {
        if (next.indent !== indent + 2) {
          throw new YamlError('continuation keys must align with the first key of the item', {
            source,
            line: next.line,
            column: next.indent + 1
          })
        }
        const rest = parseMapping(tokens, state, next.indent, source)
        for (const [key, value] of Object.entries(rest)) {
          if (key in entry) {
            throw new YamlError(`duplicate key "${key}"`, { source, line: next.line, column: next.indent + 1 })
          }
          entry[key] = value
        }
      }
      list.push(plain(entry))
      continue
    }
    list.push(parseScalar(item, { line: token.line, indent: token.indent + 2 }, source))
    const next = tokens[state.pos]
    if (next && next.indent > indent) {
      throw new YamlError('multi-line plain values are not supported', { source, line: next.line, column: next.indent + 1 })
    }
  }
  return list
}

/**
 * Parse one YAML document from the supported subset.
 *
 * @param {string} text
 * @param {{ source?: string }} [options] source name used in error messages
 * @returns {any} null for an empty document
 */
export function parseYaml(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('yaml: input must be a string')
  const source = options.source || '<yaml>'
  const tokens = tokenize(text, source)
  if (tokens.length === 0) return null
  const state = { pos: 0 }
  const value = parseBlock(tokens, state, tokens[0].indent, source)
  if (state.pos !== tokens.length) {
    const token = tokens[state.pos]
    throw new YamlError('unexpected content after the document', { source, line: token.line, column: token.indent + 1 })
  }
  return value
}
