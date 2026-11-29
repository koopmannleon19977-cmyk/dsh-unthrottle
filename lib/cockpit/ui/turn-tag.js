/**
 * The turn tag (`conversation.chat.turnTail`): which pool member answered and what was skipped.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useEffect, useState } from './runtime.js'
import { request } from './store.js'
import { useMountReport } from './report.js'
import { Tag } from './parts.js'

// Turn records per session, fetched once per finished turn and shared by
// every tag of that session.
const TURNS_API = '/api/unthrottle/turns'
const turnCache = new Map()
function loadTurns(sessionId, notBefore) {
  const cached = turnCache.get(sessionId)
  if (cached && cached.at >= notBefore) return cached.promise
  const query = sessionId === '*' ? '' : `?session=${encodeURIComponent(sessionId)}`
  const promise = request(`${TURNS_API}${query}`)
    .then(response => (response.ok && response.body && Array.isArray(response.body.turns) ? response.body.turns : []))
    .catch(() => [])
  turnCache.set(sessionId, { at: Date.now(), promise })
  return promise
}
const timeOf = (value) => {
  // DSH hands turn events ({ type, seq, time, data }); plain values are accepted too.
  if (value && typeof value === 'object' && !(value instanceof Date)) return timeOf(value.time)
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

/** The Unthrottle call inside this turn's time window, conversation calls first. */
function matchTurn(records, start, end, options = {}) {
  const from = (start ?? 0) - 2000
  const to = (end ?? Date.now()) + 2000
  const inside = records.filter(record => record.endedAt >= from && record.startedAt <= to)
  const main = inside.filter(record => !record.purpose)
  const pick = main.length ? main : inside
  // Without a session id only an unambiguous window is trusted.
  if (options.unique && pick.length !== 1) return undefined
  return pick.at(-1)
}

/** conversation.chat.turnTail: which pool member answered, and what was skipped. */
export function TurnTag(props) {
  const t = props.t || (key => key)
  useMountReport(props.reportSlot || 'conversation.chat.turnTail', props, true)
  const turn = props.turn || {}
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined
  const start = timeOf(turn.start)
  const end = timeOf(turn.end)
  const [record, setRecord] = useState(undefined)
  useEffect(() => {
    if (!sessionId || end === undefined) return undefined
    let alive = true
    const find = (notBefore) => loadTurns(sessionId, notBefore)
      .then(records => matchTurn(records, start, end) || loadTurns('*', notBefore).then(recent => matchTurn(recent.filter(record => !record.sessionId), start, end, { unique: true })))
    // The host writes the record when the stream closes, which can land just
    // after DSH ends the turn: look once more a moment later.
    let retry
    void find(end).then(found => {
      if (!alive) return
      if (found) return setRecord(found)
      // Only a turn that just ended can still be waiting for its record; one
      // shared threshold lets a single refetch serve every tag of the session.
      if (Date.now() - end > 10_000) return
      retry = setTimeout(() => { void find(end + 1500).then(again => { if (alive && again) setRecord(again) }) }, 1500)
    })
    return () => { alive = false; if (retry) clearTimeout(retry) }
  }, [sessionId, start, end])
  if (!record) return null
  const failovers = Array.isArray(record.failovers) ? record.failovers : []
  if (record.provider !== 'pool' && !failovers.length) return null
  const served = record.servedBy || ''
  const skipped = failovers.map(entry => `${entry.from}${entry.code ? ` (${entry.code})` : ''}`).join(', ')
  return h('div', { className: 'ut-turn', title: skipped ? `${t('turnSkipped')} ${skipped}` : undefined },
    h(Tag, { tone: record.ok ? 'ok' : 'bad' }, served ? `${t('turnVia')} ${served}` : t('turnFailed')),
    failovers.length ? h(Tag, { tone: 'warn' }, `${t('turnFallback')} ${failovers.length}×`) : null)
}
