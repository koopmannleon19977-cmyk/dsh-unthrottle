/**
 * The value-at-list-price card with cache and latency lines.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h } from './runtime.js'
import { Tag, fill, fillAll, formatMs } from './parts.js'

/** What this month's use would have cost at API list prices, per provider. */
export function RoiCard({ roi, latency, cacheBreaks, cacheTtl, secondBreakpoint, t }) {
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
  // Whether the 1-hour cache Unthrottle asks for is written as 1-hour entries.
  // One row per model; a model still being measured shows nothing yet.
  const ttlLines = (provider) => (cacheTtl || [])
    .filter(item => item.account === provider && item.requested === '1h' && item.verdict !== 'learning')
    .map(entry => {
      const pct = Math.round((entry.honoredShare ?? 0) * 100)
      const text = entry.verdict === 'honored' ? fill(t('ttlHonored'), pct)
        : entry.verdict === 'not-honored' ? t('ttlNotHonored')
          : entry.verdict === 'mixed' ? fill(t('ttlMixed'), pct)
            : t('ttlUnreported')
      const warn = entry.verdict === 'not-honored' || entry.verdict === 'mixed'
      return h('div', { className: 'ut-row', key: `${provider}-ttl-${entry.model || ''}`, title: t('ttlHint') },
        h('span', { className: warn ? 'ut-warn' : 'ut-sub' }, entry.model ? `${entry.model} · ${text}` : text))
    })
  // The fourth cache breakpoint: its state per model, what it saved and which
  // breaks crossed the lookback. A model with nothing to report stays away.
  const secondLines = (provider) => (secondBreakpoint || [])
    .filter(item => item && (item.account === provider || String(item.account).startsWith(`${provider}@`)))
    .map(entry => {
      const model = entry.model ? `${entry.model} · ` : ''
      if (entry.state === 'off') {
        const text = entry.reason === 'config' ? t('secondOffConfig') : t('secondOffRejected')
        return h('div', { className: 'ut-row', key: `${provider}-second-${entry.model || ''}`, title: t('secondHint') },
          h('span', { className: 'ut-warn' }, `${model}${text}`))
      }
      if (entry.savedRequests > 0) {
        const text = fillAll(t('secondOn'), [Math.round(entry.savedTokens / 1000), entry.savedRequests, entry.lookbackBreaks])
        return h('div', { className: 'ut-row', key: `${provider}-second-${entry.model || ''}`, title: t('secondHint') },
          h('span', { className: 'ut-sub' }, `${model}${text}`))
      }
      if (entry.lookbackBreaks > 0) {
        return h('div', { className: 'ut-row', key: `${provider}-second-${entry.model || ''}`, title: t('secondHint') },
          h('span', { className: 'ut-sub' }, `${model}${fill(t('secondLookback'), entry.lookbackBreaks)}`))
      }
      return null
    })
  // The newest prompt-cache break of the provider: where it broke and what it cost.
  const breakLine = (provider) => {
    const event = (cacheBreaks || []).find(entry => entry.account === provider || String(entry.account).startsWith(`${provider}@`))
    if (!event) return null
    const where = event.kind === 'system'
      ? `${fill(t('breakSystem'), (event.index ?? 0) + 1)}${event.section ? ` · ${event.section}` : ''}`
      : event.kind === 'message'
        ? fill(t('breakMessage'), (event.index ?? 0) + 1)
        // The plan route's lookback rule is not documented: a confirmed break
        // names the position count the docs give with the block count beside it,
        // and a break only the block rule claims names both as an open question.
        : event.kind === 'lookback'
          ? fillAll(t('break_lookback'), [event.positions ?? event.blocks ?? 0, event.blocks ?? 0])
          : event.kind === 'lookback-unknown'
            ? fillAll(t('breakLookbackUnknown'), [event.blocks ?? 0, event.positions ?? 0])
            : t(`break_${event.kind}`)
    const when = new Date(event.at).toLocaleTimeString()
    return h('div', { className: 'ut-row', key: `${provider}-break`, title: t('breakHint') },
      h('span', { className: 'ut-sub' }, `${t('breakLast')} ${when}: ${where} · ${fill(t('breakCost'), Math.round(event.rewrittenTokens / 1000))}`))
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
      ...ttlLines(row.provider),
      ...secondLines(row.provider),
      breakLine(row.provider),
      latencyLine(row.provider))))
}
