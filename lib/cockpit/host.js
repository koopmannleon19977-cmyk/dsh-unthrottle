/**
 * The cockpit's HTTP face on the host: one exact route the Web page reads and
 * posts to, registered through `ctx.connection.fetch.register` — the route kind
 * DSH serves to owner peers only, so an agent or a foreign page cannot call it.
 *
 * The route answers JSON, never a token: `buildStatus()` decides what leaves the
 * process, and this module only adds the action results.
 */

export const STATUS_ROUTE = '/api/unthrottle/status'
export const ACTION_ROUTE = '/api/unthrottle/action'
export const REPORT_ROUTE = '/api/unthrottle/client-report'
export { PROVIDER_ROUTE } from './providers.js'
import { createHash } from 'node:crypto'
import { PROVIDER_ROUTE } from './providers.js'

/** Actions the page may trigger: both are read-only repairs, neither signs in. */
export const ACTIONS = Object.freeze(['recheck', 'reset-cooldowns'])

const MAX_BODY = 4 * 1024

/**
 * @param {number} status
 * @param {unknown} body
 * @returns {Response}
 */
export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  })
}

/**
 * A weak ETag over the status body without its `generatedAt` stamp: that field
 * moves on every build, everything else only when the cockpit would change.
 * @param {unknown} body
 * @returns {string}
 */
export function statusEtag(body) {
  let stable = body
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { generatedAt: _generatedAt, ...rest } = /** @type {Record<string, unknown>} */ (body)
    stable = rest
  }
  const digest = createHash('sha256').update(JSON.stringify(stable) ?? '').digest('base64url')
  return `W/"${digest.slice(0, 27)}"`
}

/**
 * Whether an If-None-Match header names this tag. Comparison is weak
 * (RFC 9110 13.1.2): `W/"x"` and `"x"` match, and `*` matches any tag.
 * @param {string|null} header
 * @param {string} etag
 * @returns {boolean}
 */
export function etagMatches(header, etag) {
  if (!header) return false
  const opaque = (tag) => tag.trim().replace(/^W\//, '')
  const wanted = opaque(etag)
  return header.split(',').some(candidate => candidate.trim() === '*' || opaque(candidate) === wanted)
}

/**
 * The status answer: 200 with the body and its ETag, or 304 without a body
 * when the page already holds this snapshot. Both keep the JSON headers.
 * @param {Request|undefined} request
 * @param {unknown} body
 * @returns {Response}
 */
export function statusResponse(request, body) {
  const etag = statusEtag(body)
  const headers = {
    etag,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  }
  const header = request && request.headers ? request.headers.get('if-none-match') : null
  if (etagMatches(header, etag)) return new Response(null, { status: 304, headers })
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } })
}

/**
 * @param {{ path: string, methods: string[], requestBody: 'buffered', fetch: (request: Request) => Promise<Response>|Response }} route
 * @param {string} [rowId] the row id the profile names for this bundle
 * @param {string} [expectedRow] the row that owns the routes
 * @returns {boolean} whether this row serves the routes
 */
export function ownsRoutes(rowId, expectedRow) {
  return rowId === undefined || rowId === expectedRow
}

/**
 * @param {{
 *   build: () => any,
 *   actions: { recheck: () => Promise<any>|any, resetCooldowns: () => Promise<any>|any },
 *   reports?: { record: (raw: unknown) => boolean },
 *   provider?: { run: (body: any) => Promise<{ status: number, body: Record<string, unknown> }> },
 *   log?: (message: string) => void
 * }} options
 */
export function cockpitRoutes({ build, actions, reports, provider, log }) {
  const status = () => build()

  const read = (request) => {
    try {
      return statusResponse(request, status())
    } catch (error) {
      log?.(`status failed: ${error instanceof Error ? error.message : String(error)}`)
      return json(500, { ok: false, error: 'status' })
    }
  }

  const act = async (request) => {
    let body
    try {
      const text = await request.text()
      if (text.length > MAX_BODY) return json(413, { ok: false, error: 'body' })
      body = text ? JSON.parse(text) : {}
    } catch {
      return json(400, { ok: false, error: 'invalid' })
    }
    const action = body && typeof body.action === 'string' ? body.action : ''
    if (!ACTIONS.includes(action)) return json(400, { ok: false, error: 'unknown-action' })
    try {
      const result = action === 'recheck' ? await actions.recheck() : await actions.resetCooldowns()
      return json(200, { ok: true, action, result: result === undefined ? null : result, status: status() })
    } catch (error) {
      log?.(`${action} failed: ${error instanceof Error ? error.message : String(error)}`)
      return json(500, { ok: false, error: action, message: error instanceof Error ? error.message : String(error) })
    }
  }

  const report = async (request) => {
    // GET reads back what the page reported: prop names and flags only, the
    // same sanitized data the selfcheck tool shows.
    if (request.method === 'GET') return json(200, reports?.snapshot() || { reports: 0, slots: {} })
    let body
    try {
      const text = await request.text()
      if (text.length > 8 * 1024) return json(413, { ok: false, error: 'body' })
      body = JSON.parse(text)
    } catch {
      return json(400, { ok: false, error: 'invalid' })
    }
    return reports?.record(body) ? json(200, { ok: true }) : json(400, { ok: false, error: 'report' })
  }

  const providerAction = async (request) => {
    const declared = Number(request.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > 8 * 1024) return json(413, { ok: false, error: 'body' })
    let body
    try {
      const text = await request.text()
      if (Buffer.byteLength(text, 'utf8') > 8 * 1024) return json(413, { ok: false, error: 'body' })
      body = text ? JSON.parse(text) : {}
    } catch {
      return json(400, { ok: false, error: 'invalid' })
    }
    try {
      const result = await provider.run(body)
      // The action already happened; a snapshot that fails must not turn it into an error.
      let snapshot
      try {
        snapshot = status()
      } catch {
        snapshot = undefined
      }
      return json(result.status, { ...result.body, ...(snapshot ? { status: snapshot } : {}) })
    } catch (error) {
      // Never echo the request: it may carry a key.
      log?.(`provider ${typeof body?.action === 'string' ? body.action : '?'} failed: ${error instanceof Error ? error.name : 'error'}`)
      return json(500, { ok: false, error: 'provider' })
    }
  }

  return [
    ...(reports
      ? [{ path: REPORT_ROUTE, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: report }]
      : []),
    ...(provider
      ? [{ path: PROVIDER_ROUTE, methods: ['POST'], requestBody: 'buffered', fetch: providerAction }]
      : []),
    {
      path: STATUS_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: read
    },
    {
      path: ACTION_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: act
    }
  ]
}
