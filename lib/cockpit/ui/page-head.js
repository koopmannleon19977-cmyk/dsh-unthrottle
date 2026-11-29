/**
 * The title badges and the two repair buttons on the bundle page head.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { React, h, useState, ACTION_API } from './runtime.js'
import { request, useStatus } from './store.js'
import { isOwnPage, useMountReport } from './report.js'
import { Tag } from './parts.js'

/** Tags beside the page title: how many routes are live and which pool member serves. */
export function TitleBadges(props) {
  const t = props.t || (key => key)
  useMountReport(props.reportSlot || 'plugins.detail.badge', props, isOwnPage(props))
  const { status } = useStatus()
  if (!isOwnPage(props) || !status) return null
  const summary = status.summary || {}
  const pool = (status.pools || [])[0]
  return h(React.Fragment, null,
    h(Tag, { tone: summary.liveRoutes > 0 ? 'ok' : 'idle' }, `${summary.liveRoutes} ${t('liveRoutes')}`),
    pool && pool.servedBy ? h(Tag, null, `${pool.name}: ${pool.servedBy}`) : null,
    summary.needsAttention > 0 ? h(Tag, { tone: 'bad' }, `${summary.needsAttention} ${t('attention')}`) : null)
}

/** The two repair buttons at the page head, next to the page's own controls. */
export function HeadActions(props) {
  const t = props.t || (key => key)
  useMountReport(props.reportSlot || 'plugins.detail.actions', props, isOwnPage(props))
  const { reload } = useStatus()
  const [busy, setBusy] = useState('')
  if (!isOwnPage(props)) return null
  const run = async action => {
    setBusy(action)
    try {
      const response = await request(ACTION_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action })
      })
      if (response.ok) await reload()
    } finally {
      setBusy('')
    }
  }
  return h(React.Fragment, null,
    h('button', { className: 'ut-btn', type: 'button', disabled: busy !== '', onClick: () => run('recheck'), title: t('recheck') },
      busy === 'recheck' ? t('working') : t('recheck')),
    h('button', { className: 'ut-btn', type: 'button', disabled: busy !== '', onClick: () => run('reset-cooldowns'), title: t('reset') },
      busy === 'reset-cooldowns' ? t('working') : t('reset')))
}
