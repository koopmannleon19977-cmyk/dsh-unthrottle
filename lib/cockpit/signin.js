/**
 * In-app sign-in for the subscription providers, driven from the cockpit tile.
 *
 * Claude (OAuth PKCE): `start` returns the authorize URL; the user approves in
 * a browser tab and pastes the `code#state` Anthropic's callback page shows;
 * `complete` exchanges it. xAI (RFC 8628 device grant): `start` returns the
 * verification URL and user code and the host polls until the user approves.
 * ChatGPT (Sign in with ChatGPT): `start` opens a loopback listener on the
 * host and returns the authorize URL; the browser's redirect lands on that
 * listener, so it only works with a browser on the same machine as the host,
 * and a start from a page that lives elsewhere is refused.
 *
 * Everything runs on the host. Responses carry flow ids, URLs, the user code
 * and short state words only: never a token, a verifier or a provider error
 * body. The grant goes straight into the credential store.
 */

import { normalizeSlot } from '../accounts.js'
import { accountFromTokens, pkce, pollDeviceToken, randomState, exchangeCodeJson, refreshExpiresFrom, startDeviceFlow } from '../oauth.js'
import * as openaiAuth from '../openai-auth.js'
import { CLAUDE, XAI, buildClaudeAuthorizeUrl, parseClaudeCodeInput } from '../provider-auth.js'
import { json } from './host.js'

export const SIGNIN_ROUTE = '/api/unthrottle/signin'
/** Providers whose sign-in needs no extra data; a code flow names its token endpoint. */
export const SIGNIN_PROVIDERS = /** @type {const} */ (['anthropic', 'xai', 'openai'])
/** Providers whose browser redirect lands on a loopback listener of the host. */
const LOOPBACK_FLOWS = new Set(['openai'])
/** The addresses a browser on the host itself uses to reach the cockpit. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const FLOW_TTL_MS = 10 * 60 * 1000
const POLL_FAILURES = 3
const ID = /^[A-Za-z0-9_-]{8,64}$/
const MAX_BODY = 4 * 1024

/**
 * @typedef {{ access: string, refresh: string, expires: number }} Grant
 * @typedef {{ slot: string, label: string }} Account
 * @typedef {{ slot: string, label?: string }} Target the account a flow writes, fixed when it starts
 * @typedef {{
 *   id: string, provider: string, kind: 'code'|'device'|'loopback', state: 'pending'|'done'|'error'|'cancelled',
 *   url: string, userCode?: string, error?: string, expiresAt: number, account?: Account, target?: Target,
 *   verifier?: string, expectedState?: string, deviceCode?: string, intervalMs?: number,
 *   abort?: AbortController
 * }} Flow
 */

/**
 * The requested account name as the slot the store writes and the label it
 * shows. An empty or unusable name yields undefined: the unnamed account.
 * @param {unknown} value
 * @returns {Account | undefined}
 */
function accountOf(value) {
  const raw = typeof value === 'string' ? value.trim().slice(0, 60) : ''
  const slot = normalizeSlot(raw)
  return slot ? { slot, label: raw || slot } : undefined
}

/**
 * A short, stable word for a failed ChatGPT sign-in. The page shows a text for
 * it; the provider's own message never leaves the host.
 * @param {unknown} error
 */
export function loopbackError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/cancelled/i.test(message)) return 'cancelled'
  if (/no OAuth callback within/i.test(message)) return 'expired'
  if (/declined/i.test(message)) return 'declined'
  if (/plan usage was not granted/i.test(message)) return 'no-plan'
  if (/state mismatch/i.test(message)) return 'state-mismatch'
  // ID-token messages may name the client id too, so they are matched first.
  if (/id token|id_token/i.test(message)) return 'id-token'
  if (/no issued client id|registration is incomplete|different client id/i.test(message)) return 'registration'
  if (/EADDRINUSE|EACCES|listen|loopback/i.test(message)) return 'loopback'
  if (/rejected the authorization code/i.test(message)) return 'code-rejected'
  if (/token endpoint|token exchange|invalid_grant|oauth\/token/i.test(message)) return 'token'
  return 'failed'
}

/** Code flows carry their own token endpoint, so a second one needs no new branch. */
const CODE_FLOWS = {
  anthropic: { tokenUrl: CLAUDE.TOKEN_URL, clientId: CLAUDE.CLIENT_ID, redirectUri: CLAUDE.REDIRECT_URI }
}

/**
 * Whether the request came from a page whose own address is on this machine.
 * A browser on the host reaches the cockpit through 127.0.0.1 or localhost, so
 * its Origin names a loopback host, and its Referer stands in when no Origin
 * rides along. A request with neither header has no page address to judge
 * (CLI, tests) and stays allowed. 'null' and unparsable addresses name no
 * loopback host either, so they count as remote.
 * @param {Request} request
 */
export function fromHostPage(request) {
  const source = request.headers.get('origin') || request.headers.get('referer') || ''
  if (!source) return true
  try {
    return LOOPBACK_HOSTS.has(new URL(source).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * @param {{
 *   store: {
 *     put: (provider: string, grant: Grant, account?: { slot: string, label?: string }) => Promise<any>,
 *     read?: (provider: string, options?: { slot?: string, renewed?: boolean }) => Promise<any>,
 *     activeSlot?: (provider: string) => Promise<string>,
 *     undo?: (provider: string, write: { written: Grant, replaced?: Grant, slot?: string }) => Promise<any>
 *   },
 *   sync?: () => Promise<void>|void,
 *   providers?: readonly string[],
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (message: string) => void,
 *   openaiLogin?: (input: any) => Promise<Grant & Record<string, any>>,
 *   registrations?: {
 *     read: (slot?: string) => Promise<{ clientId: string, hostId?: string } | undefined>,
 *     remember: (slot: string | undefined, entry: { clientId: string, hostId?: string }) => Promise<unknown>
 *   }
 * }} options
 */
export function createSignIn(options) {
  const now = options.now || Date.now
  const sleep = options.sleep || ((/** @type {number} */ ms) => new Promise(resolve => {
    const handle = /** @type {any} */ (setTimeout(resolve, ms))
    handle.unref?.()
  }))
  const allowed = new Set(options.providers || SIGNIN_PROVIDERS)
  /** @type {Map<string, Flow>} */
  const flows = new Map()
  /** Providers that currently own a pending flow, so two starts cannot race. */
  /** @type {Map<string, string>} */
  const reserved = new Map()

  /** Drops the secret material of a flow that is no longer pending. */
  const scrub = (/** @type {Flow} */ flow) => {
    if (flow.state === 'pending') return
    flow.verifier = undefined
    flow.expectedState = undefined
    flow.deviceCode = undefined
    flow.userCode = undefined
    // A loopback flow still listening on its port stops now, not at the timeout.
    flow.abort?.abort()
    flow.abort = undefined
    if (reserved.get(flow.provider) === flow.id) reserved.delete(flow.provider)
  }

  const prune = () => {
    for (const [id, flow] of flows) {
      if (flow.expiresAt + FLOW_TTL_MS < now()) flows.delete(id)
      else if (flow.state === 'pending' && flow.expiresAt < now()) {
        Object.assign(flow, { state: 'error', error: 'expired' })
        scrub(flow)
      }
    }
  }

  /** @param {Flow} flow */
  const view = (flow) => ({
    id: flow.id,
    provider: flow.provider,
    kind: flow.kind,
    state: flow.state,
    ...(flow.account ? { account: flow.account } : {}),
    ...(flow.state === 'pending' ? { url: flow.url, expiresAt: flow.expiresAt } : {}),
    ...(flow.userCode && flow.state === 'pending' ? { userCode: flow.userCode } : {}),
    ...(flow.error ? { error: flow.error } : {})
  })

  /** @param {Flow} flow @param {any} tokens */
  async function finish(flow, tokens) {
    // A grant that lands after cancel or expiry must not be stored.
    if (flow.state !== 'pending') return
    const expiresIn = Number(tokens.expires_in)
    // The login end a refresh cannot extend, when the provider names it.
    const refreshExpires = refreshExpiresFrom(tokens, now())
    await finishGrant(flow, {
      access: String(tokens.access_token),
      refresh: String(tokens.refresh_token || ''),
      expires: now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
      ...(refreshExpires !== undefined ? { refreshExpires } : {}),
      ...accountFromTokens(tokens)
    })
  }

  /** @param {Flow} flow @param {Grant & Record<string, any>} grant */
  async function finishGrant(flow, grant) {
    if (flow.state !== 'pending') return
    if (!grant.refresh) {
      Object.assign(flow, { state: 'error', error: 'no-refresh' })
      scrub(flow)
      return
    }
    /** @type {Grant | undefined} */
    let before
    // The account fixed when the flow started: the snapshot, the write and the
    // undo all use this one slot, whatever the active account is by now.
    const target = flow.target
    try {
      // The record as this attempt finds it, read before the write so a cancel
      // that lands during the write can be undone. An unreadable store ends the
      // sign-in here: without the snapshot an undo could delete a grant the
      // human had before this attempt. A renewal the store could not save yet
      // counts as what the human had: the record under it holds a spent token.
      before = await options.store.read?.(flow.provider, { ...(target ? { slot: target.slot } : {}), renewed: true })
    } catch {
      Object.assign(flow, { state: 'error', error: 'store' })
      scrub(flow)
      return
    }
    // A cancel that landed while the record was read: nothing is written yet.
    if (flow.state !== 'pending') return
    try {
      await options.store.put(flow.provider, grant, target)
    } catch {
      // A cancel that landed meanwhile stands: the flow is not rewritten to an
      // error, and the undo below takes back whatever a partial write left.
      if (flow.state === 'pending') {
        Object.assign(flow, { state: 'error', error: 'store' })
        scrub(flow)
        return
      }
    }
    // A cancel that arrived while the store was writing must not look like
    // success, and must not leave the grant it missed behind: the store puts
    // back what the attempt replaced, unless a later write replaced it again.
    if (flow.state !== 'pending') {
      try {
        await options.store.undo?.(flow.provider, { written: grant, ...(before ? { replaced: before } : {}), ...(target ? { slot: target.slot } : {}) })
      } catch {
        // The next sign-in replaces what stays; the cancel the human asked for still stands.
        options.log?.(`${flow.provider} sign-in was cancelled during the store write and the store could not take it back`)
      }
      return
    }
    Object.assign(flow, { state: 'done' })
    scrub(flow)
    try {
      await options.sync?.()
    } catch {
      // the grant is stored; the next periodic sync picks it up
    }
  }

  /**
   * The account a flow writes, fixed once when it starts: the named one, else
   * the one active now. A switch of the active account while the human signs
   * in must not move the read, the write or the undo to another record.
   * @param {string} provider @param {Account | undefined} account
   * @returns {Promise<Target | undefined>}
   */
  async function pin(provider, account) {
    if (account) return { slot: account.slot, label: account.label }
    const slot = await options.store.activeSlot?.(provider)
    return slot === undefined ? undefined : { slot }
  }

  /** @param {Flow} flow */
  async function pollDevice(flow) {
    let interval = flow.intervalMs || 5000
    let failures = 0
    while (flow.state === 'pending' && now() < flow.expiresAt) {
      await sleep(interval)
      if (flow.state !== 'pending') return
      let polled
      try {
        polled = await pollDeviceToken({ tokenUrl: XAI.TOKEN_URL, clientId: XAI.CLIENT_ID, deviceCode: String(flow.deviceCode), fetchImpl: options.fetchImpl })
      } catch {
        // One timeout or 5xx during a ten-minute wait must not end the sign-in.
        failures += 1
        if (failures >= POLL_FAILURES) {
          Object.assign(flow, { state: 'error', error: 'poll' })
          scrub(flow)
          return
        }
        continue
      }
      failures = 0
      if (polled.status === 'pending') continue
      if (polled.status === 'slow_down') {
        interval += 2000
        continue
      }
      if (polled.status === 'expired') {
        Object.assign(flow, { state: 'error', error: 'expired' })
        scrub(flow)
        return
      }
      await finish(flow, polled.tokens)
      return
    }
    if (flow.state === 'pending') {
      Object.assign(flow, { state: 'error', error: 'expired' })
      scrub(flow)
    }
  }

  /**
   * Start a Sign in with ChatGPT attempt. The listener opens before the URL is
   * handed out, and the attempt keeps running on the host after `start`
   * answers; the page polls the flow like a device flow.
   * @param {string} id @param {string} provider @param {Account | undefined} account @param {Target | undefined} target
   */
  async function startLoopback(id, provider, account, target) {
    const release = () => { if (reserved.get(provider) === id) reserved.delete(provider) }
    /** @type {any} */
    let existing
    try {
      existing = await options.store.read?.(provider, target ? { slot: target.slot } : {})
    } catch {
      existing = undefined
    }
    // No grant yet, but an earlier attempt may have registered already: its
    // issued id is reused instead of registering another app.
    if (!existing?.clientId && options.registrations) {
      try {
        const kept = await options.registrations.read(target?.slot)
        if (kept) existing = { clientId: kept.clientId, ...(kept.hostId ? { hostId: kept.hostId } : {}) }
      } catch {
        // an unreadable file means a new registration, as before
      }
    }
    const controller = new AbortController()
    /** @type {(url: string) => void} */
    let announce = () => {}
    // The URL goes to the page: identity hints never ride along, whatever the
    // login was given.
    const announced = new Promise(resolve => {
      announce = (url) => {
        try {
          const clean = new URL(url)
          clean.searchParams.delete('id_token_hint')
          clean.searchParams.delete('login_hint')
          resolve(clean.toString())
        } catch {
          resolve('')
        }
      }
    })
    // A returning sign-in reuses the issued client id and the host id. The
    // retained ID token and e-mail stay out: the URL goes to the page, and
    // without them OpenAI only shows its account picker once more.
    const login = (options.openaiLogin || openaiAuth.login)({
      ...(existing?.clientId ? { existing: { clientId: String(existing.clientId) } } : {}),
      ...(existing?.hostId ? { hostId: String(existing.hostId) } : {}),
      timeoutMs: FLOW_TTL_MS,
      signal: controller.signal,
      openBrowser: (/** @type {string} */ url) => announce(url),
      ...(options.registrations
        ? {
            onRegistered: async (/** @type {string} */ clientId, /** @type {string} */ hostId) => {
              if (!await options.registrations?.remember(target?.slot, { clientId, hostId })) {
                options.log?.(`sign-in ${provider}: the issued client id has an unexpected shape and was not kept`)
              }
            }
          }
        : {}),
      log: () => {}
    })
    /** @type {{ url?: string, error?: unknown, early?: boolean }} */
    const first = await Promise.race([
      announced.then(url => ({ url: String(url) })),
      login.then(() => ({ early: true }), error => ({ error }))
    ])
    if (!first.url) {
      controller.abort()
      release()
      const word = first.error === undefined ? 'loopback' : loopbackError(first.error)
      options.log?.(`sign-in ${provider}: ${word}`)
      return { ok: false, error: word === 'token' || word === 'failed' ? 'loopback' : word }
    }
    if (reserved.get(provider) !== id) {
      controller.abort()
      return { ok: false, error: 'superseded' }
    }
    /** @type {Flow} */
    const flow = {
      id, provider, kind: 'loopback', state: 'pending', expiresAt: now() + FLOW_TTL_MS,
      url: first.url, abort: controller,
      ...(account ? { account } : {}),
      ...(target ? { target } : {})
    }
    flows.set(id, flow)
    login.then(
      grant => finishGrant(flow, grant),
      error => {
        if (flow.state !== 'pending') return
        const word = loopbackError(error)
        options.log?.(`sign-in ${provider}: ${word}`)
        Object.assign(flow, { state: word === 'cancelled' ? 'cancelled' : 'error', error: word })
        scrub(flow)
      }
    ).catch(() => {
      Object.assign(flow, { state: 'error', error: 'store' })
      scrub(flow)
    })
    return { ok: true, flow: view(flow) }
  }

  return {
    /**
     * @param {string} provider
     * @param {{ account?: string }} [request] a named account to sign in
     */
    async start(provider, request = {}) {
      prune()
      if (!allowed.has(provider)) return { ok: false, error: 'provider' }
      /** @type {Account | undefined} */
      let account
      // An empty name is the unnamed account, a name that cannot be a slot is refused.
      if (request.account !== undefined) {
        const requested = typeof request.account === 'string' ? request.account.trim() : ''
        if (requested) {
          account = accountOf(requested)
          if (!account) return { ok: false, error: 'account' }
        }
      }
      // Reserve the slot synchronously: two clicks must not start two flows, and
      // a failed start has to give the slot back.
      const held = reserved.get(provider)
      if (held) {
        const previous = flows.get(held)
        if (previous && previous.state === 'pending') {
          Object.assign(previous, { state: 'cancelled' })
          scrub(previous)
        }
      }
      const id = randomState().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
      reserved.set(provider, id)

      // The shipped GrantStore answers '' for an account index it cannot read, so
      // resolving the account does not throw there.
      const target = await pin(provider, account)
      // A later start took the slot while the account was resolved.
      if (reserved.get(provider) !== id) return { ok: false, error: 'superseded' }

      if (LOOPBACK_FLOWS.has(provider)) return startLoopback(id, provider, account, target)

      if (provider in CODE_FLOWS) {
        const { verifier } = pkce()
        const expectedState = randomState()
        /** @type {Flow} */
        const flow = {
          id, provider, kind: 'code', state: 'pending', expiresAt: now() + FLOW_TTL_MS,
          url: buildClaudeAuthorizeUrl({ verifier, state: expectedState }), verifier, expectedState,
          ...(account ? { account } : {}),
          ...(target ? { target } : {})
        }
        flows.set(id, flow)
        return { ok: true, flow: view(flow) }
      }

      let started
      try {
        started = await startDeviceFlow({
          deviceCodeUrl: XAI.DEVICE_CODE_URL,
          clientId: XAI.CLIENT_ID,
          scope: XAI.SCOPES,
          fallbackAuthUrl: XAI.DEVICE_AUTH_URL,
          fetchImpl: options.fetchImpl
        })
      } catch {
        if (reserved.get(provider) === id) reserved.delete(provider)
        return { ok: false, error: 'device-start' }
      }
      if (!/^https:\/\//i.test(started.verificationUri)) {
        if (reserved.get(provider) === id) reserved.delete(provider)
        return { ok: false, error: 'device-start' }
      }
      // A later start took the slot while this one waited for the provider.
      if (reserved.get(provider) !== id) return { ok: false, error: 'superseded' }
      /** @type {Flow} */
      const flow = {
        id, provider, kind: 'device', state: 'pending', expiresAt: now() + Math.min(started.expiresInMs, FLOW_TTL_MS),
        url: started.verificationUri, userCode: started.userCode, deviceCode: started.deviceCode, intervalMs: started.intervalMs,
        ...(account ? { account } : {}),
        ...(target ? { target } : {})
      }
      flows.set(id, flow)
      void pollDevice(flow).catch(() => {
        Object.assign(flow, { state: 'error', error: 'poll' })
        scrub(flow)
      })
      return { ok: true, flow: view(flow) }
    },
    /** @param {string} id @param {string} raw */
    async complete(id, raw) {
      prune()
      const flow = flows.get(id)
      if (!flow || flow.kind !== 'code') return { ok: false, error: 'unknown-flow' }
      // A second code for a flow that already signed in (a double submit) is
      // the same success; the page reads ok:false as a failure.
      if (flow.state === 'done') return { ok: true, flow: view(flow) }
      if (flow.state !== 'pending') return { ok: false, error: flow.error || flow.state, flow: view(flow) }
      const target = CODE_FLOWS[/** @type {'anthropic'} */ (flow.provider)]
      if (!target) return { ok: false, error: 'provider' }
      const { code, state } = parseClaudeCodeInput(raw)
      if (!code) return { ok: false, error: 'no-code', flow: view(flow) }
      // Anthropic's callback page always shows code#state; a bare code cannot be
      // tied to this attempt, so it is refused instead of silently accepted.
      if (!state) return { ok: false, error: 'no-state', flow: view(flow) }
      if (state !== flow.expectedState) return { ok: false, error: 'state-mismatch', flow: view(flow) }
      let tokens
      try {
        tokens = await exchangeCodeJson({
          tokenUrl: target.tokenUrl,
          clientId: target.clientId,
          code,
          redirectUri: target.redirectUri,
          codeVerifier: String(flow.verifier),
          state,
          fetchImpl: options.fetchImpl
        })
      } catch {
        // The provider's error body never leaves the host.
        options.log?.(`sign-in ${flow.provider}: code exchange failed`)
        return { ok: false, error: 'exchange', flow: view(flow) }
      }
      await finish(flow, tokens)
      const flowState = String(flow.state)
      // A cancel that overtook the code has no error of its own: it answers
      // with its state, as a flow that was no longer pending does above.
      const error = flow.error || (flowState === 'done' ? undefined : flowState)
      return { ok: flowState === 'done', ...(error ? { error } : {}), flow: view(flow) }
    },
    /** @param {string} id */
    get(id) {
      prune()
      const flow = flows.get(id)
      return flow ? { ok: true, flow: view(flow) } : { ok: false, error: 'unknown-flow' }
    },
    /** @param {string} id */
    cancel(id) {
      const flow = flows.get(id)
      if (flow && flow.state === 'pending') {
        Object.assign(flow, { state: 'cancelled' })
        scrub(flow)
      }
      return { ok: true }
    },
    size: () => flows.size
  }
}

/**
 * @param {{ signIn: ReturnType<typeof createSignIn> }} input
 */
export function signInRoute({ signIn }) {
  return {
    path: SIGNIN_ROUTE,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    /** @param {Request} request */
    async fetch(request) {
      if (request.method === 'GET') {
        const id = new URL(request.url, 'http://localhost').searchParams.get('id') || ''
        if (!ID.test(id)) return json(400, { ok: false, error: 'id' })
        const result = signIn.get(id)
        return json(result.ok ? 200 : 404, result)
      }
      const declared = Number(request.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > MAX_BODY) return json(413, { ok: false, error: 'body' })
      let body
      try {
        const text = await request.text()
        if (text.length > MAX_BODY) return json(413, { ok: false, error: 'body' })
        body = text ? JSON.parse(text) : {}
      } catch {
        return json(400, { ok: false, error: 'invalid' })
      }
      const action = typeof body?.action === 'string' ? body.action : ''
      if (action === 'start') {
        const provider = String(body.provider || '')
        // The listener opens on this host's loopback address; a page from
        // another machine could start it and then wait for a redirect it can
        // never see, holding the provider's slot until the timeout.
        if (LOOPBACK_FLOWS.has(provider) && !fromHostPage(request)) return json(400, { ok: false, error: 'remote' })
        const account = typeof body.account === 'string' ? body.account.slice(0, 64).trim() : ''
        const result = await signIn.start(provider, account ? { account } : {})
        return json(result.ok ? 200 : 400, result)
      }
      const id = typeof body?.id === 'string' ? body.id : ''
      if (!ID.test(id)) return json(400, { ok: false, error: 'id' })
      if (action === 'complete') {
        const result = await signIn.complete(id, typeof body.code === 'string' ? body.code.slice(0, 2048) : '')
        return json(result.ok ? 200 : 400, result)
      }
      if (action === 'cancel') return json(200, signIn.cancel(id))
      return json(400, { ok: false, error: 'unknown-action' })
    }
  }
}
