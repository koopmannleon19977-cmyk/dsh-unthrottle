/**
 * The acknowledgement gate for consumer-plan OAuth routes.
 *
 * A consumer subscription is not a server API: the vendor's usage policy may
 * forbid routing requests through it, so a route that does gets registered only
 * after the human has said so in the plugin row's own config
 * (`compliance: { acknowledged: [anthropic] }`). The gate is pure data: this
 * module never writes a config, the CLI only prints the line the human adds.
 *
 * The hub route reads the policy class from its descriptor
 * (`preset.policy: consumer-oauth`), and the descriptor schema rejects any other
 * policy for these providers; `routes: legacy` has no descriptor, so the same
 * provider list lives here once.
 */

/** Policy class of an OAuth route that runs on a consumer plan. */
export const ACK_POLICY = 'consumer-oauth'

/** Providers the legacy direct route serves on a consumer plan. */
export const CONSUMER_OAUTH = Object.freeze(['anthropic'])

/**
 * Whether a grant id reaches a consumer plan: the provider's own record or a
 * named account of it (`unthrottle/<provider>-<slot>`).
 * @param {string} grant
 */
export function isConsumerGrant(grant) {
  const id = String(grant || '').trim().toLowerCase()
  return CONSUMER_OAUTH.some(provider => id === provider || id.startsWith(`${provider}-`))
}

/** The vendor usage policy a consumer-plan route is acknowledged against. */
export const AUP_URL = 'https://www.anthropic.com/legal/aup'

/**
 * The acknowledged provider ids of a row's config, lower-cased. A malformed
 * value behaves like no acknowledgement: the gate fails closed.
 * @param {{ compliance?: { acknowledged?: unknown } } | undefined} [config]
 * @returns {Set<string>}
 */
export function acknowledgedIn(config) {
  const out = new Set()
  const raw = config && typeof config === 'object' && config.compliance && typeof config.compliance === 'object'
    ? config.compliance.acknowledged
    : undefined
  if (!Array.isArray(raw)) return out
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) out.add(entry.trim().toLowerCase())
  }
  return out
}

/**
 * Whether a legacy subscription route waits for an acknowledgement it does not
 * have. Only the consumer-plan providers are gated; an API-key route never is.
 * @param {string} provider
 * @param {{ compliance?: { acknowledged?: unknown } } | undefined} [config]
 */
export function acknowledgementMissing(provider, config) {
  const id = String(provider || '').trim().toLowerCase()
  if (!CONSUMER_OAUTH.includes(id)) return false
  return !acknowledgedIn(config).has(id)
}

/**
 * The exact line the unthrottle row's config needs, for the tile, the CLI and
 * the README. It is a profile patch, so this module never applies it.
 * @param {string} provider
 */
export function patchLine(provider) {
  return `compliance: { acknowledged: [${String(provider || '').trim().toLowerCase()}] }`
}
