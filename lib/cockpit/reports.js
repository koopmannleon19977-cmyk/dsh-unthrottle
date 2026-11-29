/**
 * What the Web half reports about itself: which slots mounted, which prop keys
 * DSH handed them, whether they recognized their own page and whether a render
 * threw. The host keeps the last report per slot in memory so the agent tool
 * can answer "does the page actually work" without a screenshot.
 *
 * Reports arrive through the owner-only route, so they come from the user's
 * signed-in page. They are still treated as untrusted input: only short,
 * whitelisted fields survive, values are never stored except short identifiers.
 */

export const MAX_REPORT_BYTES = 8 * 1024
const MAX_SLOTS = 24
const MAX_KEYS = 40
const IDENT = /^[A-Za-z0-9_.:@/#-]{1,80}$/

/** @param {unknown} value */
const ident = (value) => (typeof value === 'string' && IDENT.test(value) ? value : undefined)

/** @param {unknown} value @param {number} max */
const text = (value, max) => (typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').slice(0, max) : undefined)

/**
 * @param {unknown} raw
 * @returns {{ slot: string, entry: Record<string, unknown> } | undefined}
 */
export function sanitizeReport(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const input = /** @type {Record<string, unknown>} */ (raw)
  const slot = ident(input.slot)
  if (!slot) return undefined
  const keys = Array.isArray(input.propKeys) ? input.propKeys.map(ident).filter(Boolean).slice(0, MAX_KEYS) : []
  const subjectKeys = Array.isArray(input.subjectKeys) ? input.subjectKeys.map(ident).filter(Boolean).slice(0, MAX_KEYS) : []
  /** @type {Record<string, unknown>} */
  const entry = {
    event: input.event === 'error' ? 'error' : 'mounted',
    propKeys: keys,
    ...(subjectKeys.length ? { subjectKeys } : {}),
    ...(ident(input.subject) ? { subject: ident(input.subject) } : {}),
    ...(typeof input.ownPage === 'boolean' ? { ownPage: input.ownPage } : {}),
    ...(typeof input.rendered === 'boolean' ? { rendered: input.rendered } : {}),
    ...(text(input.error, 300) ? { error: text(input.error, 300) } : {}),
    ...(ident(input.theme) ? { theme: ident(input.theme) } : {}),
    ...(ident(input.version) ? { version: ident(input.version) } : {})
  }
  return { slot, entry }
}

/** @param {{ now?: () => number }} [options] */
export function createClientReports(options = {}) {
  const now = options.now || Date.now
  /** @type {Map<string, Record<string, unknown>>} */
  const slots = new Map()
  let first = 0
  let count = 0
  return {
    /** @param {unknown} raw @returns {boolean} */
    record(raw) {
      const clean = sanitizeReport(raw)
      if (!clean) return false
      if (!slots.has(clean.slot) && slots.size >= MAX_SLOTS) return false
      const at = new Date(now()).toISOString()
      const previous = slots.get(clean.slot)
      // An error stays visible until a later clean mount of the same slot.
      slots.set(clean.slot, {
        ...clean.entry,
        at,
        mounts: Number(previous?.mounts || 0) + (clean.entry.event === 'mounted' ? 1 : 0),
        errors: Number(previous?.errors || 0) + (clean.entry.event === 'error' ? 1 : 0),
        ...(clean.entry.event !== 'error' && previous?.error ? { lastError: previous.error } : {})
      })
      if (!first) first = now()
      count += 1
      return true
    },
    snapshot() {
      return {
        reports: count,
        ...(first ? { firstAt: new Date(first).toISOString() } : {}),
        slots: Object.fromEntries(slots)
      }
    }
  }
}
