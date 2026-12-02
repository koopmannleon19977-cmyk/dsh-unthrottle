/**
 * Issued Sign in with ChatGPT client ids, kept apart from the grants.
 *
 * A first sign-in registers this tool with `dynamic_agent_client`; the
 * callback then carries the issued `oaiapp_…` id. OpenAI's guide says to keep
 * that id and reuse it for later sign-ins, and after an `invalid_grant` on the
 * code exchange to "start a fresh authorization with the issued client ID
 * retained for this attempt". A grant only exists after a successful exchange,
 * so without this file every failed attempt would register a new app in the
 * user's ChatGPT account.
 *
 * The file holds client ids and host ids only. Both are identifiers, not
 * secrets: the client id travels in every authorize URL.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { withFileLock, writeFileAtomic } from './vendor/dsh-atomic-write.js'

const CLIENT_ID = /^oaiapp_[A-Za-z0-9_-]{1,120}$/
/** The one host id shape lib/openai-auth.js produces (`urn:uuid:<uuid>`). */
const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_ENTRIES = 32

/**
 * A host id the sign-in produced, or undefined for anything else. A stored
 * value is untrusted JSON: it goes into the authorize URL, so only the exact
 * shape this tool writes is read back or written.
 * @param {unknown} value
 * @returns {string | undefined}
 */
const hostIdOf = (value) => (typeof value === 'string' && HOST_ID.test(value) ? value : undefined)

/** @param {string} [home] */
export function registrationsPath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(home, 'unthrottle-openai-registrations.json')
}

/** @param {string} [slot] */
const keyOf = (slot) => (slot ? String(slot) : 'default')

/**
 * @typedef {{ clientId: string, hostId?: string, at: string }} Registration
 */

/**
 * @param {string} path
 * @returns {Promise<Record<string, Registration>>}
 */
async function load(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed = JSON.parse(text)
    const entries = parsed && typeof parsed === 'object' && parsed.registrations && typeof parsed.registrations === 'object'
      ? parsed.registrations
      : {}
    // A null-prototype map, so a slot called `constructor` or `__proto__` is an
    // ordinary key instead of Object's prototype or a prototype rewrite.
    /** @type {Record<string, Registration>} */
    const clean = Object.create(null)
    for (const [key, value] of Object.entries(entries)) {
      if (value && typeof value === 'object' && CLIENT_ID.test(String(value.clientId))) {
        const hostId = hostIdOf(value.hostId)
        clean[key] = {
          clientId: String(value.clientId),
          ...(hostId ? { hostId } : {}),
          at: typeof value.at === 'string' ? value.at : ''
        }
      }
    }
    return clean
  } catch {
    return Object.create(null)
  }
}

/**
 * @param {{ path?: string, now?: () => number }} [options]
 */
export function createRegistrations(options = {}) {
  const path = options.path || registrationsPath()
  const now = options.now || Date.now
  return {
    path,
    /**
     * The issued client id kept for an account slot, if any.
     * @param {string} [slot]
     * @returns {Promise<Registration | undefined>}
     */
    async read(slot) {
      const key = keyOf(slot)
      const all = await load(path)
      return Object.hasOwn(all, key) ? all[key] : undefined
    },
    /**
     * Keep the issued client id of a registration the callback just confirmed.
     * Anything that is not an issued id (`dynamic_agent_client`, garbage) is
     * ignored, so a broken callback can never overwrite a good entry.
     * @param {string | undefined} slot
     * @param {{ clientId: string, hostId?: string }} entry
     * @returns {Promise<boolean>} whether the entry was written
     */
    async remember(slot, entry) {
      if (!CLIENT_ID.test(String(entry?.clientId))) return false
      await withFileLock(path, async () => {
        const all = await load(path)
        const hostId = hostIdOf(entry.hostId)
        all[keyOf(slot)] = {
          clientId: String(entry.clientId),
          ...(hostId ? { hostId } : {}),
          at: new Date(now()).toISOString()
        }
        const kept = Object.entries(all)
          .sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)))
          .slice(0, MAX_ENTRIES)
        await writeFileAtomic(path, `${JSON.stringify({ version: 1, registrations: Object.fromEntries(kept) }, null, 2)}\n`, { mode: 0o600 })
      })
      return true
    },
    /**
     * Drop the kept id of a slot, so the next sign-in registers anew.
     * @param {string} [slot]
     */
    async forget(slot) {
      await withFileLock(path, async () => {
        const all = await load(path)
        if (!Object.hasOwn(all, keyOf(slot))) return
        delete all[keyOf(slot)]
        await writeFileAtomic(path, `${JSON.stringify({ version: 1, registrations: all }, null, 2)}\n`, { mode: 0o600 })
      })
    }
  }
}
