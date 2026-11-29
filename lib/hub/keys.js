/**
 * Where BYOK keys come from.
 *
 * The harness credential service resolves a ref from its own store first and
 * then from the ambient layers (process environment, `.env` files), and wants
 * to be asked once per operation so a rotated key reaches the next call without
 * a restart. The key source wraps that contract and falls back to the process
 * environment when no credential service is available (tests, the CLI before a
 * harness exists). It never caches a value and never reports one, only where a
 * key came from.
 */

const REF = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * @typedef {{ value: string, source: string }} ResolvedKey
 * @typedef {{
 *   resolve(env: string): Promise<ResolvedKey|undefined>,
 *   describe(env: string): Promise<{ configured: boolean, source?: string }>
 * }} KeySource
 */

/**
 * @param {unknown} value
 * @returns {string|undefined}
 */
function usable(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text : undefined
}

/**
 * The harness names its store layer `file`; the CLI and the docs call it the
 * store, which is what a user configures with `providers.mjs key set`.
 * @param {unknown} source
 */
function sourceName(source) {
  if (source === 'file') return 'store'
  return typeof source === 'string' && source ? source : 'store'
}

/**
 * @param {{
 *   credentials?: { resolve(ref: any): Promise<{ value: string, source?: string }|undefined> },
 *   toRef?: (name: string) => any,
 *   env?: Record<string, string|undefined>
 * }} [options]
 * @returns {KeySource}
 */
export function createKeySource(options = {}) {
  const env = options.env || process.env
  const credentials = options.credentials
  const toRef = options.toRef || (name => name)

  /** @param {string} name */
  async function resolve(name) {
    if (typeof name !== 'string' || !REF.test(name)) return undefined
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(toRef(name))
        const value = usable(hit?.value)
        if (value) return { value, source: sourceName(hit?.source) }
      } catch {
        // A store that cannot answer is treated like an unset ref; the process
        // environment below still applies.
      }
    }
    const value = usable(env[name])
    return value ? { value, source: 'env' } : undefined
  }

  return {
    resolve,
    async describe(name) {
      const hit = await resolve(name)
      return hit ? { configured: true, source: hit.source } : { configured: false }
    }
  }
}

/**
 * A key source over a fixed map, for tests and for callers that already know
 * the keys.
 * @param {Record<string, string|undefined>} keys
 * @param {string} [source]
 * @returns {KeySource}
 */
export function staticKeySource(keys, source = 'env') {
  return createKeySource({
    credentials: {
      async resolve(name) {
        const value = usable(keys[name])
        return value ? { value, source } : undefined
      }
    },
    env: {}
  })
}
