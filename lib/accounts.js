/**
 * Account index for providers that can hold more than one sign-in.
 *
 * A provider keeps one grant record per account: the default account at
 * `unthrottle/<provider>`, a named account at `unthrottle/<provider>-<slot>`.
 * This index records which slots exist, their display labels and which one is
 * active. Writes go through the same cross-process file lock as the credential
 * store's own lock, so the CLI and a running harness cannot lose an account.
 */

import { readFile } from 'node:fs/promises'

import { writeFileAtomic, withFileLock } from './vendor/dsh-atomic-write.js'

export const ACCOUNTS_VERSION = 1
/** Lower-case slot name; it becomes part of the credential record key. */
export const SLOT = /^[a-z0-9][a-z0-9-]{0,23}$/

/**
 * @typedef {{ slot: string, label: string, addedAt: number, active: boolean }} AccountEntry
 * @typedef {{ version: number, providers: Record<string, { active: string, slots: Record<string, { label: string, addedAt: number }> }> }} AccountsDocument
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSlot(value) {
  const text = String(value || '').trim().toLowerCase()
  return SLOT.test(text) ? text : ''
}

/**
 * @param {string} file
 * @param {{ now?: () => number }} [options]
 */
export function createAccountIndex(file, options = {}) {
  const now = options.now || Date.now

  /** @returns {Promise<AccountsDocument>} */
  async function load() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      return { version: ACCOUNTS_VERSION, providers: {} }
    }
    try {
      const parsed = JSON.parse(text)
      const providers = parsed && typeof parsed.providers === 'object' && parsed.providers ? parsed.providers : {}
      /** @type {AccountsDocument} */
      const document = { version: ACCOUNTS_VERSION, providers: {} }
      for (const [provider, bucket] of Object.entries(providers)) {
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(provider)) continue
        if (!bucket || typeof bucket !== 'object') continue
        /** @type {Record<string, { label: string, addedAt: number }>} */
        const slots = {}
        for (const [slot, entry] of Object.entries(bucket.slots || {})) {
          if (!SLOT.test(slot) || !entry || typeof entry !== 'object') continue
          slots[slot] = {
            label: typeof entry.label === 'string' ? entry.label.slice(0, 60) : slot,
            addedAt: Number.isFinite(entry.addedAt) ? Number(entry.addedAt) : 0
          }
        }
        if (!Object.keys(slots).length) continue
        // '' means the default account, which has no entry in `slots`.
        const active = bucket.active === '' || (typeof bucket.active === 'string' && slots[bucket.active])
          ? bucket.active
          : Object.keys(slots)[0]
        document.providers[provider] = { active, slots }
      }
      return document
    } catch {
      return { version: ACCOUNTS_VERSION, providers: {} }
    }
  }

  /**
   * Exclusive read-modify-write of the index document.
   * @param {(document: AccountsDocument) => AccountsDocument | undefined} mutate
   */
  async function edit(mutate) {
    return withFileLock(`${file}.lock`, async () => {
      const document = await load()
      const next = mutate(document)
      if (!next) return document
      await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      return next
    }, { waitMs: 5_000 })
  }

  return {
    load,
    /**
     * @param {string} provider
     * @returns {Promise<AccountEntry[]>}
     */
    async list(provider) {
      const document = await load()
      const bucket = document.providers[provider]
      if (!bucket) return []
      return Object.entries(bucket.slots).map(([slot, entry]) => ({
        slot,
        label: entry.label,
        addedAt: entry.addedAt,
        active: slot === bucket.active
      }))
    },
    /**
     * @param {string} provider
     * @returns {Promise<string>} the active slot, or '' for the default account
     */
    async activeSlot(provider) {
      const document = await load()
      return document.providers[provider]?.active || ''
    },
    /**
     * @param {string} provider
     * @param {{ slot: string, label?: string }} account
     */
    async add(provider, account) {
      const slot = normalizeSlot(account.slot)
      if (!slot) throw new TypeError(`invalid account slot "${String(account.slot).slice(0, 40)}"`)
      const label = typeof account.label === 'string' && account.label.trim() ? account.label.trim().slice(0, 60) : slot
      await edit(document => {
        const bucket = document.providers[provider] || { active: '', slots: {} }
        bucket.slots[slot] = bucket.slots[slot] || { label, addedAt: now() }
        // Adding a sign-in never switches the active account: the human decides.
        if (typeof bucket.active !== 'string') bucket.active = ''
        document.providers[provider] = bucket
        return document
      })
    },
    /**
     * @param {string} provider
     * @param {string} slot
     * @returns {Promise<boolean>} whether the slot exists
     */
    async activate(provider, slot) {
      const wanted = slot === '' ? '' : normalizeSlot(slot)
      let found = false
      await edit(document => {
        const bucket = document.providers[provider]
        if (!bucket) return undefined
        if (wanted !== '' && !bucket.slots[wanted]) return undefined
        bucket.active = wanted
        found = true
        return document
      })
      return found
    },
    /**
     * @param {string} provider
     * @param {string} slot
     * @returns {Promise<boolean>} whether a slot was removed
     */
    async remove(provider, slot) {
      const wanted = normalizeSlot(slot)
      let removed = false
      await edit(document => {
        const bucket = document.providers[provider]
        if (!bucket || !bucket.slots[wanted]) return undefined
        delete bucket.slots[wanted]
        removed = true
        if (bucket.active === wanted) bucket.active = Object.keys(bucket.slots)[0] || ''
        if (!Object.keys(bucket.slots).length) delete document.providers[provider]
        return document
      })
      return removed
    }
  }
}

/** The default account index path under a harness home. */
export function accountsPath(dshHome) {
  return `${dshHome.replace(/[\\/]+$/, '')}/unthrottle-accounts.json`
}
