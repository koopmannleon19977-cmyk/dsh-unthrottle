/**
 * Unpaired UTF-16 surrogates make provider JSON parsers reject the whole
 * request. Paired surrogates (emoji and other astral characters) stay intact.
 * Same expression as pi-ai `sanitizeSurrogates`.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * @param {string} text
 * @returns {string}
 */
export function sanitizeSurrogates(text) {
  return text.isWellFormed() ? text : text.replace(LONE_SURROGATE, '')
}

/**
 * Sanitize every string, including object keys, of a JSON-like value such as
 * a tool-call input. Other values pass through unchanged.
 * @param {unknown} value
 * @returns {any}
 */
export function sanitizeSurrogatesDeep(value) {
  if (typeof value === 'string') return sanitizeSurrogates(value)
  if (Array.isArray(value)) return value.map(sanitizeSurrogatesDeep)
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, inner] of Object.entries(value)) out[sanitizeSurrogates(key)] = sanitizeSurrogatesDeep(inner)
    return out
  }
  return value
}
