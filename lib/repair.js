/**
 * Mid-stream repair on the harness's `agent/request-error` waterfall.
 *
 * What the installed DSH 0.2.2-rc.5 host actually offers (read from the app
 * archive: `dsh-agent/src/runtime-types.ts`, `dsh-agent/src/dispatch.ts`,
 * `dsh-agent-loop/src/agent.ts`, `dsh-llm/src/types.ts`,
 * `dsh-llm-retry/src/index.ts`, `docs/subsystems/llm-streaming.md`):
 *
 * - Registration: `agent/request-error` is a Cordis waterfall event, so a
 *   plugin subscribes with `ctx.on('agent/request-error', (payload, next) =>
 *   Promise<RequestErrorAction>)`; `ctx.on` returns the disposer and the
 *   fiber's effect owns the registration. There is no separate hook API.
 * - Payload: `{ agent: Agent, turn: number, step: number, provider: string,
 *   failure: LlmFailure, retryPolicy: ResolvedRetryPolicy | undefined,
 *   signal: AbortSignal }`. `agent` is injected by the agent dispatcher; the
 *   loop passes the rest. `provider` is the route id (`pool`, `anthropic`, …).
 * - `LlmFailure`: `{ message, code, status?, providerRetryAfterMs?,
 *   requestId?, offloadImages? }`. No model, member, account or headers.
 * - Return: `RequestErrorAction = { kind: 'retry' } | undefined`. A listener
 *   that returns `{kind:'retry'}` without calling `next()` re-runs the open
 *   step and vetoes downstream recovery (including `dsh-llm-retry`); calling
 *   `next()` leaves the failure to the next listener.
 * - The loop only raises the event for a stream that ENDS with
 *   `finish {kind:'error'|'aborted', failure}`. A thrown stream error never
 *   reaches it, before or after output.
 *
 * Known gaps, deliberately not papered over:
 *
 * 1. No output marker. The payload cannot say whether the failure happened
 *    after the first chunk. For `provider === 'pool'` the pool forwards a
 *    member's terminal error chunk only after it has yielded output (a
 *    pre-output error becomes a failover, never an event), so a pool event is
 *    mid-stream by construction. For a direct subscription route the hook may
 *    fire before output; this module treats both the same.
 * 2. No member/model. A pool event names the route, not the member, so the
 *    repair cannot cool or refresh the exact account itself. The pool already
 *    cools the failed member when it forwards a post-output failure
 *    (`runPool`), so this module only decides whether one more walk can help.
 *    The event's `agent.session.requestHeader().config.model` names the pool;
 *    without it the check is conservative over every configured pool.
 * 3. No rejected token. The payload does not carry the access token the
 *    provider rejected, so the forced refresh cannot pass `rejectedAccess`;
 *    the per-attempt gate keeps this process at one refresh, but a concurrent
 *    renewal by another process cannot be detected here.
 *
 * The handler therefore performs only two repairs:
 * - a subscription route failed with `AUTH`: renew the grant once, then retry;
 * - a pool route failed with a transient code and at least one member is not
 *   cooling: retry once, so the next walk can pick that member.
 * Everything else returns `undefined` and is left to the next listener, which
 * keeps `dsh-llm-retry`'s own policy (and its backoff) intact for BYOK routes.
 */

import { normalizeCode } from './errors.js'
import { POOL_PROVIDER } from './hub/pool.js'

/** Route ids of the OAuth subscription presets; descriptor id equals preset provider. */
const SUBSCRIPTION_ROUTES = new Set(['anthropic', 'xai', 'openai', 'antigravity'])

/** Codes one more walk of a pool can plausibly fix. */
const RETRYABLE_CODES = new Set([
  'RATE_LIMIT', 'QUOTA', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'AUTH', 'INVALID_CREDENTIAL', 'NO_CREDENTIAL'
])

/** Codes that mean "the grant is no longer accepted", not "the account is out of plan". */
const AUTH_CODES = new Set(['AUTH', 'INVALID_CREDENTIAL'])

/** How many repair decisions are remembered, so a long session cannot grow the map. */
export const MAX_REPAIRS = 200

/** How long a remembered attempt keeps its one repair. */
export const REPAIR_TTL_MS = 10 * 60 * 1000

/**
 * Normalize the failure's code: the harness may hand back a vendor code or an
 * `HTTP_<status>` code, and the pool passes the same value through.
 * @param {{ code?: unknown, status?: unknown }|undefined} failure
 * @returns {string}
 */
function failureCode(failure) {
  // A foreign adapter or a legacy event may still carry the vendor's own
  // `error.type`; map the known ones onto the stable codes first.
  const code = normalizeCode(typeof failure?.code === 'string' ? failure.code : '')
  const status = Number.isInteger(failure?.status) ? /** @type {number} */ (failure.status) : undefined
  if (AUTH_CODES.has(code) || status === 401 || status === 403) return 'AUTH'
  if (code === 'ABORTED') return 'ABORTED'
  if (code === 'QUOTA' || status === 402) return 'QUOTA'
  if (code === 'RATE_LIMIT' || status === 429) return 'RATE_LIMIT'
  if (code === 'SERVER' || status === 529 || (status !== undefined && status >= 500)) return 'SERVER'
  if (code === 'TIMEOUT' || status === 408) return 'TIMEOUT'
  if (code === 'TRANSPORT' || code === 'EMPTY_RESPONSE' || code === 'NO_CREDENTIAL') return code
  return code || 'UNKNOWN'
}

/**
 * The model id of the request the failed step made, when the host exposes it.
 * The agent dispatcher injects `agent` into the payload, and the session keeps
 * the committed request header.
 * @param {any} event
 * @returns {string|undefined}
 */
function requestModel(event) {
  try {
    const header = event?.agent?.session?.requestHeader?.()
    const model = header?.config?.model
    return typeof model === 'string' && model ? model : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the pool that served the failed step still has a member that is not
 * cooling. Without the model (see gap 2) every configured pool is checked,
 * which errs towards one bounded retry rather than towards a lost turn.
 *
 * @param {any} event
 * @param {readonly any[]} pools
 * @param {{ remaining?: (member: any) => number }|undefined} book
 * @returns {boolean}
 */
function poolCanRetry(event, pools, book) {
  if (!book || typeof book.remaining !== 'function') return false
  const model = requestModel(event)
  const named = model ? pools.filter(pool => pool && pool.id === model) : []
  const candidates = named.length > 0 ? named : pools
  for (const pool of candidates) {
    if (!pool || !Array.isArray(pool.members)) continue
    if (pool.members.some(member => book.remaining(member) === 0)) return true
  }
  return false
}

/**
 * Build the `agent/request-error` repair handler. It is async because the
 * forced grant refresh is; a sync-only handler would retry before the new
 * token is in place.
 *
 * @param {{
 *   book?: { remaining?: (member: any) => number },
 *   store?: { fresh?: (provider: string, options?: { force?: boolean }) => Promise<unknown> },
 *   pools?: readonly any[],
 *   poolContinuation?: boolean,
 *   now?: () => number
 * }} [input]
 * @returns {(event: any) => Promise<{ kind: 'retry' }|undefined>}
 */
export function createRepair({ book, store, pools = [], poolContinuation = false, now = Date.now } = {}) {
  /** @type {Map<string, number>} */
  const repaired = new Map()

  /** Remember the one repair of a failed attempt, pruning old entries first. */
  const mark = (/** @type {string} */ key) => {
    const at = now()
    for (const [entry, when] of repaired) {
      if (at - when <= REPAIR_TTL_MS) break
      repaired.delete(entry)
    }
    repaired.delete(key)
    repaired.set(key, at)
    while (repaired.size > MAX_REPAIRS) {
      const oldest = repaired.keys().next().value
      if (oldest === undefined) break
      repaired.delete(oldest)
    }
  }

  /**
   * @param {any} event
   * @returns {Promise<{ kind: 'retry' }|undefined>}
   */
  return async function repair(event) {
    const failure = event?.failure
    if (!failure || typeof failure !== 'object') return undefined
    // A cancelled turn is not a failure to repair.
    if (event?.signal?.aborted) return undefined
    const code = failureCode(failure)
    if (code === 'ABORTED') return undefined
    const provider = typeof event?.provider === 'string' ? event.provider : ''
    if (!provider) return undefined

    const ours = provider === POOL_PROVIDER ? Array.isArray(pools) && pools.length > 0 : SUBSCRIPTION_ROUTES.has(provider)
    if (!ours) return undefined

    // One repair per failed attempt: a retry re-runs the same turn/step, so a
    // second failure of that attempt must be terminal here. The attempt belongs
    // to one agent: two concurrent agents in the same turn and step are two
    // different failed requests and each gets its own repair.
    const agentId = event?.agent?.id ?? event?.agent?.session?.id
    const owner = typeof agentId === 'string' && agentId ? agentId : '-'
    const attempt = `${owner}:${event?.turn}:${event?.step}:${provider}`
    if (repaired.has(attempt)) return undefined

    if (provider === POOL_PROVIDER) {
      // With continuation the pool already went on in-stream; a failure that
      // still reaches the harness comes after shown output, and re-running the
      // step would answer a second time below the partial one.
      if (poolContinuation) return undefined
      if (!RETRYABLE_CODES.has(code)) return undefined
      if (!poolCanRetry(event, pools, book)) return undefined
      mark(attempt)
      return { kind: 'retry' }
    }

    // A direct subscription route: only a rejected grant gets a repair here.
    // Rate limits and server errors keep the harness policy and its backoff.
    if (!AUTH_CODES.has(code)) return undefined
    if (!store || typeof store.fresh !== 'function') return undefined
    try {
      await store.fresh(provider, { force: true })
    } catch {
      // No usable grant: the blocked or missing credential surfaces as before.
      return undefined
    }
    mark(attempt)
    return { kind: 'retry' }
  }
}
