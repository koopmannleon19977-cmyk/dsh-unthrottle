/**
 * Endpoint pair of the Sign in with ChatGPT route, with a loopback-only
 * override for the UI check.
 *
 * The in-app sign-in is verifiable without a paid ChatGPT plan only against a
 * fake auth server and a fake api.openai.com. An override that could point the
 * credential flow anywhere would be an exfiltration path, so it is honoured
 * only as a plain `http://127.0.0.1:<port>` or `http://localhost:<port>`
 * origin; every other value is ignored and reported once per process. The
 * issuer and the API resource move with the override: a fake auth server
 * issues tokens for itself, not for auth.openai.com.
 *
 * Two further gates keep the override away from a real sign-in:
 * - the public build never honours it (`edition.js` is a build-time fact), so a
 *   public package always talks to the real service;
 * - a stored grant records the issuer it was signed in under
 *   (`endpointsForGrant`), so a grant from auth.openai.com never sends its
 *   refresh token or bearer token to a loopback listener, and a fake-issued
 *   grant never travels to the real endpoints.
 *
 * The real values stay exported constants, so a test can assert that an unset
 * environment yields exactly them. Both variables take an origin, not a path:
 * the auth endpoints append their documented paths and the API base appends
 * `/v1`, the resource every Sign in with ChatGPT token is bound to.
 */

import { BUILD_EDITION, isPublicEdition } from './edition.js'
import { ProviderError, code } from './errors.js'

export const AUTH_BASE = 'https://auth.openai.com'
export const API_BASE = 'https://api.openai.com/v1'
export const AUTH_BASE_ENV = 'DSH_ABO_OPENAI_AUTH_BASE'
export const API_BASE_ENV = 'DSH_ABO_OPENAI_API_BASE'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost'])

/** Variable names already reported as ignored, so a bad value logs once. */
/** @type {Set<string>} */
const reported = new Set()

/**
 * The origin of a loopback-only base URL, or undefined for anything else.
 * No credentials, no path, no query: the value replaces an origin, and a URL
 * that carries more is a mistake this gate refuses instead of trimming.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function loopbackOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  /** @type {URL} */
  let url
  try {
    url = new URL(value.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:') return undefined
  if (url.username || url.password) return undefined
  if (!LOOPBACK_HOSTS.has(url.hostname)) return undefined
  const port = Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (url.pathname !== '/' || url.search || url.hash) return undefined
  return url.origin
}

/**
 * The override of one variable, or undefined when it is unset or not a
 * loopback origin. The message names the variable and the rule, never the
 * value: an override may embed credentials the log must not carry.
 *
 * @param {string} name
 * @param {Record<string, string | undefined>} env
 * @param {((message: string) => void) | undefined} log
 * @returns {string | undefined}
 */
function overrideOrigin(name, env, log) {
  const raw = env[name]
  if (raw === undefined || raw === '') return undefined
  const origin = loopbackOrigin(raw)
  if (origin) return origin
  if (!reported.has(name)) {
    reported.add(name)
    const line = `${name} is ignored: only an http://127.0.0.1:<port> or http://localhost:<port> base is accepted, so the real OpenAI endpoint stays in use`
    if (typeof log === 'function') log(line)
    else console.warn(line)
  }
  return undefined
}

/** Test hook: forget which variables were already reported. */
export function resetEndpointWarnings() {
  reported.clear()
}

/**
 * The endpoint pair of one auth origin and one API origin, both optional.
 * @param {string | undefined} authOrigin
 * @param {string | undefined} apiOrigin
 * @returns {{ authBase: string, apiBase: string, authorizeUrl: string, tokenUrl: string,
 *   jwksUrl: string, issuer: string, resource: string }}
 */
function pairFor(authOrigin, apiOrigin) {
  const authBase = authOrigin || AUTH_BASE
  const resource = apiOrigin ? `${apiOrigin}/v1` : API_BASE
  return {
    authBase,
    apiBase: resource,
    authorizeUrl: `${authBase}/api/accounts/authorize`,
    tokenUrl: `${authBase}/api/accounts/oauth/token`,
    jwksUrl: `${authBase}/.well-known/jwks.json`,
    // A fake auth server is the issuer of the tokens it signs; the check stays strict.
    issuer: authBase,
    resource
  }
}

/**
 * The effective endpoints of the ChatGPT plan route for a sign-in, where no
 * grant exists yet. Every value derives from the auth base and the API
 * resource, so a fake cannot be reached by one half while the other half talks
 * to the real service.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {((message: string) => void) | undefined} [log]
 * @param {string} [edition] the build-time edition
 * @returns {{ authBase: string, apiBase: string, authorizeUrl: string, tokenUrl: string,
 *   jwksUrl: string, issuer: string, resource: string }}
 */
export function openaiEndpoints(env = process.env, log, edition = BUILD_EDITION) {
  // A public package has no test hook: it always talks to the real service, so
  // whoever can set the host's environment cannot steer tokens to loopback.
  if (isPublicEdition(edition)) return pairFor(undefined, undefined)
  return pairFor(overrideOrigin(AUTH_BASE_ENV, env, log), overrideOrigin(API_BASE_ENV, env, log))
}

/**
 * The endpoint pair one stored grant may use.
 *
 * A grant records the issuer its ID token was validated against. Only a grant
 * issued by the configured loopback stand-in may use the override, and only
 * while both halves of the pair point at that stand-in. A grant from
 * `auth.openai.com` therefore always talks to the real endpoints, whatever the
 * environment says, and a fake-issued grant never goes to the real ones.
 *
 * `edition` is the resolved edition where a caller has it: a private build
 * narrowed to `public` by the row config has no test hook either.
 *
 * @param {string | undefined} issuer the grant's recorded issuer
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [edition] the resolved edition, not only the build-time one
 * @returns {{ authBase: string, apiBase: string, authorizeUrl: string, tokenUrl: string,
 *   jwksUrl: string, issuer: string, resource: string }}
 */
export function endpointsForGrant(issuer, env = process.env, edition = BUILD_EDITION) {
  const recorded = typeof issuer === 'string' ? issuer.trim() : ''
  const endpoints = openaiEndpoints(env, undefined, edition)
  if (!recorded || recorded === AUTH_BASE) return pairFor(undefined, undefined)
  if (endpoints.authBase === recorded && endpoints.apiBase !== API_BASE) return endpoints
  throw new ProviderError(
    'the stored ChatGPT grant was issued by a loopback test server that this process is not configured for; sign in again',
    code.AUTH
  )
}
