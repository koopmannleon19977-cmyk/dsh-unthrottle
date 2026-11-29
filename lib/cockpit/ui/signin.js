/**
 * The in-page sign-in for plan routes (pasted code or device code).
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useEffect, useState, SIGNIN_API } from './runtime.js'
import { request } from './store.js'
import { accountSlot } from './parts.js'

/**
 * Sign-in run by the host: Claude shows its authorize page and takes the
 * pasted code back, xAI shows a device code and the host waits for approval.
 */
export function SignIn({ card, t, again, onDone }) {
  const [flow, setFlow] = useState(undefined)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The optional name of the account this sign-in adds; empty is the default.
  const [account, setAccount] = useState('')
  const errorText = (key) => (key ? (t('signInError_' + key) !== 'signInError_' + key ? t('signInError_' + key) : t('errorGeneric')) : '')
  const post = (body) => request(SIGNIN_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  // A device flow finishes on the host; poll until it is done or gone.
  useEffect(() => {
    if (!flow || flow.kind !== 'device' || flow.state !== 'pending') return undefined
    let alive = true
    const timer = setInterval(async () => {
      try {
        const answer = await request(SIGNIN_API + '?id=' + encodeURIComponent(flow.id))
        if (!alive || !answer.body) return
        // A pruned or unknown flow ends the wait instead of polling forever.
        if (answer.body.ok === false) {
          setFlow(undefined)
          setError(answer.body.error || 'expired')
          return
        }
        if (!answer.body.flow) return
        setFlow(answer.body.flow)
        if (answer.body.flow.state === 'done') onDone()
        if (answer.body.flow.error) setError(answer.body.flow.error)
      } catch {
        // the next tick tries again
      }
    }, 2500)
    return () => { alive = false; clearInterval(timer) }
  }, [flow && flow.id, flow && flow.state])

  const start = async () => {
    setBusy(true)
    setError('')
    setCode('')
    // An empty label is the default account and travels as no field at all.
    const label = accountSlot(account)
    try {
      const answer = await post({ action: 'start', provider: card.account, ...(label ? { account: label } : {}) })
      if (answer.body && answer.body.ok) {
        setFlow(answer.body.flow)
        window.open(answer.body.flow.url, '_blank', 'noopener,noreferrer')
      } else {
        setError((answer.body && answer.body.error) || 'device-start')
      }
    } catch {
      setError('device-start')
    } finally {
      setBusy(false)
    }
  }
  const confirm = async () => {
    if (!flow || !code) return
    setBusy(true)
    setError('')
    try {
      const answer = await post({ action: 'complete', id: flow.id, code })
      if (answer.body && answer.body.flow) setFlow(answer.body.flow)
      if (answer.body && answer.body.ok) {
        setCode('')
        onDone()
      } else {
        setError((answer.body && answer.body.error) || 'exchange')
      }
    } catch {
      setError('exchange')
    } finally {
      setBusy(false)
    }
  }
  const cancel = async () => {
    if (flow) void post({ action: 'cancel', id: flow.id }).catch(() => undefined)
    setFlow(undefined)
    setError('')
  }

  const pending = flow && flow.state === 'pending'
  return h('div', { className: 'ut-signin' },
    !pending
      ? h('div', { className: 'ut-root', style: { gap: '6px' } },
        h('label', { className: 'ut-row' },
          h('span', { className: 'ut-sub' }, t('accountLabel')),
          h('input', {
            className: 'ut-input',
            type: 'text',
            value: account,
            maxLength: 24,
            autoComplete: 'off',
            spellCheck: false,
            'aria-label': t('accountLabel'),
            onChange: (event) => setAccount(accountSlot(event.target.value))
          })),
        h('span', { className: 'ut-note' }, t('accountHint')),
        h('div', { className: 'ut-row' },
          h('button', { type: 'button', className: 'ut-btn ut-btn-primary', disabled: busy, onClick: start }, busy ? t('working') : again ? t('signInAgain') : t('signInButton')),
          flow && flow.state === 'done' ? h('span', { className: 'ut-ok' }, t('signInDone')) : null))
      : null,
    pending && flow.kind === 'code'
      ? h('form', { className: 'ut-root', style: { gap: '6px' }, onSubmit: (event) => { event.preventDefault(); void confirm() } },
        h('span', { className: 'ut-note' }, t('signInCodeHint')),
        h('div', { className: 'ut-row' },
          h('input', { className: 'ut-input', type: 'password', value: code, autoComplete: 'off', spellCheck: false, placeholder: t('signInCodePlaceholder'), 'aria-label': t('signInCodePlaceholder'), onChange: (event) => setCode(event.target.value) }),
          h('button', { type: 'submit', className: 'ut-btn ut-btn-primary', disabled: busy || !code }, busy ? t('working') : t('signInConfirm')),
          h('a', { className: 'ut-link', href: flow.url, target: '_blank', rel: 'noopener noreferrer' }, t('signInOpen')),
          h('button', { type: 'button', className: 'ut-btn', onClick: cancel }, t('signInCancel'))))
      : null,
    pending && flow.kind === 'device'
      ? h('div', { className: 'ut-root', style: { gap: '6px' } },
        h('span', { className: 'ut-note' }, t('signInDeviceHint')),
        h('div', { className: 'ut-row' },
          h('code', { className: 'ut-code ut-usercode' }, flow.userCode || ''),
          h('a', { className: 'ut-link', href: flow.url, target: '_blank', rel: 'noopener noreferrer' }, t('signInOpen')),
          h('span', { className: 'ut-sub' }, t('signInWaiting')),
          h('button', { type: 'button', className: 'ut-btn', onClick: cancel }, t('signInCancel'))))
      : null,
    error ? h('span', { className: 'ut-error', role: 'alert' }, errorText(error)) : null)
}
