/**
 * The cockpit on the bundle page (`plugins.bundle.config`).
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useCallback, useState, ACTION_API } from './runtime.js'
import { request, useStatus } from './store.js'
import { useMountReport } from './report.js'
import { Tag } from './parts.js'
import { ProviderCard, ProviderDetail } from './tiles.js'
import { PoolCard, QuotaCard } from './pool-cards.js'
import { RoiCard } from './roi-card.js'
import { LedgerCard } from './ledger-card.js'

/** The cockpit: one card per provider, the pool chain and the plan windows. */
export function Cockpit(props) {
  const t = props.t || (key => key)
  useMountReport(props.reportSlot || 'plugins.bundle.config', props, true)
  const { phase, status, error, reload, adopt } = useStatus()
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState(undefined)
  const [selected, setSelected] = useState(undefined)
  const toggle = useCallback((id) => setSelected(current => (current === id ? undefined : id)), [])
  const close = useCallback(() => {
    const id = selected
    setSelected(undefined)
    // Give focus back to the tile that opened the panel.
    if (id) setTimeout(() => /** @type {any} */ (document.querySelector(`[aria-controls="ut-detail-${id}"]`))?.focus?.(), 0)
  }, [selected])

  const run = useCallback(async action => {
    setBusy(action)
    setNote(undefined)
    try {
      const response = await request(ACTION_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action })
      })
      setNote(response.ok ? t('done') : t('failed'))
      if (response.ok) await reload()
    } catch {
      setNote(t('failed'))
    } finally {
      setBusy('')
    }
  }, [reload, t])

  if (phase === 'loading') return h('div', { className: 'ut-root' }, h('span', { className: 'ut-none' }, t('loading')))
  if (phase === 'error' || !status) {
    return h('div', { className: 'ut-root' },
      h('div', { className: 'ut-row' },
        h('span', { className: 'ut-title' }, t('cockpit')),
        h('button', { className: 'ut-btn', type: 'button', onClick: () => reload() }, t('recheck'))),
      h('span', { className: 'ut-error' }, error ? `${t('unreachable')} (${error})` : t('unreachable')))
  }

  const summary = status.summary || {}
  return h('div', { className: 'ut-root' },
    h('div', { className: 'ut-head' },
      h('div', { className: 'ut-row' },
        h('span', { className: 'ut-title' }, t('cockpit')),
        h(Tag, { tone: summary.liveRoutes > 0 ? 'ok' : 'idle' }, `${summary.liveRoutes} ${t('liveRoutes')}`),
        h(Tag, null, `${summary.providers} ${t('providers')}`),
        summary.needsAttention > 0 ? h(Tag, { tone: 'bad' }, `${summary.needsAttention} ${t('attention')}`) : null,
        summary.quotaWarning ? h(Tag, { tone: 'warn' }, t('quota')) : null),
      h('span', { className: 'ut-sub' }, `${t('generating')} ${new Date(status.generatedAt).toLocaleTimeString()}`)),
    h('div', { className: 'ut-row' },
      h('button', { className: 'ut-btn', type: 'button', disabled: busy !== '', onClick: () => run('recheck') },
        busy === 'recheck' ? t('working') : t('recheck')),
      h('button', { className: 'ut-btn', type: 'button', disabled: busy !== '', onClick: () => run('reset-cooldowns') },
        busy === 'reset-cooldowns' ? t('working') : t('reset')),
      note ? h('span', { className: 'ut-sub' }, note) : null),
    h('div', { className: 'ut-cards' }, ...(status.providers || []).flatMap(card => [
      h(ProviderCard, { key: card.id, card, t, open: selected === card.id, onToggle: toggle }),
      selected === card.id
        ? h(ProviderDetail, { key: `${card.id}-detail`, card, t, onClose: close, onStatus: adopt, onReload: reload })
        : null
    ])),
    (status.pools || []).length
      ? h('div', { className: 'ut-root' }, ...status.pools.map(pool => h(PoolCard, { key: pool.id, pool, t })))
      : h('div', { className: 'ut-section' }, h('span', { className: 'ut-none' }, t('noPools'))),
    (status.quota || []).length
      ? h('div', { className: 'ut-root' }, ...status.quota.map(entry => h(QuotaCard, { key: entry.provider, entry, t })))
      : h('div', { className: 'ut-section' }, h('span', { className: 'ut-none' }, t('noQuota'))),
    h(RoiCard, { roi: status.roi, latency: status.latency, cacheBreaks: status.cacheBreaks, cacheTtl: status.cacheTtl, secondBreakpoint: status.secondBreakpoint, t }),
    h(LedgerCard, { ledger: status.ledger, t }))
}
