import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

import { readCapped } from './body.js'
import { sanitizeSecrets } from './errors.js'
import { fetchWithTimeout } from './http.js'
import { listenFetchSafe } from './loopback-port.js'

const TOKEN_TIMEOUT_MS = 25_000

/**
 * PKCE (RFC 7636), CSRF state, loopback redirects, token exchange (form & JSON)
 * and RFC 8628 device-code authorization. Provider-agnostic.
 */

/** Below this an epoch number is read as seconds (see `refreshExpiresFrom`). */
const EPOCH_SECONDS_CEILING = 1e11

/**
 * The end of the login a token response reports, as an ms epoch. This is the
 * one instant a refresh token cannot extend: once it passes, the human has to
 * sign in again. Providers state it in three ways, relative seconds
 * (`refresh_token_expires_in`), relative seconds under Keycloak/xAI's name
 * (`refresh_expires_in`), or an absolute instant (`refresh_token_expires_at` as
 * epoch seconds, epoch ms or an ISO string).
 *
 * @param {any} json the parsed token endpoint response
 * @param {number} [now] response time in ms epoch
 * @returns {number | undefined}
 */
export function refreshExpiresFrom(json, now = Date.now()) {
  if (!json || typeof json !== 'object') return undefined
  for (const field of ['refresh_token_expires_in', 'refresh_expires_in']) {
    const seconds = Number(json[field])
    if (Number.isFinite(seconds) && seconds > 0) return now + seconds * 1000
  }
  const raw = json.refresh_token_expires_at
  // A digit-only string is an epoch number, not a date: Date.parse("0") is the year 2000.
  const at = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw
  if (typeof at === 'number' && Number.isFinite(at) && at > 0) {
    return at < EPOCH_SECONDS_CEILING ? at * 1000 : at
  }
  if (typeof at === 'string' && at) {
    const parsed = Date.parse(at)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * The top-level field names of a token response, sorted. A diagnostic records
 * which fields a provider sends, never what they hold: a name list cannot leak
 * a token into a log, a status card or a bug report.
 *
 * @param {any} json the parsed token endpoint response
 * @returns {string[]}
 */
export function responseFieldNames(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return []
  return Object.keys(json).sort()
}

/** @param {Uint8Array} buffer */
function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** @param {string} verifier */
export function challengeFor(verifier) {
  return base64url(createHash('sha256').update(verifier).digest())
}

/**
 * @param {{ verifier?: string }} [options]
 */
export function pkce(options = {}) {
  const verifier = options.verifier || base64url(randomBytes(32))
  return { verifier, challenge: challengeFor(verifier) }
}

/** Generate a cryptographically random OAuth CSRF state parameter. */
export function randomState() {
  return base64url(randomBytes(24))
}

/**
 * @param {{ authUrl: string, clientId: string, redirectUri: string, scope: string,
 *   state: string, challenge: string, extra?: Record<string, string> }} input
 */
export function authorizeUrl(input) {
  const url = new URL(input.authUrl)
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', input.scope)
  url.searchParams.set('state', input.state)
  url.searchParams.set('code_challenge', input.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  for (const [key, value] of Object.entries(input.extra || {})) url.searchParams.set(key, value)
  return url.toString()
}

/**
 * @param {string} requestUrl
 */
export function parseCallback(requestUrl) {
  const url = new URL(requestUrl, 'http://localhost')
  return {
    code: url.searchParams.get('code') || '',
    state: url.searchParams.get('state') || '',
    error: url.searchParams.get('error') || '',
    // Sign in with ChatGPT issues the client id on a new registration's callback.
    clientId: url.searchParams.get('client_id') || '',
    scope: url.searchParams.get('scope') || ''
  }
}

/**
 * Ask for a port nobody is using. A retry after `EADDRINUSE` needs a concrete
 * number: port 0 cannot go into an authorize URL or a token exchange, because
 * both the browser and the provider have to reach the listener. The walk skips
 * the ports a client refuses (see ./loopback-port.js), so the browser opens the
 * redirect instead of failing it with ERR_UNSAFE_PORT.
 *
 * @param {{ hostname?: string }} [options]
 * @returns {Promise<number>}
 */
export async function freePort({ hostname = '127.0.0.1' } = {}) {
  const server = createServer()
  const port = await listenFetchSafe(server, { host: hostname })
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve(undefined)
    })
  })
  return port
}

/**
 * Wait for one redirect on the loopback address the client registered. The
 * promise settles on the first callback that carries a code or an error, so a
 * stray favicon request cannot satisfy it.
 *
 * With `state`, only a callback carrying exactly that state counts: a local
 * process, or a page steering the browser at the listener
 * (`<img src="http://127.0.0.1:1455/auth/callback?error=x">`), cannot end the
 * sign-in. Such a request is answered 400 and the listener keeps waiting, so
 * the real redirect still arrives. Callers without a state keep the old
 * behaviour and check the state themselves.
 *
 * An aborted `signal` closes the listener and rejects, so a cancelled in-app
 * sign-in frees its port at once instead of after the timeout.
 *
 * `onListening` runs once the port is really bound. A caller that announces the
 * authorize URL must wait for it: announcing before the bind shows a URL for a
 * port this process may not own (a busy fixed port is retried on another one),
 * and whoever holds the busy port would receive the code and the state.
 *
 * @param {{ redirectUri: string, timeoutMs?: number, signal?: AbortSignal,
 *   state?: string, onListening?: () => void }} options
 */
export function waitForCallback({ redirectUri, timeoutMs = 300_000, signal, state, onListening }) {
  const target = new URL(redirectUri)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('sign-in cancelled'))
      return
    }
    const server = createServer((request, response) => {
      const incoming = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`)
      if (incoming.pathname !== target.pathname) {
        response.writeHead(404).end()
        return
      }
      const parsed = parseCallback(request.url || '/')
      if (!parsed.code && !parsed.error) {
        // A stray request (favicon, health check, another app's probe) must not
        // end the wait: only the real callback carries a code or an error.
        response.writeHead(404).end()
        return
      }
      if (state !== undefined && parsed.state !== state) {
        // Not this attempt's redirect: refuse it instead of letting it end the
        // sign-in, and stay bound for the callback the provider will send.
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('OAuth state mismatch\n')
        return
      }
      const safeError = String(parsed.error || '').replace(/[<>&"]/g, '')
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><title>Unthrottle</title><p>${
        safeError ? `Login failed: ${safeError}` : 'Login complete. You can close this tab.'
      }</p>`)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      server.close()
      resolve(parsed)
    })
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      server.close()
      reject(new Error(`no OAuth callback within ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    function onAbort() {
      clearTimeout(timer)
      server.close()
      reject(new Error('sign-in cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    server.once('listening', () => {
      try {
        onListening?.()
      } catch {
        // An announce hook must never cost the callback listener.
      }
    })
    server.on('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    server.listen(Number(target.port || 80), target.hostname.replace(/^\[|\]$/g, ''))
  })
}

/**
 * Form-encoded authorization_code exchange (Google, xAI, OpenAI SIWC).
 *
 * @param {{ tokenUrl: string, clientId: string, clientSecret?: string, code: string,
 *   redirectUri: string, codeVerifier: string, fetchImpl?: typeof fetch,
 *   extra?: Record<string, string> }} input
 */
export async function exchangeCode(input) {
  const fetchImpl = input.fetchImpl || fetch
  /** @type {Record<string, string>} */
  const fields = {
    grant_type: 'authorization_code',
    code: input.code,
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    ...(input.extra || {})
  }
  if (input.clientSecret) fields.client_secret = input.clientSecret
  const response = await fetchWithTimeout(fetchImpl, input.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(fields).toString()
  }, { timeoutMs: TOKEN_TIMEOUT_MS })
  const { text } = await readCapped(response)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = {}
  }
  if (!response.ok || !data.access_token) {
    throw new Error(`token exchange failed with HTTP ${response.status}: ${sanitizeSecrets(text, 300)}`)
  }
  return data
}

/**
 * JSON-encoded authorization_code exchange (Anthropic).
 *
 * @param {{ tokenUrl: string, clientId: string, code: string, redirectUri: string,
 *   codeVerifier: string, state?: string, fetchImpl?: typeof fetch }} input
 */
export async function exchangeCodeJson(input) {
  const fetchImpl = input.fetchImpl || fetch
  const payload = {
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    ...(input.state ? { state: input.state } : {})
  }
  const response = await fetchWithTimeout(fetchImpl, input.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload)
  }, { timeoutMs: TOKEN_TIMEOUT_MS })
  const { text } = await readCapped(response)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = {}
  }
  if (!response.ok || !data.access_token) {
    throw new Error(`token exchange failed with HTTP ${response.status}: ${sanitizeSecrets(text, 300)}`)
  }
  return data
}

/**
 * The account a sign-in grant belongs to, when the token response names it.
 * Anthropic's code exchange returns `account.uuid` and `account.email_address`;
 * a provider that names neither yields an empty result, never an error.
 *
 * @param {any} tokens
 * @returns {{ subject?: string, email?: string }}
 */
export function accountFromTokens(tokens) {
  const account = tokens && typeof tokens === 'object' && tokens.account && typeof tokens.account === 'object'
    ? tokens.account
    : undefined
  const subject = account && typeof account.uuid === 'string' && account.uuid.trim() ? account.uuid.trim() : undefined
  const email = account && typeof account.email_address === 'string' && account.email_address.trim()
    ? account.email_address.trim()
    : undefined
  return { ...(subject ? { subject } : {}), ...(email ? { email } : {}) }
}

/**
 * Start an RFC 8628 OAuth 2.0 Device Authorization request.
 *
 * @param {{ deviceCodeUrl: string, clientId: string, scope: string, fallbackAuthUrl?: string, fetchImpl?: typeof fetch }} input
 */
export async function startDeviceFlow(input) {
  const fetchImpl = input.fetchImpl || fetch
  const response = await fetchWithTimeout(fetchImpl, input.deviceCodeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: input.clientId, scope: input.scope }).toString()
  }, { timeoutMs: TOKEN_TIMEOUT_MS })
  const { text } = await readCapped(response)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = {}
  }
  if (!response.ok || !data.device_code || !data.user_code) {
    throw new Error(`device authorization failed with HTTP ${response.status}: ${sanitizeSecrets(text, 300)}`)
  }
  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri_complete || data.verification_uri || input.fallbackAuthUrl || ''),
    intervalMs: Math.max(Number(data.interval) || 5, 1) * 1000,
    expiresInMs: Math.max(Number(data.expires_in) || 600, 30) * 1000
  }
}

/**
 * Poll the token endpoint once for an RFC 8628 device flow.
 *
 * @param {{ tokenUrl: string, clientId: string, deviceCode: string, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ status: 'pending'|'slow_down'|'expired'|'authorized', tokens?: any }>}
 */
export async function pollDeviceToken(input) {
  const fetchImpl = input.fetchImpl || fetch
  const response = await fetchWithTimeout(fetchImpl, input.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: input.clientId,
      device_code: input.deviceCode
    }).toString()
  }, { timeoutMs: TOKEN_TIMEOUT_MS })
  const { text } = await readCapped(response)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = {}
  }
  if (response.status === 400 || response.status === 403) {
    if (data.error === 'authorization_pending') return { status: 'pending' }
    if (data.error === 'slow_down') return { status: 'slow_down' }
    if (data.error === 'expired_token') return { status: 'expired' }
    throw new Error(`device token poll failed: ${sanitizeSecrets(data.error_description || data.error || text, 300)}`)
  }
  if (!response.ok || !data.access_token) {
    throw new Error(`device token exchange failed with HTTP ${response.status}: ${sanitizeSecrets(text, 300)}`)
  }
  return { status: 'authorized', tokens: data }
}
