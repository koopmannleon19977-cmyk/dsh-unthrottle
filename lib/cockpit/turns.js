/**
 * The last model calls Unthrottle served, per session: which route, which pool
 * member answered and which members were skipped on the way. The page matches a
 * finished turn to one of these by time and draws a small tag under it.
 *
 * Ids and timestamps only. Nothing here comes from prompts or answers.
 */

import { json } from './host.js'

export const TURNS_ROUTE = '/api/unthrottle/turns'
const MAX_TURNS = 400
const MAX_PER_SESSION = 60
const ID = /^[A-Za-z0-9_.:@/-]{1,160}$/

/** @param {unknown} value */
const ident = (value) => (typeof value === 'string' && ID.test(value) ? value : undefined)

/**
 * A call's share of a plan window: a short window name and a share above 0 and
 * at most 1, rounded to four places.
 * @param {any} value
 */
function planShareOf(value) {
  if (!value || typeof value !== 'object' || typeof value.window !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(value.window)) return undefined
  const share = Number(value.share)
  if (!Number.isFinite(share) || share <= 0 || share > 1) return undefined
  return { window: value.window, share: Math.round(share * 10000) / 10000 }
}

/**
 * A budget warning on a turn: the window and how much of the budget is used,
 * as a fraction rounded to three places; the spend itself stays in the ledger.
 * @param {any} value
 */
function budgetWarnOf(value) {
  if (!value || typeof value !== 'object' || typeof value.window !== 'string' || !/^[a-z0-9_-]{1,24}$/.test(value.window)) return undefined
  const used = Number(value.used)
  if (!Number.isFinite(used) || used <= 0 || used > 10) return undefined
  return { window: value.window, used: Math.round(used * 1000) / 1000 }
}

const RESCUE_OUTCOMES = new Set(['completed', 'salvaged', 'repaired', 'cut'])

/**
 * What a rescue cost: counts, plan shares rounded to four places and the
 * outcome. Anything else, and any share outside 0..1, is dropped.
 * @param {any} value
 */
function rescueOf(value) {
  if (!value || typeof value !== 'object' || !RESCUE_OUTCOMES.has(value.outcome)) return undefined
  if (!Number.isInteger(value.attempts) || value.attempts < 0 || value.attempts > 100) return undefined
  const share = (/** @type {unknown} */ raw) => (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? Math.round(raw * 10000) / 10000 : undefined)
  const failedShare = share(value.failedShare)
  const continuationShare = share(value.continuationShare)
  const totalShare = share(value.totalShare)
  return {
    attempts: value.attempts,
    ...(failedShare !== undefined ? { failedShare } : {}),
    ...(continuationShare !== undefined ? { continuationShare } : {}),
    ...(totalShare !== undefined ? { totalShare } : {}),
    outcome: value.outcome,
    ...(value.estimated === true ? { estimated: true } : {}),
    ...(value.refused === 'tools' || value.refused === 'budget' ? { refused: value.refused } : {}),
    ...(value.fallback === 'no-estimate' ? { fallback: 'no-estimate' } : {})
  }
}

/**
 * @param {any} turn
 * @returns {Record<string, unknown> | undefined}
 */
export function cleanTurn(turn) {
  if (!turn || typeof turn !== 'object') return undefined
  const provider = ident(turn.provider)
  const model = ident(turn.model)
  if (!provider || !model) return undefined
  const failovers = Array.isArray(turn.failovers)
    ? turn.failovers.slice(0, 8).map((/** @type {any} */ entry) => ({
        from: ident(entry?.from) || '?',
        ...(ident(entry?.code) ? { code: ident(entry.code) } : {})
      }))
    : []
  return {
    ...(ident(turn.sessionId) ? { sessionId: ident(turn.sessionId) } : {}),
    ...(ident(turn.purpose) ? { purpose: ident(turn.purpose) } : {}),
    provider,
    model,
    ...(ident(turn.servedBy) ? { servedBy: ident(turn.servedBy) } : {}),
    failovers,
    ok: turn.ok === true,
    ...(planShareOf(turn.planShare) ? { planShare: planShareOf(turn.planShare) } : {}),
    ...(budgetWarnOf(turn.budgetWarn) ? { budgetWarn: budgetWarnOf(turn.budgetWarn) } : {}),
    ...(rescueOf(turn.rescue) ? { rescue: rescueOf(turn.rescue) } : {}),
    // The member that served could not read the conversation's signed thinking.
    ...(turn.reasoningDrop === true ? { reasoningDrop: true } : {}),
    // A tool loop stayed on its warm member although its plan was nearly spent.
    ...(turn.cacheSafeKept === true ? { cacheSafeKept: true } : {}),
    startedAt: Number.isFinite(turn.startedAt) ? turn.startedAt : 0,
    endedAt: Number.isFinite(turn.endedAt) ? turn.endedAt : 0
  }
}

export function createTurnLedger() {
  /** @type {Record<string, unknown>[]} */
  const turns = []
  return {
    /** @param {any} turn */
    record(turn) {
      const clean = cleanTurn(turn)
      if (!clean) return
      turns.push(clean)
      if (turns.length > MAX_TURNS) turns.splice(0, turns.length - MAX_TURNS)
    },
    /** @param {string|undefined} sessionId */
    forSession(sessionId) {
      const id = ident(sessionId)
      if (!id) return []
      return turns.filter(turn => turn.sessionId === id).slice(-MAX_PER_SESSION)
    },
    /** The latest calls of any session, for a page that has no session id to match. */
    recent: (count = 20) => turns.slice(-count),
    size: () => turns.length
  }
}

/**
 * GET /api/unthrottle/turns?session=<id>
 * @param {{ ledger: ReturnType<typeof createTurnLedger> }} input
 */
export function turnsRoute({ ledger }) {
  return {
    path: TURNS_ROUTE,
    methods: ['GET'],
    requestBody: /** @type {'buffered'} */ ('buffered'),
    fetch: (/** @type {Request} */ request) => {
      // A relative request URL is legal for a host route (signin.js does the
      // same); without the base `new URL` would throw on it.
      const session = new URL(request.url, 'http://localhost').searchParams.get('session') || undefined
      const turns = session ? ledger.forSession(session) : ledger.recent(20)
      return json(200, { turns })
    }
  }
}
