import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { authorizeUrl, exchangeCode, pkce, randomState, waitForCallback } from './oauth.js'

/**
 * Antigravity sign-in. The route is Cloud Code Assist, so the OAuth client must
 * be the one the Antigravity CLI was built with (or a client of your own that
 * Google issues the same scopes for); the plugin never ships a secret.
 */

export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const REDIRECT_URI = 'http://localhost:8085/oauth/callback'
export const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs'
].join(' ')

/**
 * Where a client pair can come from, in order of precedence: environment, the
 * stored grant, then a private client file outside the repository.
 */
export const CLIENT_ENV = {
  id: 'UNTHROTTLE_ANTIGRAVITY_CLIENT_ID',
  secret: 'UNTHROTTLE_ANTIGRAVITY_CLIENT_SECRET'
}

/** Names 0.8 and earlier read; still honoured. */
export const LEGACY_CLIENT_ENV = {
  id: 'DSH_ABO_ANTIGRAVITY_CLIENT_ID',
  secret: 'DSH_ABO_ANTIGRAVITY_CLIENT_SECRET'
}

/**
 * @param {string} [home] defaults to `$DSH_HOME`
 */
export function defaultClientFile(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  const current = join(home, 'unthrottle-client.json')
  const legacy = join(home, 'abo-providers-client.json')
  return !existsSync(current) && existsSync(legacy) ? legacy : current
}

/**
 * @param {string} path
 * @returns {{ clientId?: string, clientSecret?: string }}
 */
function readClientFile(path) {
  try {
    // Editors and PowerShell's UTF8 writer emit a BOM; JSON.parse rejects it.
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    const entry = (parsed && parsed.antigravity) || parsed
    if (!entry || !entry.clientId) return {}
    return {
      clientId: String(entry.clientId),
      clientSecret: entry.clientSecret ? String(entry.clientSecret) : ''
    }
  } catch {
    return {}
  }
}

/**
 * @param {{ clientId?: string, clientSecret?: string } | undefined} grant
 * @param {Record<string, string|undefined>} [env]
 * @param {{ clientFile?: string }} [options] pass an empty string to skip the file
 * @returns {{ clientId: string, clientSecret: string }}
 */
export function resolveClient(grant, env = process.env, options = {}) {
  const clientFile = options.clientFile === undefined ? defaultClientFile() : options.clientFile
  const fromFile = clientFile ? readClientFile(clientFile) : {}
  const clientId = (env[CLIENT_ENV.id] || env[LEGACY_CLIENT_ENV.id] || grant?.clientId || fromFile.clientId || '').trim()
  const clientSecret = (env[CLIENT_ENV.secret] || env[LEGACY_CLIENT_ENV.secret] || grant?.clientSecret || fromFile.clientSecret || '').trim()
  if (!clientId) {
    throw new Error(
      `no Antigravity OAuth client id. Set ${CLIENT_ENV.id} (and ${CLIENT_ENV.secret}), put clientId/clientSecret into the stored grant, or provide ${defaultClientFile()}.`
    )
  }
  return { clientId, clientSecret }
}

/**
 * @param {{ clientId: string, redirectUri: string, verifier?: string, state?: string }} input
 */
export function buildAuthorizeUrl(input) {
  const { challenge } = pkce({ verifier: input.verifier })
  return authorizeUrl({
    authUrl: AUTH_URL,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    scope: SCOPES,
    state: input.state || randomState(),
    challenge,
    extra: { access_type: 'offline', prompt: 'consent' }
  })
}

/**
 * Run the loopback consent flow with CSRF state verification and return a grant.
 *
 * @param {{
 *   clientId: string, clientSecret?: string, redirectUri?: string,
 *   fetchImpl?: typeof fetch, log?: (message: string) => void,
 *   openBrowser?: (url: string) => void, verifier?: string, state?: string,
 *   waitForCallbackImpl?: typeof waitForCallback, now?: () => number,
 *   timeoutMs?: number, signal?: AbortSignal
 * }} input
 */
export async function login(input) {
  const redirectUri = input.redirectUri || REDIRECT_URI
  const log = input.log || (() => {})
  const now = input.now || Date.now
  const { verifier } = pkce({ verifier: input.verifier })
  const expectedState = input.state || randomState()
  const url = buildAuthorizeUrl({ clientId: input.clientId, redirectUri, verifier, state: expectedState })
  // Announced only once the listener owns its port: before the bind the URL
  // names a port this process may not get, and whoever holds a busy one would
  // receive the code and the state.
  let announced = false
  const announce = () => {
    if (announced) return
    announced = true
    log(`Open this URL and approve access:\n${url}`)
    if (input.openBrowser) {
      try {
        input.openBrowser(url)
      } catch {
        // The printed URL is the fallback.
      }
    }
  }
  const waiter = input.waitForCallbackImpl || waitForCallback
  const wait = waiter({
    redirectUri,
    // Only this attempt's redirect may end the wait, so a local stray request
    // cannot kill the sign-in before the provider's callback arrives.
    state: expectedState,
    onListening: announce,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {})
  })
  // A caller-supplied waiter that reports no listener still announces after it
  // settles; the guard keeps it to one URL either way.
  wait.then(announce, () => {})
  const callback = await wait
  if (callback.error) throw new Error(`authorization denied: ${callback.error}`)
  if (!callback.code) throw new Error('authorization callback carried no code')
  if (callback.state !== expectedState) throw new Error('OAuth state mismatch; possible CSRF or stale callback')
  const tokens = await exchangeCode({
    tokenUrl: TOKEN_URL,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    code: callback.code,
    redirectUri,
    codeVerifier: verifier,
    fetchImpl: input.fetchImpl
  })
  const expiresIn = Number(tokens.expires_in)
  return {
    access: String(tokens.access_token),
    refresh: String(tokens.refresh_token || ''),
    expires: now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
    clientId: input.clientId,
    ...(input.clientSecret ? { clientSecret: input.clientSecret } : {})
  }
}
