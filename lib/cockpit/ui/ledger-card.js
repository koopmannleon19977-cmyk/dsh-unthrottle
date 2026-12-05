/**
 * The plan ledger card: which client or session booked which share of the
 * plan window, and how much the headers could not attribute.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h } from './runtime.js'
import { fill } from './parts.js'

/** @param {{ ledger?: any, t: (key: string) => string }} props */
export function LedgerCard({ ledger, t }) {
  if (!ledger || !Array.isArray(ledger.clients) || ledger.clients.length === 0) return null
  const pct = value => (Math.round(value * 1000) / 10) + ' %'
  const shareText = row => {
    const windows = Object.entries(row.share || {})
      .filter(([, value]) => typeof value === 'number' && value > 0)
      .map(([window, value]) => window + ' ' + pct(value))
    return windows.length ? windows.join(' · ') : '—'
  }
  return h('div', { className: 'ut-section ut-ledger' },
    h('div', { className: 'ut-row' },
      h('span', { className: 'ut-title' }, t('ledgerTitle')),
      h('span', { className: 'ut-sub' }, t('ledgerBooked'))),
    ...ledger.clients.slice(0, 5).map(row => h('div', { className: 'ut-row', key: row.key },
      h('span', { className: 'ut-meta ut-roi-name' }, row.key),
      h('span', { className: 'ut-meta' }, String(row.calls) + ' ' + t('calls')),
      h('span', { className: 'ut-sub' }, shareText(row)))),
    typeof ledger.unattributed?.total === 'number' && ledger.unattributed.total > 0
      ? h('div', { className: 'ut-row' },
        h('span', { className: 'ut-warn' }, fill(t('ledgerUnattributed'), pct(ledger.unattributed.total))))
      : null)
}
