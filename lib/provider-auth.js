import {
  accountFromTokens,
  authorizeUrl,
  exchangeCodeJson,
  parseCallback,
  pkce,
  pollDeviceToken,
  randomState,
  refreshExpiresFrom,
  startDeviceFlow
} from './oauth.js'

/**
 * Standalone CLI sign-in flows for Claude Pro/Max (OAuth PKCE with manual
 * callback code paste) and xAI SuperGrok (RFC 8628 Device Authorization Grant).
 */

export const CLAUDE = {
  AUTH_URL: 'https://platform.claude.com/oauth/authorize',
  TOKEN_URL: 'https://platform.claude.com/v1/oauth/token',
  REDIRECT_URI: 'https://platform.claude.com/oauth/code/callback',
  CLIENT_ID: '',
  SCOPES: 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
}

export const XAI = {
  DEVICE_CODE_URL: 'https://auth.x.ai/oauth2/device/code',
  DEVICE_AUTH_URL: 'https://accounts.x.ai/oauth2/device',
  TOKEN_URL: 'https://auth.x.ai/oauth2/token',
  CLIENT_ID: 'b1a00492-073a-47ea-816f-4c329264a828',
  SCOPES: 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write'
}

/**
 * @param {{ clientId?: string, redirectUri?: string, verifier?: string, state?: string }} [input]
 */
export function buildClaudeAuthorizeUrl(input = {}) {
  const { challenge } = pkce({ verifier: input.verifier })
  return authorizeUrl({
    authUrl: CLAUDE.AUTH_URL,
    clientId: input.clientId || CLAUDE.CLIENT_ID,
    redirectUri: input.redirectUri || CLAUDE.REDIRECT_URI,
    scope: CLAUDE.SCOPES,
    state: input.state || randomState(),
    challenge,
    extra: { code: 'true' }
  })
}

/**
 * Parse the pasted result from Anthropic's hosted callback page. Accepts either
 * the raw `<code>#<state>` string shown on the page or a full redirect URL.
 *
 * @param {string} raw
 * @returns {{ code: string, state: string }}
 */
export function parseClaudeCodeInput(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return { code: '', state: '' }
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = parseCallback(trimmed)
    return { code: parsed.code, state: parsed.state }
  }
  const hash = trimmed.indexOf('#')
  if (hash >= 0) {
    return { code: trimmed.slice(0, hash).trim(), state: trimmed.slice(hash + 1).trim() }
  }
  return { code: trimmed, state: '' }
}

/**
 * Run Claude OAuth PKCE sign-in. Because Anthropic's public CLI client uses a
 * hosted callback page (`platform.claude.com/oauth/code/callback`), the caller
 * provides `promptCode` to read the `code#state` pasted by the user.
 *
 * @param {{
 *   clientId?: string, redirectUri?: string, verifier?: string, state?: string,
 *   promptCode: () => Promise<string>, fetchImpl?: typeof fetch,
 *   log?: (msg: string) => void, openBrowser?: (url: string) => void, now?: () => number
 * }} input
 */
export async function loginClaude(input) {
  const clientId = input.clientId || CLAUDE.CLIENT_ID
  const redirectUri = input.redirectUri || CLAUDE.REDIRECT_URI
  const log = input.log || (() => {})
  const now = input.now || Date.now
  const { verifier } = pkce({ verifier: input.verifier })
  const expectedState = input.state || randomState()
  const url = buildClaudeAuthorizeUrl({ clientId, redirectUri, verifier, state: expectedState })

  log(`Open this URL, approve access, then paste the shown code#state value:\n${url}`)
  if (input.openBrowser) {
    try {
      input.openBrowser(url)
    } catch {
      // Printed URL is the fallback.
    }
  }
  const raw = await input.promptCode()
  const { code, state } = parseClaudeCodeInput(raw)
  if (!code) throw new Error('no authorization code entered')
  if (state && state !== expectedState) {
    throw new Error('OAuth state mismatch; paste the code from the tab opened by this run')
  }
  const tokens = await exchangeCodeJson({
    tokenUrl: CLAUDE.TOKEN_URL,
    clientId,
    code,
    redirectUri,
    codeVerifier: verifier,
    state: state || expectedState,
    fetchImpl: input.fetchImpl
  })
  const expiresIn = Number(tokens.expires_in)
  const refreshExpires = refreshExpiresFrom(tokens, now())
  return {
    access: String(tokens.access_token),
    refresh: String(tokens.refresh_token || ''),
    expires: now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
    ...(refreshExpires !== undefined ? { refreshExpires } : {}),
    ...accountFromTokens(tokens)
  }
}

/**
 * Run xAI RFC 8628 Device Authorization sign-in.
 *
 * @param {{
 *   clientId?: string, fetchImpl?: typeof fetch, log?: (msg: string) => void,
 *   openBrowser?: (url: string) => void, now?: () => number,
 *   sleep?: (ms: number) => Promise<void>, timeoutMs?: number
 * }} [input]
 */
export async function loginXai(input = {}) {
  const clientId = input.clientId || XAI.CLIENT_ID
  const log = input.log || (() => {})
  const now = input.now || Date.now
  const sleep = input.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const start = await startDeviceFlow({
    deviceCodeUrl: XAI.DEVICE_CODE_URL,
    clientId,
    scope: XAI.SCOPES,
    fallbackAuthUrl: XAI.DEVICE_AUTH_URL,
    fetchImpl: input.fetchImpl
  })

  log(`Open this URL and confirm code ${start.userCode}:\n${start.verificationUri}`)
  if (input.openBrowser && start.verificationUri && /^https:\/\//i.test(start.verificationUri)) {
    try {
      input.openBrowser(start.verificationUri)
    } catch {
      // Printed URL is the fallback.
    }
  }

  const deadline = now() + Math.min(input.timeoutMs || start.expiresInMs, start.expiresInMs)
  let intervalMs = start.intervalMs
  while (now() < deadline) {
    await sleep(intervalMs)
    const polled = await pollDeviceToken({
      tokenUrl: XAI.TOKEN_URL,
      clientId,
      deviceCode: start.deviceCode,
      fetchImpl: input.fetchImpl
    })
    if (polled.status === 'pending') continue
    if (polled.status === 'slow_down') {
      intervalMs += 2000
      continue
    }
    if (polled.status === 'expired') throw new Error('xAI device authorization expired before approval')
    const tokens = polled.tokens
    const expiresIn = Number(tokens.expires_in)
    const refreshExpires = refreshExpiresFrom(tokens, now())
    return {
      access: String(tokens.access_token),
      refresh: String(tokens.refresh_token || ''),
      expires: now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
      ...(refreshExpires !== undefined ? { refreshExpires } : {})
    }
  }
  throw new Error('xAI device authorization timed out before approval')
}
