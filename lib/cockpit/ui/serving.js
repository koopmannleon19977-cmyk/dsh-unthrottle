/**
 * What the composer has selected and which member served, shared by the labels and the quota notice.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { store, reloadStatus, useStatus } from './store.js'

// Labels and the quota notice read the same shared snapshot as the cockpit.
export function pollServing() {
  return reloadStatus()
}
/** The latest status snapshot, refreshed by the one shared poll. */
export function useServingStatus() {
  return useStatus().status
}
export function servedByOf(status, poolId) {
  const pool = ((status && status.pools) || []).find(entry => entry.id === poolId)
  return pool && typeof pool.servedBy === 'string' ? pool.servedBy : undefined
}

// The route the composer has selected, so the quota notice only claims
// failures of Unthrottle routes and leaves every other provider's notice alone.
// Written only by the composer's trigger label (placement 'trigger'), after
// render; picker options and menus never change it.
// DSH's quota owner carries no session id, so the notice follows the
// trigger that changed last; a trigger clears its claim when it unmounts.
export const selection = { provider: undefined, poolId: undefined, triggers: new Map() }
// Every mounted trigger keeps its entry; the latest one decides, and when it
// goes away the one mounted before it takes over again.
export function applySelection() {
  const entries = [...selection.triggers.values()]
  const latest = entries[entries.length - 1]
  selection.provider = latest ? latest.provider : undefined
  selection.poolId = latest ? latest.poolId : undefined
}
const ownProvider = (provider) => {
  if (!provider) return false
  if (provider === 'pool') return true
  const cards = (store.status && store.status.providers) || []
  return cards.some(card => card.id === provider)
}
/** The quota notice is ours only for QUOTA on a route Unthrottle serves. */
export function claimsQuota(owner, provider) {
  return owner && owner.code === 'QUOTA' && ownProvider(provider) ? owner : null
}
/** The fullest plan window of a provider, as { utilization, resetAt, window }. */
export function fullestWindow(status, provider) {
  const entry = ((status && status.quota) || []).find(item => item.provider === provider)
  if (!entry) return undefined
  const top = (entry.windows || []).reduce((best, window) => (!best || window.utilization > best.utilization ? window : best), undefined)
  return top ? { utilization: top.utilization, resetAt: entry.resetAt, window: top.window } : undefined
}
