/**
 * Provider tiles and the detail panel a tile opens.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { h, useEffect, useRef, useState } from './runtime.js'
import { request } from './store.js'
import { KIND, STATE_LABEL, STATE_TONE, REASON, Tag, fill, loginExpiryText, healthLine, cardAccounts, Feedback, CommandLine } from './parts.js'
import { SignIn, LOOPBACK_SIGN_IN, onHostBrowser } from './signin.js'

export function ProviderCard({ card, t, open, onToggle }) {
  const details = []
  const reasonText = card.reasonCode ? REASON(t, card.reasonCode) : card.reason
  if (reasonText) details.push(reasonText)
  if (Number.isFinite(card.expiresInS)) {
    const minutes = Math.max(0, Math.round(card.expiresInS / 60))
    details.push(`${t('expires')} ${minutes} ${t('minutes')}`)
  }
  const login = loginExpiryText(t, card.loginExpiresInS)
  if (login) details.push(login)
  if (card.keyRef) details.push(card.keyRef)
  const accounts = cardAccounts(card)
  // The tile only names the accounts; switching happens in the detail panel.
  if (accounts.length > 1) {
    details.push(`${t('accounts')}: ${accounts.map(account => (account.active ? `${account.label} (${t('active')})` : account.label)).join(', ')}`)
  }
  return h('button', {
    type: 'button',
    className: 'ut-card',
    'data-state': card.state,
    'aria-expanded': open ? 'true' : 'false',
    'aria-controls': `ut-detail-${card.id}`,
    onClick: () => onToggle(card.id)
  },
    h('span', { className: 'ut-name', title: card.name }, card.name),
    h('span', { className: 'ut-row' },
      h(Tag, { tone: STATE_TONE(card.state) }, STATE_LABEL(t, card.state)),
      h(Tag, null, KIND(t, card.kind)),
      card.live ? h(Tag, { tone: 'ok' }, t('tagRoute')) : null),
    details.length ? h('span', { className: 'ut-meta', title: details.join(' · ') }, details.join(' · ')) : null,
    healthLine(t, card.health))
}

const PROVIDER_API = '/api/unthrottle/provider'

/** POST one provider action; the answer carries the fresh status. */
async function providerCall(body) {
  const response = await request(PROVIDER_API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  return response.body || { ok: false, error: `HTTP ${response.status}` }
}

/**
 * What a click on a tile opens: the provider's facts and what can be done
 * about it here, keys, a connection test, the opt-in and the sign-in line.
 */
export function ProviderDetail({ card, t, onClose, onStatus, onReload }) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState(undefined)
  const [rejected, setRejected] = useState(false)
  const [models, setModels] = useState(undefined)
  const inputRef = useRef(null)

  useEffect(() => {
    if (card.kind === 'api-key' && !card.keySource && inputRef.current) inputRef.current.focus()
  }, [card.id])

  const act = async (action, extra = {}) => {
    setBusy(action)
    setResult(undefined)
    try {
      const answer = await providerCall({ action, id: card.id, ...extra })
      if (answer && answer.status) onStatus(answer.status)
      return answer || { ok: false }
    } catch {
      return { ok: false, error: 'network' }
    } finally {
      setBusy('')
    }
  }

  const saveKey = async (force) => {
    const answer = await act('save-key', { key, ...(force ? { force: true } : {}) })
    if (answer.ok) {
      setKey('')
      setRejected(false)
      setResult({ tone: 'ok', text: answer.untested ? t('keySavedUntested') : fill(t('keySaved'), answer.models) })
      if (answer.sample) setModels(answer.sample)
    } else if (answer.error === 'key-format') {
      setResult({ tone: 'bad', text: t('keyFormat') })
    } else if (answer.error === 'key-rejected') {
      setRejected(true)
      setResult({ tone: 'bad', text: `${t('keyRejected')} ${answer.message || ''}` })
    } else {
      setResult({ tone: 'bad', text: t('errorGeneric') })
    }
  }

  const removeKey = async () => {
    const answer = await act('remove-key')
    setResult(answer.ok
      ? { tone: answer.stillFrom ? 'warn' : 'ok', text: answer.stillFrom ? `${t('keyRemoved')} ${t('keyStillEnv')}` : t('keyRemoved') }
      : { tone: 'bad', text: t('errorGeneric') })
  }

  const test = async () => {
    const answer = await act('test')
    if (answer.ok) {
      setResult({ tone: 'ok', text: fill(t('testOk'), answer.models) })
      setModels(answer.sample || [])
    } else {
      setResult({ tone: 'bad', text: `${t('testFailed')} ${answer.message || answer.error || ''}` })
    }
  }

  const toggleOptIn = async (on) => {
    const answer = await act(on ? 'opt-in' : 'opt-out')
    setResult(answer.ok ? { tone: 'ok', text: t('optInSaved') } : { tone: 'bad', text: answer.message || t('errorGeneric') })
  }

  const accounts = cardAccounts(card)
  /** Make one of the provider's accounts the active one. */
  const switchAccount = async (slot) => {
    setBusy('switch-account')
    setResult(undefined)
    try {
      const answer = await providerCall({ action: 'switch-account', provider: card.account, slot })
      if (answer && answer.ok) {
        setResult({ tone: 'ok', text: t('done') })
        // The host hands the fresh snapshot along; without one the page asks again.
        if (answer.status) onStatus(answer.status)
        else onReload()
      } else {
        setResult({ tone: 'bad', text: t('errorGeneric') })
      }
    } catch {
      setResult({ tone: 'bad', text: t('errorGeneric') })
    } finally {
      setBusy('')
    }
  }

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
    }
  }

  const facts = []
  if (card.host) facts.push([t('host'), card.host])
  if (card.defaultModel) facts.push([t('defaultModel'), card.defaultModel])
  if (card.declaredModels) facts.push([t('models'), String(card.declaredModels)])
  if (card.docs) facts.push([t('docs'), h('a', { className: 'ut-link', href: card.docs, target: '_blank', rel: 'noopener noreferrer' }, card.docs.replace(/^https:\/\//, ''))])

  const showOptIn = card.kind === 'api-key' && (card.state === 'opt-in' || card.optedIn || card.policy === 'tos-risk' || Boolean(card.reasonCode))
  const native = card.reasonCode === 'native'
  const login = loginExpiryText(t, card.loginExpiresInS)
  const inAppSignIn = card.kind === 'subscription' && card.state !== 'needs-ack' && Boolean(card.signInApp)
  // A loopback provider's redirect lands on the host itself: a page opened from
  // elsewhere would start a listener it can never reach, so the terminal line
  // is the only offer there.
  const hostOnlySignIn = inAppSignIn && LOOPBACK_SIGN_IN.has(card.account) && !onHostBrowser()

  return h('div', { id: `ut-detail-${card.id}`, className: 'ut-detail', role: 'region', 'aria-label': card.name, onKeyDown },
    h('div', { className: 'ut-detail-head' },
      h('div', { className: 'ut-row' },
        h('span', { className: 'ut-title' }, card.name),
        h(Tag, { tone: STATE_TONE(card.state) }, STATE_LABEL(t, card.state)),
        h(Tag, null, KIND(t, card.kind))),
      h('button', { type: 'button', className: 'ut-close', 'aria-label': t('close'), title: t('close'), onClick: onClose }, '×')),

    facts.length
      ? h('dl', { className: 'ut-fields' }, ...facts.flatMap(([label, value]) => [h('dt', { key: `${label}-t` }, label), h('dd', { key: `${label}-d` }, value)]))
      : null,
    card.notes ? h('span', { className: 'ut-note' }, card.notes) : null,
    login ? h('span', { className: 'ut-warn' }, login) : null,

    accounts.length
      ? h('div', { className: 'ut-accounts' },
        h('span', { className: 'ut-title' }, t('accounts')),
        ...accounts.map(account => h('div', { className: 'ut-row', key: account.slot || 'default' },
          h('span', { className: 'ut-meta' }, account.label || account.slot || 'default'),
          account.active
            ? h(Tag, { tone: 'ok' }, t('active'))
            : h('button', { type: 'button', className: 'ut-btn', disabled: busy !== '', onClick: () => switchAccount(account.slot) }, t('switch')))))
      : null,

    card.kind === 'api-key'
      ? h('div', { className: 'ut-root', style: { gap: '8px' } },
        h('span', { className: 'ut-note' },
          `${card.keyRef || ''} · ${card.keySource === 'store' ? t('keyFromStore') : card.keySource === 'env' ? t('keyFromEnv') : t('keyNone')}`),
        card.keySource === 'env' ? h('span', { className: 'ut-note' }, t('keyEnvHint')) : null,
        h('form', {
          className: 'ut-row',
          onSubmit: (event) => { event.preventDefault(); if (key && !busy) void saveKey(false) }
        },
          h('input', {
            ref: inputRef,
            className: 'ut-input',
            type: 'password',
            value: key,
            placeholder: t('keyPlaceholder'),
            autoComplete: 'off',
            spellCheck: false,
            'aria-label': `${card.name} ${t('keyPlaceholder')}`,
            onChange: (event) => { setKey(event.target.value); setRejected(false) }
          }),
          h('button', { type: 'submit', className: 'ut-btn', disabled: !key || busy !== '' }, busy === 'save-key' ? t('working') : t('keySave')),
          rejected ? h('button', { type: 'button', className: 'ut-btn', disabled: busy !== '', onClick: () => saveKey(true) }, t('keySaveAnyway')) : null,
          card.keySource === 'store' ? h('button', { type: 'button', className: 'ut-btn', disabled: busy !== '', onClick: removeKey }, busy === 'remove-key' ? t('working') : t('keyRemove')) : null))
      : null,

    showOptIn
      ? h('div', { className: 'ut-root', style: { gap: '6px' } },
        h('label', { className: 'ut-check' },
          h('input', { type: 'checkbox', checked: Boolean(card.optedIn), disabled: busy !== '', onChange: (event) => toggleOptIn(event.target.checked) }),
          t('optIn')),
        h('span', { className: card.policy === 'tos-risk' ? 'ut-warn' : 'ut-note' },
          card.policy === 'tos-risk' ? t('optInRisk') : native ? t('optInNative') : t('optInHint')))
      : null,

    card.state === 'needs-ack'
      ? h('div', { className: 'ut-root', style: { gap: '6px' } },
        h('span', { className: 'ut-warn' }, t('ackHint')),
        h(CommandLine, { command: `compliance: { acknowledged: [${card.account || card.id}] }`, t }))
      : null,

    inAppSignIn && !hostOnlySignIn
      ? h(SignIn, { card, t, again: !(card.state === 'sign-in' || card.state === 'blocked'), onDone: () => { void providerCall({ action: 'test', id: card.id }).then(answer => { if (answer && answer.status) onStatus(answer.status) }).catch(() => undefined) } })
      : null,
    hostOnlySignIn && card.signIn
      ? h('div', { className: 'ut-root', style: { gap: '6px' } },
        h('span', { className: 'ut-note' }, t('signInLoopbackRemote')),
        h(CommandLine, { command: card.signIn, t }))
      : null,
    card.kind === 'subscription' && card.signIn && !hostOnlySignIn && (card.state === 'sign-in' || card.state === 'blocked')
      ? h('div', { className: 'ut-root', style: { gap: '6px' } },
        h('span', { className: 'ut-note' }, card.signInApp ? t('signInOrTerminal') : `${t('signInTitle')}: ${t('signInHint')}`),
        h(CommandLine, { command: card.signIn, t }))
      : null,
    card.account === 'antigravity' ? h('span', { className: 'ut-warn' }, t('tosRisk')) : null,
    card.kind === 'local' && !card.live ? h('span', { className: 'ut-note' }, t('localHint')) : null,

    h('div', { className: 'ut-row' },
      h('button', { type: 'button', className: 'ut-btn', disabled: busy !== '', onClick: test }, busy === 'test' ? t('working') : t('test')),
      h(Feedback, { result })),
    models && models.length
      ? h('div', { className: 'ut-chain' }, ...models.map(id => h(Tag, { key: id }, id)))
      : null)
}
