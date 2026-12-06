/**
 * The cockpit sections for each pool chain and each plan window.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { React, h } from './runtime.js'
import { Tag, fill } from './parts.js'

/**
 * The pool's monthly API budget: spent of cap once a routing pass measured it,
 * the bare cap before that, nothing without a cap.
 * @param {any} cap
 * @param {(key: string) => string} t
 */
function capLine(cap, t) {
  if (!cap || typeof cap.monthlyCapUsd !== 'number' || !(cap.monthlyCapUsd > 0)) return null
  const usd = (value) => `$${value.toFixed(2)}`
  if (typeof cap.spentUsd !== 'number') {
    return h('span', { className: 'ut-meta' }, fill(t('poolCapMonthly'), usd(cap.monthlyCapUsd)))
  }
  const text = fill(t('poolCapSpent'), `${usd(cap.spentUsd)} ${t('poolCapOf')} ${usd(cap.monthlyCapUsd)}`)
  return cap.reached
    ? h('span', { className: 'ut-meta' }, h(Tag, { tone: 'warn' }, `${text} · ${t('poolCapReached')}`))
    : h('span', { className: 'ut-meta' }, text)
}

export function PoolCard({ pool, t }) {
  const decision = Array.isArray(pool.decision) ? pool.decision.filter(entry => entry && typeof entry.key === 'string' && entry.key) : []
  const entryText = entry => `${entry.key}${typeof entry.reason === 'string' && entry.reason ? ` (${entry.reason})` : ''}`
  // The leading entries are the order the pool tries; more than three is noise.
  const shown = decision.slice(0, 3).map(entryText)
  if (decision.length > shown.length) shown.push('…')
  return h('div', { className: 'ut-section' },
    h('div', { className: 'ut-row' },
      h('span', { className: 'ut-title' }, `${t('pools')} ${pool.name}`),
      pool.live ? h(Tag, { tone: 'ok' }, t('tagLive')) : h(Tag, null, t('tagOff'))),
    h('div', { className: 'ut-chain' },
      ...pool.members.map((member, index) => h(React.Fragment, { key: member.key },
        index > 0 ? h('span', { className: 'ut-sub' }, '→') : null,
        h(Tag, {
          tone: member.coolingS ? 'warn' : member.available ? 'ok' : 'idle',
          title: member.coolingReason || undefined
        }, member.coolingS ? `${member.key} · ${t('cooling')} ${member.coolingS} s` : member.key)))),
    pool.routing ? h('span', { className: 'ut-meta' }, fill(t('poolRouting'), pool.routing)) : null,
    capLine(pool.cap, t),
    shown.length
      ? h('span', { className: 'ut-meta', title: decision.map(entryText).join('\n') },
        `${t('poolDecision')}: ${shown.join(' → ')}`)
      : null,
    pool.servedBy
      ? h('span', { className: 'ut-meta' }, `${t('servedBy')} ${pool.servedBy}${pool.servedAt ? ` · ${new Date(pool.servedAt).toLocaleTimeString()}` : ''} · ${pool.calls} ${t('calls')}`)
      : null,
    pool.failovers.length
      ? h('span', { className: 'ut-meta', title: pool.failovers.map(entry => `${new Date(entry.at).toLocaleTimeString()} ${entry.member} ${entry.code} ${entry.cooldownS}s`).join('\n') },
        `${t('failovers')}: ${pool.failovers.slice(0, 3).map(entry => `${entry.member} ${entry.code}`).join(', ')}`)
      : null)
}

/** A token count as the card shows it: one decimal below ten million, whole above. */
function tokenCount(tokens) {
  return tokens >= 1e6 ? `${(tokens / 1e6).toFixed(tokens >= 1e7 ? 0 : 1)} M` : tokens >= 1e3 ? `${Math.round(tokens / 1e3)} k` : String(tokens)
}

/** A weight relative to its own list price: 1.0 = metered like the list. */
const listMultiple = (value) => value.toFixed(value < 0.1 ? 2 : 1)

/**
 * The meter part of a window line: the read class against its list price and
 * what one percent of the window buys in reads while the meter is in use, or how
 * far it has come while it is still learning. A window without a single interval
 * gets no part at all.
 * @param {any} meter
 * @param {(key: string) => string} t
 */
function meterPart(meter, t) {
  if (!meter || !(meter.intervals > 0)) return undefined
  if (meter.status !== 'ready') return fill(t('meterLearning'), `${meter.intervals}/${meter.needed}`)
  const read = meter.multipliers?.cacheRead
  const parts = []
  if (read) parts.push(fill(t('meterRead'), listMultiple(read.estimate)))
  if (meter.tokensPerPercent?.cacheRead) parts.push(fill(t('meterPercent'), tokenCount(meter.tokensPerPercent.cacheRead)))
  return parts.length ? parts.join(' · ') : undefined
}

/**
 * What one percent of a window is worth, once learned, and how many calls of
 * the recent size are left in it; the meter part says how the plan weighs a
 * read token against its list price.
 * @param {any} rate
 * @param {(key: string) => string} t
 */
function rateLine(rate, t) {
  if (!rate) return null
  const parts = []
  if (rate.learning || !(rate.usdPerPercent > 0)) {
    parts.push(fill(t('rateLearning'), Math.round((rate.observed || 0) * 100)))
  } else {
    parts.push(fill(t('rateLine'), `$${rate.usdPerPercent.toFixed(2)}`))
    if (Number.isInteger(rate.callsLeft)) parts.push(fill(t('callsLeft'), rate.callsLeft))
  }
  const meter = meterPart(rate.meter, t)
  if (meter) parts.push(meter)
  const title = parts.length > 1 && meter
    ? `${rate.learning ? t('rateLearningHint') : fill(t('rateHint'), rate.intervals)} · ${t('meterHint')}`
    : rate.learning ? t('rateLearningHint') : fill(t('rateHint'), rate.intervals)
  return h('span', { className: 'ut-meta', title }, parts.join(' · '))
}

export function QuotaCard({ entry, t }) {
  const windows = entry.windows || []
  // Counted from now, not from the reading: an old reading must not keep
  // promising "full in ~30 min" after that time has passed.
  const fullAt = entry.forecast && typeof entry.forecast.fullAt === 'string' ? Date.parse(entry.forecast.fullAt) : NaN
  const left = Number.isFinite(fullAt) ? (fullAt - Date.now()) / 60000 : NaN
  const forecast = Number.isFinite(left) && left > 0 ? Math.max(1, left) : undefined
  return h('div', { className: 'ut-section' },
    h('div', { className: 'ut-row' },
      h('span', { className: 'ut-title' }, `${t('quota')} · ${entry.provider}`),
      entry.overage ? h(Tag, { tone: 'bad' }, t('tagOverage')) : entry.warn ? h(Tag, { tone: 'warn' }, t('tagNearlyFull')) : null,
      entry.status ? h(Tag, null, entry.status) : null),
    entry.overage ? h('span', { className: 'ut-warn' }, t('quotaOverage')) : null,
    forecast !== undefined ? h('span', { className: 'ut-warn' }, fill(t('forecastFull'), Math.round(forecast))) : null,
    ...windows.map(window => h('div', { className: 'ut-window', key: window.window },
      h('span', { className: 'ut-meta' }, `${window.label || window.window} · ${Math.round(window.utilization * 100)} %`),
      h('div', { className: 'ut-bar', 'data-warn': window.utilization >= 0.9 ? '1' : '0' },
        h('span', { style: { width: `${Math.min(100, Math.max(0, window.utilization * 100))}%` } })),
      rateLine((entry.rates || []).find(rate => rate.window === window.window), t))),
    entry.resetAt ? h('span', { className: 'ut-meta' }, `${t('resetAt')} ${new Date(entry.resetAt).toLocaleString()}`) : null,
    entry.billingResetAt ? h('span', { className: 'ut-meta' }, `${t('billingAt')} ${new Date(entry.billingResetAt).toLocaleString()}`) : null)
}
