/**
 * What a click on a provider tile can do: test the connection, store or remove
 * an API key, switch an opt-in route on or off, and make one of a provider's
 * accounts the active one.
 *
 * Every one of these changes credentials or authority, so they are reachable
 * from the user's page only (the owner-only route), never from the agent tool.
 * A key goes from the request straight into the harness credential store; it
 * is never logged, echoed or written anywhere else.
 */

import { sanitizeSecrets } from '../errors.js'

export const PROVIDER_ROUTE = '/api/unthrottle/provider'
export const PROVIDER_ACTIONS = Object.freeze(['test', 'save-key', 'remove-key', 'opt-in', 'opt-out', 'switch-account'])

const KEY = /^[\x21-\x7e]{8,4096}$/
const ID = /^[a-z][a-z0-9-]{1,31}$/
/** A slot becomes part of the credential record key, so it keeps its own alphabet. */
const SLOT = /^[a-z0-9][a-z0-9-]{0,23}$|^$/

/**
 * An upstream error as text the page may show. Known secrets are cut out of the
 * whole message before it is shortened, so no prefix of a key survives the cut.
 * @param {unknown} error
 * @param {readonly (string|undefined)[]} [secrets]
 */
export function messageOf(error, secrets = []) {
  let text = error instanceof Error ? error.message : String(error)
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[key]')
  }
  return sanitizeSecrets(text, 300)
}

/**
 * @param {{
 *   descriptors: () => readonly any[],
 *   hub: () => any,
 *   credentials: { set(ref: any, value: string): Promise<void>, unset(ref: any): Promise<void> },
 *   toRef: (name: string) => any,
 *   keySource: (env: string) => Promise<{ configured: boolean, source?: string }>,
 *   resolveKey?: (env: string) => Promise<string | undefined>,
 *   setOptIn?: (id: string, on: boolean) => Promise<void>,
 *   accountsOf?: (provider: string) => Promise<Array<{ slot: string, label: string, active: boolean }>>,
 *   switchAccount?: (provider: string, slot: string) => Promise<boolean>,
 *   sync: () => Promise<void>,
 *   timeoutMs?: number
 * }} deps
 */
export function providerActions(deps) {
  const timeoutMs = deps.timeoutMs ?? 20_000

  /** @param {string} id */
  const descriptorOf = (id) => {
    if (typeof id !== 'string' || !ID.test(id)) return undefined
    return deps.descriptors().find(descriptor => descriptor.id === id)
  }

  /** @template T @param {(signal: AbortSignal) => Promise<T>} run */
  const bounded = async (run) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
    try {
      return await run(controller.signal)
    } finally {
      clearTimeout(timer)
    }
  }

  /** @param {string[]} ids */
  const modelsResult = (ids) => ({ models: ids.length, sample: ids.slice(0, 12) })

  return {
    /**
     * @param {{ action?: unknown, id?: unknown, key?: unknown, force?: unknown, provider?: unknown, slot?: unknown }} body
     * @returns {Promise<{ status: number, body: Record<string, unknown> }>}
     */
    async run(body) {
      const action = typeof body?.action === 'string' ? body.action : ''
      if (!PROVIDER_ACTIONS.includes(action)) return { status: 400, body: { ok: false, error: 'unknown-action' } }

      // Accounts belong to the provider, not to one descriptor route, so this
      // action is answered before the descriptor lookup below.
      if (action === 'switch-account') {
        const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
        const slot = typeof body.slot === 'string' ? body.slot.trim() : undefined
        // A malformed provider or slot names no account, not a broken request.
        if (!ID.test(provider) || slot === undefined || !SLOT.test(slot)) return { status: 200, body: { ok: false, error: 'account' } }
        if (typeof deps.accountsOf !== 'function' || typeof deps.switchAccount !== 'function') {
          return { status: 409, body: { ok: false, error: 'editor-unavailable' } }
        }
        /** @type {Array<{ slot: string, label: string, active: boolean }>} */
        let accounts = []
        try {
          const list = await deps.accountsOf(provider)
          if (Array.isArray(list)) accounts = list
        } catch {
          return { status: 200, body: { ok: false, error: 'account' } }
        }
        // Only an account the index knows can be the active one.
        if (!accounts.some(entry => entry && entry.slot === slot)) return { status: 200, body: { ok: false, error: 'account' } }
        let switched = false
        try {
          switched = (await deps.switchAccount(provider, slot)) === true
        } catch {
          switched = false
        }
        if (!switched) return { status: 200, body: { ok: false, error: 'account' } }
    try {
      await deps.sync()
    } catch {
      // the switch already happened; the next sync picks it up
    }
        // The switch already happened; a failing re-read still answers with the known list.
        let after = accounts
        try {
          const list = await deps.accountsOf(provider)
          if (Array.isArray(list)) after = list
        } catch {
          // keep the list read before the switch
        }
        return { status: 200, body: { ok: true, active: slot, accounts: after } }
      }

      const descriptor = descriptorOf(/** @type {string} */ (body.id))
      if (!descriptor) return { status: 404, body: { ok: false, error: 'unknown-provider' } }
      const hub = deps.hub()
      if (!hub) return { status: 409, body: { ok: false, error: 'hub-off' } }

      if (action === 'test') {
        try {
          const infos = await bounded(signal => hub.refreshModels(descriptor.id, signal))
          return { status: 200, body: { ok: true, action, id: descriptor.id, ...modelsResult(infos.map(info => info.id)) } }
        } catch (error) {
          // The stored key may be echoed by the upstream error; cut it out by value.
          const stored = descriptor.auth?.env && deps.resolveKey ? await deps.resolveKey(descriptor.auth.env).catch(() => undefined) : undefined
          return { status: 200, body: { ok: false, action, id: descriptor.id, error: 'test-failed', message: messageOf(error, [stored]) } }
        }
      }

      if (action === 'opt-in' || action === 'opt-out') {
        // Only keyed routes have an opt-in; subscriptions and local servers follow their own policy.
        if (descriptor.auth?.type !== 'api-key') return { status: 400, body: { ok: false, error: 'no-opt-in' } }
        if (!deps.setOptIn) return { status: 409, body: { ok: false, error: 'editor-unavailable' } }
        try {
          await deps.setOptIn(descriptor.id, action === 'opt-in')
          return { status: 200, body: { ok: true, action, id: descriptor.id } }
        } catch (error) {
          return { status: 409, body: { ok: false, action, error: 'config', message: messageOf(error) } }
        }
      }

      if (descriptor.auth?.type !== 'api-key' || !descriptor.auth.env) {
        return { status: 400, body: { ok: false, error: 'no-key-provider' } }
      }
      const ref = deps.toRef(descriptor.auth.env)

      if (action === 'remove-key') {
        const before = await deps.keySource(descriptor.auth.env)
        // Only a key this store holds is removed; an environment variable stays where it is.
        if (before.source === 'store') {
          await deps.credentials.unset(ref)
          await deps.sync()
        }
        const after = await deps.keySource(descriptor.auth.env)
        return {
          status: 200,
          body: { ok: true, action, id: descriptor.id, removed: before.source === 'store', ...(after.configured ? { stillFrom: after.source } : {}) }
        }
      }

      // save-key
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      if (!KEY.test(key)) return { status: 400, body: { ok: false, error: 'key-format' } }
      /** @type {string[] | undefined} */
      let ids
      if (body.force !== true) {
        try {
          const checked = await bounded(signal => hub.checkKey(descriptor.id, key, signal))
          // A provider without a live model list answered from the descriptor: the
          // key was never shown to it, so the save is honest about that.
          if (checked.live) ids = checked.ids
        } catch (error) {
          // The key is not stored: a rejected key would only produce failing routes.
          return { status: 200, body: { ok: false, action, id: descriptor.id, error: 'key-rejected', message: messageOf(error, [key]) } }
        }
      }
      await deps.credentials.set(ref, key)
      await deps.sync()
      return { status: 200, body: { ok: true, action, id: descriptor.id, ...(ids ? modelsResult(ids) : { untested: true }) } }
    }
  }
}
