/**
 * The value-at-list-price card with cache and latency lines.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h } from './runtime.js'
import { Tag, formatMs } from './parts.js'

/** What this month's use would have cost at API list prices, per provider. */
export function RoiCard({ roi, latency, t }) {
  const rows = (roi && roi.providers) || []
  if (!rows.length) return null
  const usd = (value) => `$${value.toFixed(2)}`
  const latencyOf = new Map((latency || []).map(entry => [entry.provider, entry]))
  const latencyLine = (provider) => {
    const entry = latencyOf.get(provider)
    if (!entry) return null
    return h('div', { className: 'ut-row', key: `${provider}-latency` },
      h('span', { className: 'ut-sub' }, `TTFT p50 ${formatMs(entry.p50)} · p95 ${formatMs(entry.p95)}`))
  }
  // Month rate first; the in-memory last 50 calls are added once this
  // process has seen a call, and only they decide the warn tone.
  const cacheLine = (row) => {
    if (typeof row.cacheHitRate !== 'number') return null
    const n = Math.round(row.cacheHitRate * 100)
    if (typeof row.recentCacheHitRate !== 'number') {
      return h('div', { className: 'ut-row', key: `${row.provider}-cache` },
        h('span', { className: 'ut-sub' }, String(t('roiCacheMonth')).replace('{n}', String(n))))
    }
    const m = Math.round(row.recentCacheHitRate * 100)
    const k = row.cacheMisses || 0
    const text = String(t('roiCache')).replace('{n}', String(n)).replace('{m}', String(m)).replace('{k}', String(k))
    return h('div', { className: 'ut-row', key: `${row.provider}-cache` },
      h('span', { className: m < 70 ? 'ut-warn' : 'ut-sub' }, text))
  }
  return h('div', { className: 'ut-section ut-roi' },
    h('div', { className: 'ut-row' },
      h('span', { className: 'ut-title' }, `${t('roiTitle')} · ${roi.month}`),
      h('span', { className: 'ut-sub' }, `${t('roiPrices')} ${roi.pricesChecked}`)),
    ...rows.map(row => h('div', { className: 'ut-row', key: row.provider },
      h('span', { className: 'ut-meta ut-roi-name' }, row.provider),
      h('span', { className: 'ut-meta' }, `${row.calls} ${t('roiCalls')}`),
      row.calls > row.unpriced ? h('strong', null, usd(row.valueUsd)) : h('span', { className: 'ut-sub' }, t('roiUnpriced')),
      typeof row.multiple === 'number'
        ? h(Tag, { tone: row.multiple >= 1 ? 'ok' : 'idle' }, `${row.multiple.toFixed(2)}× ${t('roiPlan')} ${usd(row.planUsd)}`)
        : null,
      row.unpriced > 0 && row.calls > row.unpriced ? h('span', { className: 'ut-sub' }, `${row.unpriced} ${t('roiUnpricedCalls')}`) : null,
      cacheLine(row),
      latencyLine(row.provider))))
}
