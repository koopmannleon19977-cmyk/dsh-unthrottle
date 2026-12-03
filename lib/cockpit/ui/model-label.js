/**
 * The composer model label (`conversation.input.model.label`) for pool and plan routes.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useEffect, useRef } from './runtime.js'
import { useMountReport } from './report.js'
import { useServingStatus, servedByOf, selection, applySelection, fullestWindow } from './serving.js'
import { fill, fillAll, decimal } from './parts.js'

/** Prompt size from which a warm cache is worth the label suffix. */
const WARM_FROM_TOKENS = 50_000

/**
 * The warm prompt cache of this session, when it is large and alive enough to
 * name: the status carries one entry per session with the list price of
 * rewriting it.
 * @param {any} status
 * @param {string} sessionId
 */
function warmCacheOf(status, sessionId) {
  if (!sessionId) return undefined
  const entries = Array.isArray(status && status.warmCaches) ? status.warmCaches : []
  const entry = entries.find(item => item && item.session === sessionId)
  if (!entry || typeof entry.promptTokens !== 'number' || entry.promptTokens < WARM_FROM_TOKENS) return undefined
  if (typeof entry.expiresInS !== 'number' || entry.expiresInS <= 0) return undefined
  return entry
}

/**
 * The suffix and its title: what a model or tool switch would rewrite right
 * now, the share of the learned 5-hour window, the list price and the expiry,
 * plus the compaction payback once the context is large enough.
 * @param {(key: string) => string} t
 * @param {any} entry
 */
function warmText(t, entry) {
  if (typeof entry.rewriteUsd !== 'number') return undefined
  const k = Math.round(entry.promptTokens / 1000)
  const minutes = Math.max(1, Math.ceil(entry.expiresInS / 60))
  const usd = decimal(t, entry.rewriteUsd, 2)
  const pct = entry.rewritePct && typeof entry.rewritePct.pct === 'number' ? decimal(t, entry.rewritePct.pct, 1) : undefined
  const title = pct !== undefined
    ? fillAll(t('warmTitle'), [k, pct, usd, minutes])
    : fillAll(t('warmTitlePlain'), [k, usd, minutes])
  const payback = typeof entry.readUsd === 'number' && typeof entry.paybackRequests === 'number'
    ? ` ${fillAll(t(entry.weighted === true ? 'warmPaybackMeter' : 'warmPayback'), [k, decimal(t, entry.readUsd, 2), entry.paybackRequests])}`
    : ''
  return { short: fill(t('warmShort'), k), title: `${title}${payback}` }
}

/** The pool's own label plus the member that served its last turn. */
function PoolLabel({ name, poolId, t, warm }) {
  const status = useServingStatus()
  const member = servedByOf(status, poolId)
  const short = member ? member.split('/').pop() : ''
  const full = member ? fullestWindow(status, member.split('/')[0]) : undefined
  return h('span', { className: 'ut-model-label', title: member ? `${t('servedBy')} ${member}` : undefined },
    name,
    short ? h('span', { className: 'ut-model-serving' }, ` · ${short}`) : null,
    full && full.utilization >= 0.9 ? h('span', { className: 'ut-model-warn' }, ` · ${Math.round(full.utilization * 100)} %`) : null,
    warm ? h('span', { className: 'ut-model-warm', title: warm.title }, ` · ${warm.short}`) : null)
}

/** A plan route's label with a warning once its fullest window passes 90 %. */
function PlanLabel({ name, provider, t, warm }) {
  const status = useServingStatus()
  const full = fullestWindow(status, provider)
  const warn = full && full.utilization >= 0.9
  return h('span', { className: 'ut-model-label', title: warn ? `${t('quotaNearly')} ${full.window || ''}` : undefined },
    name,
    warn ? h('span', { className: 'ut-model-warn' }, ` · ${Math.round(full.utilization * 100)} %`) : null,
    warm ? h('span', { className: 'ut-model-warm', title: warm.title }, ` · ${warm.short}`) : null)
}

/**
 * conversation.input.model.label: DSH hands the selected provider and model
 * and draws nothing itself here, so this entry must always show the model
 * name. Pool routes add the member that served last.
 */
export function ModelLabel(props) {
  const t = props.t || (key => key)
  useMountReport(props.reportSlot || 'conversation.input.model.label', props, true)
  const model = props.model || {}
  const name = model.name || model.id || ''
  const provider = props.provider && props.provider.id
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  // The same session id the cache report carries: the label only names the warm
  // cache of its own conversation, never another one's.
  const warmEntry = warmCacheOf(useServingStatus(), sessionId)
  const warm = warmEntry ? warmText(t, warmEntry) : undefined
  const isTrigger = props.placement === 'trigger'
  const claim = useRef({})
  const poolId = provider === 'pool' ? model.id : undefined
  useEffect(() => {
    if (!isTrigger) return undefined
    const token = claim.current
    // Re-insert so a trigger that just changed becomes the latest.
    selection.triggers.delete(token)
    selection.triggers.set(token, { provider: provider || undefined, poolId })
    applySelection()
    return () => {
      selection.triggers.delete(token)
      applySelection()
    }
  }, [isTrigger, provider, poolId, sessionId])
  if (!provider || !model.id) return h('span', { className: 'ut-model-label' }, name, warm ? h('span', { className: 'ut-model-warm', title: warm.title }, ` · ${warm.short}`) : null)
  if (provider === 'pool') return h(PoolLabel, { name, poolId: model.id, t, warm })
  return h(PlanLabel, { name, provider, t, warm })
}
