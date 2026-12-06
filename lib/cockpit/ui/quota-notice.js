/**
 * The quota notice (`shell.quota-notice`, or the session panel section as a fallback seat).
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useEffect } from './runtime.js'
import { pollServing, useServingStatus, selection, fullestWindow } from './serving.js'

/** shell.quota-notice, claimed for Unthrottle routes: which plan is spent and when it returns. */
export function QuotaNotice(props) {
  const t = props.t || (key => key)
  const status = useServingStatus()
  useEffect(() => { void pollServing() }, [])
  const dismiss = typeof props.dismiss === 'function' ? props.dismiss : (props.owner && props.owner.dismiss)
  const provider = selection.provider
  // The selected plan's windows, or every member's for a pool.
  const relevant = provider === 'pool'
    ? new Set(((status && status.pools) || []).filter(pool => !selection.poolId || pool.id === selection.poolId).flatMap(pool => (pool.members || []).map(member => member.provider)))
    : new Set([provider])
  const entries = ((status && status.quota) || [])
    .map(entry => ({ provider: entry.provider, ...fullestWindow(status, entry.provider) }))
    .filter(entry => entry.utilization >= 0.9)
  // The shell seat is gated by DSH (its owner carries the failed turn); the
  // session panel has no such owner, so it only draws while a plan window is
  // actually spent and lists those providers instead of an unknown route.
  const spent = props && props.seat === 'panel'
    ? entries
    : entries.filter(entry => relevant.has(entry.provider))
  if (props && props.seat === 'panel' && spent.length === 0) return null
  // A credit member whose prepaid balance ran out is cooling under its own reason.
  // The DSH owner only carries the code QUOTA, so the status names the cause.
  // A pool reads its own members, a directly selected route reads its own cooling.
  const creditEmpty = props && props.seat !== 'panel' && ((status && status.pools) || [])
    .filter(pool => provider !== 'pool' || !selection.poolId || pool.id === selection.poolId)
    .some(pool => (pool.members || []).some(member => (provider === 'pool' || member.provider === provider) && member.coolingReason === 'CREDIT_EMPTY' && member.coolingS > 0))
  return h('div', { className: 'ut-quota-notice', role: 'alert' },
    h('div', { className: 'ut-row' },
      h('strong', null, t(creditEmpty ? 'creditEmpty' : 'quotaSpent')),
      h('span', { className: 'ut-sub' }, props && props.seat === 'panel'
        ? spent.map(entry => entry.provider).join(', ')
        : provider === 'pool' ? t('quotaPoolAll') : provider || '')),
    ...spent.map(entry => h('div', { key: entry.provider, className: 'ut-sub' },
      `${entry.provider}: ${Math.round(entry.utilization * 100)} % ${entry.window || ''}${entry.resetAt ? ` · ${t('quotaBack')} ${new Date(entry.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`)),
    h('div', { className: 'ut-sub' }, creditEmpty ? t('creditEmptyTip') : provider === 'pool' ? t('quotaPoolTip') : t('quotaTip')),
    typeof dismiss === 'function' ? h('button', { className: 'ut-btn', type: 'button', onClick: () => dismiss() }, t('close')) : null)
}
