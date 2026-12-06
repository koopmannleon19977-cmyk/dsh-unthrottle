import { readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { MAX_ERROR_BODY_BYTES, MAX_JSON_BODY_BYTES, readCapped } from './body.js'
import { BUILD_EDITION } from './edition.js'
import { ProviderError, code, sanitizeSecrets } from './errors.js'
import { refreshExpiresFrom, responseFieldNames } from './oauth.js'
import { endpointsForGrant } from './openai-endpoints.js'
import { writeFileAtomic } from './vendor/dsh-atomic-write.js'

const REFRESH_TIMEOUT_MS = 25_000

/**
 * Refresh descriptors per provider. A descriptor knows how to exchange a
 * refresh token for a fresh access token; nothing else about a grant is
 * provider-specific.
 * @typedef {{ url: string, clientId: string, clientSecret?: string, body: 'json'|'form', scope?: string,
 *   resource?: string }} RefreshSpec
 * @type {Record<string, RefreshSpec>}
 */
export const REFRESH = {
  anthropic: {
    url: 'https://platform.claude.com/v1/oauth/token',
    clientId: '',
    body: 'json'
  },
  xai: {
    url: 'https://auth.x.ai/oauth2/token',
    clientId: 'b1a00492-073a-47ea-816f-4c329264a828',
    body: 'form'
  },
  // The issued client id and the resource binding both come from the grant.
  openai: {
    url: 'https://auth.openai.com/api/accounts/oauth/token',
    clientId: '',
    body: 'form',
    resource: 'https://api.openai.com/v1'
  },
  antigravity: {
    url: 'https://oauth2.googleapis.com/token',
    clientId: '',
    body: 'form'
  }
}

/**
 * @typedef {{ reason: string, at: number, detail?: string }} BlockInfo
 * @typedef {{ access: string, refresh: string, expires: number, tokenType?: string, clientId?: string,
 *   clientSecret?: string, projectId?: string, paidTierId?: string, updatedAt?: number, blocked?: BlockInfo,
 *   idToken?: string, hostId?: string, scopes?: string, subject?: string, email?: string,
 *   issuer?: string, earliestRefreshAt?: number, refreshExpires?: number }} Grant
 * @typedef {{ kind: 'grant', payload: unknown } | { kind: 'api-key', key?: string, env?: Record<string, string> }} CredentialRecord
 * @typedef {{
 *   read(key: string): Promise<CredentialRecord | undefined>,
 *   modify(key: string, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined>,
 *   remove(key: string): Promise<void>,
 *   readRef(name: string): Promise<string | undefined>,
 *   unsetRef(name: string): Promise<void>
 * }} RecordBackend
 */

/** Providers this store knows about. */
export const CREDENTIAL_PROVIDERS = ['anthropic', 'xai', 'openai', 'antigravity']

/**
 * Scope of this plugin's credential records. DSH names a record's scope after
 * the plugin entry that owns it (the pi-ai route uses `llm-pi-ai`).
 */
export const RECORD_SCOPE = 'unthrottle'

/** Named account slots become the suffix of the provider's record key. */
const SLOT_RE = /^[a-z0-9][a-z0-9-]{0,23}$/

/**
 * The slot a value names, as the record key reads it: trimmed and lower-cased,
 * '' (the provider's own record) when it cannot be a slot.
 * @param {unknown} value
 */
function slotOf(value) {
  const text = String(value || '').trim().toLowerCase()
  return SLOT_RE.test(text) ? text : ''
}

/** The scope 0.5–0.8 (still named dsh-abo-providers) kept its records under. */
export const LEGACY_RECORD_SCOPE = 'abo-providers'

/** @param {string} provider */
export function recordKey(provider) {
  return `${RECORD_SCOPE}/${provider}`
}

/** @param {string} provider */
export function legacyRecordKey(provider) {
  return `${LEGACY_RECORD_SCOPE}/${provider}`
}

/**
 * Move records from the `abo-providers/` scope to `unthrottle/`. A record that
 * already exists under the new scope wins, because only a sign-in after the
 * rename can have written it; the old copy is removed either way so exactly
 * one writable grant per provider remains and no refresh token is held twice.
 *
 * @param {{ records: RecordBackend, providers: readonly string[] }} options
 * @returns {Promise<{ moved: string[], dropped: string[] }>}
 */
export async function migrateRecordScope({ records, providers }) {
  const moved = []
  const dropped = []
  for (const provider of providers) {
    const old = await records.read(legacyRecordKey(provider))
    if (!old) continue
    let wrote = false
    await records.modify(recordKey(provider), async (current) => {
      if (current) return undefined
      wrote = true
      return old
    })
    // Only drop the old copy once the new scope holds a record.
    if (!(await records.read(recordKey(provider)))) continue
    await records.remove(legacyRecordKey(provider))
    if (wrote) moved.push(provider)
    else dropped.push(provider)
  }
  return { moved, dropped }
}

/**
 * The credential reference 0.2–0.4 stored a grant under; read only to migrate it.
 * @param {string} provider
 */
export function legacyRefName(provider) {
  return `ABO_PROVIDERS_${String(provider).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
}

/** The plain grant file 0.2–0.4 kept next to the credential store; read only to migrate it. */
export function legacyGrantFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'abo-providers.json')
}

const OPTIONAL_TEXT = ['tokenType', 'clientId', 'clientSecret', 'projectId', 'paidTierId', 'idToken', 'hostId', 'scopes', 'subject', 'email', 'issuer']

/**
 * The instant a login stops working, from an ms epoch or an ISO string. A login
 * end that a refresh cannot extend (the refresh token's own expiry).
 * @param {unknown} value
 * @returns {number | undefined}
 */
/** How long a failed background refresh waits before the next proactive try. */
export const PROACTIVE_BACKOFF_MS = 5 * 60 * 1000

/**
 * OAuth error codes that mean the stored sign-in is dead, not slow: the
 * provider revoked or already rotated the refresh token. Retrying one of these
 * can only fail again, and with a token a second client also holds it can deepen
 * the block, so the record is blocked until a new sign-in replaces it.
 */
export const DEAD_REFRESH_CODES = Object.freeze(['invalid_grant', 'refresh_token_reused'])

function refreshExpiresOf(value, options = {}) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Foreign sources may write a seconds epoch; below 1e11 (1973 in ms) a
    // number from them is read as seconds. Our own field is always ms.
    return options.foreign && value < 1e11 ? value * 1000 : value
  }
  if (typeof value === 'string' && value) {
    const at = Date.parse(value)
    if (Number.isFinite(at)) return at
  }
  return undefined
}

/**
 * Accept a grant in the record payload shape or in the shapes 0.2–0.4 wrote
 * (`accessToken`/`refreshToken`/`expiresAt`, JSON strings in refs).
 * @param {unknown} raw
 * @returns {Grant | undefined}
 */
export function parseGrant(raw) {
  if (!raw) return undefined
  /** @type {any} the record payload is untrusted JSON from the credential store */
  let parsed = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch {
      return undefined
    }
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  if (parsed.type !== undefined && parsed.type !== 'oauth') return undefined
  const access = parsed.access || parsed.accessToken
  const refresh = parsed.refresh || parsed.refreshToken
  if (!access || !refresh) return undefined
  /** @type {Grant} */
  const grant = {
    access: String(access),
    refresh: String(refresh),
    expires: Number(parsed.expires ?? parsed.expiresAt) || 0
  }
  for (const field of OPTIONAL_TEXT) {
    if (parsed[field]) grant[field] = String(parsed[field])
  }
  if (Number.isFinite(parsed.updatedAt)) grant.updatedAt = Number(parsed.updatedAt)
  if (Number.isFinite(parsed.earliestRefreshAt)) grant.earliestRefreshAt = Number(parsed.earliestRefreshAt)
  // The sign-in's own end: some grants report it, a token refresh cannot move it.
  const refreshExpires = refreshExpiresOf(parsed.refreshExpires) ?? refreshExpiresOf(parsed.refreshTokenExpiresAt, { foreign: true })
  if (refreshExpires !== undefined) grant.refreshExpires = refreshExpires
  if (parsed.blocked && typeof parsed.blocked === 'object' && parsed.blocked.reason) {
    grant.blocked = { reason: String(parsed.blocked.reason), at: Number(parsed.blocked.at) || 0 }
    if (parsed.blocked.detail) grant.blocked.detail = String(parsed.blocked.detail)
  }
  return grant
}

/**
 * The record a grant is stored as. Undefined fields are left out because the
 * credential store only admits JSON-representable values.
 * @param {Grant} grant
 * @returns {CredentialRecord}
 */
function toRecord(grant) {
  /** @type {Record<string, unknown>} */
  const payload = { type: 'oauth', access: grant.access, refresh: grant.refresh, expires: grant.expires }
  for (const field of OPTIONAL_TEXT) {
    if (grant[field]) payload[field] = grant[field]
  }
  if (Number.isFinite(grant.updatedAt)) payload.updatedAt = grant.updatedAt
  if (Number.isFinite(grant.earliestRefreshAt)) payload.earliestRefreshAt = grant.earliestRefreshAt
  if (Number.isFinite(grant.refreshExpires)) payload.refreshExpires = grant.refreshExpires
  if (grant.blocked) {
    payload.blocked = {
      reason: grant.blocked.reason,
      at: grant.blocked.at,
      ...(grant.blocked.detail ? { detail: grant.blocked.detail } : {})
    }
  }
  return { kind: 'grant', payload }
}

/** @param {CredentialRecord | undefined} record */
function grantOf(record) {
  return record && record.kind === 'grant' ? parseGrant(record.payload) : undefined
}

/**
 * @param {string} provider
 * @param {string} [key] the record that was read, when it is not the default one
 */
function noCredential(provider, key = recordKey(provider)) {
  return new ProviderError(
    `no ${provider} grant in the DSH credential store (record ${key}); run "node bin/login.mjs login ${provider}"`,
    code.NO_CREDENTIAL
  )
}

/**
 * @param {string} provider
 * @param {BlockInfo} blocked
 */
function blockedError(provider, blocked) {
  const since = blocked.at ? ` on ${new Date(blocked.at).toISOString()}` : ''
  const login = `"node bin/login.mjs login ${provider}"`
  if (DEAD_REFRESH_CODES.includes(blocked.reason)) {
    // The provider revoked or rotated the refresh token: the stored sign-in is
    // dead, and only a new one can help, so say so plainly.
    return new ProviderError(`${provider} sign-in expired (${blocked.reason})${since}; sign in again now with ${login}`, code.AUTH)
  }
  return new ProviderError(
    `${provider} is disabled after ${blocked.reason}${since}; sign in again with ${login} only once the provider lifted the block`,
    code.AUTH
  )
}

/**
 * The OAuth error code a token endpoint's body names, or undefined. Only a
 * string `error` counts: a nested object (`{"error":{"type":…}}`) does not
 * identify a dead grant, so it must never block the account.
 * @param {ProviderError} error
 * @returns {string|undefined}
 */
function oauthErrorCode(error) {
  const hit = /"error"\s*:\s*"([a-z_]{1,40})"/.exec(String(error.body || ''))
  return hit ? hit[1] : undefined
}

/**
 * @param {string} provider
 * @param {AbortSignal} signal
 */
function abortedRefresh(provider, signal) {
  return new ProviderError(`${provider} refresh was aborted by the caller`, code.ABORTED, { cause: signal.reason })
}

/**
 * Grants live as records in the DSH credential store, one per provider. Every
 * read goes to the store, so a grant renewed or replaced by another process
 * reaches the next request. A refresh runs inside `records.modify`, which is
 * exclusive across processes and hands over the record as it stands once the
 * exclusion starts: whoever comes second finds the renewed grant and uses it
 * instead of spending the rotated refresh token a second time.
 */
export class GrantStore {
  /**
   * @param {{ records: RecordBackend, fetchImpl?: typeof fetch, now?: () => number,
   *   skewMs?: number, failureBackoffMs?: number, refreshTimeoutMs?: number,
   *   edition?: 'private'|'public',
   *   accounts?: any, onAlert?: (event: { type: string, provider: string, reason?: string, code?: string }) => unknown }} options
   */
  constructor(options) {
    if (!options || !options.records) throw new TypeError('GrantStore needs a record backend')
    this.records = options.records
    // The resolved edition (a private build may be narrowed by the row config):
    // a public edition never lets a refresh follow the loopback override.
    this.edition = options.edition || BUILD_EDITION
    this.fetchImpl = options.fetchImpl || fetch
    this.now = options.now || Date.now
    this.skewMs = options.skewMs ?? 120_000
    this.failureBackoffMs = options.failureBackoffMs ?? 30_000
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS
    /** @type {Map<string, Promise<Grant>>} refreshes in flight in this process */
    this.inflight = new Map()
    /** @type {Map<string, { at: number }>} last transient refresh failure per provider */
    this.failures = new Map()
    /**
     * Renewed grants the store failed to save, by the credential record each one
     * renews. The record still holds the spent refresh token, so the entry is the
     * one live token of that account: only a save, a sign-in of the same record,
     * a blocked record or a record that no longer holds `spent` may drop it, never
     * another account's activity. A newer entry of the record replaces the older
     * one; a save or refresh that read the older one leaves the newer alone. It is
     * not keyed by state key, because the bare provider state answers whichever
     * account is active at the time.
     * @type {Map<string, { grant: Grant, spent: string }>}
     */
    this.unsaved = new Map()
    /**
     * Field names of the last token response per provider, for diagnosing a
     * provider that stopped sending the login end. Names only, never values.
     * @type {Map<string, string[]>}
     */
    this.lastTokenFields = new Map()
    /** Optional multi-account index; without it every provider has one grant. */
    this.accounts = options.accounts
    /** Optional alert hook for blocks and terminal refresh failures; ids and codes only. */
    this.onAlert = options.onAlert
  }

  /**
   * The credential record key of a provider's active (or named) account.
   * @param {string} provider
   * @param {string} [slot]
   */
  async keyOf(provider, slot) {
    let wanted = slot
    if (wanted === undefined) {
      try {
        wanted = this.accounts && typeof this.accounts.activeSlot === 'function'
          ? await this.accounts.activeSlot(provider)
          : ''
      } catch {
        wanted = ''
      }
    }
    const text = slotOf(wanted)
    return text ? `${RECORD_SCOPE}/${provider}-${text}` : recordKey(provider)
  }

  /**
   * The key of this process's in-memory state (refresh in flight, failure
   * backoff, token fields) for one account. Without a slot it is the bare
   * provider, exactly as before accounts could be pinned; a pinned account
   * (`slot` given, '' for the default record) gets `provider@slot`, so two
   * accounts of one provider never share a refresh or a backoff. A pinned slot
   * that is also the active account has two in-memory entries for one record;
   * the exclusive `records.modify` re-check keeps them from spending the same
   * refresh token twice. An unsaved renewal does not use this key: it belongs
   * to its record (`unsaved`).
   * @param {string} provider
   * @param {string} [slot]
   */
  stateKey(provider, slot) {
    if (slot === undefined) return provider
    return `${provider}@${slotOf(slot)}`
  }

  /**
   * The accounts of one provider, default account included.
   * @param {string} provider
   * @returns {Promise<Array<{ slot: string, label: string, active: boolean }>>}
   */
  async accountsOf(provider) {
    /** @type {Array<{ slot: string, label: string, active: boolean }>} */
    const list = []
    try {
      const named = this.accounts && typeof this.accounts.list === 'function' ? await this.accounts.list(provider) : []
      for (const entry of named) list.push({ slot: entry.slot, label: entry.label, active: entry.active })
    } catch {
      // an unreadable index behaves like no named accounts
    }
    const defaultGrant = grantOf(await this.records.read(recordKey(provider)))
    const hasDefault = list.some(entry => entry.slot === '')
    if (defaultGrant && !hasDefault) list.unshift({ slot: '', label: 'default', active: !list.some(entry => entry.active) })
    return list
  }

  /**
   * Switch a provider's active account and drop the in-memory state of the
   * active one (backoff, refresh in flight). An unsaved renewal stays: it belongs
   * to its record, which the switch does not touch, and the account still needs it.
   * @param {string} provider
   * @param {string} slot
   */
  async switchAccount(provider, slot) {
    if (!this.accounts || typeof this.accounts.activate !== 'function') return false
    const ok = await this.accounts.activate(provider, slot === '' ? '' : slot)
    if (ok) {
      this.failures.delete(provider)
      this.inflight.delete(provider)
    }
    return ok
  }

  /**
   * @param {string} provider
   * @param {{ slot?: string, renewed?: boolean }} [options] a named account instead of the
   *   active one; `renewed` answers the renewal this process could not save yet in place
   *   of the record whose refresh token it spent. That record is dead: a caller that puts
   *   it back later (a cancelled sign-in restoring what it replaced) would hand the next
   *   refresh a token the provider already rejects.
   * @returns {Promise<Grant | undefined>}
   */
  async read(provider, options = {}) {
    const key = await this.keyOf(provider, options.slot)
    const stored = grantOf(await this.records.read(key))
    if (!options.renewed || !stored || stored.blocked) return stored
    const kept = this.unsaved.get(key)
    return kept && kept.spent === stored.refresh ? kept.grant : stored
  }

  /** @param {string} provider */
  async has(provider) {
    return Boolean(await this.read(provider))
  }

  /**
   * Store a grant from a fresh sign-in. Replaces whatever was stored, a block
   * included: signing in again is how the human lifts it.
   * @param {string} provider
   * @param {Grant} grant
   * @returns {Promise<Grant>}
   */
  async put(provider, grant, options = {}) {
    /** @type {string|undefined} */
    let slot = options.slot
    if (slot === undefined) {
      try {
        slot = this.accounts && typeof this.accounts.activeSlot === 'function'
          ? await this.accounts.activeSlot(provider)
          : ''
      } catch {
        slot = ''
      }
    }
    const account = String(slot || '').trim().toLowerCase()
    if (account && !SLOT_RE.test(account)) {
      throw new TypeError(`invalid account slot "${String(slot).slice(0, 40)}"`)
    }
    const key = await this.keyOf(provider, slot)
    const next = { ...grant, updatedAt: this.now() }
    delete next.blocked
    // The renewal this write replaces, read before it: a refresh that fails
    // its own write while the index is awaited keeps a newer one of the same
    // record.
    const replaced = this.unsaved.get(key)
    await this.records.modify(key, async () => toRecord(next))
    if (slot && this.accounts && typeof this.accounts.add === 'function') {
      await this.accounts.add(provider, { slot, label: options.label })
    }
    this.failures.delete(provider)
    // Only that renewal goes. Another account's, or a newer one of this record,
    // is the one live refresh token of its record; dropping it sends the spent
    // token on the next refresh and blocks that account.
    if (this.unsaved.get(key) === replaced) this.unsaved.delete(key)
    if (options.slot !== undefined) {
      this.failures.delete(this.stateKey(provider, options.slot))
    }
    return next
  }

  /** @param {string} provider */
  async remove(provider, options = {}) {
    const slot = options.slot === undefined
      ? (this.accounts && typeof this.accounts.activeSlot === 'function' ? await this.accounts.activeSlot(provider) : '')
      : options.slot
    const key = await this.keyOf(provider, slot)
    const replaced = this.unsaved.get(key)
    await this.records.remove(key)
    if (slot && this.accounts && typeof this.accounts.remove === 'function') {
      await this.accounts.remove(provider, slot)
    }
    this.failures.delete(provider)
    // The renewal of the record that is gone, not one a sign-in of the same
    // account and a refresh of it kept while the index was awaited.
    if (this.unsaved.get(key) === replaced) this.unsaved.delete(key)
    if (options.slot !== undefined) {
      this.failures.delete(this.stateKey(provider, options.slot))
    }
  }

  /**
   * The account a write without a named one lands in: the active account as
   * `keyOf` reads it, or '' for the provider's own record.
   * @param {string} provider
   * @returns {Promise<string>}
   */
  async activeSlot(provider) {
    try {
      return this.accounts && typeof this.accounts.activeSlot === 'function' ? slotOf(await this.accounts.activeSlot(provider)) : ''
    } catch {
      return ''
    }
  }

  /**
   * Take back a sign-in the human cancelled while its grant was being written:
   * put back the grant it replaced exactly as it was, block and stamps
   * included, or drop the record when the sign-in was the first. Only while the
   * record still holds the refresh token the sign-in wrote, so a later sign-in
   * or a refresh that rotated the token is never undone.
   * @param {string} provider
   * @param {{ written: { refresh: string }, replaced?: Grant, slot?: string }} write
   * @returns {Promise<boolean>} whether the record was taken back
   */
  async undo(provider, { written, replaced, slot }) {
    // One account for the check and the take-back.
    const account = slot === undefined ? await this.activeSlot(provider) : slot
    const key = await this.keyOf(provider, account)
    if (replaced) {
      let undone = false
      await this.records.modify(key, async (current) => {
        if (grantOf(current)?.refresh !== written.refresh) return undefined
        undone = true
        return toRecord(replaced)
      })
      return undone
    }
    // The backend removes outside `modify`, so this check and the removal are two steps.
    if (grantOf(await this.records.read(key))?.refresh !== written.refresh) return false
    await this.remove(provider, { slot: account })
    return true
  }

  /**
   * Keep a provider from sending anything until the human signs in again,
   * e.g. after an account-level policy block.
   * @param {string} provider
   * @param {{ reason: string, detail?: string }} info
   * @param {{ slot?: string, notify?: boolean, expectRefresh?: string }} [options] block a named account instead of the active one;
   *   `notify: false` writes the block without its own `blocked` alert (the
   *   caller raises the event that fits the cause, e.g. `auth`); `expectRefresh`
   *   makes the write a compare-and-set: the block is only written while the
   *   record still holds that refresh token, so a sign-in that landed after the
   *   failure is never blocked by it
   */
  async block(provider, info, options = {}) {
    const at = this.now()
    let applied = false
    await this.records.modify(await this.keyOf(provider, options.slot), async (current) => {
      const grant = grantOf(current)
      if (!grant) return undefined
      // A sign-in may have replaced the grant after the exchange failed; only
      // the record whose refresh token actually failed may be blocked.
      if (options.expectRefresh !== undefined && grant.refresh !== options.expectRefresh) return undefined
      applied = true
      return toRecord({ ...grant, blocked: { reason: info.reason, at, ...(info.detail ? { detail: info.detail } : {}) } })
    })
    // The reason code only; the detail may quote the provider's answer.
    if (applied && options.notify !== false) this.alert({ type: 'blocked', provider, ...(options.slot ? { account: options.slot } : {}), reason: info.reason })
  }

  /**
   * Hand one event to the optional alert hook; a hook failure never reaches the caller.
   * @param {{ type: string, provider: string, reason?: string, code?: string }} event
   */
  alert(event) {
    if (typeof this.onAlert !== 'function') return
    try {
      Promise.resolve(this.onAlert(event)).catch(() => {})
    } catch {
      // alerts are best effort
    }
  }

  /**
   * A grant whose access token stays valid beyond the skew window. After a
   * 401, `force` with the rejected access token renews it unless the store
   * already holds a different, still valid one.
   *
   * `slot` names one account of the provider (a pool member pinned to it);
   * without it the active account answers, as always.
   *
   * `signal` is the caller's abort. When it fires, this caller stops waiting at
   * once; the exchange itself keeps running under the record lock, so another
   * waiter (or the next call) takes the renewed grant instead of spending the
   * rotated refresh token a second time.
   *
   * @param {string} provider
   * @param {{ force?: boolean, rejectedAccess?: string, slot?: string, signal?: AbortSignal }} [options]
   * @returns {Promise<Grant>}
   */
  async fresh(provider, options = {}) {
    const signal = options.signal
    if (signal?.aborted) throw abortedRefresh(provider, signal)
    const state = this.stateKey(provider, options.slot)
    // A renewal this process could not save yet stands in for the spent record.
    const kept = this.unsaved.size > 0 ? await this.saveUnsaved(provider, options) : undefined
    const grant = kept || await this.read(provider, options)
    if (!grant) throw noCredential(provider, await this.keyOf(provider, options.slot))
    if (grant.blocked) throw blockedError(provider, grant.blocked)
    const now = this.now()
    if (!options.force && this.usable(grant, now)) return grant
    if (options.force && this.renewedSince(grant, options.rejectedAccess, now)) return grant

    const failure = this.failures.get(state)
    if (!options.force && failure && now - failure.at < this.failureBackoffMs && this.valid(grant, now)) return grant

    const pending = this.inflight.get(state)
    if (pending) {
      if (!options.force) return this.awaitRefresh(provider, pending, signal)
      // A pass that was not forced may settle for the very token this caller
      // saw rejected: after it succeeds, decide again against the store. A
      // failed pass fails this caller the same way.
      await this.awaitRefresh(provider, pending, signal)
      return this.fresh(provider, options)
    }
    const running = this.refreshUnderLock(provider, options).finally(() => this.inflight.delete(state))
    this.inflight.set(state, running)
    return this.awaitRefresh(provider, running, signal)
  }

  /**
   * The in-flight refresh, or a rejection once the caller's signal aborts. The
   * listeners are removed on either outcome, and both outcomes are handled here
   * so an abort cannot turn the still-running exchange into an unhandled
   * rejection.
   * @param {string} provider
   * @param {Promise<Grant>} running
   * @param {AbortSignal|undefined} signal
   * @returns {Promise<Grant>}
   */
  awaitRefresh(provider, running, signal) {
    if (!signal) return running
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortedRefresh(provider, signal))
        return
      }
      const onAbort = () => reject(abortedRefresh(provider, signal))
      signal.addEventListener('abort', onAbort, { once: true })
      running.then(
        value => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        error => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }

  /**
   * Renew a grant shortly before it expires, so a request does not wait for the
   * token exchange. Only a grant that is still valid, not blocked and inside
   * `withinMs` of its expiry is refreshed; a pass shares the in-flight map with
   * `fresh`, so it never spends the same refresh token twice.
   *
   * @param {string} provider
   * @param {{ withinMs?: number, slot?: string }} [options] `slot` renews a named account
   * @returns {Promise<'refreshed'|'skipped'|'failed'>}
   */
  async refreshSoon(provider, { withinMs = 600_000, slot } = {}) {
    const account = slot === undefined ? {} : { slot }
    const state = this.stateKey(provider, slot)
    try {
      const kept = this.unsaved.size > 0 ? await this.saveUnsaved(provider, account) : undefined
      const grant = kept || await this.read(provider, account)
      if (!grant || grant.blocked) return 'skipped'
      const now = this.now()
      // An expired grant waits for its next request: the request knows whether
      // it still needs the provider, a background pass does not.
      if (!this.valid(grant, now)) return 'skipped'
      if (Number(grant.expires) - now > withinMs) return 'skipped'
      if (this.inflight.has(state)) return 'skipped'
      // A failed pass records a failure like a normal refresh; respect it here
      // because the forced pass below skips the backoff inside `fresh`.
      // The background pass waits longer than a request would: a token that is
      // still valid gives no reason to ask the provider every minute.
      const failure = this.failures.get(state)
      if (failure && now - failure.at < Math.max(this.failureBackoffMs, PROACTIVE_BACKOFF_MS)) return 'skipped'

      // Forced, because a grant inside the window is still `usable`: a plain
      // `fresh` would hand it back without renewing it. The rejected access
      // token makes the exchange adopt a grant another process renewed instead
      // of spending that rotated refresh token a second time.
      const running = this.refreshUnderLock(provider, { force: true, rejectedAccess: grant.access, ...account })
        .finally(() => this.inflight.delete(state))
      this.inflight.set(state, running)
      const next = await running
      // An exchange counts even when the provider reissues the same access
      // token: the grant is renewed when either the token or its end moved.
      const renewed = next && (next.access !== grant.access || Number(next.expires) > Number(grant.expires))
      return renewed ? 'refreshed' : 'skipped'
    } catch {
      // A failed background pass must never reach a caller. Every failure,
      // a rejected refresh token included, starts the proactive backoff.
      this.failures.set(state, { at: this.now() })
      return 'failed'
    }
  }

  /**
   * Retry saving the renewed grant of one account whose write failed. It goes in
   * only over the record whose refresh token the renewal spent; a sign-in or
   * block that happened meanwhile wins and the kept grant is dropped. The entry
   * is found by the record the account resolves to, so a renewal of another
   * account is neither saved over this record nor dropped by this call.
   *
   * The entry it read may be replaced while it waits for the record lock: a
   * refresh that spent that renewal keeps a newer one. The save then writes
   * nothing and drops nothing, and answers with the newer renewal. A record
   * that is blocked, or no longer holds the spent token, drops the entry.
   * @param {string} provider
   * @param {{ slot?: string }} [options]
   * @returns {Promise<Grant | undefined>} the grant while it is still unsaved
   */
  async saveUnsaved(provider, options = {}) {
    const key = await this.keyOf(provider, options.slot)
    const entry = this.unsaved.get(key)
    if (!entry) return undefined
    let saved = true
    try {
      await this.records.modify(key, async (current) => {
        const stored = grantOf(current)
        // Only the entry this call read may be written: a newer one means
        // `entry.spent` is no longer the live token, `entry.grant` is.
        if (this.unsaved.get(key) !== entry) return undefined
        if (!stored || stored.blocked || stored.refresh !== entry.spent) return undefined
        return toRecord(entry.grant)
      })
    } catch {
      saved = false
    }
    // After the await another refresh may hold a newer entry: delete only ours.
    if (saved && this.unsaved.get(key) === entry) this.unsaved.delete(key)
    return this.unsaved.get(key)?.grant
  }

  /**
   * @param {Grant} grant
   * @param {number} now
   */
  usable(grant, now) {
    return Boolean(grant.expires) && now + this.skewMs < grant.expires
  }

  /**
   * @param {Grant} grant
   * @param {number} now
   */
  valid(grant, now) {
    return Boolean(grant.expires) && now < grant.expires
  }

  /**
   * @param {Grant} grant
   * @param {string | undefined} rejectedAccess
   * @param {number} now
   */
  renewedSince(grant, rejectedAccess, now) {
    return Boolean(rejectedAccess) && grant.access !== rejectedAccess && this.valid(grant, now)
  }

  /**
   * @param {string} provider
   * @param {{ force?: boolean, rejectedAccess?: string, slot?: string }} options
   * @returns {Promise<Grant>}
   */
  async refreshUnderLock(provider, options) {
    const state = this.stateKey(provider, options.slot)
    const key = await this.keyOf(provider, options.slot)
    /** @type {{ grant?: Grant, error?: unknown, stored?: Grant, spent?: string, failedRefresh?: string }} */
    let outcome = {}
    /** @type {{ grant: Grant, spent: string } | undefined} */
    let seen
    try {
      await this.records.modify(key, async (current) => {
        const stored = grantOf(current)
        if (!stored) {
          outcome = { error: noCredential(provider, key) }
          return undefined
        }
        if (stored.blocked) {
          outcome = { error: blockedError(provider, stored.blocked) }
          return undefined
        }
        // A renewal this process could not save yet supersedes the record
        // whose refresh token it spent.
        // It is kept by record, so a pinned slot that is also the active account
        // finds it under either state key.
        const entry = this.unsaved.get(key)
        seen = entry
        const base = entry && entry.spent === stored.refresh ? entry.grant : stored
        const now = this.now()
        // Re-decided against the record as it stands inside the exclusion: a
        // process that refreshed meanwhile has left a grant we can use as is.
        if ((!options.force && this.usable(base, now)) || (options.force && this.renewedSince(base, options.rejectedAccess, now))) {
          if (base === stored) {
            outcome = { grant: stored }
            return undefined
          }
          outcome = { grant: base, spent: stored.refresh }
          return toRecord(base)
        }
        try {
          const next = await this.exchange(provider, base, state)
          outcome = { grant: next, spent: stored.refresh }
          return toRecord(next)
        } catch (error) {
          // The record's own refresh token is what the exchange could not use;
          // the block below must only land while the record still holds it.
          outcome = { error, stored: base, failedRefresh: stored.refresh }
          return undefined
        }
      })
      // The entry this write superseded, not one a later refresh kept meanwhile.
      if (outcome.spent !== undefined && this.unsaved.get(key) === seen) this.unsaved.delete(key)
    } catch (error) {
      // The exchange went through but the write did not: the stored refresh
      // token is spent, so the renewed grant lives on here until it is saved.
      if (outcome.spent === undefined || !outcome.grant) throw error
      this.unsaved.set(key, { grant: outcome.grant, spent: outcome.spent })
    }

    if (outcome.grant) {
      this.failures.delete(state)
      return outcome.grant
    }
    const error = outcome.error
    if (error instanceof ProviderError && error.code === code.AUTH && error.status !== undefined) {
      // Terminal: the stored sign-in cannot be renewed any more.
      const oauthError = oauthErrorCode(error)
      // Which event fits the cause: the provider naming a dead grant means the
      // human must sign in, so `auth` is the alert. `blocked` stays for vendors
      // that forbid the use itself (TOS_VIOLATION). The stored block is written
      // without its own alert, so exactly one alert leaves.
      if (oauthError && DEAD_REFRESH_CODES.includes(oauthError)) {
        try {
          await this.block(provider, { reason: oauthError }, {
            ...(options.slot ? { slot: options.slot } : {}),
            notify: false,
            ...(outcome.failedRefresh !== undefined ? { expectRefresh: outcome.failedRefresh } : {})
          })
        } catch {
          // The auth failure below still reaches the caller.
        }
      }
      this.alert({
        type: 'auth',
        provider,
        ...(options.slot ? { account: options.slot } : {}),
        code: oauthError || `http-${error.status}`
      })
      throw new ProviderError(
        `${provider} refresh token was rejected (HTTP ${error.status}); run "node bin/login.mjs login ${provider}"`,
        code.AUTH,
        { status: error.status, body: error.body }
      )
    }
    const stored = outcome.stored
    if (stored && error instanceof ProviderError && (error.code === code.TRANSPORT || error.code === code.TIMEOUT)) {
      const now = this.now()
      this.failures.set(state, { at: now })
      // The access token still works for the moment; the next refresh attempt
      // waits for the backoff instead of stalling every request on the outage.
      if (!options.force && this.valid(stored, now)) return stored
    }
    throw error
  }

  /**
   * Exchange the stored refresh token for a new grant. Runs inside the record
   * exclusion; it never writes anything itself.
   * @param {string} provider
   * @param {Grant} grant
   * @param {string} [state] in-memory key of the account, see `stateKey`
   * @returns {Promise<Grant>}
   */
  async exchange(provider, grant, state = provider) {
    const spec = REFRESH[provider]
    if (!spec) throw new ProviderError(`no refresh endpoint for ${provider}`, code.UNSUPPORTED)

    // The ChatGPT plan token endpoint is the one a loopback fake may replace;
    // the grant's recorded issuer decides whether this process may use it, and
    // the resolved edition decides whether this build has that test hook at
    // all. A grant signed in under auth.openai.com never refreshes on loopback.
    const endpoints = provider === 'openai' ? endpointsForGrant(grant.issuer, process.env, this.edition) : undefined
    const tokenUrl = endpoints ? endpoints.tokenUrl : spec.url
    const resource = endpoints ? endpoints.resource : spec.resource

    const clientId = grant.clientId || spec.clientId
    const clientSecret = grant.clientSecret || spec.clientSecret
    if (!clientId) throw new ProviderError(`no OAuth client id for ${provider}`, code.UNSUPPORTED)

    /** @type {Record<string, string>} */
    const fields = { grant_type: 'refresh_token', refresh_token: grant.refresh }
    if (spec.body === 'form') {
      fields.client_id = clientId
      if (clientSecret) fields.client_secret = clientSecret
      // Sign in with ChatGPT binds every token to its API resource.
      if (resource) fields.resource = resource
    }

    const deadline = AbortSignal.timeout(this.refreshTimeoutMs)
    let response
    try {
      response = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: spec.body === 'form'
          ? { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
          : { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: spec.body === 'form' ? new URLSearchParams(fields).toString() : JSON.stringify({ ...fields, client_id: clientId }),
        signal: deadline
      })
    } catch (error) {
      throw new ProviderError(`${provider} refresh: transport failure`, deadline.aborted ? code.TIMEOUT : code.TRANSPORT, { cause: error })
    }

    if (!response.ok) {
      const body = await bodyWithin(response, deadline, MAX_ERROR_BODY_BYTES).catch(() => '')
      throw new ProviderError(
        `${provider} refresh failed with HTTP ${response.status}`,
        response.status === 400 || response.status === 401 ? code.AUTH : code.TRANSPORT,
        { status: response.status, body: sanitizeSecrets(body, 500) }
      )
    }

    let text
    try {
      text = await bodyWithin(response, deadline, MAX_JSON_BODY_BYTES)
    } catch (error) {
      throw new ProviderError(`${provider} refresh: the token response broke off`, deadline.aborted ? code.TIMEOUT : code.TRANSPORT, { cause: error })
    }
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new ProviderError(`${provider} refresh returned invalid JSON`, code.PROTOCOL)
    }
    const access = data && data.access_token
    if (!access) throw new ProviderError(`${provider} refresh returned no access_token`, code.PROTOCOL)

    const now = this.now()
    const expiresIn = Number(data.expires_in)
    // Names only: this map feeds diagnostics and must never hold a token.
    this.lastTokenFields.set(state, responseFieldNames(data))
    /** @type {Grant} */
    const next = {
      ...grant,
      access,
      refresh: data.refresh_token || grant.refresh,
      expires: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
      updatedAt: now
    }
    // A refresh cannot extend the login: without a fresh value the stored end
    // stands, and only the provider stating one moves it.
    const refreshExpires = refreshExpiresFrom(data, now)
    if (refreshExpires !== undefined) next.refreshExpires = refreshExpires
    // An explicit 0 (Keycloak style) says the login no longer ends.
    else if (Number(data?.refresh_expires_in) === 0 || Number(data?.refresh_token_expires_in) === 0) delete next.refreshExpires
    return next
  }
}

/**
 * The response body, or a rejection once `signal` aborts. The refresh runs
 * inside the record exclusion, so a token endpoint that sends its headers and
 * then stalls must not hold the lock past the refresh deadline. The body is
 * read through the shared cap: an error body is untrusted and capped tightly,
 * a success body generously, but both are bounded.
 * @param {Response} response
 * @param {AbortSignal} signal
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
function bodyWithin(response, signal, maxBytes) {
  return readCapped(response, { maxBytes, signal }).then(result => result.text)
}

/**
 * Move grants that 0.2–0.4 kept in the `ABO_PROVIDERS_*` refs and in the plain
 * grant file into records, then remove those copies so exactly one writable
 * grant per provider remains. A record that already exists wins; the legacy
 * copies of that provider are removed all the same, because they can only be
 * older. Providers outside `providers` keep their file entries.
 *
 * @param {{ records: RecordBackend, providers: readonly string[], legacyFile: string, log: (message: string) => void }} options
 * @returns {Promise<{ migrated: string[], cleaned: string[] }>}
 */
export async function migrateLegacyGrants({ records, providers, legacyFile, log }) {
  /** @type {Record<string, unknown> | undefined} */
  let fileGrants
  let fileReadable = true
  try {
    const parsed = JSON.parse((await readFile(legacyFile, 'utf8')).replace(/^\uFEFF/, ''))
    fileGrants = parsed && typeof parsed.grants === 'object' && parsed.grants ? { ...parsed.grants } : {}
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      fileReadable = false
      log(`legacy grant file ${legacyFile} is unreadable and stays untouched: ${error instanceof Error ? error.name : 'error'}`)
    }
  }

  const migrated = []
  const cleaned = []
  let fileChanged = false
  for (const provider of providers) {
    const refName = legacyRefName(provider)
    const refValue = await records.readRef(refName)
    const legacy = parseGrant(refValue) || parseGrant(fileGrants?.[provider])
    let wrote = false
    if (legacy) {
      await records.modify(recordKey(provider), async (current) => {
        if (current) return undefined
        wrote = true
        return toRecord(legacy)
      })
    }
    if (wrote) migrated.push(provider)
    if (!(await records.read(recordKey(provider)))) continue

    let removed = false
    if (refValue !== undefined) {
      await records.unsetRef(refName)
      removed = true
    }
    if (fileGrants && Object.hasOwn(fileGrants, provider)) {
      delete fileGrants[provider]
      fileChanged = true
      removed = true
    }
    if (removed) cleaned.push(provider)
  }

  if (fileReadable && fileGrants && fileChanged) {
    if (Object.keys(fileGrants).length === 0) {
      await unlink(legacyFile).catch(() => {})
    } else {
      // The writer drops its own temp file when the rename fails. Nothing about
      // the grant store changes here: the lock and the compare-and-set live in
      // `records.modify`, and this retires a legacy copy that a record already
      // supersedes, so no reader decides anything by it.
      await writeFileAtomic(legacyFile, JSON.stringify({ version: 1, grants: fileGrants }, null, 2), { mode: 0o600 })
    }
  }
  return { migrated, cleaned }
}
