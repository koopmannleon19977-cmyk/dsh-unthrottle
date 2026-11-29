/**
 * The composer model label (`conversation.input.model.label`) for pool and plan routes.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useEffect, useRef } from './runtime.js'
import { useMountReport } from './report.js'
import { useServingStatus, servedByOf, selection, applySelection, fullestWindow } from './serving.js'

/** The pool's own label plus the member that served its last turn. */
function PoolLabel({ name, poolId, t }) {
  const status = useServingStatus()
  const member = servedByOf(status, poolId)
  const short = member ? member.split('/').pop() : ''
  const full = member ? fullestWindow(status, member.split('/')[0]) : undefined
  return h('span', { className: 'ut-model-label', title: member ? `${t('servedBy')} ${member}` : undefined },
    name,
    short ? h('span', { className: 'ut-model-serving' }, ` · ${short}`) : null,
    full && full.utilization >= 0.9 ? h('span', { className: 'ut-model-warn' }, ` · ${Math.round(full.utilization * 100)} %`) : null)
}

/** A plan route's label with a warning once its fullest window passes 90 %. */
function PlanLabel({ name, provider, t }) {
  const status = useServingStatus()
  const full = fullestWindow(status, provider)
  const warn = full && full.utilization >= 0.9
  return h('span', { className: 'ut-model-label', title: warn ? `${t('quotaNearly')} ${full.window || ''}` : undefined },
    name,
    warn ? h('span', { className: 'ut-model-warn' }, ` · ${Math.round(full.utilization * 100)} %`) : null)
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
  if (!provider || !model.id) return h('span', { className: 'ut-model-label' }, name)
  if (provider === 'pool') return h(PoolLabel, { name, poolId: model.id, t })
  return h(PlanLabel, { name, provider, t })
}
