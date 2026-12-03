/**
 * Small shared pieces: state labels and tones, tags, text helpers, feedback and a copyable command line.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useState } from './runtime.js'

export const KIND = (t, kind) => (kind === 'subscription' ? t('kindSubscription') : kind === 'local' ? t('kindLocal') : t('kindApiKey'))
export const STATE_LABEL = (t, state) => ({
  live: t('stateLive'),
  'signed-in': t('stateSignedIn'),
  'sign-in': t('stateSignIn'),
  blocked: t('stateBlocked'),
  'needs-ack': t('stateNeedsAck'),
  key: t('stateKey'),
  'no-key': t('stateNoKey'),
  'opt-in': t('stateOptIn'),
  reachable: t('stateReachable'),
  offline: t('stateOffline')
})[state] || state
export const STATE_TONE = state => ({
  live: 'ok',
  'signed-in': 'ok',
  key: 'ok',
  reachable: 'ok',
  blocked: 'bad',
  'sign-in': 'warn',
  'needs-ack': 'warn',
  'opt-in': 'warn',
  offline: 'idle'
})[state] || undefined

export const REASON = (t, code) => ({
  native: t('reasonNative'),
  foreign: t('reasonForeign'),
  'opt-in': t('reasonOptIn'),
  'consumer-oauth': t('reasonConsumerOauth'),
  policy: t('reasonPolicy')
})[code]

export function Tag({ tone, children }) {
  return h('span', { className: 'ut-tag', ...(tone ? { 'data-tone': tone } : {}) }, children)
}

const LOGIN_WARN_S = 7 * 86_400
export const fill = (text, n) => String(text).replace('{n}', String(n))
/** Fill one template whose values sit in reading order, one {n} each. */
export const fillAll = (text, values) => values.reduce((out, value) => out.replace('{n}', String(value)), String(text))
/** A number with the dictionary's decimal separator, e.g. 2.1 -> "2,1" in German. */
export const decimal = (t, value, digits) => Number(value).toFixed(digits).replace('.', t('decimalSep'))

/** A named account slot: lower case, a-z0-9 and hyphen, 24 characters at most. */
export const accountSlot = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24)

/** "Sign in again in n days" for a login that ends within a week. */
export function loginExpiryText(t, seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds >= LOGIN_WARN_S) return undefined
  if (seconds < 86_400) return fill(t('loginExpiresHours'), Math.max(1, Math.ceil(seconds / 3_600)))
  return fill(t('loginExpiresDays'), Math.ceil(seconds / 86_400))
}

/** A duration in milliseconds: bare below a second, one decimal in seconds above. */
export const formatMs = value => (value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`)

/**
 * The compact health line of one provider: p95, failure share and plan use,
 * then the host's own warnings in the warn tone. A reading that is missing
 * stays away, and a provider without health data gets no line at all.
 */
export function healthLine(t, health) {
  if (!health || typeof health !== 'object') return null
  const parts = []
  if (Number.isFinite(health.latencyP95) && health.latencyP95 >= 0) parts.push(fill(t('healthP95'), formatMs(health.latencyP95)))
  if (Number.isFinite(health.failureRate) && health.failureRate >= 0) parts.push(fill(t('healthFailure'), Math.round(health.failureRate * 100)))
  if (Number.isFinite(health.planUtilization) && health.planUtilization >= 0) parts.push(fill(t('healthPlan'), Math.round(health.planUtilization * 100)))
  const warnings = Array.isArray(health.warnings)
    ? health.warnings.filter(warning => typeof warning === 'string' && warning.trim())
    : []
  if (!parts.length && !warnings.length) return null
  return h('span', { className: 'ut-health' },
    parts.length ? h('span', { className: 'ut-health-values' }, parts.join(' · ')) : null,
    warnings.length
      ? h('span', { className: 'ut-warn ut-health-warn', title: warnings.join(', ') }, fill(t('healthWarnings'), warnings.join(', ')))
      : null)
}

/** The accounts a card lists, whatever shape the snapshot hands over. */
export function cardAccounts(card) {
  return Array.isArray(card.accounts) ? card.accounts.filter(account => account && typeof account === 'object') : []
}

/** One line of feedback under an action: tone plus text. */
export function Feedback({ result }) {
  if (!result) return null
  return h('span', { className: result.tone === 'ok' ? 'ut-ok' : result.tone === 'warn' ? 'ut-warn' : 'ut-error', role: 'status' }, result.text)
}

/** Copyable command line. */
export function CommandLine({ command, t }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return h('div', { className: 'ut-row' },
    h('code', { className: 'ut-code' }, command),
    h('button', { type: 'button', className: 'ut-btn', onClick: copy }, copied ? t('copied') : t('copy')))
}
