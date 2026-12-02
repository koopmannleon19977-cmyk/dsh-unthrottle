import { createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { promisify } from 'node:util'

import { MAX_JSON_BODY_BYTES, readCapped } from './body.js'
import { sanitizeSecrets } from './errors.js'
import { fetchWithTimeout } from './http.js'
import { exchangeCode, freePort, pkce, randomState, refreshExpiresFrom, waitForCallback } from './oauth.js'
import { openaiEndpoints } from './openai-endpoints.js'

const execFileAsync = promisify(execFile)

/**
 * OpenAI Sign in with ChatGPT (SIWC): the one subscription route a vendor
 * documents for open-source and locally hosted apps.
 *
 * Flow: authorize at `auth.openai.com` with `client_id=dynamic_agent_client`
 * and this host's opaque `ext_agent_host_id`; the loopback callback returns the
 * code *and the issued client id*, which token exchange and every later refresh
 * reuse. The ID token is validated against OpenAI's JWKS before anything is
 * stored, and the granted scopes decide whether plan usage is enabled at all.
 *
 * Sources: docs/openai/siwc (sign-in, token reference, errors, preview limits),
 * read 2026-11-28.
 */

export const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize'
export const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token'
export const JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json'
export const RESOURCE = 'https://api.openai.com/v1'
export const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
export const AGENT_NAME = 'DeepSeek Harness'
export const DYNAMIC_CLIENT_ID = 'dynamic_agent_client'
export const CALLBACK_PATH = '/auth/callback'
export const DEFAULT_PORT = 1455

/** Namespace for the host id derivation (fixed, so the value is stable per host). */
const HOST_NAMESPACE = '6f1a3c2e-7d4b-5e8a-9c0d-2b4f6a8c0e1d'

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesOfUuid(uuid) {
  const hex = String(uuid).replace(/-/g, '')
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error('invalid namespace uuid')
  return Buffer.from(hex, 'hex')
}

/**
 * RFC 4122 version 5 (SHA-1) UUID, pinned to the namespace above. A host id
 * must be opaque and stable: it is derived from a machine identifier, hashed,
 * and carries no user identity.
 *
 * @param {string} name
 * @param {string} [namespace]
 */
export function uuidv5(name, namespace = HOST_NAMESPACE) {
  const hash = createHash('sha1').update(bytesOfUuid(namespace)).update(String(name), 'utf8').digest()
  const bytes = Buffer.from(hash.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The machine's own identifier: Windows `MachineGuid`, Linux `/etc/machine-id`,
 * or a hostname/platform fallback. Never a user id, email or username.
 *
 * @returns {Promise<string>}
 */
export async function machineSeed() {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true })
      const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(String(stdout))
      if (match) return `win32:${match[1]}`
    } catch {
      // Fall through to the portable identifiers.
    }
  } else {
    try {
      const id = (await readFile('/etc/machine-id', 'utf8')).trim()
      if (id) return `unix:${id}`
    } catch {
      // Fall through to the portable identifiers.
    }
  }
  return `fallback:${hostname()}:${process.platform}:${process.arch}`
}

/** @type {Promise<string> | undefined} */
let cachedHostId

/**
 * This host's `ext_agent_host_id` (`urn:uuid:…`), stable across restarts.
 * `DSH_ABO_OPENAI_HOST_ID` overrides it; `DSH_ABO_OPENAI_HOST_SEED` replaces the
 * machine seed (both used by tests).
 *
 * @param {{ seed?: string }} [options]
 * @returns {Promise<string>}
 */
export async function hostId(options = {}) {
  const explicit = options.seed || process.env.DSH_ABO_OPENAI_HOST_ID
  if (explicit) return explicit.startsWith('urn:') ? explicit : `urn:uuid:${uuidv5(explicit)}`
  if (options.seed === undefined && process.env.DSH_ABO_OPENAI_HOST_SEED) {
    return `urn:uuid:${uuidv5(`seed:${process.env.DSH_ABO_OPENAI_HOST_SEED}`)}`
  }
  if (!cachedHostId) {
    cachedHostId = (async () => `urn:uuid:${uuidv5(`machine:${await machineSeed()}`)}`)()
  }
  return cachedHostId
}

/** Test hook: forget the cached host id. */
export function resetHostId() {
  cachedHostId = undefined
}

/**
 * The authorize URL. `agent_name_hint` belongs to a first registration only;
 * `id_token_hint`/`login_hint` make a returning sign-in skip the account picker.
 *
 * @param {{ clientId: string, hostId: string, state: string, nonce: string, challenge: string,
 *   redirectUri: string, agentNameHint?: string, idTokenHint?: string, loginHint?: string,
 *   authorizeUrl?: string, resource?: string }} input
 */
export function buildAuthorizeUrl(input) {
  const url = new URL(input.authorizeUrl || AUTHORIZE_URL)
  url.searchParams.set('client_id', input.clientId)
  if (input.clientId === DYNAMIC_CLIENT_ID && input.agentNameHint) {
    url.searchParams.set('agent_name_hint', input.agentNameHint)
  }
  url.searchParams.set('ext_agent_host_id', input.hostId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('scope', SCOPES)
  url.searchParams.set('resource', input.resource || RESOURCE)
  url.searchParams.set('state', input.state)
  url.searchParams.set('nonce', input.nonce)
  url.searchParams.set('code_challenge', input.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (input.idTokenHint) url.searchParams.set('id_token_hint', input.idTokenHint)
  if (input.loginHint) url.searchParams.set('login_hint', input.loginHint)
  return url.toString()
}

/**
 * Decode a JWT's JSON segments without trusting them. Validation is separate.
 * @param {string} token
 */
export function decodeJwt(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) throw new Error('id token is not a JWT')
  const parse = (part) => JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  return { header: parse(parts[0]), payload: parse(parts[1]), signature: parts[2], signed: `${parts[0]}.${parts[1]}` }
}

/**
 * Validate an ID token the way the SIWC docs prescribe: RS256 signature against
 * OpenAI's JWKS, issuer, audience (the issued client id), expiry and the nonce
 * of this authorization attempt. Fails closed: an unverifiable token is never
 * stored.
 *
 * @param {{ idToken: string, clientId: string, nonce?: string, fetchImpl?: typeof fetch,
 *   jwksUrl?: string, now?: () => number, issuer?: string }} input
 * @returns {Promise<{ subject: string, email: string|undefined, payload: Record<string, any> }>}
 */
export async function validateIdToken(input) {
  const fetchImpl = input.fetchImpl || fetch
  const now = input.now || Date.now
  const issuer = input.issuer || 'https://auth.openai.com'
  const decoded = decodeJwt(input.idToken)
  if (decoded.header.alg !== 'RS256') {
    throw new Error(`id token uses ${decoded.header.alg || 'an unknown algorithm'}, expected RS256`)
  }

  const response = await fetchWithTimeout(fetchImpl, input.jwksUrl || JWKS_URL, {
    headers: { Accept: 'application/json' }
  }, { timeoutMs: 5000 })
  if (!response.ok) throw new Error(`id token JWKS fetch failed with HTTP ${response.status}`)
  /** @type {any} */
  let jwks
  try {
    jwks = JSON.parse((await readCapped(response, { maxBytes: MAX_JSON_BODY_BYTES })).text)
  } catch {
    throw new Error('id token JWKS is not a valid JSON document')
  }
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : []
  const candidates = keys.filter(key => key && (key.kty === undefined || key.kty === 'RSA'))
  const matching = decoded.header.kid ? candidates.filter(key => key.kid === decoded.header.kid) : candidates
  if (matching.length === 0) {
    throw new Error(decoded.header.kid
      ? `id token signing key ${decoded.header.kid} is not in the published JWKS`
      : 'the published JWKS carries no RSA signing key')
  }

  const signed = Buffer.from(decoded.signed)
  const signature = Buffer.from(decoded.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  const verified = matching.some(jwk => {
    try {
      return verifySignature('RSA-SHA256', signed, createPublicKey({ key: jwk, format: 'jwk' }), signature)
    } catch {
      return false
    }
  })
  if (!verified) throw new Error('id token signature does not verify')

  const payload = decoded.payload
  if (payload.iss !== issuer) throw new Error(`id token issuer is ${payload.iss}, expected ${issuer}`)
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audience.includes(input.clientId)) {
    throw new Error(`id token audience does not include the issued client id`)
  }
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) * 1000 <= now()) {
    throw new Error('id token is expired')
  }
  if (input.nonce !== undefined && payload.nonce !== input.nonce) {
    throw new Error('id token nonce does not match this authorization attempt')
  }
  const subject = payload.sub ? String(payload.sub) : ''
  if (!subject) throw new Error('id token carries no subject')
  return {
    subject,
    email: payload.email ? String(payload.email) : undefined,
    payload
  }
}

/**
 * One SIWC sign-in: loopback listener first, browser second, then validate the
 * callback, exchange the code with the issued client id, and check that plan
 * usage was actually granted.
 *
 * @param {{
 *   existing?: { clientId?: string, idToken?: string, email?: string },
 *   hostId?: string, port?: number, redirectPath?: string, timeoutMs?: number,
 *   openBrowser?: (url: string) => void, log?: (message: string) => void,
 *   fetchImpl?: typeof fetch, now?: () => number, verifier?: string, state?: string,
 *   nonce?: string, agentName?: string, waitForCallback?: typeof waitForCallback,
 *   signal?: AbortSignal, onRegistered?: (clientId: string, hostId: string) => Promise<unknown> | unknown
 * }} [input]
 */
export async function login(input = {}) {
  const log = input.log || (() => {})
  const now = input.now || Date.now
  // Resolved per sign-in, so an override set before the host starts applies to
  // an already imported module, and a rejected override keeps the real pair.
  const endpoints = openaiEndpoints(process.env, input.log)
  const host = input.hostId || await hostId()
  const existing = input.existing || {}
  const firstRegistration = !existing.clientId
  const clientId = existing.clientId || DYNAMIC_CLIENT_ID

  const { verifier, challenge } = pkce({ verifier: input.verifier })
  const state = input.state || randomState()
  const nonce = input.nonce || base64url(randomBytes(16))
  const path = input.redirectPath || CALLBACK_PATH

  /** @type {{ code: string, state: string, error: string, clientId: string, scope: string }} */
  let callback
  let redirectUri = ''
  let port = input.port ?? DEFAULT_PORT
  for (let attempt = 0; attempt < 2; attempt += 1) {
    redirectUri = `http://127.0.0.1:${port}${path}`
    try {
      const url = buildAuthorizeUrl({
        clientId,
        hostId: host,
        state,
        nonce,
        challenge,
        redirectUri,
        agentNameHint: firstRegistration ? (input.agentName || AGENT_NAME) : undefined,
        idTokenHint: existing.idToken,
        loginHint: existing.email,
        authorizeUrl: endpoints.authorizeUrl,
        resource: endpoints.resource
      })
      // Announced only once the listener owns its port. Before the bind the URL
      // names a port this process may not get (a busy fixed port is retried on
      // another one), and whoever holds that port would receive code and state.
      let announced = false
      const announce = () => {
        if (announced) return
        announced = true
        // The retained ID token and the account hint are credentials/identity:
        // they travel to OpenAI's authorize endpoint only. The printed URL keeps
        // every other parameter, so it stays usable as a manual fallback.
        const display = new URL(url)
        display.searchParams.delete('id_token_hint')
        display.searchParams.delete('login_hint')
        log(`Open this URL and continue with ChatGPT (plan usage is requested):\n${sanitizeSecrets(display.toString(), 2000)}`)
        if (input.openBrowser) {
          try {
            input.openBrowser(url)
          } catch {
            // The printed URL is the fallback.
          }
        }
      }
      const wait = (input.waitForCallback || waitForCallback)({
        redirectUri,
        timeoutMs: input.timeoutMs ?? 300_000,
        // Only this attempt's redirect may end the wait; a local stray request
        // (or a page steering the browser at the listener) cannot.
        state,
        onListening: announce,
        ...(input.signal ? { signal: input.signal } : {})
      })
      // A caller-supplied waiter that reports no listener still announces after
      // it settles; the guard keeps it to one URL per attempt either way.
      wait.then(announce, () => {})
      callback = await wait
      break
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A busy fixed port is the one failure a second attempt can fix, and it
      // needs a real port: the browser has to reach the listener, and the token
      // exchange has to resend the same `redirect_uri`.
      if (attempt === 0 && /EADDRINUSE|address already in use/i.test(message)) {
        const next = await freePort()
        log(`port ${port} is busy; retrying on port ${next}`)
        port = next
        continue
      }
      throw error
    }
  }
  if (!callback) throw new Error('could not open a loopback callback listener')
  if (callback.error) throw new Error(`ChatGPT sign-in was declined (${sanitizeSecrets(callback.error, 100)})`)
  if (callback.state !== state) throw new Error('OAuth state mismatch; start the sign-in again')

  const issuedClientId = callback.clientId || existing.clientId
  if (!issuedClientId || issuedClientId === DYNAMIC_CLIENT_ID) {
    throw new Error('the callback carried no issued client id; the registration is incomplete')
  }
  if (existing.clientId && callback.clientId && callback.clientId !== existing.clientId) {
    throw new Error('the callback returned a different client id than this registration')
  }

  // A new registration exists from here on, whether or not the exchange
  // works: the caller keeps the issued id so a retry reuses it instead of
  // registering yet another app in the user's ChatGPT account.
  if (firstRegistration && input.onRegistered) {
    try {
      await input.onRegistered(issuedClientId, host)
    } catch (error) {
      log(`could not keep the issued client id: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let tokens
  try {
    tokens = await exchangeCode({
      tokenUrl: endpoints.tokenUrl,
      clientId: issuedClientId,
      code: callback.code,
      redirectUri,
      codeVerifier: verifier,
      fetchImpl: input.fetchImpl,
      extra: { resource: endpoints.resource }
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // The guide's answer to this code: discard it and authorize again with the
    // issued client id. Which server-side check failed OpenAI does not say.
    if (/"error"\s*:\s*"invalid_grant"/.test(message)) {
      throw new Error(`ChatGPT rejected the authorization code (invalid_grant); ${message}`)
    }
    throw error
  }

  // Only the token endpoint decides whether plan usage was granted; the
  // callback's `scope` is browser-supplied and therefore not trusted here.
  const scope = String(tokens.scope || '')
  const scopes = scope.split(/\s+/).filter(Boolean)
  if (!scopes.includes(PLAN_SCOPE)) {
    throw new Error(`ChatGPT plan usage was not granted (missing ${PLAN_SCOPE}); approve plan usage for this app and sign in again`)
  }
  if (!tokens.id_token) throw new Error('token response carried no id_token')

  const identity = await validateIdToken({
    idToken: String(tokens.id_token),
    clientId: issuedClientId,
    nonce,
    fetchImpl: input.fetchImpl,
    jwksUrl: endpoints.jwksUrl,
    issuer: endpoints.issuer,
    now
  })

  const expiresIn = Number(tokens.expires_in)
  const refreshExpires = refreshExpiresFrom(tokens, now())
  return {
    access: String(tokens.access_token),
    refresh: String(tokens.refresh_token || ''),
    expires: now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
    clientId: issuedClientId,
    idToken: String(tokens.id_token),
    hostId: host,
    // The auth base this grant was signed in under. A later refresh or API call
    // uses the loopback override only for a grant issued by that same base.
    issuer: endpoints.issuer,
    scopes: scopes.join(' '),
    subject: identity.subject,
    ...(refreshExpires !== undefined ? { refreshExpires } : {}),
    ...(identity.email ? { email: identity.email } : {})
  }
}
