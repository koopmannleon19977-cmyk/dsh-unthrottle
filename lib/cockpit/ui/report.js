/**
 * Mount reports, the crash guard every slot entry renders through, and the probe entry.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { React, h, useEffect, useRef, PACKAGE } from './runtime.js'
import { documentTheme, useSlotTheme } from './theme.js'

/** The package a detail page shows, read from whichever field the page passes. */
function subjectName(props) {
  if (!props || typeof props !== 'object') return undefined
  // DSH 0.2.2 passes the detail page's subject as { kind, pkg }; pkg is the
  // package name or an object that carries it.
  const pkg = props.subject && typeof props.subject === 'object' ? props.subject.pkg : undefined
  if (typeof pkg === 'string') return pkg
  if (pkg && typeof pkg === 'object') {
    const name = pkg.name || pkg.packageName || pkg.id
    if (typeof name === 'string') return name
  }
  const candidates = [props.package, props.subject, props.bundle, props.entry, props.row]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const name = candidate.name || candidate.packageName || candidate.id
    if (typeof name === 'string') return name
  }
  for (const key of ['name', 'packageName', 'id']) {
    if (typeof props[key] === 'string') return props[key]
  }
  return undefined
}

export const isOwnPage = props => {
  const name = subjectName(props)
  return typeof name === 'string' && (name === PACKAGE || name === 'unthrottle')
}

const REPORT_API = '/api/unthrottle/client-report'
const VERSION = '1.13.5'

/** Prop names only, never values: what DSH hands a slot is the question, not its content. */
function shapeOf(props) {
  const propKeys = props && typeof props === 'object' ? Object.keys(props).slice(0, 40) : []
  // One level of nested names for every plain object prop: enough to learn a
  // slot's contract (turn.*, session.*) without ever sending a value.
  const subjectKeys = []
  for (const key of propKeys) {
    const value = props[key]
    if (!value || typeof value !== 'object' || Array.isArray(value) || React.isValidElement(value)) continue
    for (const inner of Object.keys(value)) {
      if (subjectKeys.length >= 40) break
      subjectKeys.push(`${key}.${inner}`)
    }
  }
  return { propKeys, subjectKeys }
}

/** Best effort: a report that cannot be sent never disturbs the page. */
function sendReport(report, themeHint) {
  try {
    const theme = themeHint || documentTheme()
    void fetch(REPORT_API, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: VERSION, ...(theme ? { theme } : {}), ...report })
    }).catch(() => {})
  } catch {
    // reporting is diagnostics only
  }
}

/** One report per mount of a slot entry. */
export function useMountReport(slot, props, rendered) {
  const theme = useSlotTheme(props)
  const sent = useRef(false)
  useEffect(() => {
    if (sent.current) return
    sent.current = true
    const subject = subjectName(props)
    // The badge and action slots render on every plugin's page: keep ours apart.
    const own = isOwnPage(props)
    sendReport({
      slot: slot === 'plugins.bundle.config' ? slot : `${slot}#${own ? 'own' : 'other'}`,
      event: 'mounted',
      ...shapeOf(props),
      ...(typeof subject === 'string' ? { subject } : {}),
      ownPage: isOwnPage(props),
      rendered
    }, theme)
  })
}

/** Catches a render crash in our own entry, reports it and renders nothing. */
class Guard extends React.Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error) {
    sendReport({ slot: this.props.slot, event: 'error', error: String(error && error.message ? error.message : error) })
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

/** Wrap a slot component with the mount report and the crash guard. */
export const guarded = (slot, Component, t) => function GuardedEntry(inner) {
  return h(Guard, { slot }, h(Component, { ...inner, t, reportSlot: slot }))
}

/** Reports its props once and passes through whatever DSH put inside the slot. */
function Probe(props) {
  useMountReport(props.reportSlot || 'probe', props, false)
  return props.children ?? null
}
