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
    const windows = entry.windows.map(window => `${window.window} ${Math.round(window.utilization * 100)}%`).join(', ')
    const learned = (Array.isArray(entry.rates) ? entry.rates : []).filter(rate => !rate.learning && rate.usdPerPercent > 0)
    const rates = learned.map(rate => `1% of ${rate.window} ~ $${rate.usdPerPercent.toFixed(2)} list price${Number.isInteger(rate.callsLeft) ? `, ~${rate.callsLeft} calls of the recent size left` : ''}`).join('; ')
    lines.push(`${entry.provider} plan: ${windows || 'no windows'}${entry.status ? ` (${entry.status})` : ''}${entry.resetAt ? `, resets ${entry.resetAt}` : ''}${rates ? `; ${rates}` : ''}${entry.overage ? ' - plan spent, calls draw from extra usage (billed), prefer another route' : ''}${entry.warn && !entry.overage ? ' - nearly used up, prefer another route for background work' : ''}.`)
  }
  for (const entry of status?.roi?.providers || []) {
    if (typeof entry.recentCacheHitRate !== 'number') continue
    const lastBreak = (Array.isArray(status?.cacheBreaks) ? status.cacheBreaks : []).find(event => event.account === entry.provider || String(event.account).startsWith(`${entry.provider}@`))
    lines.push(`${entry.provider} cache: ${Math.round(entry.recentCacheHitRate * 100)}% recent, ${entry.cacheMisses || 0} full misses${lastBreak ? `; last break ${lastBreak.at}: ${describeBreak(lastBreak)}` : ''}.`)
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
  return { ...status, providers: status.providers.map(({ signIn, ...card }) => card) }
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
