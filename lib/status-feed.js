/**
 * Announced provider incidents as a routing signal. Polls the providers'
 * Statuspage summaries (JSON only, never HTML) and answers, per provider and
 * model family, whether an incident or a component state says the model is
 * degraded or out. The pool only reorders on it; a real error still fails over.
 * A status page lags the outage it reports, so this is a hint, never a block.
 * Off by default: enabling it sends one GET per source and interval.
 */

/** The Statuspage summaries of the providers that publish one. */
export const DEFAULT_STATUS_SOURCES = Object.freeze({
  anthropic: 'https://status.anthropic.com/api/v2/summary.json',
  openai: 'https://status.openai.com/api/v2/summary.json',
  xai: 'https://status.x.ai/api/v2/summary.json'
})

/** The Claude model families, the one list the status feed and the pool's refusal failover share. */
export const CLAUDE_FAMILIES = Object.freeze(['opus', 'sonnet', 'haiku', 'fable', 'mythos'])
const FAMILIES = Object.freeze([...CLAUDE_FAMILIES, 'gpt', 'grok', 'gemini'])
// Consumer surfaces of a provider that are not its API: a partial outage there
// says nothing about the model route.
const CONSUMER = /chatgpt|claude\.ai|claude code|codex in|desktop|web app|login|sign-?in/
const FETCH_TIMEOUT_MS = 5_000
const RANK = Object.freeze({ ok: 0, degraded: 1, outage: 2 })
const CLOSED = new Set(['resolved', 'postmortem', 'completed'])

/**
 * The model family a status page names, from a model id.
 * @param {unknown} model
 * @returns {string|undefined}
 */
export function familyOf(model) {
  const text = String(model ?? '').toLowerCase()
  return FAMILIES.find(family => text.includes(family))
}

/**
 * A family token as a word, so `gpt` does not hit "chatgpt".
 * @param {string} text lowercase
 * @param {string} family
 */
function names(text, family) {
  return new RegExp(`(^|[^a-z0-9])${family}([^a-z0-9]|$)`).test(text)
}

/**
 * The families an incident text names, and whether it excludes one. An
 * incident that names no family at all covers every family.
 * @param {string} text lowercase
 * @returns {{ named: string[], excluded: string[] }}
 */
function familiesIn(text) {
  // "gpt fine-tuning" names the feature, not a healthy model: only a bare
  // "fine" counts.
  const excluded = FAMILIES.filter(family => new RegExp(`(^|[^a-z0-9])${family} (?:unaffected|works|ok)([^a-z0-9]|$)|(^|[^a-z0-9])${family} fine( |$)`).test(text))
  return { named: FAMILIES.filter(family => names(text, family)), excluded }
}

/** @param {unknown} status @returns {'ok'|'degraded'|'outage'} */
function componentState(status) {
  if (status === 'major_outage') return 'outage'
  if (status === 'partial_outage' || status === 'degraded_performance') return 'degraded'
  return 'ok'
}

/**
 * Whether a component is the API itself; a consumer surface is not.
 * @param {string} name lowercase
 */
function apiLike(name) {
  return /\bapi\b|model/.test(name) && !CONSUMER.test(name)
}

/** @param {unknown} impact @returns {'ok'|'degraded'|'outage'} */
function incidentState(impact) {
  if (impact === 'critical') return 'outage'
  if (impact === 'major') return 'degraded'
  return 'ok'
}

/**
 * Read a Statuspage summary. Missing or malformed parts announce nothing.
 * @param {any} body
 */
export function parseSummary(body) {
  // A 200 with anything else (a proxy page, a changed API) announces nothing.
  const paged = body && typeof body.page === 'object' && body.page !== null && (body.page.id || body.page.name)
  if (!body || typeof body !== 'object' || (!Array.isArray(body.components) && !paged)) return undefined
  const components = (Array.isArray(body?.components) ? body.components : [])
    .filter((/** @type {any} */ entry) => entry && typeof entry.name === 'string')
    .map((/** @type {any} */ entry) => ({ name: entry.name.toLowerCase(), state: componentState(entry.status), api: false }))
    .map(entry => ({ ...entry, api: apiLike(entry.name) }))
    .filter(entry => !CONSUMER.test(entry.name))
  const incidents = (Array.isArray(body?.incidents) ? body.incidents : [])
    .filter((/** @type {any} */ entry) => entry && typeof entry.name === 'string' && !CLOSED.has(entry.status))
    .map((/** @type {any} */ entry) => ({
      name: entry.name.slice(0, 200),
      state: incidentState(entry.impact),
      parts: Array.isArray(entry.components) ? entry.components.map((/** @type {any} */ part) => String(part?.name ?? '').toLowerCase()).filter(Boolean) : [],
      text: [entry.name, ...(Array.isArray(entry.components) ? entry.components.map((/** @type {any} */ part) => String(part?.name ?? '')) : [])].join(' ').toLowerCase()
    }))
    .map(entry => ({ ...entry, ...familiesIn(entry.text) }))
    // An incident that names no family covers the API only when one of its own
    // components is the API; a consumer surface incident covers nothing.
    .map(entry => ({ ...entry, coversAll: entry.named.length === 0 && (entry.parts.some(part => apiLike(part)) || CONSUMER.test(entry.text) === false) }))
  const open = components.filter(entry => entry.state !== 'ok')
  return {
    /** Names of the open incidents that degrade something. */
    incidents: incidents.filter(entry => entry.state !== 'ok').map(entry => entry.name),
    /** The open components, for the status line. */
    components: open.map(entry => ({ name: entry.name, state: entry.state })),
    /**
     * The worst state a component or an open incident names for this family.
     * @param {string} family
     * @returns {{ state: 'ok'|'degraded'|'outage', incident?: string, component?: string }}
     */
    stateFor(family) {
      /** @type {{ state: 'ok'|'degraded'|'outage', incident?: string, component?: string }} */
      let worst = { state: 'ok' }
      /** @param {{ state: 'ok'|'degraded'|'outage', incident?: string, component?: string }} next */
      const lift = (next) => {
        if (RANK[next.state] > RANK[worst.state]) worst = next
      }
      // A component names a family itself, or is the API and names none: then
      // it covers every family of the provider.
      for (const entry of components) {
        if (names(entry.name, family)) lift({ state: entry.state, component: entry.name })
        else if (entry.api && familiesIn(entry.name).named.length === 0) lift({ state: entry.state, component: entry.name })
      }
      for (const entry of incidents) {
        if (entry.excluded.includes(family)) continue
        if (entry.named.length === 0 ? entry.coversAll : entry.named.includes(family)) lift({ state: entry.state, incident: entry.name })
      }
      return worst
    }
  }
}

/**
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   sources?: Record<string, string>,
 *   intervalMs?: number,
 *   setInterval?: (fn: () => any, ms: number) => any,
 *   clearInterval?: (handle: any) => void
 * }} [options]
 */
export function createStatusFeed(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const sources = Object.entries(options.sources || {}).filter(([, url]) => typeof url === 'string' && /^https:\/\//.test(url))
  const intervalMs = Number.isFinite(options.intervalMs) && /** @type {number} */ (options.intervalMs) >= 10_000 ? /** @type {number} */ (options.intervalMs) : 60_000
  const every = options.setInterval || setInterval
  const cancel = options.clearInterval || clearInterval
  /** @type {Map<string, { incidents: string[], components: { name: string, state: string }[], stateFor: (family: string) => any }|undefined>} undefined: the last fetch failed */
  const pages = new Map()
  /** @type {any} */
  let timer

  async function refresh() {
    await Promise.all(sources.map(async ([provider, url]) => {
      try {
        const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        pages.set(provider, response?.ok ? parseSummary(await response.json()) : undefined)
      } catch {
        pages.set(provider, undefined)
      }
    }))
  }

  /**
   * @param {string} provider a route, possibly pinned (`anthropic@work`)
   * @param {string} model
   * @returns {{ state: 'ok'|'degraded'|'outage'|'unknown', incident?: string, component?: string }}
   */
  function stateOf(provider, model) {
    const page = pages.get(String(provider).split('@')[0])
    const family = familyOf(model)
    if (!page || !family) return { state: 'unknown' }
    return page.stateFor(family)
  }

  /** Per source: whether the last fetch read a page, and its open incidents. */
  function status() {
    return sources.map(([provider]) => {
      const page = pages.get(provider)
      return page
      ? { provider, state: 'reachable', incidents: page.incidents, components: page.components }
      : { provider, state: 'unreachable', incidents: [], components: [] }
    })
  }

  function start() {
    if (timer || sources.length === 0) return
    void refresh()
    timer = every(() => refresh(), intervalMs)
    timer?.unref?.()
  }

  function stop() {
    if (timer) cancel(timer)
    timer = undefined
  }

  return { start, stop, refresh, stateOf, status }
}
