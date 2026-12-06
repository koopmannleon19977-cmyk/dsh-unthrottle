/**
 * The agent's view of the cockpit: one tool, `unthrottle_status`, that reads
 * the same snapshot the plugin page shows and runs the same two repairs. A
 * model picking a cheaper route for a subagent when Claude's five-hour window
 * is nearly used up reads it here.
 *
 * Signing in or approving a provider stays with the human: the tool has no
 * action for it.
 */

import { describeBreak } from '../cache-breaks.js'

/**
 * Whether the 1-hour cache asked for is written as 1-hour entries.
 * @param {{ verdict: string, writeTokens: number, honoredShare?: number, model?: string }} ttl
 */
function ttlText(ttl) {
  const share = `${Math.round((ttl.honoredShare ?? 0) * 100)}%`
  const amount = `${Math.round(ttl.writeTokens / 1000)}k write tokens`
  const model = ttl.model ? `${ttl.model} ` : ''
  if (ttl.verdict === 'honored') return `${model}honored (${share} of ${amount} written as 1h)`
  if (ttl.verdict === 'not-honored') return `${model}NOT honored: written as 5m (${share} as 1h of ${amount})`
  if (ttl.verdict === 'mixed') return `${model}partly honored (${share} of ${amount} written as 1h)`
  if (ttl.verdict === 'unreported') return `${model}lifetime not reported by the provider`
  return `${model}being measured (${amount} so far)`
}

export const TOOL_NAME = 'unthrottle_status'

export const TOOL_ACTIONS = Object.freeze(['status', 'recheck', 'reset-cooldowns', 'selfcheck'])

export const TOOL_PARAMETERS = {
  type: 'object',
  required: [],
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: [...TOOL_ACTIONS],
      description: 'status (default) reads routes, pool and quota; recheck re-reads keys, grants, endpoints; reset-cooldowns clears pauses; selfcheck checks host, bundle, slots.'
    }
  }
}

/**
 * The routing reason of one pool, as `; routing <policy>: a (reason) -> b`.
 * Empty when the pool neither carries a policy nor a decision.
 * @param {any} pool
 */
function routingNote(pool) {
  const routing = typeof pool?.routing === 'string' && pool.routing ? pool.routing : ''
  const decision = Array.isArray(pool?.decision) ? pool.decision.filter(entry => entry && typeof entry.key === 'string') : []
  if (decision.length === 0) return routing ? `; routing ${routing}` : ''
  const shown = decision.slice(0, 3).map(entry => `${entry.key}${typeof entry.reason === 'string' && entry.reason ? ` (${entry.reason})` : ''}`)
  if (decision.length > 3) shown.push('...')
  return `; routing ${routing || 'balanced'}: ${shown.join(' -> ')}`
}

/**
 * The monthly API budget of one pool, as `; cap $4 of $10` (`reached` once spent).
 * @param {any} pool
 */
function capNote(pool) {
  const cap = pool?.cap
  if (!cap || typeof cap.monthlyCapUsd !== 'number') return ''
  if (typeof cap.spentUsd !== 'number') return `; cap $${cap.monthlyCapUsd}/month`
  return `; cap $${cap.spentUsd} of $${cap.monthlyCapUsd}${cap.reached ? ' reached, API members last resort' : ''}`
}

/**
 * The health warnings of one pool's members, as `; health a unreachable`.
 * @param {any} pool
 */
function poolHealthNote(pool) {
  const notes = []
  for (const member of pool?.members || []) {
    const warnings = Array.isArray(member?.health?.warnings) ? member.health.warnings : []
    for (const warning of warnings) notes.push(`${member.key} ${warning}`)
  }
  return notes.length ? `; health ${notes.join(', ')}` : ''
}

const METER_NAMES = /** @type {const} */ ([['cacheRead', 'read'], ['cacheWrite5m', '5m write'], ['cacheWrite1h', '1h write'], ['output', 'output']])
const METER_TOKENS = /** @type {const} */ ([['cacheRead', 'reads'], ['cacheWrite5m', '5m writes'], ['cacheWrite1h', '1h writes'], ['output', 'output tokens']])

/** @param {number} value */
const multiple = (value) => value.toFixed(value < 0.1 ? 2 : 1)

/** @param {number} tokens */
function tokenCount(tokens) {
  return tokens >= 1e6 ? `${(tokens / 1e6).toFixed(tokens >= 1e7 ? 0 : 1)} M` : tokens >= 1e3 ? `${Math.round(tokens / 1e3)} k` : String(tokens)
}

/**
 * One plan window's meter calibration as a phrase: which weighting is in use
 * and why, then, once the meter carries it, the class weights relative to their
 * own list price (1 = metered like the list price) with their 90 % interval and
 * what 1 % of the window buys in the classes the plan demonstrably weighs.
 * @param {any} meter
 */
export function meterText(meter) {
  if (meter.status !== 'ready') {
    const reason = typeof meter.reason === 'string' && meter.reason ? meter.reason : ''
    const model = meter.modelReason || 'meter learning'
    // The out-of-sample phrase is its own reason; do not repeat it.
    return `list price: ${model}${reason && !model.includes(reason) ? ` (${reason})` : ''}`
  }
  const found = METER_NAMES.filter(([key]) => meter.multipliers?.[key])
  const point = found.map(([key, label]) => `${label} ${multiple(meter.multipliers[key].estimate)}x list`).join(', ')
  const spread = found.map(([key, label]) => `${label} ${multiple(meter.multipliers[key].lo)}-${multiple(meter.multipliers[key].hi)}x list`).join(', ')
  const tokens = METER_TOKENS
    .filter(([key]) => meter.tokensPerPercent?.[key])
    .map(([key, label]) => `${tokenCount(meter.tokensPerPercent[key])} ${label}`)
  const excluded = Array.isArray(meter.excluded) && meter.excluded.length ? `; too little data: ${meter.excluded.join(', ')}` : ''
  return `meter in use; ${point}${found.length ? ` (90 % CI ${spread})` : ''}${tokens.length ? `, 1 % \u2248 ${tokens.join(' / ')}` : ''}${excluded}`
}

/**
 * A short text the model can act on: live routes, the serving pool member, the
 * routing reason and any plan window at or above the warning mark.
 * @param {any} status the `buildStatus()` snapshot
 */
export function summarize(status) {
  const lines = []
  const summary = status?.summary || {}
  lines.push(`${summary.liveRoutes ?? 0} of ${summary.providers ?? 0} provider routes live.`)
  const pooled = new Set()
  for (const pool of status?.pools || []) {
    for (const member of pool.members || []) if (member?.provider) pooled.add(member.provider)
    const cooling = pool.members.filter(member => member.coolingS).map(member => `${member.key} paused ${member.coolingS}s (${member.coolingReason || 'cooldown'})`)
    lines.push(`pool/${pool.id}: ${pool.servedBy ? `served by ${pool.servedBy}` : 'not used yet'}; members ${pool.members.map(member => member.key).join(' -> ')}${cooling.length ? `; ${cooling.join(', ')}` : ''}${routingNote(pool)}${capNote(pool)}${poolHealthNote(pool)}.`)
  }
  for (const entry of status?.quota || []) {
    const windows = entry.windows.map(window => `${window.label || window.window} ${Math.round(window.utilization * 100)}%`).join(', ')
    const learned = (Array.isArray(entry.rates) ? entry.rates : []).filter(rate => !rate.learning && rate.usdPerPercent > 0)
    const rates = learned.map(rate => `1% of ${rate.window} ~ $${rate.usdPerPercent.toFixed(2)} list price${Number.isInteger(rate.callsLeft) ? `, ~${rate.callsLeft} calls of the recent size left` : ''}`).join('; ')
    lines.push(`${entry.provider} plan: ${windows || 'no windows'}${entry.status ? ` (${entry.status})` : ''}${entry.resetAt ? `, resets ${entry.resetAt}` : ''}${rates ? `; ${rates}` : ''}${entry.overage ? ' - plan spent, calls draw from extra usage (billed), prefer another route' : ''}${entry.warn && !entry.overage ? ' - nearly used up, prefer another route for background work' : ''}.`)
  }
  for (const entry of status?.quota || []) {
    for (const rate of Array.isArray(entry.rates) ? entry.rates : []) {
      // A window without a single interval (a per-minute rate-limit budget, or
      // one that never saw a reading) has no meter worth a line.
      if (rate?.meter && rate.meter.intervals > 0) lines.push(`${entry.provider} meter ${rate.window}: ${meterText(rate.meter)}.`)
    }
  }
  // The routing switch says whether those weights steer the plan share at all,
  // and only a meter that is in use actually steers it.
  if (status?.meterRouting === 'off') lines.push('plan share: list price (meter routing off).')
  else if (status?.meterRouting === 'auto') {
    const meters = (status?.quota || []).flatMap(entry => ((entry.rates) || []).map(rate => rate?.meter))
      .filter(meter => meter && meter.intervals > 0)
    if (meters.length > 0) {
      lines.push(meters.some(meter => meter.model === 'meter') ? 'plan share: meter (auto).' : 'plan share: list price (meter not in use).')
    }
  }
  const ledger = status?.ledger
  if (ledger && Array.isArray(ledger.clients) && ledger.clients.length > 0) {
    const pct = value => `${Math.round(value * 1000) / 10}%`
    // Shares of different windows never add up: list each window, fullest
    // first, and rank the clients by their share of that one.
    const windows = Object.entries(ledger.totals?.share || {})
      .filter(([, value]) => typeof value === 'number' && value > 0)
      .sort((a, b) => b[1] - a[1])
    const booked = windows.map(([window, value]) => `${window} ${pct(value)}`).join(', ')
    const fullest = windows[0]?.[0]
    const top = fullest
      ? ledger.clients
        .map(row => ({ key: row.key, value: typeof row.share?.[fullest] === 'number' ? row.share[fullest] : 0 }))
        .filter(row => row.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 3)
        .map(row => `${row.key} ${pct(row.value)}`)
      : []
    if (booked && top.length > 0) {
      const unattributed = typeof ledger.unattributed?.total === 'number' && ledger.unattributed.total > 0
        ? `; unattributed ${pct(ledger.unattributed.total)}`
        : ''
      lines.push(`ledger: ${booked} booked (${top.join(', ')}${unattributed}).`)
    }
  }
  const budgetRows = Array.isArray(status?.budgets) ? status.budgets : []
  if (budgetRows.length > 0) {
    const share = (/** @type {number} */ value) => `${Math.round(value * 1000) / 10}%`
    const budgetText = (/** @type {any} */ row) => row.kind === 'default' || typeof row.spent !== 'number'
      ? `${row.kind}${row.id ? ` ${row.id}` : ''} ${row.window} ${share(row.share)} per session or purpose (${row.action})`
      : `${row.kind}${row.id ? ` ${row.id}` : ''} ${row.window} ${share(row.spent)} of ${share(row.share)}${row.account ? ` on ${row.account}` : ''} (${row.action})`
    lines.push(`budgets: ${budgetRows.map(budgetText).join('; ')}.`)
  }
  if (status?.fit && typeof status.fit.state === 'string') {
    lines.push(status.fit.state === 'off'
      ? 'fit check: off.'
      : `fit check: ${status.fit.state} (${status.fit.warnings} warned, ${status.fit.blocks} skipped).`)
  }
  const DRIFT_SHORT = { cacheRead: 'cache read', cacheWrite5m: '5m write', cacheWrite1h: '1h write', output: 'output' }
  for (const row of Array.isArray(status?.drift) ? status.drift : []) {
    const label = DRIFT_SHORT[/** @type {keyof typeof DRIFT_SHORT} */ (row?.class)]
    if (!label) continue
    lines.push(`meter drift: ${row.account} ${row.window} ${label} ${row.from}x to ${row.to}x list (${row.intervals} intervals).`)
  }
  const feedRows = Array.isArray(status?.statusFeed) ? status.statusFeed : []
  if (feedRows.length > 0) {
    const parts = feedRows.map((/** @type {any} */ row) => row.state !== 'reachable'
      ? `${row.provider} unreachable`
      : row.incidents.length > 0 ? `${row.provider}: ${row.incidents.join(', ')}`
        : (row.components?.length > 0) ? `${row.provider}: ${row.components.map((/** @type {any} */ entry) => `${entry.name} ${entry.state}`).join(', ')}`
          : `${row.provider} ok`)
    lines.push(`status feed: ${parts.join('; ')}.`)
  }
  if (Array.isArray(status?.budgetProblems) && status.budgetProblems.length > 0) {
    lines.push(`budget config ignored: ${status.budgetProblems.join('; ')}.`)
  }
  for (const entry of status?.roi?.providers || []) {
    if (typeof entry.recentCacheHitRate !== 'number') continue
    const lastBreak = (Array.isArray(status?.cacheBreaks) ? status.cacheBreaks : []).find(event => event.account === entry.provider || String(event.account).startsWith(`${entry.provider}@`))
    const ttl = (Array.isArray(status?.cacheTtl) ? status.cacheTtl : []).filter(item => item.account === entry.provider && item.requested === '1h')
    const second = (Array.isArray(status?.secondBreakpoint) ? status.secondBreakpoint : [])
      .filter(item => item && (item.account === entry.provider || String(item.account).startsWith(`${entry.provider}@`)))
    let secondClause = ''
    if (second.length) {
      if (second.every(item => item.state === 'off')) {
        const reason = second.find(item => item.reason)?.reason
        secondClause = `; second breakpoint off: ${reason === 'config' ? 'disabled in config' : 'provider rejected it'}`
      } else {
        const savedRequests = second.reduce((sum, item) => sum + (item.savedRequests || 0), 0)
        const savedTokens = second.reduce((sum, item) => sum + (item.savedTokens || 0), 0)
        if (savedRequests > 0) secondClause = `; second breakpoint on: saved ~${Math.round(savedTokens / 1000)}k tokens in ${savedRequests} requests`
      }
    }
    lines.push(`${entry.provider} cache: ${Math.round(entry.recentCacheHitRate * 100)}% recent, ${entry.cacheMisses || 0} full misses${ttl.length ? `; 1h cache ${ttl.map(ttlText).join(', ')}` : ''}${secondClause}${lastBreak ? `; last break ${lastBreak.at}: ${describeBreak(lastBreak)}` : ''}.`)
  }
  // The largest warm prompt cache: what a model or tool switch would rewrite
  // right now, and from which context size a compaction pays back.
  const warm = (Array.isArray(status?.warmCaches) ? status.warmCaches : [])
    .filter(entry => entry && typeof entry.promptTokens === 'number' && typeof entry.model === 'string' && typeof entry.rewriteUsd === 'number')
    .sort((a, b) => b.promptTokens - a.promptTokens)[0]
  if (warm) {
    const k = Math.round(warm.promptTokens / 1000)
    const minutes = Math.max(1, Math.ceil((typeof warm.expiresInS === 'number' ? warm.expiresInS : 0) / 60))
    // Only a live meter weights the read figure and the percentage; the
    // rewrite price itself is always the API list price.
    const readBasis = warm.weighted === true ? 'meter-weighted' : 'list'
    const pctBasis = warm.weighted === true ? ' meter-weighted' : ''
    const pct = warm.rewritePct && typeof warm.rewritePct.pct === 'number'
      ? `, ~${warm.rewritePct.pct.toFixed(1)} % of ${String(warm.rewritePct.window || '').slice(0, 8)}${pctBasis}`
      : ''
    const payback = typeof warm.paybackRequests === 'number' && warm.paybackRequests <= 10 && typeof warm.readUsd === 'number'
      ? `; context ${k}k: each request reads ~$${warm.readUsd.toFixed(2)} ${readBasis}; compacting pays back after ~${warm.paybackRequests} requests`
      : ''
    lines.push(`warm cache: ${k}k tokens on ${warm.model} (expires in ${minutes} min); a model or tool switch now rewrites it (~$${warm.rewriteUsd.toFixed(2)} list${pct})${payback}.`)
  }
  // A warning of a provider that serves no pool is still worth a line.
  const strayHealth = []
  for (const card of status?.providers || []) {
    const warnings = Array.isArray(card?.health?.warnings) ? card.health.warnings : []
    if (warnings.length === 0) continue
    if (pooled.has(card.id) || (card.account && pooled.has(card.account))) continue
    strayHealth.push(`${card.id} ${warnings.join(', ')}`)
  }
  if (strayHealth.length) lines.push(`health: ${strayHealth.join(', ')}.`)
  const blocked = (status?.providers || []).filter(card => card.state === 'blocked')
  if (blocked.length) lines.push(`Blocked (the human must sign in again): ${blocked.map(card => card.id).join(', ')}.`)
  return lines.join('\n')
}

/**
 * The snapshot as the agent sees it: the sign-in command line names a local
 * path, and signing in is the human's job anyway.
 * @param {any} status
 */
export function forAgent(status) {
  if (!status || !Array.isArray(status.providers)) return status
  return {
    ...status,
    providers: status.providers.map(({ signIn, ...card }) => card),
    // The model picks a cache to protect, never a session id: that stays in the
    // HTTP status the composer label reads.
    ...(Array.isArray(status.warmCaches)
      ? { warmCaches: status.warmCaches.map(({ session, ...entry }) => entry) }
      : {})
  }
}

/**
 * @param {{ build: () => any, actions: { recheck: () => any, resetCooldowns: () => any }, selfcheck?: () => any }} options
 */
export function statusTool({ build, actions, selfcheck }) {
  return {
    name: TOOL_NAME,
    description: 'Unthrottle: live routes, the serving pool member and how full each plan window is. Read it before routing long or background work.',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        required: ['action', 'summary', 'status'],
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          result: {},
          summary: { type: 'string' },
          status: { type: 'object' }
        }
      },
      render(_args, value) {
        const result = value?.result == null ? '' : `\n\n${value.action} result: ${JSON.stringify(value.result)}`
        return [{ type: 'text', text: `${value?.summary ?? ''}${result}\n\n${JSON.stringify(value?.status ?? {})}` }]
      }
    },
    async execute(args) {
      const action = args && typeof args.action === 'string' ? args.action : 'status'
      if (!TOOL_ACTIONS.includes(action)) throw new Error(`${TOOL_NAME}: unknown action ${action}`)
      let result = null
      if (action === 'recheck') result = await actions.recheck()
      if (action === 'reset-cooldowns') result = await actions.resetCooldowns()
      if (action === 'selfcheck') result = selfcheck ? await selfcheck() : { available: false }
      const status = forAgent(build())
      return { action, result: result ?? null, summary: summarize(status), status }
    }
  }
}
